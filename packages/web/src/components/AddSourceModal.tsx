import React, { useEffect, useRef, useState } from 'react';
import type { AddFileSourceResult, SourceKind } from '@vellum/core';
import { MAX_WHY_CHARS } from '../../../core/src/auditContext.js';
import { safeWebUrl } from '../../../core/src/webSource.js';
import { errorMessage } from '../lib/errors';
import { vellumClient } from '../api/client';
import { formatBytes, parseCalendarDateTime } from '../lib/format';
import { EXTRACTION_LABELS, isFileSource, FILE_ACCEPT, fileMime, fileProblem } from '../lib/sourceFiles';
import { useEscape, useFocusTrap } from '../lib/useFocusTrap';
import { IconClose, IconSources, IconUpload } from './Icons';
import { TabList } from './TabList';

interface AddSourceModalProps {
  open: boolean;
  spaceId: string;
  spaceName: string;
  onClose: () => void;
  onSuccess: (message: string) => void;
  onError: (message: string) => void;
}

function savedMessage({ source, workItemId, workItemType }: AddFileSourceResult): string {
  const { title, extractionStatus } = source;
  if (isFileSource(source)) {
    const state = source.status === 'pending_review' ? 'Pending review'
      : extractionStatus ? EXTRACTION_LABELS[extractionStatus] : 'Original saved';
    const queued = workItemType === 'extract_text' || extractionStatus === 'needs_ocr'
      ? 'image text' : 'entity and claim extraction';
    return `Uploaded “${title}”. ${state}${workItemId ? ` · ${queued} queued (${workItemId})` : ''}.`;
  }
  return workItemId
    ? `Saved source “${title}” and queued extraction (${workItemId}).`
    : `Saved source “${title}”.`;
}

const emptyDraft = { title: '', why: '', url: '', capturedAt: '', autoEnqueue: true };

