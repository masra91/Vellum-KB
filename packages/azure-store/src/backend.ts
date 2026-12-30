import { ManagedIdentityCredential } from '@azure/identity';
import { TableClient } from '@azure/data-tables';
import { ContainerClient } from '@azure/storage-blob';
import { AzureSpaceStore } from './azureSpaceStore.js';
import { createAzureAuthResolver } from './auth/authResolver.js';
import { check, segment } from './storage.js';

export function azureStorage(env = process.env) {
  const account = env.VELLUM_STORAGE_ACCOUNT ?? '';
  check(/^[a-z0-9]{3,24}$/.test(account), 'Invalid storage account name');
  const credential = new ManagedIdentityCredential();
  const endpoint = 'https://' + account + '.table.core.windows.net';
  const table = new TableClient(endpoint, 'vellumspace', credential);
  const tokens = new TableClient(endpoint, 'vellumtokens', credential);
  const links =
    env.VELLUM_EXPLICIT_LINKS === '1' ? new TableClient(endpoint, 'vellumidentities', credential) : undefined;
  const container = new ContainerClient('https://' + account + '.blob.core.windows.net/vellum', credential);
  const store = new AzureSpaceStore({ table, tokens, container });
  return {
    store,
    tokens,
    links,
    tenantId: segment(env.VELLUM_TENANT_ID ?? 'personal'),
    spaceId: segment(env.VELLUM_SPACE_ID ?? 'library'),
  };
}

export async function createAzureBackend(env = process.env) {
  const { store, tokens, links, tenantId, spaceId } = azureStorage(env);
  const origin = env.VELLUM_ORIGIN ?? '';
  const allowedPrincipals = env.VELLUM_ALLOWED_PRINCIPALS ?? '';
  const authResolver = createAzureAuthResolver({
    tenantId,
    spaceId,
    origin,
    tokens,
    links,
    allowedPrincipals,
    audit: store,
    spaces: store,
    signingKey: env.VELLUM_SIGNING_KEY ?? '',
    providers: {
      microsoft: {
        clientId: env.VELLUM_MICROSOFT_CLIENT_ID ?? '',
        clientSecret: env.VELLUM_MICROSOFT_CLIENT_SECRET ?? '',
      },
      google: {
        clientId: env.VELLUM_GOOGLE_CLIENT_ID ?? '',
        clientSecret: env.VELLUM_GOOGLE_CLIENT_SECRET ?? '',
      },
      apple: {
        clientId: env.VELLUM_APPLE_CLIENT_ID ?? '',
        teamId: env.VELLUM_APPLE_TEAM_ID ?? '',
        keyId: env.VELLUM_APPLE_KEY_ID ?? '',
        privateKey: env.VELLUM_APPLE_PRIVATE_KEY ?? '',
      },
    },
  });
  check(authResolver.getEnabledProviders().includes('microsoft'), 'Microsoft configuration required');
  // Initial creation only. Changing an allowlist must never rewrite existing ACLs.
  const owners = allowedPrincipals.split(/[,\s]+/).filter(Boolean);
  const ownerId = owners[0];
  if (owners.length === 1 && ownerId && /^(microsoft|google|apple)-[0-9a-f]{64}$/.test(ownerId)) {
    const now = new Date().toISOString();
    await store.createSpaceIfMissing({
      tenantId,
      spaceId,
      name: 'Library',
      ownerId,
      visibility: 'private',
      defaultSensitivity: 'internal',
      members: [
        { principalId: ownerId, role: 'owner', addedAt: now, addedBy: ownerId, maxSensitivity: 'embargoed' },
      ],
      headSequence: 0,
      indexSequence: 0,
      createdAt: now,
      updatedAt: now,
    });
  }
  return { store, authResolver, origin };
}
