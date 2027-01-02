import type {
  ClaimRecord, DirectiveRecord, EntityPageOptions, EntityPageResult, EntityRecord, LinkRecord, PrincipalContext,
  ReviewRecord, SourceRecord,
} from './contracts.js';
import { clipLabel, composeEntityPage, jsonBytes } from './entityPage.js';
import { questionList } from './questions.js';
import { activeEntity, entityCandidates } from './recall.js';
import { acceptedDirectives, hasScope, isSuperseded, targetsEntity, visibleLink, type DirectiveTargets } from './storeRecords.js';

export const PAGE_MIN_BYTES = 2048;
export const PAGE_MAX_BYTES = 131072;

interface Rows extends DirectiveTargets {
  ownerId: string;
  entities: Iterable<EntityRecord>;
  claims: Iterable<ClaimRecord>;
  links: Iterable<LinkRecord>;
  directives: Iterable<DirectiveRecord>;
  reviews: Iterable<ReviewRecord>;
  source(id: string): SourceRecord | undefined;
}

/** Both adapters supply a single authorized snapshot, including retired rows for anchor resolution. */
export function readEntityPage(
  principal: PrincipalContext, { entityId, query, maxBytes = 32768 }: EntityPageOptions, rows: Rows,
): EntityPageResult {
  if ((entityId === undefined) === (query === undefined) || !(entityId ?? query)?.trim())
    throw Error('Invalid lookup: supply exactly one of entityId or query');
  if (!Number.isInteger(maxBytes) || maxBytes < PAGE_MIN_BYTES || maxBytes > PAGE_MAX_BYTES)
    throw Error('Invalid maxBytes: expected an integer from 2048 to 131072');
  const activeCache = new Map<string, EntityRecord | undefined>();
  const active = (id: string) => {
    if (activeCache.has(id)) return activeCache.get(id);
    const resolved = activeEntity(rows.entity, id);
    activeCache.set(id, resolved);
    return resolved;
  };
  let entity = entityId ? active(entityId) : undefined;
  if (query) {
    const matches = entityCandidates(rows.entities, query, { matchIds: false });
    const best = matches.filter(m => m.score === matches[0]?.score);
    if (best.length > 1) {
      const result: EntityPageResult = {
        status: 'ambiguous', candidates: [], omitted: { candidates: best.length }, truncated: false,
      };
      let left = maxBytes - jsonBytes(result);
      for (const { entity: { id, name, kind } } of best) {
        const candidate = { id, name: clipLabel(name, 240), kind: clipLabel(kind, 80) };
        if (candidate.name !== name || candidate.kind !== kind) result.truncated = true;
        const cost = jsonBytes(candidate) + Number(result.candidates.length > 0);
        if (cost > left) continue;
        result.candidates.push(candidate);
        result.omitted.candidates--;
        left -= cost;
      }
      result.truncated ||= result.omitted.candidates > 0;
      return result;
    }
    entity = best[0]?.entity;
  }
  if (!entity) return { status: 'not_found' };
  const survivor = entity;
  const touches = (id: string) => active(id)?.id === survivor.id;
  const claims = [...rows.claims].filter(c => touches(c.subjectEntityId));
  const links = [...rows.links].filter(l => visibleLink(l) && (touches(l.fromEntityId) || touches(l.toEntityId)));
  const subjects = new Set([...claims, ...links].map(row => row.id));
  const targetMatches = (id: string) => subjects.has(id) || touches(id);
  const directives = acceptedDirectives(rows.directives, rows).filter(d =>
    d.targetEntity ? targetsEntity(d, survivor, rows) : targetMatches(d.targetId) || d.targetIds?.some(targetMatches));
  for (const d of directives) subjects.add(d.id);
  const owner = rows.ownerId === principal.principalId && hasScope(principal, 'review_decide');
  const reviews = questionList(rows.reviews, principal, new Date().toISOString(),
    hasScope(principal, 'review_answer') && !owner, 'open')
    .filter(review => review.subjectIds.some(targetMatches));
  return composeEntityPage(entity, {
    ...rows, entity: active, claims: claims.filter(c => !isSuperseded(c)), links, directives, reviews,
  }, maxBytes, entityId !== entity.id ? entityId : undefined);
}
