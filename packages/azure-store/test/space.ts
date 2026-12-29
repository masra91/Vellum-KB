import type { SpaceRecord } from '@vellum/core/contracts';

export function privateSpace(
  { tenantId, principalId: ownerId }: { tenantId: string; principalId: string },
  spaceId: string, name: string, now = new Date().toISOString(),
): SpaceRecord {
  return {
    tenantId, spaceId, name, ownerId, visibility: 'private', defaultSensitivity: 'internal',
    members: [{ principalId: ownerId, role: 'owner', maxSensitivity: 'embargoed', addedAt: now, addedBy: ownerId }],
    headSequence: 0, indexSequence: 0, createdAt: now, updatedAt: now,
  };
}
