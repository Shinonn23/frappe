import shutil
import subprocess
import tarfile
import unittest
from contextlib import nullcontext
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from google.api_core.exceptions import PreconditionFailed

import frappe
from frappe.integrations.doctype.google_cloud_storage_settings import cloud_backup


class TestCloudBackup(unittest.TestCase):
	def test_hourly_and_daily_use_distinct_buckets_and_reuse_existing_slots(self):
		with TemporaryDirectory() as directory:
			secret = Path(directory) / "passphrase"
			secret.write_text("test")
			secret.chmod(0o600)
			config = {"enabled": 1, "hourly_bucket": "hourly", "daily_bucket": "daily", "archive_bucket": "archive"}
			config["passphrase_file"] = str(secret)
			config["scratch_dir"] = directory
			buckets = {name: MagicMock() for name in ("hourly", "daily", "archive")}
			for bucket in buckets.values():
				bucket.iam_configuration.public_access_prevention = "enforced"
				bucket.blob.return_value.exists.return_value = True
			with (
				patch.object(frappe, "conf", frappe._dict(gcs_backup=config)),
				patch.object(frappe, "local", SimpleNamespace(site="site.test")),
				patch.object(frappe, "db", MagicMock()),
				patch.object(cloud_backup, "get_system_timezone", return_value="Asia/Bangkok"),
				patch.object(cloud_backup, "datetime") as clock,
				patch("google.cloud.storage.Client") as client,
				patch.object(cloud_backup, "dump_database") as dump,
				patch.object(cloud_backup, "create_full_backup") as full,
				patch.object(cloud_backup, "archive_once") as archive,
			):
				clock.now.return_value = datetime(2026, 11, 30, 18, 30, tzinfo=UTC)
				client.return_value.get_bucket.side_effect = buckets.__getitem__
				self.assertEqual(cloud_backup.backup_hourly(), "site.test/db/hourly/2026-11-30T18Z.sql.gz.gpg")
				self.assertEqual(cloud_backup.backup_daily(), "site.test/daily/2026-12-01.tar.gpg")
				dump.assert_not_called()
				full.assert_not_called()
				archive.assert_called_once_with(
					buckets["daily"].blob.return_value, buckets["archive"], "site.test/monthly/2026-12.tar.gpg"
				)

	def test_full_backup_bundles_database_config_and_local_attachments(self):
		with TemporaryDirectory() as directory:
			root = Path(directory)
			site, workspace = root / "site", root / "scratch"
			workspace.mkdir()
			for visibility in ("public", "private"):
				files = site / visibility / "files"
				files.mkdir(parents=True)
				(files / "example.txt").write_text(visibility)
			(site / "site_config.json").write_text("{}")
			dump_path = workspace / "database.sql.gz"
			dump_path.write_bytes(b"database")
			backup = SimpleNamespace(
				backup_path_db=dump_path,
				backup_path_conf=workspace / "site-config.json",
				backup_path_files=workspace / "public-files.tar",
				backup_path_private_files=workspace / "private-files.tar",
			)
			with (
				patch.object(frappe, "conf", frappe._dict(gcs_coordinated_cutover=1, encryption_key="test-key")),
				patch.object(frappe, "local", SimpleNamespace(site="site.test")),
				patch.object(frappe, "db", MagicMock()),
				patch.object(frappe, "get_all", return_value=[]),
				patch.object(frappe, "get_site_path", side_effect=lambda *parts: site.joinpath(*parts)),
				patch.object(cloud_backup, "get_bench_path", return_value=directory),
				patch.object(cloud_backup, "cutover_lock", return_value=nullcontext()),
				patch.object(cloud_backup, "dump_database", return_value=backup),
				patch.object(cloud_backup.storage, "enabled", return_value=False),
			):
				path = cloud_backup.create_full_backup(workspace)
			with tarfile.open(path) as bundle:
				self.assertEqual(set(bundle.getnames()), {path.name for path in vars(backup).values()})
				self.assertIn(b"test-key", bundle.extractfile("site-config.json").read())
			for visibility in ("public", "private"):
				with tarfile.open(workspace / f"{visibility}-files.tar") as archive:
					member = f"backup/site/{visibility}/files/example.txt"
					self.assertEqual(archive.extractfile(member).read(), visibility.encode())

	def test_snapshot_preserves_visibility_and_excludes_blocked_and_unregistered_objects(self):
		bucket = MagicMock()

		def list_blobs(*, prefix):
			names = (
				("public.txt", "allowed.txt", "blocked.txt", "orphan.txt")
				if prefix.endswith("/public/")
				else ("private.txt", "preview.txt")
			)
			return [SimpleNamespace(name=prefix + name, generation=12) for name in names]

		bucket.list_blobs.side_effect = list_blobs
		records = [
			SimpleNamespace(name="public", file_url="/files/public.txt", thumbnail_url=None, is_private=0, is_folder=0),
			SimpleNamespace(
				name="private", file_url="/private/files/private.txt", thumbnail_url=None, is_private=1, is_folder=0
			),
		]
		rows = {
			"GCS Public File Block": ["/files/blocked.txt"],
			"GCS Public File Entry": [
				SimpleNamespace(file_url="/files/allowed.txt", generation="12"),
				SimpleNamespace(file_url="/files/blocked.txt", generation="12"),
			],
			"GCS Private Thumbnail": [
				SimpleNamespace(file_url="/private/files/preview.txt", generation="12", source_file="private"),
			],
		}
		with (
			patch.object(cloud_backup, "get_bucket", return_value=(bucket, "site")),
			patch.object(cloud_backup, "claim_prefix"),
			patch.object(cloud_backup.frappe, "local", SimpleNamespace(site="site")),
			patch.object(cloud_backup.frappe, "get_all", side_effect=lambda name, **kwargs: rows[name]),
		):
			snapshot = cloud_backup.cloud_snapshot(records)
			self.assertEqual(set(snapshot["public"]), {"public.txt", "allowed.txt"})
			self.assertEqual(set(snapshot["private"]), {"private.txt", "preview.txt"})
			records[1].file_url = "/private/files/missing.txt"
			with self.assertRaisesRegex(ValueError, "missing 1 referenced objects"):
				cloud_backup.cloud_snapshot(records)

	def test_attachment_archive_uses_pinned_generation_and_native_restore_paths(self):
		bucket = MagicMock()
		blob = SimpleNamespace(name="site/private/folder/report.txt", generation=17, bucket=bucket)
		download = bucket.blob.return_value.download_to_file
		download.side_effect = lambda stream, **kwargs: stream.write(b"report")
		with TemporaryDirectory() as directory:
			root = Path(directory)
			archive = root / "private-files.tar"
			cloud_backup.write_attachment_archive(archive, "private", {"folder/report.txt": blob}, root)
			subprocess.run(["tar", "-xf", str(archive), "--strip", "2", "-C", directory], check=True)
			self.assertEqual((root / "private/files/folder/report.txt").read_bytes(), b"report")
			with tarfile.open(archive) as result:
				self.assertEqual(result.getmembers()[1].mode, 0o640)

		bucket.blob.assert_called_once_with(blob.name, generation=17)
		self.assertEqual(download.call_args.kwargs, {"if_generation_match": 17, "raw_download": True})

	def test_archive_retries_rewrite_pages_and_preserves_existing_month(self):
		source = MagicMock(generation=42)
		archive = MagicMock()
		destination = archive.blob.return_value
		destination.exists.side_effect = [False, True]
		destination.rewrite.side_effect = [("token", 1, 2), (None, 2, 2)]
		cloud_backup.archive_once(source, archive, "site/monthly/2026-11.tar.gpg")
		cloud_backup.archive_once(source, archive, "site/monthly/2026-11.tar.gpg")
		source.reload.assert_called_once_with()
		self.assertEqual(destination.rewrite.call_count, 2)
		destination.rewrite.assert_called_with(
			source, token="token", if_source_generation_match=42, if_generation_match=0
		)

	def test_upload_conflict_requires_an_existing_object(self):
		blob = MagicMock()
		blob.upload_from_filename.side_effect = PreconditionFailed("already exists")
		blob.exists.side_effect = [True, False]
		cloud_backup.upload_once(blob, Path("backup.gpg"))
		with self.assertRaises(PreconditionFailed):
			cloud_backup.upload_once(blob, Path("backup.gpg"))

	@unittest.skipUnless(shutil.which("gpg"), "GnuPG is required for the encryption round trip")
	def test_gpg_encrypt_and_decrypt_round_trip(self):
		with TemporaryDirectory() as directory:
			root = Path(directory)
			source = root / "source.txt"
			source.write_bytes(b"site backup")
			secret = root / "passphrase"
			secret.write_bytes(b"temporary test passphrase\n")
			output = root / "backup.gpg"
			with patch.dict("os.environ", {"GNUPGHOME": directory}):
				cloud_backup.encrypt(source, output, secret)
				completed = subprocess.run(
					[
						"gpg", "--batch", "--pinentry-mode", "loopback", "--passphrase-file", str(secret),
						"--decrypt", str(output),
					],
					capture_output=True,
					check=True,
				)
			self.assertEqual(completed.stdout, source.read_bytes())
