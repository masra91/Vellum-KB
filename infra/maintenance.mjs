import { azureStorage, backupStorage, runTenantMaintenance } from '@vellum/azure-store';

try {
  const { spaces, failures, backups } = await runTenantMaintenance({
    ...azureStorage(),
    // Without VELLUM_BACKUP_STORAGE_ACCOUNT, only the row backup in the primary account is written.
    backupContainer: backupStorage(),
  });
  // Counts and byte sizes of the source files copied and skipped, per space.
  console.log(JSON.stringify({ event: 'maintenance.backup', backups }));
  if (failures.length) {
    console.error(JSON.stringify({ event: 'maintenance.failed', spacesAttempted: spaces.length, failures }));
    process.exitCode = 1;
  }
} catch {
  console.error(JSON.stringify({ event: 'maintenance.failed', failures: [{ step: 'initialization' }] }));
  process.exitCode = 1;
}
