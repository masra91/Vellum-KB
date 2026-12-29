import { memo } from 'react';

interface LatticeMarkProps {
  size: number;
  stroke?: string;
  thinking?: boolean;
  watermark?: boolean;
}

/** The animated brand mark and its static, three-level sidebar watermark. */
export const LatticeMark = memo(function LatticeMark({
  size, stroke = 'currentColor', thinking, watermark,
}: LatticeMarkProps) {
  const classes = watermark ? 'dmk' : thinking ? 'dmk is-working is-thinking' : 'dmk is-working';
  return (
    <span className={classes} aria-hidden="true">
      <svg className="vmark" width={size} height={size} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <g fill="none" stroke={stroke} strokeLinejoin="round">
          <polygon className="d-out" points="12,2 22,12 12,22 2,12" strokeWidth={watermark ? 0.6 : 1.45} />
          <polygon className="d-mid" points="12,7 17,12 12,17 7,12" strokeWidth={watermark ? 0.55 : 1.1} />
          {watermark && (
            <>
              <polygon points="12,9.5 14.5,12 12,14.5 9.5,12" strokeWidth={0.5} />
              <line x1={2} y1={12} x2={22} y2={12} strokeWidth={0.65} opacity={0.7} />
              <line x1={12} y1={2} x2={12} y2={22} strokeWidth={0.65} opacity={0.7} />
            </>
          )}
        </g>
        {!watermark && <circle cx={12} cy={12} r={1.9} fill="var(--gold)" />}
      </svg>
    </span>
  );
});
