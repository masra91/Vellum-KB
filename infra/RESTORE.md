# Backup and restore

The nightly job (04:15 UTC) backs up each space, then copies it to a second storage account in another region.

| What | Copied | Checked |
| --- | --- | --- |
| Table rows | A full, dated copy every night | Tenant and space of every row, on restore |
| Source files (originals and extracted text) | Only files not already in the backup | SHA-256 before the copy, and again on restore |
| Work results | Only results not already in the backup | SHA-256 before the copy, and again on restore |

The search index is not backed up. The restore rebuilds it. These also need separate recovery: access tokens (`vellumtokens`), identity links (`vellumidentities`), provider settings and the signing key.

## Set up

1. Approve the second account and its cost (see below).
2. Choose `backupLocation`. It defaults to `eastus2`, or `centralus` when the main region is `eastus2`. Set it yourself if the data must stay in a particular geography, and never set it to the main region.
3. Deploy as described in [ENTRA-SETUP.md](ENTRA-SETUP.md). The template defines a custom role, so the deploying identity needs permission to create role definitions (Owner or User Access Administrator).

The template passes the account name to the job as `VELLUM_BACKUP_STORAGE_ACCOUNT`. Without that setting the job writes only the row backup in the main account, and reports `"offsite": false`.

### What the job can do in the backup account

The job can read blobs and add new ones. Its role has neither the delete nor the write permission, so it cannot delete or [overwrite](https://learn.microsoft.com/en-us/rest/api/storageservices/put-blob#permissions) a backup. The web app has no access. Versioning and 30-day undelete protect against mistakes by an administrator, who can still delete data.

Nothing expires old row backups. Review their size once a year.

## Check the nightly run

The job logs one `maintenance.backup` line. For each space it gives `filesCopied`, `bytesCopied`, `filesSkipped` and `bytesSkipped` for source files, and separate counts for work results.

The job fails with `maintenance.failed` if a file is a problem. It lists up to 20 affected files and the full `fileCount`:

- `missing`: the file is gone from the main account. Check whether the backup still has it.
- `hash mismatch`: the file no longer matches its recorded hash. It was not copied.
- `backup copy differs`: the backup holds different content. It was not replaced.

Other files and the latest rows are still copied. That space is left out of the `maintenance.backup` counts for the night.

## Restore a space

You need a checkout with `npm ci` and `npm run build` done on Node 24, and the Azure CLI.

1. **Prepare empty storage.** Deploy the template to a new resource group with `maintenanceEnabled = false` and `VELLUM_ALLOWED_PRINCIPALS` empty. With an allowed owner set, the app creates an empty library on startup, and the restore then refuses to run. Use the same tenant and space identifiers as before.
2. **Grant yourself access** and allow a few minutes for it to take effect. You need Storage Blob Data Reader on the backup account, and Storage Blob Data Contributor and Storage Table Data Contributor on the new account.
3. **Run the restore.**

   ```sh
   az login
   export VELLUM_BACKUP_STORAGE_ACCOUNT=<backup account>
   export VELLUM_STORAGE_ACCOUNT=<new, empty account>
   node infra/restore.mjs --tenant personal --space library
   ```

   This uses the newest backup. To use an older one, add `--backup personal/library/backups/<name>.ndjson`.
4. **Check the result.** `restore.completed` gives the number of rows and files restored. Every file has been read back from the new account and matched to its hash.
5. **Go live.** Set the allowed owner, redeploy, sign in and open a few sources. Then enable maintenance and point DNS at the new app.
6. Remove the access you granted in step 2.

Repeat for each space. The restore never changes the backup account.

If it fails, nothing is visible in the app, because the space record is written after everything else. Fix the cause, then start again with empty storage. If the newest backup lists a file as missing, try an older backup from before that source was added.

Practise a restore before the first large import, and once a year after that.

## Monthly cost

Estimate for the second account, in USD: East US 2 to Central US, Cool tier, locally redundant. Prices are from the [Azure retail price list](https://prices.azure.com/api/retail/prices) on 2026-12-30.

Assumptions: 10 GB of source files, 1 GB of new files a month in 1,000 files, 1,000 work results a month, 10,000 existing files, and a 10 MB row backup each night kept for a year (3.65 GB).

| Item | Quantity | Price | Per month |
| --- | --- | --- | --- |
| Storage | 13.65 GB | $0.01 per GB | $0.14 |
| Transfer between regions | 1.3 GB | $0.02 per GB | $0.03 |
| Adding blobs | about 2,030 | $0.10 per 10,000 | $0.02 |
| Listing the backup nightly | about 150 | at most $0.10 per 10,000 | under $0.01 |
| **Total** | | | **about $0.18** |

At ten times this size the total is about $1.85 a month. The first copy of 10 GB adds $0.20 for transfer and $0.10 for 10,000 files, once. Restoring 10 GB costs about $0.30 in retrieval and transfer.

The second account is in the same resource group, so the existing $20 monthly budget alerts include it. This estimate uses about 1% of that budget. Update it if your library is much larger.
