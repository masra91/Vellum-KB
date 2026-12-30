import { z } from 'zod';
import { AuditActionSchema, nonBlank } from './validation.js';
import { queryAudit } from './responses.js';
import { READ, defineTool, sinceTimestamp, untilTimestamp } from './toolShared.js';

export const auditTools = [
  // Audit
  defineTool('audit_query', ['audit_read'], READ, {
    title: 'Query Append-Only Audit Trail',
    description: 'Query immutable audit entries for a space by action, principal, connection, subject, time, or text.',
    fields: {
      action: AuditActionSchema.optional().describe('Filter the audit log by the recorded action.'),
      principalId: nonBlank('Filter entries to the actor with this principal ID.').optional(),
      connectionId: nonBlank('Filter entries to this connection ID.').optional(),
      subjectId: nonBlank('Filter entries to those about this record ID.').optional(),
      since: sinceTimestamp().optional(),
      until: untilTimestamp().optional(),
      text: nonBlank('Filter audit entries by this text.').optional(),
      limit: z.number().int().min(1).max(500).optional().describe('Set the maximum number of audit entries on this page, from 1 to 500.'),
      cursor: nonBlank('Copy the returned nextCursor unchanged and keep the same audit filters.').optional(),
    },
    run: (args, { store, principal }) => queryAudit(store, principal, args),
  }),
];
