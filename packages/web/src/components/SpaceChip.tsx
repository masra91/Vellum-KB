import type { SpaceRecord } from '@vellum/core';
import { copyText } from '../lib/clipboard';

/** The topbar's active space, doubling as a one-click copy of its ID. */
export function SpaceChip({ space, onNotify }: {
  space: Pick<SpaceRecord, 'spaceId' | 'name' | 'headSequence'>;
  onNotify: (message: string) => void;
}) {
  const { spaceId, name, headSequence } = space;
  async function copy() {
    onNotify(await copyText(spaceId)
      ? `Copied space ID "${spaceId}".`
      : `Could not copy space ID "${spaceId}". Copy it manually.`);
  }
  return (
    <button type="button" className="topbar__space-chip truncate" onClick={copy}
      aria-label={`Copy active space ID ${spaceId} (${name})`} title={`Space ID: ${spaceId} — click to copy`}>
      <span>{name}</span>
      <span className="topbar__space-seq">#{headSequence}</span>
    </button>
  );
}
