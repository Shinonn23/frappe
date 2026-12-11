# Google Cloud Storage file backend

The Settings form configures a private bucket with Public Access Prevention
explicitly enforced and a unique object prefix per site. Frappe uses Google
Application Default Credentials; its service account needs bucket metadata access
and object create, read, list, and delete permissions. **Test Connection** checks
these prerequisites. The first copy claims the prefix with a site-owner object;
a different site or an unowned pre-existing object is rejected.

Chunked uploads use session-bound temporary objects under `<prefix>/.uploads/`.
The application deletes them after the File transaction commits; a daily job
cleans abandoned uploads after 24 hours. The assembled file is held in memory and
remains subject to the configured maximum file size. API clients sending multiple
chunks must send a stable UUID `upload_id`, `total_file_size`, and unchanged
attachment parameters with every chunk.

Package imports extract temporarily into `/dev/shm` and remove the workspace
afterwards. The host needs enough tmpfs capacity for the extracted package;
the configured maximum ZIP extract size also limits package extraction.
Local Chromium PDF rendering uses a temporary profile and cache on `/dev/shm`.
External Chromium and interactive Chromium debugging are unavailable while this
backend is enabled because their storage location cannot be enforced here.

## Preparing a cutover

1. Configure `gcs_coordinated_cutover` as `1` for the site, deploy this code and
   restart all web and worker processes. All participating processes must use
   the same bench checkout and `/dev/shm` on a single host.
2. Pause the scheduler. Stop old workers, other hosts and external file writers;
   leave a long worker running to execute the migration. In-flight guarded
   requests and jobs prevent the exclusive cutover lock from being acquired.
3. Configure and reload Nginx so `/files/` is forwarded to Frappe and proxy
   request and response buffering are disabled. `bench setup nginx` regenerates
   its configuration; after regenerating it, run the following from the bench
   directory, then review the diff and test before reloading Nginx:

   ```sh
   ./env/bin/python -m frappe.integrations.doctype.google_cloud_storage_settings.nginx config/nginx.conf --write
   sudo nginx -t
   ```

   This utility handles bench-generated `@webserver` locations and refuses
   conflicting `/files/` upstreams. Review custom Nginx locations separately,
   especially routes that bypass `@webserver`; they may need the same buffering
   settings. Reload Nginx only after deploying and restarting the matching Frappe
   code. Running the utility without `--write` only checks for pending changes.
4. Save the bucket and prefix, use **Copy Existing Files**, and inspect its job
   result. If source files were deleted during copying, **Reconcile Copied
   Files** removes only stale objects owned by this site's migration. **Run
   Preflight** checks incomplete uploads, File references, privacy and the
   copied snapshot. Preflight is point-in-time and does not activate storage.
5. Confirm the process isolation and Nginx routing checkboxes in Settings, then
   select **Activate Storage**. The job acquires an exclusive lock, starts a
   fresh database snapshot, repeats validation and copying, saves a cleanup plan
   in the bucket, commits the storage switch, and then removes only verified
   local files. Resume the scheduler and other processes after the job completes.

Refresh Settings after a successful job to see **Last Migration Result**. Failed
jobs and their errors remain in Background Jobs; a previous successful result
does not mean a later failed job succeeded.

If cleanup fails after activation, storage remains enabled and the saved plan can
be resumed with **Resume Local Cleanup** while the same isolation precautions are
in place. Changed source files or bucket object generations are retained and
reported for investigation. The backend cannot currently be disabled or pointed
at a different bucket without a separately verified reverse migration.
Keep `gcs_coordinated_cutover` enabled after activation. Per-object locks use it
to coordinate attachment references, privacy changes and deletion through the
end of each transaction.
While this guard is enabled, maintenance-mode requests use a read-only primary
database transaction even if `read_from_replica` is set, so a lagging replica
cannot serve outdated storage settings or file permissions.

File overwrites made inside a database savepoint are restored on savepoint
rollback using generation preconditions. If that restoration fails, the
transaction cannot commit and must be rolled back fully. Database and object
storage do not share a durable transaction: a process crash during an overwrite
can still require reconciliation.

After activation, **Check File Integrity** compares each local File record with
the current bucket object without changing either. Results contain counts and
up to 100 example File names in **Last Integrity Check** after refreshing the
Settings form; records without a content hash and remote files are skipped. The scan reads object contents and may incur network and bucket
charges. It can detect a mismatch, but does not determine which version is right
or recover an overwritten version.

The host-local lock cannot protect against old processes, other hosts, direct
filesystem writers, or an incorrectly configured proxy. The confirmations are
operator assertions, not automatic proof of those conditions. This implementation
has not yet been validated with a real GCP bucket or a production site.

The opt-in `test_site_isolated` integration test creates a disposable Frappe
site, MariaDB and Redis under `/dev/shm`, and uses a local GCS API stub. Run it
from `sites` with `FRAPPE_GCS_TEST_SITE=1` and the bench Python interpreter. It
does not require or contact a real bucket and does not use existing site data.

## Scheduled off-site backups

Keep the attachment bucket in **Google Cloud Storage Settings**. Its
`<site-prefix>/public/` and `<site-prefix>/private/` objects are both private in
GCS. Frappe controls when it serves them. Configure backup destinations
separately in the site's `site_config.json`:

