import type { CSSProperties, ReactNode } from 'react';
import type { SensitivityLabel } from '@vellum/core';
import { IconSearch } from './Icons';

export function SearchField({ label, placeholder, value, onChange, maxWidth }: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  maxWidth?: number;
}) {
  return (
    <div className="filter-bar__search" style={{ maxWidth }}>
      <span className="filter-bar__search-icon"><IconSearch size={15} /></span>
      <input className="input" type="search" value={value} onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder} aria-label={label} />
    </div>
  );
}

const sensitivities: SensitivityLabel[] = ['shareable', 'internal', 'confidential', 'private-opinion', 'embargoed'];
export const sensitivityOptions = sensitivities.map((value) => <option key={value} value={value}>{value}</option>);

type FilterProps<T extends string> = {
  value: T;
  onChange: (value: T) => void;
};

export function FilterSelect<T extends string>({ label, all, value, onChange, style, children }: FilterProps<T> & {
  label: string;
  all: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    <select className="select" style={{ width: 'auto', ...style }} aria-label={label}
      value={value} onChange={(e) => onChange(e.target.value as T)}>
      <option value="all">{all}</option>
      {children}
    </select>
  );
}

export const reviewOptions = ['Reviewed', 'Unreviewed', 'Disputed'].map((label) =>
  <option key={label} value={label.toLowerCase()}>{label}</option>);

export function SensitivityFilter({ minWidth, ...props }: FilterProps<SensitivityLabel | 'all'> & { minWidth?: number }) {
  return (
    <FilterSelect label="Filter by sensitivity" all="All sensitivities" style={{ minWidth }} {...props}>
      {sensitivityOptions}
    </FilterSelect>
  );
}

export function FilterChips<T extends string>({ label, labels, value, onChange }: FilterProps<T> & {
  label: string;
  labels: Record<T, string>;
}) {
  return (
    <div className="chip-group" role="group" aria-label={label}>
      {(Object.keys(labels) as T[]).map((key) => (
        <button key={key} type="button" className="filter-chip" aria-pressed={value === key} onClick={() => onChange(key)}>
          {labels[key]}
        </button>
      ))}
    </div>
  );
}
