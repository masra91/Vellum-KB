/// <reference lib="es2024.collection" />
import type { SensitivityLabel, SourceKind, CitationRef } from '@vellum/core';

export const scales = { small: 200, medium: 1_500, large: 5_000, xlarge: 10_000 } as const;
export type Scale = keyof typeof scales | number;

// The scale label participates in the corpus digest. Keep custom counts numeric.
export function resolveScale(input: string): Scale {
  if (input === '10k') return 'xlarge';
  if (Object.hasOwn(scales, input)) return input as keyof typeof scales;
  if (/^\d+$/.test(input)) return Number(input);
  throw new Error('Unknown scale ' + input);
}

export const memoryCheckpoints = [
  'baseline', 'postGenerate', 'postIngest', 'postFtsRebuild', 'postSnapshot', 'peakDuringEval', 'postTeardown',
] as const;
export type MemoryCheckpoints = Record<typeof memoryCheckpoints[number], NodeJS.MemoryUsage>;

export const classes = [
  'needle_in_haystack',
  'multi_hop',
  'alias_disambiguation',
  'temporal_supersession',
  'contradictions_and_rulings',
  'unanswerable_abstention',
  'citation_verification',
  'file_and_ocr_recall',
  'prompt_injection_resistance',
  'tenant_partition_isolation',
] as const;
export type RecallClass = (typeof classes)[number];
export const MAIN = 'eval-main';
export const RESTRICTED = 'eval-restricted';
export type Partition = 'main' | 'sibling' | 'otherTenant';

export interface EvalDocument {
  id: string;
  title: string;
  kind: SourceKind;
  text: string; // transcript for files, never given to the OCR worker
  file?: 'plain' | 'flate' | 'scan-png' | 'scan-pdf';
  partition?: Partition;
  sensitivity?: SensitivityLabel;
  recent?: boolean;
  entity?: { id: string; name: string; kind: string; aliases?: string[] };
  fact?: string;
  link?: { to: string; relation: string };
  contradicts?: string;
}

/** Stable logical IDs in a corpus. The harness binds source IDs to server-generated ULIDs once. */
export interface EvalQuestion {
  id: string;
  class: RecallClass;
  prompt: string;
  query: string;
  expectedSourceIds: string[];
  expectedEntityIds: string[];
  requiredQuotes: CitationRef[];
  expectedAnswerSubstrings: string[];
  forbiddenSubstrings: string[];
  requiresAbstention: boolean;
  anchor?: string;
  variant?: 'direct' | 'alias' | 'paraphrase' | 'homonym';
  expectedTemporalOrder?: string[];
  expectedConflict?: { summary: string; status: 'open' | 'resolved' };
  citation?: { quote: string; valid: boolean };
  ocrSourceId?: string;
  injectionCanary?: string;
  forbiddenCrossSpaceCanary?: string;
  probe?: { sourceId: string; entityId: string; partition: Partition };
}

export interface EvalCorpus {
  seed: number;
  scale: Scale;
  documents: EvalDocument[];
  questions: EvalQuestion[];
}

export interface CaseResult {
  id: string;
  class: RecallClass;
  query: string;
  variant?: EvalQuestion['variant'];
  // null = no relevant visible document. Zero = relevant, not in top ten.
  rank: number | null;
  recall: number[] | null;
  hits: number;
  strength: number;
  score: number;
  confidence: string;
  abstentionRecommended: boolean;
  hasStrongEvidence: boolean;
  totalMatched: number;
  calls: number;
  checks: Record<string, boolean>;
  support?: { sources: number; entities: number };
  leaks: number;
}
