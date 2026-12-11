# Copyright (c) 2026, Frappe Technologies and contributors
# License: MIT. See LICENSE

"""Encrypted, generation-pinned off-site backups for a Frappe site."""

import json
import subprocess
import tarfile
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory, TemporaryFile
from zoneinfo import ZoneInfo

import frappe
from frappe.utils import cint, get_bench_path, get_system_timezone
from frappe.utils.backups import BackupGenerator

from . import storage
from .cutover_lock import CutoverBusyError, cutover_lock
from .google_cloud_storage_settings import get_bucket
from .migrate_files import claim_prefix, normalize_prefix, source_files, verify_file_references


def backup_hourly():
	return run_backup(full=False)


def backup_daily():
	return run_backup(full=True)


def enqueue_daily_backup():
	config = frappe.conf.get("gcs_backup") or {}
	if cint(config.get("enabled")):
		frappe.enqueue(
			backup_daily, queue="long", timeout=21600, job_id="gcs-daily-backup", deduplicate=True,
			enqueue_after_commit=True,
		)


def run_backup(*, full):
	from google.cloud import storage as gcs

	config = frappe.conf.get("gcs_backup")
	if not config or not cint(config.get("enabled")):
		return

	bucket_names = {config.get(field) for field in ("hourly_bucket", "daily_bucket", "archive_bucket")}
	if not all(bucket_names) or len(bucket_names) != 3:
		raise ValueError("Configure separate hourly, daily and archive backup buckets")
	live_bucket = frappe.db.get_single_value("Google Cloud Storage Settings", "bucket_name")
	if live_bucket in bucket_names:
		raise ValueError("Backup buckets must be separate from the live attachment bucket")

	passphrase = Path(config["passphrase_file"])
	if not passphrase.is_absolute() or not passphrase.is_file() or passphrase.stat().st_mode & 0o077:
		raise ValueError("Use an absolute path to a private backup passphrase file (mode 0600 or stricter)")
	with passphrase.open("rb") as secret:
		if not secret.readline().strip():
			raise ValueError("The backup passphrase file is empty")

	now = datetime.now(UTC)
	local_now = now.astimezone(ZoneInfo(get_system_timezone()))
	prefix = normalize_prefix(frappe.local.site)
	client = gcs.Client()
	bucket = client.get_bucket(config["daily_bucket" if full else "hourly_bucket"])
	archive = client.get_bucket(config["archive_bucket"]) if full else None
	for destination in (bucket, archive) if full else (bucket,):
		if destination.iam_configuration.public_access_prevention != "enforced":
			raise ValueError("Enforce Public Access Prevention on each backup bucket")

	key = f"{prefix}/db/hourly/{now:%Y-%m-%dT%HZ}.sql.gz.gpg"
	if full:
		key = f"{prefix}/daily/{local_now:%Y-%m-%d}.tar.gpg"
	blob = bucket.blob(key)
	if not blob.exists():
		with TemporaryDirectory(prefix="frappe-backup-", dir=config.get("scratch_dir")) as scratch:
			workspace = Path(scratch)
			source = create_full_backup(workspace) if full else dump_database(workspace).backup_path_db
			encrypted = workspace / "encrypted.gpg"
			encrypt(Path(source), encrypted, passphrase)
			upload_once(blob, encrypted)

	if full:
		archive_key = f"{prefix}/monthly/{local_now:%Y-%m}.tar.gpg"
		archive_once(blob, archive, archive_key)
	return key


def dump_database(workspace):
	config = frappe.conf
	backup = BackupGenerator(
		config.db_name, config.db_user, config.db_password,
		db_type=config.db_type, db_host=config.db_host, db_port=config.db_port, db_socket=config.db_socket,
		backup_path_db=str(workspace / "database.sql.gz"),
		backup_path_conf=str(workspace / "site-config.json"),
		backup_path_files=str(workspace / "public-files.tar"),
		backup_path_private_files=str(workspace / "private-files.tar"),
		ignore_conf=True,
	)
	backup.take_dump()
	return backup


def create_full_backup(workspace):
	if not cint(frappe.conf.get("gcs_coordinated_cutover")):
		raise ValueError("Enable the coordinated cutover guard on every site process before taking a full backup")
	if getattr(frappe.local, "gcs_writer_lock", None):
		raise RuntimeError("Full backup cannot run inside a site writer transaction")

	try:
		with cutover_lock(frappe.local.site, get_bench_path(), exclusive=True):
			frappe.db.rollback()
			backup = dump_database(workspace)
			copy_recovery_config(Path(backup.backup_path_conf))
			records = frappe.get_all(
				"File", fields=["name", "file_url", "thumbnail_url", "is_private", "is_folder"]
			)
			snapshot = None
			if storage.enabled():
				snapshot = cloud_snapshot(records)
			else:
				write_local_archives(workspace, records)
	except CutoverBusyError as exc:
		raise frappe.RetryBackgroundJobError("Site writers are active. Retry the full backup.") from exc

	if snapshot is not None:
		for visibility in ("public", "private"):
			archive = workspace / f"{visibility}-files.tar"
			write_attachment_archive(archive, visibility, snapshot[visibility], workspace)

	bundle = workspace / "site.tar"
	with tarfile.open(bundle, "w") as archive:
		for source in (
			backup.backup_path_db, backup.backup_path_conf, backup.backup_path_files, backup.backup_path_private_files
		):
			archive.add(source, arcname=Path(source).name)
	return bundle


