import {
  azureStorage,
  backupSpaceTablesToBlob,
  gcExpiredOAuthCodes,
  gcOrphanBlobs,
  rebuildSpaceIndex,
} from '@vellum/azure-store';
try {
  const { store, tokens, tenantId, spaceId } = azureStorage();
  await gcExpiredOAuthCodes(tokens);
  await backupSpaceTablesToBlob(store, tenantId, spaceId);
  await rebuildSpaceIndex(store, tenantId, spaceId);
  await gcOrphanBlobs(store, tenantId, spaceId, 24 * 3600 * 1000);
} catch {
  console.error('Vellum maintenance failed. Check the configured space, managed identity and storage.');
  process.exitCode = 1;
}
