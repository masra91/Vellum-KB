import type {
  ClaimRecord, EntityPage, EntityRecord, LinkRecord, PageSource, ReviewRecord, SourceRecord,
} from './contracts.js';
import { sourceWebFields } from './recall.js';

const encoder = new TextEncoder();
export const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

function jsonCodePointBytes(code: number): number {
  if (code < 0x80) {
    if (code === 0x22 || code === 0x5c || (code >= 0x08 && code <= 0x0d && code !== 0x0b)) return 2;
    return code < 0x20 ? 6 : 1;
  }
  if (code < 0x800) return 2;
  if (code < 0x10000) return code >= 0xd800 && code <= 0xdfff ? 6 : 3;
  return 4;
}

// Count escaped characters as they appear in the JSON string, without splitting a code point.
export function clipLabel(value: string, bytes: number) {
  if (value.length * 6 + 2 <= bytes) return value;
  const ellipsizedLimit = bytes - 5; // jsonBytes('…') === 5 (2 quotes + 3-byte UTF-8 ellipsis)
  let used = 0;
  let end = 0;
  let clipping = false;
  for (let i = 0; i < value.length;) {
    const code = value.codePointAt(i)!;
    const width = code >= 0x10000 ? 2 : 1;
    used += jsonCodePointBytes(code);
    if (!clipping) {
      if (used <= ellipsizedLimit) end = i + width;
      else clipping = true;
    }
    if (used + 2 > bytes) return value.slice(0, end) + '…';
    i += width;
  }
  return used + 2 > bytes ? value.slice(0, end) + '…' : value;
}

function attribution(source: SourceRecord, ownerId: string, version?: number): PageSource {
  const { id: sourceId, title, url, capturedAt, createdAt } = source;
  const text = source.textVersions?.find(t => t.version === (version ?? source.extractionVersion));
  const method = text?.method ?? source.extractionMethod;
  const date = source.effectiveAt ?? capturedAt ?? createdAt;
  const base = { sourceId, title, date, ...sourceWebFields(source) };
  if (source.answerToReviewId) return { ...base, attribution: 'owner' };
  if (method === 'agent_ocr' || source.mimeType?.startsWith('image/'))
    return { ...base, attribution: 'model_extraction', extractionMethod: method ?? 'agent_ocr',
      date: text?.extractedAt ?? date };
  if (url || capturedAt) return { ...base, attribution: 'web' };
  if (source.kind === 'document' || source.originalBlobRef || source.originalFilename) return { ...base, attribution: 'document' };
  if (source.authoredByAgent || source.kind === 'agent-note')
    return { ...base, attribution: 'model_extraction', extractionMethod: method ?? 'inline_text' };
  if (source.kind === 'note' && source.addedBy === ownerId &&
      /^(manual|direct|viewer|owner)(:|$)/i.test(source.origin)) return { ...base, attribution: 'owner' };
  return { ...base, attribution: 'document' };
}

interface PageRows {
  ownerId: string;
  claims: ClaimRecord[];
  links: LinkRecord[];
  directives: EntityPage['directives'];
  reviews: ReviewRecord[];
  entity(id: string): EntityRecord | undefined;
  source(id: string): SourceRecord | undefined;
}

