import React, { useEffect, useRef, useState } from 'react';
import type { SensitivityLabel, SourceKind } from '@vellum/core';
import { vellumClient } from '../api/client';
import { useFocusTrap } from '../lib/useFocusTrap';
import { IconClose } from './Icons';

interface AddSourceModalProps {
  open: boolean;
  spaceId: string;
  spaceName: string;
  disabled?: boolean;
  onClose: () => void;
  onCreated: (sourceTitle: string, workItemId?: string) => void;
  onError?: (message: string) => void;
}

export const AddSourceModal: React.FC<AddSourceModalProps> = ({
  open,
  spaceId,
  spaceName,
  disabled = false,
  onClose,
  onCreated,
  onError,
}) => {
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<SourceKind>('note');
  const [origin, setOrigin] = useState('');
  const [sensitivity, setSensitivity] = useState<SensitivityLabel>('internal');
  const [content, setContent] = useState('');
  const [why, setWhy] = useState('');
  const [autoEnqueue, setAutoEnqueue] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const panelRef = useRef<HTMLFormElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useFocusTrap(open, panelRef, titleInputRef);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (disabled) return;
    if (!title.trim() || !content.trim() || !why.trim()) {
      setError('Title, immutable raw content, and audit rationale ("Why") are all required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const savedTitle = title.trim();
      const result = await vellumClient.addSource({
        spaceId,
        title: savedTitle,
        kind,
        origin: origin.trim() || undefined,
        sensitivity,
        content: content.trim(),
        why: why.trim(),
        autoEnqueueExtract: autoEnqueue,
      });
      if (!mountedRef.current) return;
      setTitle('');
      setOrigin('');
      setContent('');
      setWhy('');
      setError(null);
      onCreated(savedTitle, result.workItemId);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : 'Unable to save source.';
      // Preserve all user form drafts on failure and display clear error feedback
      setError(msg);
      onError?.(`Failed to save source: ${msg}`);
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-source-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form ref={panelRef} className="modal-panel" tabIndex={-1} onSubmit={handleSubmit}>
        <div className="modal-panel__header">
          <div>
            <h2 id="add-source-title" className="modal-panel__title">
              Add immutable source
            </h2>
            <p className="field__help" style={{ marginTop: 2 }}>
              Target space: <strong>{spaceName}</strong> · Raw text is stored read-only and fenced as untrusted data.
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close modal">
            <IconClose size={16} />
          </button>
        </div>

        <div className="modal-panel__body">
          {error && (
            <div className="notice-banner notice-banner--ember" role="alert">
              {error}
            </div>
          )}

          <div className="field">
            <label htmlFor="src-title" className="field__label">
              Title
            </label>
            <input
              ref={titleInputRef}
              id="src-title"
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Substation 4 Active Harmonic Filter Vendor Brief"
              required
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div className="field">
              <label htmlFor="src-kind" className="field__label">
                Source kind
              </label>
              <select
                id="src-kind"
                className="select"
                value={kind}
                onChange={(e) => setKind(e.target.value as SourceKind)}
              >
                <option value="note">Note</option>
                <option value="document">Document</option>
                <option value="meeting">Meeting minutes</option>
                <option value="article">Article</option>
                <option value="clip">Web clip</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="src-sens" className="field__label">
                Sensitivity ceiling
              </label>
              <select
                id="src-sens"
                className="select"
                value={sensitivity}
                onChange={(e) => setSensitivity(e.target.value as SensitivityLabel)}
              >
                <option value="shareable">shareable</option>
                <option value="internal">internal</option>
                <option value="confidential">confidential</option>
                <option value="private-opinion">private-opinion</option>
                <option value="embargoed">embargoed</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label htmlFor="src-origin" className="field__label">
              Origin URI or file path (optional)
            </label>
            <input
              id="src-origin"
              className="input"
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
              placeholder="docs/notes/harmonic-filter.md or https://…"
            />
          </div>

          <div className="field">
            <label htmlFor="src-content" className="field__label">
              Raw source text (stored immutably)
            </label>
            <textarea
              id="src-content"
              className="textarea"
              rows={5}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Paste verbatim notes, transcript excerpt, or specification text…"
              required
            />
          </div>

          <div className="field">
            <label htmlFor="src-why" className="field__label">
              Audit rationale (mandatory “Why”)
            </label>
            <input
              id="src-why"
              className="input"
              value={why}
              onChange={(e) => setWhy(e.target.value)}
              placeholder="Why are you adding this source to the study?"
              required
            />
          </div>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: '0.84rem', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={autoEnqueue}
              onChange={(e) => setAutoEnqueue(e.target.checked)}
            />
            Enqueue transactional <code className="font-mono">extract_source</code> work item automatically
          </label>
        </div>

        <div className="modal-panel__footer">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={submitting || disabled}>
            {submitting ? 'Saving…' : 'Save immutable source'}
          </button>
        </div>
      </form>
    </div>
  );
};
