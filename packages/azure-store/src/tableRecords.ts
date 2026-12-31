import type { EntityMergeHistory } from '@vellum/core';
import type { PendingEntityMerge } from './entityMergeSettlement.js';
import type { PendingReading } from './queueShared.js';
import type { TableClient } from '@azure/data-tables';
import { currentAuditOutcome, pageAnchors, sanitizeWorkItem, withoutLegacyLabels } from '@vellum/core';
import type {
  AuditEntry, ClaimRecord, DirectiveRecord, EntityRecord, GraphGeneration, LinkRecord, ReviewRecord,
  SourceRecord, SpaceRecord, WorkItem,
} from '@vellum/core/contracts';
import { status } from './storageShared.js';

// Page text can easily exceed a Table string property's 64 KiB limit. Keep
// large anchors as offsets into the integrity-checked text, including in receipts.
export type StoredSource = SourceRecord & {
  pageRanges?: [page: number, start: number, end: number, section?: string][];
};
const sourceBudget = 28000;
export function compactPages(source: SourceRecord, text: string): StoredSource {
  const anchors = pageAnchors(source.pages, text);
  if (!anchors) return compactHistory(source);
  const characters = anchors.reduce((sum, { startOffset, endOffset }) => sum + endOffset - startOffset, 0);
  if (characters < 24000 && JSON.stringify(source.pages).length < 24000) {
    const compact = compactHistory(source);
    if (JSON.stringify(compact).length <= sourceBudget) return compact;
  }
  const pageRanges: NonNullable<StoredSource['pageRanges']> = anchors.map(({ page, startOffset, endOffset, section }) =>
    section === undefined ? [page, startOffset, endOffset] : [page, startOffset, endOffset, section]);
  return compactHistory({ ...source, pages: undefined, pageRanges });
}
// The history shares the row (and an upload's receipt) with the current text's
// anchors. When space runs out, drop older versions' anchors first. They are only a
// convenience: the original or the job's saved result can supply them again.
function compactHistory(source: StoredSource): StoredSource {
  const textVersions = source.textVersions?.slice();
  if (!textVersions) return source;
  let size = JSON.stringify(source).length;
  for (const [i, { pages, ...version }] of textVersions.entries()) {
    if (size <= sourceBudget) break;
    if (!pages) continue;
    size -= JSON.stringify(pages).length;
    textVersions[i] = version;
  }
  return { ...source, textVersions };
}

export type Records = {
  generation: GraphGeneration;
  source: StoredSource;
  entity: EntityRecord;
  claim: ClaimRecord;
  link: LinkRecord;
  review: ReviewRecord;
  entityMerge: EntityMergeHistory & { snapshotHash: string };
  directive: DirectiveRecord;
  work: WorkItem;
  audit: AuditEntry;
  receipt: { hash: string; result: unknown };
  head: SpaceRecord & {
    graphPublishedAt?: number;
    auditSequence?: number;
    indexHash?: string;
    pendingCorrection?: { directiveId: string; sequence: number };
    pendingEntityMerge?: PendingEntityMerge;
    pendingReadings?: PendingReading[];
    pendingUndo?: import('@vellum/core').UndoProjection & { sequence: number; generationId?: string };
  };
};
export type Kind = keyof Records;
export type RecordKind = Exclude<Kind, 'generation' | 'head' | 'entityMerge' | 'receipt' | 'audit'>;

export type Stored = {
  data: string;
  sequence: number;
  etag: string;
  rowKey: string;
  textHash?: string;
  textStage?: string;
  undoData?: string;
  undoHash?: string;
  inactive?: boolean;
  highestTextVersion?: number;
  pendingFiles?: string;
  descriptionFiles?: string;
};

export type Actor = { principalId: string; connectionId: string };
export const system = { principalId: 'system', connectionId: 'maintenance' };

export function decode<K extends Kind>(row: Stored): Records[K] {
  // Rows written before sensitivity labels and confidence scores were removed keep the retired fields (and a column) until rewritten.
  const value = withoutLegacyLabels(JSON.parse(row.data));
  if (row.rowKey.startsWith('receipt!') && value.result?.source)
    value.result.source = withoutLegacyLabels(value.result.source);
  // Older audit JSON used a separate counter (or a wall clock for denials).
  // The table column has always held the partition's actual head sequence.
  if (row.rowKey.startsWith('audit!')) {
    value.sequence = row.sequence;
    value.outcome = currentAuditOutcome(value.outcome);
  }
  if (row.rowKey.startsWith('work!')) return sanitizeWorkItem(value) as Records[K];
  return value;
}

export const key = (k: Kind, i: string) => k + '!' + i;

// Any 404 counts as absent here. Session revocation requires ResourceNotFound specifically.
export async function findRow<T extends object = Stored>(table: TableClient, pk: string, rk: string) {
  try {
    return await table.getEntity<T>(pk, rk);
  } catch (e) {
    if (status(e) !== 404) throw e;
  }
}

export function publicSpace(h: Records['head']): SpaceRecord {
  const { graphPublishedAt, auditSequence, indexHash, pendingCorrection, pendingUndo, pendingEntityMerge, pendingReadings, ...space } = h;
  return space;
}