/** Inputs are scoped to one entity. Neither source bodies nor review answers are needed. */
export function composeEntityPage(
  entity: EntityRecord, rows: PageRows, maxBytes = 32768, resolvedFromEntityId?: string,
): EntityPage {
  const { id, name, kind, summary, aliases, tags } = entity;
  const attributionCache = new Map<string, PageSource | null>();
  const source = (sourceId: string, version?: number): PageSource[] => {
    const key = version === undefined ? sourceId : `${sourceId}\0${version}`;
    let cached = attributionCache.get(key);
    if (cached === undefined) {
      const row = rows.source(sourceId);
      cached = row?.status === 'accepted' ? attribution(row, rows.ownerId, version) : null;
      attributionCache.set(key, cached);
    }
    return cached ? [{ ...cached }] : [];
  };
  const facts = rows.claims.flatMap(({ id, statement, status, reviewState, quotes }) => {
    const citations = quotes.flatMap(({ sourceId, quote, textVersion }) =>
      source(sourceId, textVersion).map(s => ({ ...s, quote, textVersion })));
    if (!citations.length) return [];
    let date = citations[0]!.date;
    let dateMs = Date.parse(date);
    for (let i = 1; i < citations.length; i++) {
      const candidate = citations[i]!.date;
      const candidateMs = Date.parse(candidate);
      if (candidateMs > dateMs) {
        date = candidate;
        dateMs = candidateMs;
      }
    }
    return [{
      fact: { id, statement, status, reviewState, date, quotes: citations },
      dateMs,
      reviewed: Number(reviewState === 'reviewed'),
      owner: Number(citations.some(s => s.attribution === 'owner')),
      sources: new Set(citations.map(s => s.sourceId)).size,
    }];
  }).sort((a, b) => b.reviewed - a.reviewed || b.owner - a.owner || b.sources - a.sources ||
    b.dateMs - a.dateMs || a.fact.id.localeCompare(b.fact.id));

  const connections = rows.links.flatMap(link => {
    const from = rows.entity(link.fromEntityId), to = rows.entity(link.toEntityId);
    if (!from || !to || from.id === to.id || (from.id !== id && to.id !== id)) return [];
    const outgoing = from.id === id;
    const other = outgoing ? to : from;
    const sources = link.sourceIds.flatMap(s => source(s));
    if (!sources.length) return [];
    return [{
      id: link.id, relation: link.relation, reason: link.reason, sources,
      direction: outgoing ? 'outgoing' as const : 'incoming' as const, entityId: other.id, name: other.name,
    }];
  }).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const directives = rows.directives.map(({ id, kind, summary, targetId, resolvedAt }) =>
    ({ id, kind, summary, targetId, resolvedAt }));
  const openQuestions = rows.reviews.map(({ id, kind, question, detail, createdAt }) =>
    ({ id, kind, question, detail, createdAt })).sort((a, b) =>
    Number(b.kind === 'contradiction') - Number(a.kind === 'contradiction') ||
    b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));

  const omitted = { facts: facts.length, connections: connections.length,
    directives: directives.length, openQuestions: openQuestions.length };
  const page: EntityPage = {
    status: 'found', entity: { id, name, kind, aliases, tags, summary }, resolvedFromEntityId,
    facts: [], connections: [], directives: [], openQuestions: [], omitted, truncated: false,
  };

  // Leave room for evidence even when a summary or alias list alone exceeds the budget.
  if (jsonBytes(page) > maxBytes / 2) {
    page.truncated = true;
    page.entity = { id, name: clipLabel(name, 160), kind: clipLabel(kind, 60), summary: clipLabel(summary, 360),
      aliases: aliases.slice(0, 2).map(a => clipLabel(a, 64)), tags: tags.slice(0, 2).map(t => clipLabel(t, 32)) };
    if (jsonBytes(page) > maxBytes) throw Error('Invalid entity identifier length');
  }

  // Charge for separators and the largest possible omission counts. Shorten context under pressure,
  // reserving room for the leading question and fact. Quotes and identifiers always stay whole.
  let left = maxBytes - jsonBytes(page);
  function add<T>(section: keyof typeof omitted, list: T[], item: T, reserve = 0) {
    const cost = jsonBytes(item) + Number(list.length > 0);
    if (cost > left - reserve) return false;
    list.push(item);
    left -= cost;
    omitted[section]--;
    return true;
  }
  const factRoom = facts.length ? Math.min(jsonBytes(facts[0]!.fact), Math.floor(left / 3)) : 0;
  const questionRoom = openQuestions.length ? Math.min(jsonBytes(openQuestions[0]), Math.floor(left / 3)) : 0;
  for (const directive of directives) {
    const reserve = factRoom + questionRoom;
    if (!add('directives', page.directives, directive, reserve)) {
      page.truncated = true;
      add('directives', page.directives, { ...directive, summary: clipLabel(directive.summary, 160) }, reserve);
    }
  }
  for (const question of openQuestions) {
    if (!add('openQuestions', page.openQuestions, question, factRoom)) {
      page.truncated = true;
      add('openQuestions', page.openQuestions, { ...question, question: clipLabel(question.question, 160), detail: '' }, factRoom);
    }
  }
  for (const { fact } of facts) add('facts', page.facts, fact);
  for (const link of connections) add('connections', page.connections, link);
  page.truncated ||= Object.values(omitted).some(Boolean);
  return page;
}
