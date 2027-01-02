import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { CreateSpaceInput, SpaceRecord } from '@vellum/core';
import { suggestSpaceSlug, SPACE_SLUG_PATTERN } from '../../../core/src/spaceCreation.js';
import { ApiHttpError, vellumClient } from '../api/client';
import { errorMessage } from '../lib/errors';
import { useEscape, useFocusTrap } from '../lib/useFocusTrap';
import { IconClose } from './Icons';

interface CreateSpaceModalProps {
  onClose: () => void;
  onSuccess: (space: SpaceRecord) => void;
}

export function CreateSpaceModal({ onClose, onSuccess }: CreateSpaceModalProps) {
  const [name, setName] = useState('');
  const [customSlug, setCustomSlug] = useState<string>();
  const [description, setDescription] = useState('');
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
    const candidateSlug = customSlug || suggestSpaceSlug(name);
    if (!SPACE_SLUG_PATTERN.test(candidateSlug)) {
      if (!customSlug && !candidateSlug) {
        return setError('Add a letter or number to the name, or enter a Space ID below.');
      }
      return setError('Start the ID with a lowercase letter or number. Use only those characters and hyphens.');
    }
    setError(null);
    setSubmitting(true);
    try {
      const space = await vellumClient.createSpace({
        name, spaceId: customSlug || undefined, description: description || undefined,
        visibility,
      });
      if (mounted.current) onSuccess(space);
    } catch (err) {
      if (!mounted.current) return;
      setError(err instanceof ApiHttpError && err.status === 409
        ? 'Space already exists. Choose a different ID.'
        : errorMessage(err, 'Could not create the space. Try again.'));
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
              <span className="field__label">Space ID (optional)</span>
              <input className="input" value={slug} maxLength={63} spellCheck={false}
                onChange={(event) => setCustomSlug(event.target.value)} />
            </label>
            <label className="field">
              <span className="field__label">Description (optional)</span>
              <textarea className="textarea" rows={3} value={description} maxLength={500}
                onChange={(event) => setDescription(event.target.value)} />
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
