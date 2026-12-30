import { azureStorage, runTenantMaintenance } from '@vellum/azure-store';

try {
  const { spaces, failures } = await runTenantMaintenance(azureStorage());
  if (failures.length) {
    console.error(JSON.stringify({ event: 'maintenance.failed', spacesAttempted: spaces.length, failures }));
    process.exitCode = 1;
  }
} catch {
  console.error(JSON.stringify({ event: 'maintenance.failed', failures: [{ step: 'initialization' }] }));
  process.exitCode = 1;
}
