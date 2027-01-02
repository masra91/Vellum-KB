import { useEffect, useState } from 'react';
import type { EntityPage as Page, EntityPageResult, PageSource } from '@vellum/core';
import { safeWebUrl } from '../../../core/src/webSource.js';
import { vellumClient } from '../api/client';
import { EmptyState, ErrorBanner } from '../components/Feedback';
import { entityHref } from '../lib/entityHref';
import { getKindStyle } from '../lib/format';
import { EXTRACTION_METHOD_LABELS } from '../lib/sourceFiles';
import '../styles/entityPage.css';

const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
function DateLine({ date }: { date: string }) {
  return <time dateTime={date}>{Number.isFinite(Date.parse(date)) ? day.format(new Date(date)) : date}</time>;
}

const labels = { owner: 'Owner', web: 'Web page', document: 'Document', model_extraction: 'Model description' };
function Attribution({ source }: { source: PageSource }) {
  const { attribution, title, extractionMethod, capturedAt, date } = source;
  const url = safeWebUrl(source.url);
  return (
    <div className="entity-page__source">
      <strong>{labels[attribution]}</strong>{extractionMethod && ` · ${EXTRACTION_METHOD_LABELS[extractionMethod]}`}
      {attribution === 'model_extraction' && capturedAt
        ? <> · Captured <DateLine date={capturedAt} /> · Extracted <DateLine date={date} /></>
        : <>{capturedAt ? ' as of ' : ' · '}<DateLine date={capturedAt ?? date} /></>}
      <br />{url ? <a href={url} rel="noreferrer">{title} · {url}</a> : title}
    </div>
  );
}

function SectionTitle({ title, count }: { title: string; count: number }) {
  return <h2>{title} <span>{count}</span></h2>;
}

export function EntityPage({ page, spaceId }: { page: Page; spaceId?: string }) {
  const { entity, facts, connections, directives, openQuestions, omitted } = page;
  const omittedCount = Object.values(omitted).reduce((sum, n) => sum + n, 0);
  return (
    <article className="entity-page">
      <nav className="split-row wrap" aria-label="Entity navigation">
        <a href="#claims?tab=entities">← Entities</a>
        <a href={'#graph?entity=' + encodeURIComponent(entity.id)}>View in graph →</a>
      </nav>
      <header>
        <div className="chip-group">
          <span className="pill pill--viridian">{entity.kind}</span>
          {!!entity.tags.length && <span className="entity-page__tag">{entity.tags.join(' · ')}</span>}
        </div>
        <h1>{entity.name}</h1>
        {!!entity.aliases.length && <p className="entity-page__aliases">Also known as {entity.aliases.join(' · ')}</p>}
        {entity.summary && <p className="entity-page__summary">{entity.summary}</p>}
      </header>
      {page.truncated && <p className="entity-page__notice" role="status">
        This page was shortened to fit the size limit.
        {omittedCount > 0 && ` ${omittedCount} ${omittedCount === 1 ? 'record was' : 'records were'} left out.`}
      </p>}
      <div className="entity-page__columns">
        <div>
          {!!directives.length && <section className="entity-page__decisions">
            <SectionTitle title="Corrections and guidance" count={directives.length} />
            {directives.map(d => <div key={d.id}>
              <p className="entity-page__meta">Accepted {d.kind}{d.resolvedAt && <> · <DateLine date={d.resolvedAt} /></>}</p>
              <p>{d.summary}</p>
            </div>)}
          </section>}
          <section>
            <SectionTitle title="Facts" count={facts.length} />
            {!facts.length && <p className="muted-note">{omitted.facts ? 'Facts did not fit on this page.' : 'No facts recorded yet.'}</p>}
            {facts.map(fact => <div className="entity-page__fact" key={fact.id}>
              <p className="entity-page__meta">
                <DateLine date={fact.date} /> · {fact.status} · <span className={fact.reviewState}>{fact.reviewState}</span>
              </p>
              <h3>{fact.statement}</h3>
              {fact.quotes.map((citation, i) => <figure key={i}>
                <blockquote>“{citation.quote}”</blockquote>
                <figcaption><Attribution source={citation} /></figcaption>
              </figure>)}
            </div>)}
          </section>
        </div>
        <aside>
          <section>
            <SectionTitle title="Open questions" count={openQuestions.length} />
            {!openQuestions.length && <p className="muted-note">{omitted.openQuestions ? 'Questions did not fit on this page.' : 'No active conflicts or questions.'}</p>}
            {openQuestions.map(q => <div key={q.id} className="entity-page__question">
              <p className="entity-page__meta">{q.kind === 'contradiction' ? 'Conflict' : q.kind.replaceAll('_', ' ')} · <DateLine date={q.createdAt} /></p>
              <h3>{q.question}</h3>
              {q.detail && <p>{q.detail}</p>}
            </div>)}
            {!!openQuestions.length && <a href="#reviews">Review questions →</a>}
          </section>
          <section>
            <SectionTitle title="Connections" count={connections.length} />
            {!connections.length && <p className="muted-note">{omitted.connections ? 'Connections did not fit on this page.' : 'No connections recorded yet.'}</p>}
            {connections.map(link => <div className="entity-page__link" key={link.id}>
              <h3><a href={entityHref(link.entityId, spaceId)}>{link.name}</a></h3>
              <p className="entity-page__relation">
                {link.direction === 'incoming' ? link.name : entity.name} {link.relation.replaceAll('_', ' ')}{' '}
                {link.direction === 'incoming' ? entity.name : link.name}
              </p>
              <p>{link.reason}</p>
              {link.sources.map((s, i) => <Attribution source={s} key={i} />)}
            </div>)}
          </section>
        </aside>
      </div>
    </article>
  );
}

export function EntityPageView({ spaceId, entityId }: { spaceId: string; entityId: string | null }) {
  const [result, setResult] = useState<EntityPageResult>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    window.scrollTo(0, 0);
    setResult(undefined);
    setFailed(false);
    if (!entityId?.trim()) return;
    const controller = new AbortController();
    const { signal } = controller;
    vellumClient.getEntityPage(spaceId, entityId, signal).then(
      page => { if (!signal.aborted) setResult(page); },
      () => { if (!signal.aborted) setFailed(true); },
    );
    return () => controller.abort();
  }, [spaceId, entityId, attempt]);

  if (failed) return <ErrorBanner>Unable to load this page.
    <button type="button" className="btn btn--sm" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>Retry</button>
  </ErrorBanner>;
  if (!entityId?.trim() || result?.status === 'not_found') return <EmptyState title="Entity not found">
    <a href="#claims?tab=entities">Browse entities</a>
  </EmptyState>;
  if (!result) return <EmptyState title="Loading entity…" role="status" />;
  if (result.status === 'ambiguous') {
    return (
      <EmptyState
        title="Choose an entity"
        actions={
          <ul className="entity-page__candidates">
            {result.candidates.map(c => (
              <li key={c.id}>
                <a className="btn btn--sm" href={entityHref(c.id, spaceId)}>
                  <span>{c.name}</span>
                  <span className="pill pill--stone">{getKindStyle(c.kind).label}</span>
                </a>
              </li>
            ))}
          </ul>
        }
      >
        Multiple entities match this link.
      </EmptyState>
    );
  }
  return <EntityPage page={result} spaceId={spaceId} />;
}
