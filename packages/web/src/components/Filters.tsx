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

type SensitivityFilterValue = SensitivityLabel | 'all';

export function SensitivityFilter({ value, onChange, minWidth }: {
  value: SensitivityFilterValue;
  onChange: (value: SensitivityFilterValue) => void;
  minWidth?: number;
}) {
  return (
    <select className="select" style={{ width: 'auto', minWidth }} aria-label="Filter by sensitivity"
      value={value} onChange={(e) => onChange(e.target.value as SensitivityFilterValue)}>
      <option value="all">All sensitivities</option>
      {sensitivityOptions}
    </select>
  );
}