```json
{
  "gcs_backup": {
    "enabled": 1,
    "hourly_bucket": "connectdiagnostics-erp-prod-db-hourly",
    "daily_bucket": "connectdiagnostics-erp-prod-backup-daily",
    "archive_bucket": "connectdiagnostics-erp-prod-backup-archive",
    "passphrase_file": "/etc/frappe/backup-passphrase",
    "scratch_dir": "/mnt/encrypted-backup-scratch"
  }
}
```

Create the three distinct buckets with Uniform bucket-level access and Public
Access Prevention explicitly enforced. Use the following bucket policies:

| Bucket | Schedule and contents | Lifecycle Delete age | Minimum retention, if required by policy |
| --- | --- | --- | --- |
| Hourly | Database dump at the top of each hour | 7 days | 7 days |
| Daily | Complete recovery bundle, once per site calendar day | 30 days | 30 days |
| Archive | First successful complete bundle each site calendar month | No automatic deletion | Set according to the archive policy |

The policy uses 30 days for one month. GCS lifecycle deletion is asynchronous.
Soft delete, when enabled, is an additional period for recovering deleted
objects. A minimum retention policy and a lifecycle rule serve different
purposes. Review the policies before applying an irreversible Bucket Lock.

For the hourly bucket, use this lifecycle configuration:

```json
{"rule": [{"action": {"type": "Delete"}, "condition": {"age": 7}}]}
```

Use the same configuration with `"age": 30` for the daily bucket. Leave the
archive bucket without a Delete lifecycle rule. In the console, apply each
rule from the corresponding bucket's **Lifecycle** tab.

Grant the worker's ADC identity `storage.buckets.get`,
`storage.objects.get`, and `storage.objects.create` on the dedicated backup
buckets. A custom role with those permissions can be granted on each backup
bucket. Use a separately authorized principal for restoring and managing
retention. On a Compute Engine bench that shares one attached service account,
the web and worker processes share its permissions unless configured with
separate ADC identities. The archive copy requires object read on the daily
bucket and object creation on the archive bucket. Lifecycle deletion is handled
by Cloud Storage. Keep backup writers without object deletion permission.

Install GnuPG and give workers access to a strong, single-line secret in a
private file (mode `0600` or stricter). Preserve the secret separately from GCS
and the bench. Keep old secrets available for earlier backups after rotation.
The bundle is encrypted before upload, including site configuration. Plaintext
staging uses a private temporary directory and can require several times the
total attachment size in scratch space. Use an encrypted scratch filesystem
with sufficient capacity and remove abandoned scratch directories after
verifying their workers are stopped. The live source bucket should have Object
Versioning enabled if attachments can change while the daily archive reads
pinned generations. Apply a suitable lifecycle rule to **noncurrent** source
generations only, with sufficient time for the daily job to finish. If a pinned
generation disappears, the job fails without publishing an incomplete bundle.

Apply the Frappe migration so the scheduler picks up the jobs and restart the
site processes with the new configuration. Ensure the scheduler and long
workers are running. Hourly dumps use UTC hour keys. The scheduler checks for a
daily bundle at half past each hour, allowing another attempt after a failed
run. Daily keys use the ERP system time zone. A full backup takes the
site's exclusive writer lock while dumping the database and capturing cloud
object generations. On a site with local attachments, the lock also covers
creation of the attachment archives. Guarded requests can receive a retry
response during this interval. This requires the same single-host and writer
coordination as cutover. Leave room in the worker capacity for both jobs, and
monitor object freshness as well as job errors.

To run a smoke test on a staging site, use:

```sh
bench --site STAGING_SITE execute frappe.integrations.doctype.google_cloud_storage_settings.cloud_backup.backup_hourly
bench --site STAGING_SITE execute frappe.integrations.doctype.google_cloud_storage_settings.cloud_backup.backup_daily
```

### Restore drill

Download the chosen encrypted object with an authorized restore identity.
Treat decrypted files as confidential. A daily or monthly object decrypts to
a tar containing `database.sql.gz`, `site-config.json`, `public-files.tar`,
and `private-files.tar`. An hourly object decrypts to `database.sql.gz` only.
Use a distinct isolated site with compatible applications and no access to the
production attachment bucket. Before restoring, preserve the target's own
database credentials, disable its scheduler, and set the original site
`encryption_key` in the target configuration through the usual secure
configuration process. For a full restore:

```sh
umask 077
mkdir -p ./restore-files
gpg --batch --pinentry-mode loopback --passphrase-file /secure/backup-passphrase \
  --output ./restore-files/site.tar --decrypt ./downloaded-backup.tar.gpg
tar -xf ./restore-files/site.tar -C ./restore-files
bench --site ISOLATED_RESTORE_SITE restore ./restore-files/database.sql.gz \
  --with-public-files ./restore-files/public-files.tar \
  --with-private-files ./restore-files/private-files.tar
```

Use an absolute restore path if invoking Bench from a different working
directory. If the dump was captured after GCS activation, the database contains
the source's enabled storage setting. **On the isolated restore site only**,
reset that single setting to zero before serving the site, so Frappe reads the
extracted local files. Keep the target's own bucket configuration and
credentials. Verify representative document records and both file visibilities,
including denial of anonymous access to private files, before relying on the
backup. Generated previews registered separately from their source File may
need to be regenerated after restore. For recovery to fresh GCS storage, first
validate the local restore, then use the normal cutover procedure with a new empty prefix and bucket
configuration. A restore from the hourly tier can recover database state
independently, with the latest compatible attachment recovery point provided
by the daily or archive tier.
