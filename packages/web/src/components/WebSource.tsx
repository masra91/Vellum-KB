import { safeWebUrl } from '../../../core/src/webSource.js';
import { formatCapturedAt } from '../lib/format';

/** A plain link for http(s) addresses. Anything else stays inert text. */
export function WebSourceLink({ url }: { url: string }) {
  const href = safeWebUrl(url);
  return href
    ? <a className="web-source__link" href={href} target="_blank" rel="noopener noreferrer">{url}</a>
    : <span className="web-source__link">{url}</span>;
}

/** Address and capture time beside a source, or nothing for sources without either. */
export function WebSourceLine({ url, capturedAt }: { url?: string; capturedAt?: string }) {
  if (!url && !capturedAt) return null;
  return (
    <div className="web-source">
      {url && <WebSourceLink url={url} />}
      {capturedAt && <span>Captured <time dateTime={capturedAt}>{formatCapturedAt(capturedAt)}</time></span>}
    </div>
  );
}
