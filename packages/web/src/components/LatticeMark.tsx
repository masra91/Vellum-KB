import React from 'react';

const CENTER = 12;
const OUTER_RADIUS = 10;
const CORE_RADIUS = 1.9;

function diamondPoints(radius: number): string {
  return `${CENTER},${CENTER - radius} ${CENTER + radius},${CENTER} ${CENTER},${CENTER + radius} ${CENTER - radius},${CENTER}`;
}

export interface LatticeMarkProps {
  size?: number;
  depth?: 1 | 2 | 3;
  stroke?: string;
  strokeWidths?: number[];
  working?: boolean;
  thinking?: boolean;
  crosshair?: boolean;
  core?: 'dot' | 'none';
  className?: string;
}

/**
 * Vellum's self-similar fractal lattice mark (faithful to app/src/shell/latticeMotif.ts).
 * Supports MESH (.is-working) and RECURSE (.is-thinking) motion signatures.
 */
export const LatticeMark: React.FC<LatticeMarkProps> = ({
  size = 26,
  depth = 2,
  stroke = 'currentColor',
  strokeWidths,
  working = false,
  thinking = false,
  crosshair = false,
  core = 'dot',
  className = '',
}) => {
  const widths = strokeWidths ?? (depth === 3 ? [1.3, 1.0, 0.8] : depth === 2 ? [1.45, 1.1] : [1.4]);
  const levelClasses = ['d-out', 'd-mid', 'd-in'];

  const wrapperClass = [
    'dmk',
    working ? 'is-working' : '',
    thinking ? 'is-thinking' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={wrapperClass} aria-hidden="true">
      <svg className="vmark" width={size} height={size} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <g fill="none" stroke={stroke} strokeLinejoin="round">
          {Array.from({ length: depth }, (_, i) => {
            const radius = OUTER_RADIUS / 2 ** i;
            return (
              <polygon
                key={i}
                className={levelClasses[i]}
                points={diamondPoints(radius)}
                strokeWidth={widths[i] ?? 1}
              />
            );
          })}
          {crosshair && (
            <>
              <line
                x1={CENTER - OUTER_RADIUS}
                y1={CENTER}
                x2={CENTER + OUTER_RADIUS}
                y2={CENTER}
                strokeWidth={0.65}
                opacity={0.7}
              />
              <line
                x1={CENTER}
                y1={CENTER - OUTER_RADIUS}
                x2={CENTER}
                y2={CENTER + OUTER_RADIUS}
                strokeWidth={0.65}
                opacity={0.7}
              />
            </>
          )}
        </g>
        {core === 'dot' && (
          <circle className="d-core" cx={CENTER} cy={CENTER} r={CORE_RADIUS} fill="var(--gold)" />
        )}
      </svg>
    </span>
  );
};
