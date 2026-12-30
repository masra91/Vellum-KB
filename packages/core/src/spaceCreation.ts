import type { CreateSpaceInput, PrincipalContext, SpaceRecord } from './contracts.js';
import { canPrincipalReadSensitivity, isSensitivityLabel } from './sensitivity.js';

export const SPACE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function suggestSpaceSlug(name: string): string {
  return name.normalize('NFKD').replace(/\p{Mark}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 63).replace(/-+$/, '');
}

export function canCreateSpace(principal: PrincipalContext): boolean {
  return principal.scopes.includes('admin') && principal.allowedSpaces.includes('*');
}

export class SpaceCreationError extends Error {
  constructor(readonly status: 400 | 403 | 409, message: string) {
    super(message);
  }
}

export function newSpaceRecord(principal: PrincipalContext, input: CreateSpaceInput, now: string): SpaceRecord {
  if (!canCreateSpace(principal)) throw new SpaceCreationError(403, 'Space creation requires tenant-wide admin access');
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 120) throw new SpaceCreationError(400, 'Space name must be 1–120 characters');
  const spaceId = input.spaceId === undefined ? suggestSpaceSlug(name) : input.spaceId;
  if (typeof spaceId !== 'string' || !SPACE_SLUG_PATTERN.test(spaceId)) {
    throw new SpaceCreationError(400, 'Enter a slug of 1–63 lowercase letters, digits or hyphens, starting with a letter or digit');
  }
  const description = input.description;
  if (description !== undefined && (typeof description !== 'string' || description.trim().length > 500)) {
    throw new SpaceCreationError(400, 'Description must be a string of up to 500 characters');
  }
  const visibility = input.visibility === undefined ? 'private' : input.visibility;
  if (visibility !== 'private' && visibility !== 'shared') throw new SpaceCreationError(400, 'Invalid visibility');
  const defaultSensitivity = input.defaultSensitivity === undefined ? 'internal' : input.defaultSensitivity;
  if (!isSensitivityLabel(defaultSensitivity)) throw new SpaceCreationError(400, 'Invalid default sensitivity');
  if (!canPrincipalReadSensitivity(principal, defaultSensitivity)) {
    throw new SpaceCreationError(403, 'Default sensitivity exceeds your sensitivity ceiling');
  }

  const { tenantId, principalId, maxSensitivity } = principal;
  return {
    tenantId, spaceId, name, description: description?.trim(), ownerId: principalId,
    visibility, defaultSensitivity,
    members: [{ principalId, role: 'owner', maxSensitivity, addedAt: now, addedBy: principalId }],
    headSequence: 0, indexSequence: 0, createdAt: now, updatedAt: now,
  };
}

export const SPACE_CREATED_REASON = 'Create a new space';
