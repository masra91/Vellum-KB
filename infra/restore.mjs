// Restore one space from the backup account into empty storage. See infra/RESTORE.md.
import { parseArgs } from 'node:util';
import { BackupFileError, restoreSpaceFromBackup, restoreStorage } from '@vellum/azure-store';

const usage = `Usage: node infra/restore.mjs --tenant <id> --space <id> [--backup <path>]

  VELLUM_BACKUP_STORAGE_ACCOUNT  account to read from
  VELLUM_STORAGE_ACCOUNT         account to restore into, with no data for this space
  --backup                       a specific row backup; the newest is used by default

Sign in first with: az login`;

try {
  const { values } = parseArgs({
    options: {
      tenant: { type: 'string' },
      space: { type: 'string' },
      backup: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) console.log(usage);
  else {
    if (!values.tenant || !values.space) throw new Error('--tenant and --space are required\n\n' + usage);
    const { store, backupContainer } = restoreStorage();
    const result = await restoreSpaceFromBackup(store, backupContainer, values.tenant, values.space, values.backup);
    console.log(JSON.stringify({ event: 'restore.completed', spaceId: values.space, ...result }));
  }
} catch (e) {
  if (e instanceof BackupFileError)
    console.error(JSON.stringify({ event: 'restore.failed', message: e.message.split(':')[0], files: e.files }));
  // Storage errors can contain request details. Print only their code.
  else if (e?.statusCode || e?.request)
    console.error(JSON.stringify({ event: 'restore.failed', statusCode: e.statusCode, code: e.code }));
  else console.error(e.message);
  process.exitCode = 1;
}
