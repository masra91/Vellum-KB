import { createHash } from 'node:crypto';
import type {
  ArtifactGrant, CommitWorkInput, SourceArtifact, SourceRecord, WorkItem, WorkItemType,
} from './contracts.js';
import type { validateFileUpload } from './fileSources.js';
import { fenceUntrustedSource } from './untrustedSource.js';

const outputKinds = {
  compress_media: 'compressed', convert_document: 'converted', transcode_media: 'transcoded',
} as const;

function fileJob(type: WorkItemType): type is keyof typeof outputKinds {
  return Object.hasOwn(outputKinds, type);
}

export function artifactLeaseHash(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

// Feed only a matching token to the store's ordinary holder and deadline checks.
export function artifactLease(grant: ArtifactGrant, item?: WorkItem) {
  const token = item?.leaseToken;
  if (!token || grant.leaseHash !== artifactLeaseHash(token)) throw new Error('Invalid artifact lease');
  return { workItemId: grant.workItemId, leaseToken: token };
}

function checkLabel(value: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\0\ud800-\udfff]/u.test(value))
    throw new Error('Invalid worker output text or method');
}

function checkMethod(item: WorkItem, method: string) {
  checkLabel(method, 100);
  const declared = item.payload?.method;
  if (typeof declared === 'string' && declared.length && method !== declared)
    throw new Error('Invalid worker method. The method must match the work item payload.method exactly.');
}

function fileInput(item: WorkItem, id: string, source?: SourceRecord) {
  if (!source?.originalBlobRef || source.status !== 'accepted' || source.id !== id || !item.inputRefs.includes(id) ||
      source.spaceId !== item.spaceId || source.tenantId !== item.tenantId)
    throw new Error('Invalid worker output source');
  return source;
}

export function checkArtifactTarget(item: WorkItem, grant: ArtifactGrant, source?: SourceRecord) {
  checkMethod(item, grant.method);
  if (!fileJob(item.type) || (grant.artifactKind !== outputKinds[item.type] && grant.artifactKind !== 'thumbnail'))
    throw new Error('Invalid artifact kind for work item');
  return fileInput(item, grant.sourceId, source);
}

export type PendingArtifact = Omit<SourceArtifact, 'version'> & { sourceId: string };

export function pendingArtifact(
  grant: ArtifactGrant, file: ReturnType<typeof validateFileUpload>, artifactId: string, blobRef: string,
  pending: PendingArtifact[], item: WorkItem, createdAt: string,
): PendingArtifact[] {
  if (pending.length >= 8) throw new Error('Invalid upload count. Each lease accepts up to eight files.');
  return [...pending, {
    artifactId, blobRef, sourceId: grant.sourceId, kind: grant.artifactKind, method: grant.method,
    agent: item.leasedByConnection!, producedBy: item.leasedByPrincipal!, workItemId: item.id, createdAt,
    filename: file.filename, mimeType: file.mimeType, byteLength: file.byteLength, contentHash: file.sha256,
  }];
}

/** Build immutable source replacements inside the same transaction that closes the lease. */
export function workerOutputs(
  item: WorkItem, result: CommitWorkInput['result'], pending: PendingArtifact[],
  lookup: (id: string) => SourceRecord | undefined, createdAt: string,
) {
  const updated = new Map<string, SourceRecord>();
  const { description, artifacts } = result;
  if (item.type === 'describe_media' || description !== undefined) {
    if (item.type !== 'describe_media' || !description || result.extractedText)
      throw new Error('Invalid description. Only describe_media can return a description, separate from extractedText.');
    const { sourceId, text, method } = description;
    checkLabel(text, 4000);
    checkMethod(item, method);
    const source = fileInput(item, sourceId, lookup(sourceId));
    const history = source.sourceDescriptions ?? [];
    updated.set(sourceId, { ...source, sourceDescriptions: [...history, {
      kind: 'description', text, method, createdAt, workItemId: item.id, version: history.length + 1,
      agent: item.leasedByConnection!, producedBy: item.leasedByPrincipal!,
    }] });
  }
  if (fileJob(item.type) || artifacts !== undefined) {
    if (!fileJob(item.type) || !Array.isArray(artifacts) || !artifacts.length || artifacts.length > 8 ||
        new Set(artifacts).size !== artifacts.length || result.extractedText)
      throw new Error('Invalid artifact list for work item');
    for (const id of artifacts) {
      const uploaded = pending.find(a => a.artifactId === id && a.workItemId === item.id);
      if (!uploaded) throw new Error('Invalid artifact for this lease');
      checkMethod(item, uploaded.method);
      const { sourceId, ...file } = uploaded;
      const source = fileInput(item, sourceId, updated.get(sourceId) ?? lookup(sourceId));
      const history = source.artifacts ?? [];
      const version = history.filter(a => a.kind === file.kind).length + 1;
      updated.set(sourceId, { ...source, artifacts: [...history, { ...file, version }] });
    }
  }
  return updated;
}

export function passageOutputs(source: SourceRecord) {
  return {
    ...(source.artifacts && { artifacts: source.artifacts }),
    ...(source.sourceDescriptions && { sourceDescriptions: source.sourceDescriptions.map(d => ({
      ...d, text: fenceUntrustedSource(d.text, source.id),
    })) }),
  };
}
