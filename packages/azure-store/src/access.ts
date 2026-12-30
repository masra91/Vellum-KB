import { hasScope, spaceMemberAllowsScope } from '@vellum/core';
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
  check(spaceMemberAllowsScope(m.role, scope), 'Access denied');
}
