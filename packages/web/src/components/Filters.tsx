import type { CSSProperties, ReactNode, Ref } from 'react';
import { IconSearch } from './Icons';

export function SearchField({ label, placeholder, value, onChange, maxWidth, inputRef }: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  maxWidth?: number;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <div className="filter-bar__search" style={{ maxWidth }}>
      <span className="filter-bar__search-icon"><IconSearch size={15} /></span>
      <input ref={inputRef} className="input" type="search" value={value} onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder} aria-label={label} />
    </div>
  );
}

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
