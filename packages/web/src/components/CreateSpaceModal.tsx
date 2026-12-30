import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { CreateSpaceInput, SensitivityLabel, SpaceRecord } from '@vellum/core';
import { canPrincipalReadSensitivity } from '../../../core/src/sensitivity.js';
import { suggestSpaceSlug, SPACE_SLUG_PATTERN } from '../../../core/src/spaceCreation.js';
import { ApiHttpError, vellumClient } from '../api/client';
import { errorMessage } from '../lib/errors';
import { useEscape, useFocusTrap } from '../lib/useFocusTrap';
import { IconClose } from './Icons';

interface CreateSpaceModalProps {
  maxSensitivity: SensitivityLabel;
  onClose: () => void;
  onSuccess: (space: SpaceRecord) => void;
}

const labels: { value: SensitivityLabel; label: string }[] = [
  { value: 'shareable', label: 'Public' },
  { value: 'internal', label: 'Internal' },
  { value: 'confidential', label: 'Confidential' },
  { value: 'embargoed', label: 'Embargoed' },
];

export function CreateSpaceModal({ maxSensitivity, onClose, onSuccess }: CreateSpaceModalProps) {
  const [name, setName] = useState('');
  const [customSlug, setCustomSlug] = useState<string>();
  const [description, setDescription] = useState('');
  const [sensitivity, setSensitivity] = useState<SensitivityLabel>(
    canPrincipalReadSensitivity(maxSensitivity, 'internal') ? 'internal' : 'shareable',
  );
  const [visibility, setVisibility] = useState<CreateSpaceInput['visibility']>('private');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLFormElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const alert = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const slug = customSlug ?? suggestSpaceSlug(name);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useFocusTrap(true, panel, nameInput);
  useEscape(!submitting, onClose);
  useEffect(() => {
    if (error) alert.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting) return;
    if (!name.trim()) return setError('Enter a space name.');
    if (!SPACE_SLUG_PATTERN.test(slug || suggestSpaceSlug(name))) {
      return setError('Enter a slug starting with a lowercase letter or digit. Use only lowercase letters, digits and hyphens.');
    }
    setError(null);
    setSubmitting(true);
    try {
      const space = await vellumClient.createSpace({
        name, spaceId: customSlug || undefined, description: description || undefined,
        defaultSensitivity: sensitivity, visibility,
      });
      if (mounted.current) onSuccess(space);
    } catch (err) {
      if (!mounted.current) return;
      setError(err instanceof ApiHttpError && err.status === 409
        ? 'Space already exists. Choose a different slug.'
        : errorMessage(err, 'Unable to create the space.'));
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  }

  return (
    <div className="modal-backdrop source-modal" role="dialog" aria-modal="true" aria-labelledby="create-space-title"
      onClick={(event) => { if (!submitting && event.target === event.currentTarget) onClose(); }}>
      <form ref={panel} className="modal-panel" tabIndex={-1} onSubmit={submit} aria-busy={submitting}>
        <div className="modal-panel__header">
          <h2 id="create-space-title" className="modal-panel__title">New space</h2>
          <button type="button" className="icon-btn" disabled={submitting} onClick={onClose} aria-label="Close modal">
            <IconClose size={16} />
          </button>
        </div>
        <div className="modal-panel__body">
          {error && <div ref={alert} className="notice-banner notice-banner--ember" role="alert">{error}</div>}
          <fieldset disabled={submitting}>
            <label className="field">
              <span className="field__label">Space name</span>
              <input ref={nameInput} className="input" value={name} required maxLength={120}
                onChange={(event) => setName(event.target.value)} />
            </label>
            <label className="field">
              <span className="field__label">Slug / ID (optional)</span>
              <input className="input" value={slug} maxLength={63} spellCheck={false}
                onChange={(event) => setCustomSlug(event.target.value)} />
            </label>
            <label className="field">
              <span className="field__label">Description (optional)</span>
              <textarea className="textarea" rows={3} value={description} maxLength={500}
                onChange={(event) => setDescription(event.target.value)} />
            </label>
            <label className="field">
              <span className="field__label">Default sensitivity</span>
              <select className="select" value={sensitivity}
                onChange={(event) => setSensitivity(event.target.value as SensitivityLabel)}>
                {labels.filter(({ value }) => canPrincipalReadSensitivity(maxSensitivity, value))
                  .map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label className="field">
              <span className="field__label">Visibility</span>
              <select className="select" value={visibility}
                onChange={(event) => setVisibility(event.target.value as CreateSpaceInput['visibility'])}>
                <option value="private">Private</option>
                <option value="shared">Shared</option>
              </select>
            </label>
          </fieldset>
        </div>
        <div className="modal-panel__footer">
          <button type="button" className="btn" disabled={submitting} onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn--primary" disabled={submitting}>
            {submitting ? 'Creating…' : 'Create space'}
          </button>
        </div>
      </form>
    </div>
  );
}
