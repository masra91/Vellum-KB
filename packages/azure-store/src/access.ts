import { hasScope } from '@vellum/core';
import type { ConnectionScope, PrincipalContext, SpaceRecord } from '@vellum/core/contracts';
import { check } from './storage.js';

export function members(p: PrincipalContext, space: SpaceRecord) {
  if (
    space.tenantId !== p.tenantId ||
    !(p.allowedSpaces.includes(space.spaceId) || p.allowedSpaces.includes('*'))
  )
    return;
  const member = space.members.find((m) => m.principalId === p.principalId);
  if (member && (!p.allowedSpaces.includes('*') || member.role === 'owner')) return member;
}

export function authorize(head: SpaceRecord, p: PrincipalContext, scope: ConnectionScope) {
  const m = members(p, head);
  check(
    m &&
      (hasScope(p, scope) ||
        (scope === 'queue_read' && p.scopes.includes('queue_work'))),
    'Access denied',
  );
  const grants = {
    reader: ['read', 'read_sources', 'queue_read'],
    editor: ['read', 'read_sources', 'queue_read', 'suggest', 'add_source'],
    worker: ['read', 'read_sources', 'queue_read', 'queue_work'],
    owner: null,
  };
  check(
    Object.hasOwn(grants, m.role) && (m.role === 'owner' || grants[m.role]?.includes(scope)),
    'Access denied',
  );
}