export const AddSourceModal = React.memo(function AddSourceModal({
  open,
  spaceId,
  spaceName,
  onClose,
  onSuccess,
  onError,
}: AddSourceModalProps) {
  const [upload, setUpload] = useState(false);
  const [noteDraft, setNoteDraft] = useState(emptyDraft);
  const [fileDraft, setFileDraft] = useState(emptyDraft);
  const draft = upload ? fileDraft : noteDraft;
  const updateDraft = (change: Partial<typeof draft>) =>
    (upload ? setFileDraft : setNoteDraft)((prev) => ({ ...prev, ...change }));
  const { title, why, url, capturedAt, autoEnqueue } = draft;
  const [kind, setKind] = useState<SourceKind>('note');
  const [origin, setOrigin] = useState('');
  const [content, setContent] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [details, setDetails] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const panelRef = useRef<HTMLFormElement>(null);
  const contentRef = useRef<HTMLTextAreaElement>(null);
  const initialFocusRef = useRef<HTMLElement>(null);
  const browseRef = useRef<HTMLButtonElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // One stable ref: the trap restarts, and moves focus, whenever it is given a different one.
  useEffect(() => { initialFocusRef.current = upload ? browseRef.current : contentRef.current; });
  useFocusTrap(open, panelRef, initialFocusRef);

  useEscape(open && !submitting, onClose);
  useEffect(() => {
    if (!open) setDragging(false);
  }, [open]);

  const issue = upload && file ? fileProblem(file) : null;
  useEffect(() => {
    if (open && (issue || error)) alertRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open, issue, error]);

  if (!open) return null;

  function choose(next: File | null) {
    setError(null);
    if (!title.trim() || title === file?.name) updateDraft({ title: next?.name ?? '' });
    setFile(next);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || issue) return;
    if (upload ? !file : !content.trim()) {
      setError(upload ? 'Choose a file.' : 'Write or paste some text.');
      return;
    }
    if (url.trim() && !safeWebUrl(url)) {
      setDetails(true);
      setError('Enter a web address that starts with http:// or https://, without spaces or credentials.');
      return;
    }
    // The picker reports local wall-clock time. Store it as an unambiguous ISO instant,
    // rejecting impossible calendar dates like 2026-02-31 instead of rolling them over.
    const capturedIso = capturedAt.trim() ? parseCalendarDateTime(capturedAt) : undefined;
    if (capturedAt.trim() && !capturedIso) {
      setDetails(true);
      setError('Enter a valid capture date and time.');
      return;
    }
    const web = { url: url.trim() || undefined, capturedAt: capturedIso };
    setSubmitting(true);
    setError(null);
    try {
      const result = upload && file
        ? await vellumClient.uploadFileSource({ spaceId, file, title, why: why.trim() || undefined, autoEnqueue, ...web })
        : await vellumClient.addSource({
            spaceId,
            title: title.trim() || undefined,
            kind,
            origin: origin.trim() || undefined,
            ...web,
            content: content.trim(),
            why: why.trim() || undefined,
            autoEnqueueExtract: autoEnqueue,
          });
      if (!mountedRef.current) return;
      if (upload) {
        setFile(null);
        setFileDraft(emptyDraft);
        setDetails(false);
        setUpload(false);
      } else {
        setNoteDraft(emptyDraft);
        setOrigin('');
        setKind('note');
        setDetails(false);
        setContent('');
      }
      onSuccess(savedMessage(result));
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = errorMessage(err, 'Could not save the source. Try again.');
      setError(msg);
      onError(`Failed to save source: ${msg}`);
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }

  const extraFields = (
    <>
      <div className="source-fields">
        <div className="field">
          <label htmlFor="src-url" className="field__label">URL (optional)</label>
          <input id="src-url" className="input" inputMode="url" autoComplete="off" value={url}
            onChange={(e) => updateDraft({ url: e.target.value })} placeholder="https://…" />
        </div>
        <div className="field">
          <label htmlFor="src-captured" className="field__label">Captured at (optional)</label>
          <input id="src-captured" className="input" type="datetime-local" value={capturedAt}
            onInvalid={() => setDetails(true)}
            onChange={(e) => updateDraft({ capturedAt: e.target.value })} />
        </div>
      </div>
      <div className="field">
        <label htmlFor="src-why" className="field__label">Reason (optional)</label>
        <input id="src-why" className="input" value={why} onChange={(e) => updateDraft({ why: e.target.value })}
          maxLength={MAX_WHY_CHARS} placeholder="Anything worth noting in the activity history" />
      </div>
      <label className="source-enqueue">
        <input type="checkbox" checked={autoEnqueue} onChange={(e) => updateDraft({ autoEnqueue: e.target.checked })} />
        {upload ? 'Extract text automatically' : 'Extract facts automatically'}
      </label>
    </>
  );

  return (
    <div
      className="modal-backdrop source-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-source-title"
      onClick={(e) => { if (!submitting && e.target === e.currentTarget) onClose(); }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDrop={(e) => e.preventDefault()}
    >
      <form ref={panelRef} className="modal-panel" tabIndex={-1} onSubmit={handleSubmit} aria-busy={submitting}>
        <div className="modal-panel__header">
          <div>
            <h2 id="add-source-title" className="modal-panel__title">Add source</h2>
            <p className="field__help">
              <strong>{spaceName}</strong> · Originals stay read-only and are never run as instructions.
            </p>
          </div>
          <button type="button" className="icon-btn" disabled={submitting} onClick={onClose} aria-label="Close modal">
            <IconClose size={16} />
          </button>
        </div>

        <div className="modal-panel__body">
          <TabList label="Source format" controls="source-form-fields" disabled={submitting} value={upload}
            onChange={(isFile) => {
              if (upload === isFile) return;
              setError(null);
              setDragging(false);
              setUpload(isFile);
            }}
            tabs={[
              { value: false, id: 'note-tab', label: <><IconSources size={15} />Text Note</> },
              { value: true, id: 'file-tab', label: <><IconUpload size={15} />Upload File</> },
            ]} />
          <div id="source-form-fields" role="tabpanel" aria-labelledby={upload ? 'file-tab' : 'note-tab'}>
            <fieldset disabled={submitting}>
              {upload && (
                <>
                  <div
                    className={`file-drop${dragging ? ' is-dragging' : ''}`}
                    onDragOver={(e) => {
                      if (submitting || !e.dataTransfer.types.includes('Files')) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'copy';
                      setDragging(true);
                    }}
                    onDragLeave={(e) => {
                      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDragging(false);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDragging(false);
                      if (submitting) return;
                      if (e.dataTransfer.files.length !== 1) {
                        setError('Drop one file at a time.');
                        return;
                      }
                      choose(e.dataTransfer.files[0]);
                    }}
                  >
                    <span className="file-drop__mark"><IconUpload size={22} /></span>
                    <span className="font-voice">{dragging ? 'Release to select' : file ? 'Drop a replacement here' : 'Drag and drop a file here'}</span>
                    <button type="button" ref={browseRef} className="btn btn--sm" aria-describedby="file-help"
                      onClick={() => pickerRef.current?.click()}>
                      {file ? 'Change file' : 'Browse file'}
                    </button>
                    <input hidden ref={pickerRef} type="file" accept={FILE_ACCEPT} onChange={(e) => {
                      if (e.target.files?.length) choose(e.target.files[0]);
                      e.target.value = '';
                    }} />
                    <p className="field__help" id="file-help">PDF, PNG, JPG, WebP, GIF, TXT, MD, JSON, CSV or HTML · Up to 10 MiB</p>
                  </div>
                  {file && (
                    <div className="selected-file" role="status">
                      <IconSources size={21} />
                      <strong>{file.name}</strong>
                      <span className="pill pill--slate pill--mono">{fileMime(file) || 'Unknown type'}</span>
                      <span className="font-mono">{formatBytes(file.size)}</span>
                      <button type="button" className="icon-btn" aria-label="Clear file" onClick={() => {
                        choose(null);
                        browseRef.current?.focus();
                      }}><IconClose size={14} /></button>
                    </div>
                  )}
                </>
              )}

              {(issue || error) && (
                <div ref={alertRef} className="notice-banner notice-banner--ember" role="alert">{issue || error}</div>
              )}

              {!upload && (
                <div className="field">
                  <label htmlFor="src-content" className="field__label">Source text</label>
                  <textarea ref={contentRef} id="src-content" className="textarea" rows={6} value={content}
                    onChange={(e) => setContent(e.target.value)}
                    placeholder="Write or paste your note…" required />
                </div>
              )}

              <div className="field">
                <label htmlFor="src-title" className="field__label">Title (optional)</label>
                <input id="src-title" className="input" value={title} maxLength={500}
                  onChange={(e) => updateDraft({ title: e.target.value })}
                  placeholder={upload ? file?.name || 'Use the filename' : 'Optional — defaults to first line'} />
              </div>

              {upload ? extraFields : (
                <details className="disclosure" open={details} onToggle={(e) => setDetails(e.currentTarget.open)}>
                  <summary>More details</summary>
                  <div className="disclosure__body">
                    <div className="source-fields">
                      <div className="field">
                        <label htmlFor="src-origin" className="field__label">Original address or file path (optional)</label>
                        <input id="src-origin" className="input" value={origin} onChange={(e) => setOrigin(e.target.value)}
                          placeholder="notes/meeting.md or https://…" />
                      </div>
                      <div className="field">
                        <label htmlFor="src-kind" className="field__label">Source kind</label>
                        <select id="src-kind" className="select" value={kind} onChange={(e) => setKind(e.target.value as SourceKind)}>
                          <option value="note">Note</option>
                          <option value="document">Document</option>
                          <option value="meeting">Meeting minutes</option>
                          <option value="article">Article</option>
                          <option value="clip">Web clip</option>
                        </select>
                      </div>
                    </div>
                    {extraFields}
                  </div>
                </details>
              )}
            </fieldset>
          </div>
        </div>

        <div className="modal-panel__footer">
          {upload && submitting && <progress aria-label="Uploading file" />}
          <button type="button" className="btn" disabled={submitting} onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn--primary" disabled={submitting || (upload && (!file || !!issue))}>
            {upload && <IconUpload size={15} />}
            {upload ? submitting ? 'Uploading…' : 'Upload file' : submitting ? 'Saving…' : 'Save source'}
          </button>
        </div>
      </form>
    </div>
  );
});