def copy_recovery_config(path):
	with open(frappe.get_site_path("site_config.json"), encoding="utf-8") as source:
		config = json.load(source)
	# Sites can inherit the key used for encrypted Password fields from common config.
	if frappe.conf.get("encryption_key"):
		config["encryption_key"] = frappe.conf.encryption_key
	path.write_text(json.dumps(config, indent=2), encoding="utf-8")


def write_local_archives(workspace, records):
	site_path = frappe.get_site_path()
	verify_file_references(site_path, records)
	with (
		tarfile.open(workspace / "public-files.tar", "w") as public,
		tarfile.open(workspace / "private-files.tar", "w") as private,
	):
		archives = {"public": public, "private": private}
		for visibility, archive in archives.items():
			add_file_directory(archive, f"backup/site/{visibility}/files")
		for path, key in source_files(site_path, "site"):
			_, visibility, name = key.split("/", 2)
			if not path.name.startswith(".temp-"):
				archives[visibility].add(path, arcname=f"backup/site/{visibility}/files/{name}")


def cloud_snapshot(records):
	"""Capture live generations while site writes are excluded."""
	bucket, prefix = get_bucket()
	claim_prefix(bucket, prefix, frappe.local.site, create=False)
	blocked = set(frappe.get_all("GCS Public File Block", pluck="file_url"))
	unmanaged = {
		row.file_url: str(row.generation)
		for row in frappe.get_all("GCS Public File Entry", fields=["file_url", "generation"])
	}
	private_files = {record.name for record in records if record.is_private and not record.is_folder}
	private_thumbnails = {
		row.file_url: str(row.generation)
		for row in frappe.get_all("GCS Private Thumbnail", fields=["file_url", "source_file", "generation"])
		if row.source_file in private_files
	}
	managed = {"public": set(), "private": set()}
	for record in records:
		if record.is_folder:
			continue
		visibility = "private" if record.is_private else "public"
		root = "/private/files/" if record.is_private else "/files/"
		for url in (record.file_url, record.thumbnail_url):
			if not url or url.startswith(("http://", "https://", "/api/method/")):
				continue
			if not url.startswith(root) or (visibility == "public" and url in blocked):
				raise ValueError(f"Invalid attachment visibility for File {record.name}")
			managed[visibility].add(storage.object_key(prefix, url))

	snapshot = {}
	for visibility in managed:
		root = f"{prefix}/{visibility}/"
		objects = {blob.name: blob for blob in bucket.list_blobs(prefix=root)}
		missing = managed[visibility] - objects.keys()
		if missing:
			raise ValueError(f"The {visibility} attachment snapshot is missing {len(missing)} referenced objects")
		selected = managed[visibility].copy()
		extra = unmanaged if visibility == "public" else private_thumbnails
		for url, generation in extra.items():
			if url in blocked:
				continue
			key = storage.object_key(prefix, url)
			if key in objects and str(objects[key].generation) == generation:
				selected.add(key)
		snapshot[visibility] = {key.removeprefix(root): objects[key] for key in sorted(selected)}
	return snapshot


def write_attachment_archive(path, visibility, objects, workspace):
	# Native Frappe restore strips the first two path components.
	root = f"backup/site/{visibility}/files"
	with tarfile.open(path, "w") as archive:
		add_file_directory(archive, root)
		for name, blob in objects.items():
			if any(str(parent) in objects for parent in PurePosixPath(name).parents):
				raise ValueError("Attachment object names conflict when restored to the filesystem")
			if blob.generation is None:
				raise ValueError("A generation is required to back up an attachment")
			with TemporaryFile(dir=workspace) as content:
				version = blob.bucket.blob(blob.name, generation=int(blob.generation))
				version.download_to_file(content, if_generation_match=int(blob.generation), raw_download=True)
				entry = tarfile.TarInfo(f"{root}/{name}")
				entry.mode = 0o640
				entry.size = content.tell()
				content.seek(0)
				archive.addfile(entry, content)


def add_file_directory(archive, root):
	directory = tarfile.TarInfo(root)
	directory.type = tarfile.DIRTYPE
	directory.mode = 0o750
	archive.addfile(directory)


def encrypt(source, destination, passphrase):
	with passphrase.open("rb") as secret:
		subprocess.run(
			[
				"gpg", "--batch", "--no-options", "--pinentry-mode", "loopback", "--no-symkey-cache",
				"--s2k-count", "65011712",
				"--passphrase-fd", str(secret.fileno()), "--cipher-algo", "AES256", "--compress-algo", "none",
				"--output", str(destination), "--symmetric", str(source),
			],
			pass_fds=(secret.fileno(),), check=True,
		)


def upload_once(blob, path):
	from google.api_core.exceptions import PreconditionFailed

	try:
		blob.upload_from_filename(path, if_generation_match=0, checksum="crc32c")
	except PreconditionFailed:
		if not blob.exists():
			raise


def archive_once(source, archive, key):
	from google.api_core.exceptions import PreconditionFailed

	destination = archive.blob(key)
	if destination.exists():
		return
	source.reload()
	try:
		token, _, _ = destination.rewrite(
			source, if_source_generation_match=source.generation, if_generation_match=0,
		)
		while token:
			token, _, _ = destination.rewrite(
				source, token=token, if_source_generation_match=source.generation, if_generation_match=0,
			)
	except PreconditionFailed:
		if not destination.exists():
			raise
