import type {
  AddFileSourceResult,
  AddSourceInput,
  AddSourceResult,
  AuditEntry,
  AuditQueryFilter,
  AuditQueryResult,
  ClaimRecord,
  ConnectionScope,
  EntityPageResult,
  EntityRecord,
  GraphResponse,
  LinkRecord,
  McpConnectionRecord,
  UpdateConnectionGrantsInput,
  PrincipalContext,
  QueueStats,
  ResolveReviewInput,
  SourceApprovalBatchInput,
  ResolveReviewResult,
  ReviewRecord,
  SearchHitItem,
  SearchResponse,
  SourceRecord,
  SpaceRecord,
  CreateSpaceInput,
  ViewerOverviewResponse,
  WorkItem,
  WorkItemStatus,
} from '@vellum/core';
import {
  ConnectionError, connectionReason, newConnectionRecord, updatedConnection,
} from '../../../core/src/connections.js';
import { repeatsSourceApproval, requireSourceApproval, runSourceApprovalBatch } from '../../../core/src/sourceApprovalBatch.js';
import { answerExtraction, answerSource, repeatsAnswer, takesAnswer, validateResolution } from '../../../core/src/reviewAnswer.js';
import { newSpaceRecord, SPACE_CREATED_REASON, SpaceCreationError } from '../../../core/src/spaceCreation.js';
import { webSourceMetadata } from '../../../core/src/webSource.js';
import { composeEntityPage } from '../../../core/src/entityPage.js';
import { claimCounts } from '../lib/records';
import { fileMime, fileProblem, isRasterImage, type UploadFileInput } from '../lib/sourceFiles';
import { demoFiles, extractDemoText } from './demoFiles';

export interface FederatedProviderStatus {
  provider: 'microsoft' | 'google' | 'apple';
  label: string;
  configured: boolean;
  primary?: boolean;
  statusNote: string;
}

export interface TokenSummaryDTO {
  connectionId: string;
  label: string;
  hashPrefix: string;
  allowedSpaces: string[];
  scopes: ConnectionScope[];
  dailyItemQuota: number;
  trustedDirectAdd: boolean;
  enabled: boolean;
  createdAt: string;
  lastUsedAt?: string;
}

export interface SessionInfo {
  authenticated: boolean;
  mode: 'live' | 'synthetic';
  allowlistMode: 'single-user-fail-closed';
  principal: PrincipalContext | null;
  providers: FederatedProviderStatus[];
  tokens: TokenSummaryDTO[];
}

interface SpaceDataset {
  space: SpaceRecord;
  sources: SourceRecord[];
  rawContents: Record<string, string>;
  entities: EntityRecord[];
  claims: ClaimRecord[];
  links: LinkRecord[];
  reviews: ReviewRecord[];
  workItems: WorkItem[];
  audit: AuditEntry[];
}

const TENANT = 'tenant-mason-local';
const OWNER = 'principal-mason';

const seedTime = Date.parse('2026-12-25T23:30:00Z');
const encoder = new TextEncoder();

function makeIso(hoursAgo: number): string {
  return new Date(seedTime - hoursAgo * 3600_000).toISOString();
}

function utf8Length(text: string): number {
  return encoder.encode(text).byteLength;
}

function makeFutureIso(minutesAhead: number): string {
  return new Date(Date.now() + minutesAhead * 60_000).toISOString();
}

const WEB = 'web-owner-session';
const MACBOOK = 'claude-code-macbook';
const STUDIO = 'codex-cli-studio';
const RESEARCH = 'claude-research-worker';

function timestamps(created: number, updated = created) {
  return { createdAt: makeIso(created), updatedAt: makeIso(updated) };
}

const sonnet = { agentProgram: 'claude-code', model: 'claude-sonnet-4-6' };
const opus = { agentProgram: 'claude-code', model: 'claude-opus-4-6' };
const codex = { agentProgram: 'codex-cli', model: 'gpt-5.3-codex' };

function option(id: string, label: string, description: string, effect?: string) {
  return { id, label, description, ...(effect && { effect }) };
}

function leaseFields(leaseToken: string, leasedByConnection: string, hoursAgo: number, minutesLeft: number) {
  return {
    leaseToken, leasedByConnection, leasedByPrincipal: OWNER,
    leasedAt: makeIso(hoursAgo), leaseExpiresAt: makeFutureIso(minutesLeft),
  };
}

function failure(attempt: number, hoursAgo: number, connectionId: string, message: string, retryable: boolean) {
  return { attempt, at: makeIso(hoursAgo), connectionId, message, retryable };
}

// Build fresh mutable records and nested arrays for each study. Times in the
// seed are hours before seedTime, except for the two live lease countdowns.
function seed<Id extends string>(spaceId: string, auditPrefix: string, raw: Record<Id, string>) {
  const scope = { tenantId: TENANT, spaceId };

  function study(name: string, description: string, visibility: SpaceRecord['visibility'], headSequence: number, created: number, updated: number): SpaceRecord {
    return {
      ...scope, name, description, ownerId: OWNER, visibility,
      members: [{
        principalId: OWNER, role: 'owner', addedAt: makeIso(created), addedBy: OWNER,
      }],
      headSequence, indexSequence: headSequence, ...timestamps(created, updated),
    };
  }

  function source(id: Id, kind: SourceRecord['kind'], title: string, origin: string, preview: string,
    connectionId: string, contentHash: string, created: number,
    { authoredByAgent = false, status = 'accepted', ...web }:
      Partial<Pick<SourceRecord, 'authoredByAgent' | 'status' | 'url' | 'capturedAt'>> = {},
  ): SourceRecord {
    return {
      ...scope, ...web, id, title, kind, origin, status, authoredByAgent, connectionId,
      contentHash, preview, createdAt: makeIso(created), addedBy: OWNER,
      byteLength: utf8Length(raw[id]), blobRef: `blobs/${spaceId}/${id}.txt`,
    };
  }

  function entity(id: string, kind: string, name: string, aliases: string[], summary: string, tags: string[],
    reviewState: EntityRecord['reviewState'],
    derivedFrom: Id[], times: ReturnType<typeof timestamps>, version = 1,
  ): EntityRecord {
    return {
      ...scope, id, kind, name, aliases, summary, tags, reviewState,
      derivedFrom, ...times, version,
    };
  }

  // Cite a whole line (one-based) or a verbatim excerpt. A claim may derive
  // from several sources even when it quotes only one of them.
  function cite(sourceId: Id, line: number | string, derivedFrom: Id[] = [sourceId]) {
    const quote = typeof line === 'string' ? line : raw[sourceId].split('\n')[line - 1];
    if (!quote) throw new Error(`Missing citation in ${sourceId} at line ${line}`);
    return { quotes: [{ sourceId, quote }], derivedFrom };
  }

  function claim(id: string, subjectEntityId: string, statement: string,
    status: ClaimRecord['status'],
    reviewState: ClaimRecord['reviewState'], citation: ReturnType<typeof cite>, relatedEntityIds: string[],
    createdByConnection: string, times: ReturnType<typeof timestamps>,
    { contradictsClaimIds, workItemId }: Pick<ClaimRecord, 'contradictsClaimIds' | 'workItemId'> = {},
  ): ClaimRecord {
    return {
      ...scope, id, subjectEntityId, statement, status, reviewState,
      ...citation, relatedEntityIds, ...(contradictsClaimIds && { contradictsClaimIds }),
      createdByConnection, ...(workItemId && { workItemId }), ...times,
    };
  }

  function link(id: string, fromEntityId: string, relation: string, toEntityId: string,
    reason: string, sourceIds: Id[], created: number,
    reviewState: LinkRecord['reviewState'] = 'reviewed',
  ): LinkRecord {
    return {
      ...scope, id, fromEntityId, toEntityId, relation, reason, sourceIds, reviewState,
      createdAt: makeIso(created),
    };
  }

  function review(id: string, kind: ReviewRecord['kind'], raisedByConnection: string, created: number,
    question: string, detail: string, subjectIds: string[], sourceIds: Id[], options: ReviewRecord['options'],
    { workItemId, resolution }: Pick<ReviewRecord, 'workItemId' | 'resolution'> = {},
  ): ReviewRecord {
    return {
      ...scope, id, kind, status: resolution ? 'resolved' : 'open', question, detail, subjectIds, sourceIds,
      options, raisedByConnection, ...(workItemId && { workItemId }), createdAt: makeIso(created),
      ...(resolution && { resolution }),
    };
  }

  function work(id: string, type: WorkItem['type'], status: WorkItemStatus, priority: number,
    depth: number, inputRefs: string[], instructionVersion: string, payload: WorkItem['payload'],
    { dependsOn = [], baseSequence, attempt, available, etag, commitSequence, errors = [], lease }:
      Pick<WorkItem, 'baseSequence' | 'attempt' | 'etag' | 'commitSequence'> &
      Partial<Pick<WorkItem, 'errors' | 'dependsOn'>> & { available: number; lease?: ReturnType<typeof leaseFields> },
    times: ReturnType<typeof timestamps>,
  ): WorkItem {
    return {
      ...scope, maxAttempts: 3, createdBy: OWNER, id, type, status, priority, depth,
      inputRefs, instructionVersion, payload, dependsOn, baseSequence, attempt, ...lease,
      availableAt: makeIso(available), etag, ...(commitSequence !== undefined && { commitSequence }), ...times, errors,
    };
  }

  function event(sequence: number, hoursAgo: number, action: AuditEntry['action'], connectionId: string,
    why: string, subjectIds: AuditEntry['subjectIds'], serverSeen: AuditEntry['serverSeen'],
    { agentClaimed, outcome = 'ok', principalId = OWNER }:
      Partial<Pick<AuditEntry, 'agentClaimed' | 'outcome' | 'principalId'>> = {},
  ): AuditEntry {
    return {
      ...scope, id: `${auditPrefix}-${sequence}`, sequence, ts: makeIso(hoursAgo),
      action, principalId, connectionId, why, subjectIds, outcome, serverSeen,
      ...(agentClaimed && { agentClaimed }),
    };
  }

  return { study, source, entity, cite, claim, link, review, work, event };
}

function buildPersonalLabDataset(): SpaceDataset {
  const rawContents = {
    'src-01':
      'MARROW BAY FERRY ELECTRIFICATION — PHASE 2 ENGINEERING CHARTER\n' +
      'Author: Elena Vance (Chief Marine Architect)\n' +
      'Date: 2026-12-10\n\n' +
      'MV Solstice will transition from twin diesel-electric generators to a 4.2 MWh LFP battery pack by Q3 2027.\n' +
      'The vessel operates 18 daily round trips between Marrow Bay Terminal and Cedar Point Slip, with a strict 11-minute turnaround window at Marrow Bay.\n' +
      'Shore-side charging relies on the Cascadia Shore Charger rated at 2.4 MW continuous output using liquid-cooled MCS couplers.\n' +
      'To avoid triggering peak demand surcharges on Harbor Grid Substation 4, the terminal buffer will pair with a 1.8 MWh stationary flywheel-assisted battery bank.',

    'src-02':
      'FIELD LOG — COLD WATER SEA TRIALS (DEC 14, 2026)\n' +
      'Observer: Dr. Kenji Sato, Thermal Systems Lead\n\n' +
      'Ambient sea surface temperature measured 6.2°C across Admiralty Reach.\n' +
      'Under 2.1 MW regenerative braking and rapid-charge cycles, cell-to-cell delta remained below 2.8°C thanks to the glycol pre-conditioning loop.\n' +
      'However, auxiliary cabin heating drew 148 kW during morning fog crossings, reducing effective state-of-charge reserve margin from 22% to 17.4%.\n' +
      'Recommendation: adopt Waste-Heat Recovery Loop before winter schedules lock.',

    'src-03':
      'HARBOR GRID INTERCONNECT REVIEW — MINUTES\n' +
      'Attendees: Elena Vance, Priya Nair (Utility Liaison), Marcus Holt\n\n' +
      'Substation 4 currently has 3.1 MW of unallocated feeder headroom during daytime crossings.\n' +
      'Priya Nair noted that utility transformer upgrade T-19 is delayed until November 2027 due to switchgear lead times.\n' +
      'Independent audit by Harbor Grid engineers concluded the Cascadia Shore Charger can safely sustain only 1.9 MW continuous without breaching harmonic distortion limits until T-19 commissions.',

    'src-04':
      'TELEMETRY EDGE BUS RFC-014 — MARROW PULSE PROTOCOL\n' +
      'Author: Marcus Holt (Distributed Telemetry Lead)\n\n' +
      'Marrow Pulse replaces legacy NMEA-2000 polling with a deterministic CBOR frame stream at 20 Hz over dual-redundant fiber and private 5G fallback.\n' +
      'Every vessel edge node signs batches with Ed25519 hardware keys and buffers up to 72 hours locally on NVMe in case cellular backhaul drops near Orcas Bluff.\n' +
      'Target end-to-end alert latency from thermal runaway sensor to Shore Operations Desk is under 400 milliseconds.',

    'src-05':
      'AGENT SYNTHESIS NOTE — BATTERY CELL SUPPLIER BENCHMARK\n' +
      'Generated by: claude-research-worker (untrusted agent-authored synthesis)\n\n' +
      'Comparing Northstar LFP-314Ah prismatic cells against Borealis Sodium-Ion marine packs.\n' +
      'Northstar LFP-314Ah passes DNV marine propagation tests with 4,800 cycles to 80% SoH at 1C continuous.\n' +
      'Borealis Sodium-Ion shows stronger cold-cranking at -10°C but lacks Coast Guard Subchapter K type approval for passenger ferries.',

    'src-06':
      'CEDAR POINT SLIP STRUCTURAL SURVEY\n' +
      'Prepared by: Pacific Marine Geotech\n\n' +
      'Timber wing-wall pilings at Cedar Point Slip require seismic collar reinforcement prior to installing automated mooring arms.\n' +
      'Automated vacuum mooring cuts berth alignment time from 2m 40s down to 38 seconds, recovering nearly 2 minutes per turnaround for shore charging.',

    'src-07':
      'DECISION RECORD ADR-09 — TELEMETRY STORAGE & AUDIT INVARIANT\n' +
      'Status: Accepted by Elena Vance & Marcus Holt\n\n' +
      'All raw vessel telemetry frames are stored immutable in cold object storage while derived operational summaries feed the Shore Operations Desk.\n' +
      'No autonomous agent may overwrite raw calibration logs; proposed corrections enter a human review queue with explicit rationale.',

    'src-08':
      'COAST GUARD SAFETY BRIEFING — THERMAL CONTAINMENT\n' +
      'Status: Final briefing notes\n\n' +
      'Compartment bulkhead B-2 requires A-60 fire-rated mineral wool insulation plus dedicated water-mist drenching zoned per battery string.\n' +
      'Gas-detection off-gassing sensors must trigger forced deck exhaust within 1.5 seconds of hydrogen-fluoride threshold detection.',

    'src-09':
      'WEATHER & CURRENT MODEL — MARROW BAY WINTER CROSSINGS\n' +
      'Author: Dr. Hannah Lindqvist (Oceanography Advisor)\n\n' +
      'King-tide ebb currents through Marrow Narrows peak at 4.6 knots in December, increasing hull drag energy expenditure by 19% on westbound runs.\n' +
      'Dynamic speed-curve optimization ("Tide-Aware Dispatch") trims peak propulsion draw by 11% while arriving within 45 seconds of schedule.',

    'src-10':
      'PROCUREMENT MEMO — SHORE CHARGER THERMAL CABLING\n' +
      'Author: Priya Nair\n\n' +
      'Vendor quote for 2.4 MW liquid-cooled MCS umbilical assembly came in 14% below estimate at $312,000 per berth.\n' +
      'Cable reel articulation requires heated sleeves to prevent ice glaze lockup during freezing spray events.',

    'src-11':
      'CLIP — NORDIC ELECTRIC FERRY TURNAROUND STUDY (2026)\n' +
      'Origin: https://marine-electrification.example/nordic-turnaround-2026\n\n' +
      'Norwegian fjord operators achieved 99.4% schedule reliability using automated optical pantographs paired with dockside peak-shaving batteries.\n' +
      'Key lesson: crew UI must show live state-of-charge headroom in minutes of crossing margin, not abstract kilowatt-hours.',

    'src-12':
      'AGENT DRAFT — CEDAR POINT MICROGRID OPTION\n' +
      'Author: codex-worker (pending owner review)\n\n' +
      'Preliminary sizing suggests a 900 kW rooftop solar canopy over the Cedar Point holding lanes plus tidal micro-turbine trials could offset 24% of auxiliary terminal load.\n' +
      'Requires site wetland setback verification before adding to official engineering baseline.',
  };

  const { study, source, entity, cite, claim, link, review, work, event } =
    seed('personal-lab', 'aud', rawContents);

  const sources = [
    source('src-01', 'document', 'Marrow Bay Ferry Electrification — Phase 2 Charter',
      'docs/charters/phase2-electrification.md',
      'MV Solstice will transition from twin diesel-electric generators to a 4.2 MWh LFP battery pack by Q3 2027 with 2.4 MW MCS shore charging.',
      WEB, 'sha256:9f3b1e8c4d2a', 180),
    source('src-02', 'note', 'Field Log — Cold Water Sea Trials (Dec 14)',
      'field-notes/sea-trials-2026-12-14.md',
      'Cell-to-cell delta stayed under 2.8°C at 6.2°C sea temp; cabin heating drew 148 kW reducing SoC reserve margin to 17.4%.',
      WEB, 'sha256:4a7c8201e9fb', 124),
    source('src-03', 'meeting', 'Harbor Grid Interconnect Review — Minutes',
      'meetings/harbor-grid-substation4.md',
      'Transformer T-19 delayed until Nov 2027; utility engineers cap Cascadia Shore Charger at 1.9 MW continuous until upgrade completes.',
      MACBOOK, 'sha256:1c9e55d0a312', 96),
    source('src-04', 'document', 'Telemetry Edge Bus RFC-014 — Marrow Pulse Protocol',
      'rfcs/rfc-014-marrow-pulse.md',
      'Deterministic 20 Hz CBOR frame stream with Ed25519 signing, 72h NVMe buffering, and sub-400ms alert latency.',
      STUDIO, 'sha256:7d20b8f19c4e', 84),
    source('src-05', 'agent-note', 'Agent Synthesis — Battery Cell Supplier Benchmark',
      'agent://claude-research-worker/benchmark-lfp',
      'Northstar LFP-314Ah passes DNV propagation tests with 4,800 cycles to 80% SoH; Borealis Sodium-Ion lacks Subchapter K approval.',
      RESEARCH, 'sha256:5e04d7a8b119', 62, { authoredByAgent: true }),
    source('src-06', 'document', 'Cedar Point Slip Structural Survey',
      'reports/cedar-point-geotech.pdf',
      'Seismic collar reinforcement needed before automated vacuum mooring cuts berth alignment from 2m 40s to 38 seconds.',
      WEB, 'sha256:812fa639ce10', 54),
    source('src-07', 'note', 'ADR-09 — Telemetry Storage & Audit Invariant',
      'adr/adr-09-audit-invariant.md',
      'Raw vessel telemetry frames remain immutable in cold storage; agent corrections require human review with explicit rationale.',
      MACBOOK, 'sha256:3b907f4c6e22', 44),
    source('src-08', 'meeting', 'Coast Guard Safety Briefing — Thermal Containment',
      'compliance/uscg-thermal-b2.md',
      'Bulkhead B-2 requires A-60 mineral wool insulation, zoned water-mist drenching, and 1.5s exhaust response on HF detection.',
      WEB, 'sha256:a91c4e72f051', 35),
    source('src-09', 'article', 'Weather & Current Model — Marrow Bay Winter Crossings',
      'research/marrow-narrows-hydrodynamics.md',
      '4.6-knot ebb currents raise westbound drag 19%; Tide-Aware Dispatch trims peak draw 11% within 45s schedule tolerance.',
      RESEARCH, 'sha256:c04d819e22b7', 26,
      { url: 'https://hydrodynamics.example/marrow-narrows-winter', capturedAt: '2026-12-02T14:05:00Z' }),
    source('src-10', 'note', 'Procurement Memo — Shore Charger Thermal Cabling',
      'procurement/mcs-umbilical-quote.md',
      'Liquid-cooled MCS umbilical quoted at $312,000 per berth (14% under budget); heated reel sleeves required for freezing spray.',
      WEB, 'sha256:e4410a9d883c', 18),
    source('src-11', 'clip', 'Clip — Nordic Electric Ferry Turnaround Study (2026)',
      'https://marine-electrification.example/nordic-turnaround-2026',
      '99.4% schedule reliability using automated pantographs + dockside buffer batteries; show headroom in crossing minutes.',
      WEB, 'sha256:6b80e3f21a09', 11,
      { url: 'https://marine-electrification.example/nordic-turnaround-2026', capturedAt: '2026-12-11T09:30:00Z' }),
    source('src-12', 'agent-note', 'Agent Draft — Cedar Point Microgrid Option',
      'agent://codex-worker/cedar-point-solar-draft',
      '900 kW rooftop solar canopy + tidal micro-turbine trial could offset 24% of Cedar Point auxiliary load; awaiting owner approval.',
      STUDIO, 'sha256:d772c5e0914a', 3, { authoredByAgent: true, status: 'pending_review' }),
  ];

  const entities = [
    entity('ent-solstice', 'project', 'MV Solstice Electrification', ['Solstice Phase 2', 'Hull 14 Retrofit'],
      'Flagship conversion of commuter ferry MV Solstice from twin diesel-electric generators to a 4.2 MWh LFP battery pack and automated rapid charging.',
      ['ferry', 'electrification', 'phase-2'], 'reviewed',
      ['src-01', 'src-02', 'src-08'], timestamps(178, 4), 5),
    entity('ent-elena', 'person', 'Elena Vance', ['E. Vance'],
      'Chief Marine Architect authoring the Phase 2 electrification charter and co-signing ADR-09 telemetry audit invariants.',
      ['architecture', 'lead'], 'reviewed',
      ['src-01', 'src-03', 'src-07'], timestamps(178, 40), 3),
    entity('ent-kenji', 'person', 'Dr. Kenji Sato', ['Kenji Sato'],
      'Thermal Systems Lead overseeing cold-water sea trials, glycol pre-conditioning validation, and cabin heating load budgets.',
      ['thermal', 'battery', 'sea-trials'], 'reviewed',
      ['src-02'], timestamps(122, 22), 2),
    entity('ent-marcus', 'person', 'Marcus Holt', ['M. Holt'],
      'Distributed Telemetry Lead designing the Marrow Pulse 20 Hz CBOR bus and offline NVMe signing buffers.',
      ['telemetry', 'edge', 'security'], 'reviewed',
      ['src-03', 'src-04', 'src-07'], timestamps(95, 19), 3),
    entity('ent-priya', 'person', 'Priya Nair', ['P. Nair'],
      'Utility Liaison coordinating Harbor Grid Substation 4 interconnect headroom and MCS umbilical procurement.',
      ['grid', 'procurement', 'utility'], 'reviewed',
      ['src-03', 'src-10'], timestamps(94, 17), 2),
    entity('ent-hannah', 'person', 'Dr. Hannah Lindqvist', ['H. Lindqvist'],
      'Oceanography Advisor modeling Marrow Narrows winter king-tide ebb currents and hydrodynamic drag curves.',
      ['oceanography', 'hydrodynamics'], 'unreviewed',
      ['src-09'], timestamps(25)),
    entity('ent-marrow-terminal', 'place', 'Marrow Bay Terminal', ['MBT Berth 1'],
      'Primary commuter ferry berth hosting the Cascadia Shore Charger, 1.8 MWh buffer bank, and 11-minute turnaround loop.',
      ['berth', 'terminal', 'charging'], 'reviewed',
      ['src-01', 'src-03', 'src-10'], timestamps(177, 16), 4),
    entity('ent-cedar-slip', 'place', 'Cedar Point Slip', ['Cedar Point Berth'],
      'Eastbound ferry landing requiring seismic piling collar upgrades ahead of automated vacuum mooring installation.',
      ['berth', 'mooring', 'structural'], 'unreviewed',
      ['src-01', 'src-06', 'src-12'], timestamps(176, 3), 3),
    entity('ent-substation4', 'place', 'Harbor Grid Substation 4', ['Substation 4', 'HG-S4'],
      'Utility distribution substation feeding Marrow Bay Terminal with 3.1 MW daytime headroom; transformer T-19 delayed until Nov 2027.',
      ['grid', 'utility', 'bottleneck'], 'disputed',
      ['src-01', 'src-03'], timestamps(96, 8), 2),
    entity('ent-cascadia-charger', 'system', 'Cascadia Shore Charger', ['Cascadia MCS-2400', 'Berth 1 Charger'],
      'High-power liquid-cooled Megawatt Charging System at Marrow Bay Terminal; continuous rating is currently disputed between 2.4 MW charter spec and 1.9 MW harmonic limit.',
      ['mcs', 'charging', 'power'], 'disputed',
      ['src-01', 'src-03', 'src-10'], timestamps(175, 5), 4),
    entity('ent-marrow-pulse', 'system', 'Marrow Pulse Edge Bus', ['RFC-014 Telemetry Bus', 'Pulse CBOR Stream'],
      '20 Hz Ed25519-signed CBOR telemetry fabric over redundant fiber + private 5G with 72h NVMe buffering and <400ms thermal alert SLA.',
      ['telemetry', 'cbor', 'ed25519'], 'reviewed',
      ['src-04', 'src-07'], timestamps(83, 14), 3),
    entity('ent-lfp-pack', 'system', 'Northstar LFP-314Ah Pack', ['4.2 MWh Battery Pack', 'LFP Marine Array'],
      'DNV-certified 4.2 MWh lithium iron phosphate marine propulsion battery with glycol thermal loop and A-60 bulkhead containment.',
      ['battery', 'lfp', 'safety'], 'reviewed',
      ['src-01', 'src-02', 'src-05', 'src-08'], timestamps(174, 12), 4),
    entity('ent-vacuum-mooring', 'system', 'Automated Vacuum Mooring', ['Auto-Mooring Arms'],
      'Hydraulic vacuum pads that cut berth alignment from 2m 40s to 38 seconds, recovering two minutes of megawatt charge dwell per turnaround.',
      ['mooring', 'turnaround'], 'unreviewed',
      ['src-06', 'src-11'], timestamps(53, 11), 2),
    entity('ent-buffer-bank', 'system', 'Terminal Peak-Shaving Buffer', ['1.8 MWh Flywheel Buffer'],
      '1.8 MWh stationary flywheel-assisted dockside battery absorbing fast-charge spikes to prevent Substation 4 peak demand penalties.',
      ['storage', 'peak-shaving', 'grid'], 'reviewed',
      ['src-01', 'src-11'], timestamps(170, 11), 2),
    entity('ent-tide-dispatch', 'concept', 'Tide-Aware Dispatch', ['Dynamic Speed-Curve Optimization'],
      'Hydrodynamic routing policy adjusting propulsion draw against 4.6-knot Marrow Narrows ebb currents to cut peak power 11%.',
      ['dispatch', 'energy-model'], 'unreviewed',
      ['src-09'], timestamps(25)),
    entity('ent-heat-recovery', 'concept', 'Waste-Heat Recovery Loop', ['Glycol Cabin Recovery'],
      'Thermal coupling that reclaims inverter & rapid-charge glycol heat to offset the 148 kW winter cabin heating penalty.',
      ['thermal', 'efficiency'], 'unreviewed',
      ['src-02'], timestamps(121)),
    entity('ent-adr09', 'decision', 'ADR-09 Immutable Telemetry Audit', ['Telemetry Audit Invariant'],
      'Binding architectural decision prohibiting agents from mutating raw calibration logs; all proposed changes enter human review with rationale.',
      ['adr', 'governance', 'audit'], 'reviewed',
      ['src-07'], timestamps(43)),
    entity('ent-margin-ui', 'decision', 'Crossing-Minute SoC Telemetry UI', ['Bridge Headroom Metric'],
      'Crew-facing display convention presenting reserve energy as remaining crossing minutes rather than raw kilowatt-hours.',
      ['ux', 'bridge', 'decision'], 'unreviewed',
      ['src-11', 'src-02'], timestamps(10)),
  ];

  const claims = [
    claim('clm-01', 'ent-solstice',
      'MV Solstice transitions from twin diesel-electric generators to a 4.2 MWh LFP battery pack by Q3 2027.',
      'fact', 'reviewed', cite('src-01', 5),
      ['ent-lfp-pack'], MACBOOK, timestamps(170, 150), { workItemId: 'wrk-101' }),
    claim('clm-02', 'ent-solstice',
      'The vessel runs 18 daily round trips with a strict 11-minute turnaround window at Marrow Bay Terminal.',
      'fact', 'reviewed', cite('src-01', 6),
      ['ent-marrow-terminal', 'ent-cedar-slip'], MACBOOK, timestamps(170, 150), { workItemId: 'wrk-101' }),
    // Conflicting charger ratings: charter vs. grid limit.
    claim('clm-03', 'ent-cascadia-charger',
      'Phase 2 Charter specifies the Cascadia Shore Charger at 2.4 MW continuous output using liquid-cooled MCS couplers.',
      'fact', 'disputed', cite('src-01', 7),
      ['ent-marrow-terminal', 'ent-substation4'], MACBOOK, timestamps(169, 8), { workItemId: 'wrk-101', contradictsClaimIds: ['clm-04'] }),
    claim('clm-04', 'ent-cascadia-charger',
      'Harbor Grid harmonic audit caps Cascadia Shore Charger at 1.9 MW continuous until transformer T-19 commissions in November 2027.',
      'fact', 'disputed', cite('src-03', 6),
      ['ent-substation4', 'ent-priya'], STUDIO, timestamps(92, 8), { workItemId: 'wrk-103', contradictsClaimIds: ['clm-03'] }),
    claim('clm-05', 'ent-buffer-bank',
      'A 1.8 MWh stationary flywheel-assisted battery bank buffers peak demand at Marrow Bay Terminal.',
      'fact', 'reviewed',
      cite('src-01', 'the terminal buffer will pair with a 1.8 MWh stationary flywheel-assisted battery bank.'),
      ['ent-marrow-terminal', 'ent-substation4'], MACBOOK, timestamps(168)),
    claim('clm-06', 'ent-lfp-pack',
      'Glycol pre-conditioning kept cell-to-cell thermal delta below 2.8°C during 2.1 MW cycles in 6.2°C sea water.',
      'fact', 'reviewed', cite('src-02', 5),
      ['ent-kenji', 'ent-solstice'], RESEARCH, timestamps(120, 90)),
    // Disputed winter reserve margin.
    claim('clm-07', 'ent-heat-recovery',
      'Winter auxiliary cabin heating drew 148 kW in fog, dropping reserve SoC margin from 22% to 17.4% (below the 20% charter floor).',
      'fact', 'disputed',
      cite('src-02', 'auxiliary cabin heating drew 148 kW during morning fog crossings, reducing effective state-of-charge reserve margin from 22% to 17.4%.'),
      ['ent-solstice', 'ent-kenji'], RESEARCH, timestamps(119, 14), { contradictsClaimIds: ['clm-08'] }),
    claim('clm-08', 'ent-tide-dispatch',
      'Tide-Aware Dispatch trims peak propulsion draw by 11% on winter runs, potentially restoring reserve SoC margin without hardware retrofit.',
      'hypothesis', 'disputed', cite('src-09', 5),
      ['ent-hannah', 'ent-solstice'], RESEARCH, timestamps(24, 14), { contradictsClaimIds: ['clm-07'] }),
    claim('clm-09', 'ent-substation4',
      'Substation 4 currently holds 3.1 MW of unallocated daytime feeder headroom.',
      'fact', 'reviewed', cite('src-03', 4),
      ['ent-priya'], STUDIO, timestamps(92)),
    claim('clm-10', 'ent-substation4',
      'Utility transformer upgrade T-19 is delayed until November 2027 due to switchgear lead times.',
      'fact', 'reviewed',
      cite('src-03', 'utility transformer upgrade T-19 is delayed until November 2027 due to switchgear lead times.'),
      ['ent-priya', 'ent-cascadia-charger'], STUDIO, timestamps(92)),
    claim('clm-11', 'ent-marrow-pulse',
      'Marrow Pulse streams deterministic 20 Hz CBOR frames over redundant fiber with private 5G fallback.',
      'fact', 'reviewed', cite('src-04', 4),
      ['ent-marcus'], STUDIO, timestamps(80)),
    claim('clm-12', 'ent-marrow-pulse',
      'Edge nodes sign batches with Ed25519 hardware keys and retain 72 hours of local NVMe buffer near Orcas Bluff.',
      'fact', 'reviewed', cite('src-04', 5),
      ['ent-marcus', 'ent-adr09'], STUDIO, timestamps(80)),
    claim('clm-13', 'ent-marrow-pulse',
      'Thermal runaway alerts must reach Shore Operations Desk in under 400 milliseconds end-to-end.',
      'fact', 'reviewed', cite('src-04', 6),
      ['ent-lfp-pack'], STUDIO, timestamps(80)),
    claim('clm-14', 'ent-lfp-pack',
      'Northstar LFP-314Ah prismatic cells pass DNV propagation tests with 4,800 cycles to 80% state-of-health at 1C.',
      'fact', 'unreviewed', cite('src-05', 5),
      ['ent-solstice'], RESEARCH, timestamps(60)),
    claim('clm-15', 'ent-lfp-pack',
      'Borealis Sodium-Ion lacks Coast Guard Subchapter K type approval despite stronger -10°C cold-cranking.',
      'interpretation', 'unreviewed', cite('src-05', 6),
      ['ent-solstice'], RESEARCH, timestamps(60)),
    claim('clm-16', 'ent-cedar-slip',
      'Timber wing-wall pilings at Cedar Point Slip require seismic collar reinforcement before installing mooring arms.',
      'fact', 'reviewed', cite('src-06', 4),
      ['ent-vacuum-mooring'], MACBOOK, timestamps(52)),
    claim('clm-17', 'ent-vacuum-mooring',
      'Automated vacuum mooring cuts berth alignment from 2m 40s to 38 seconds, recovering nearly 2 minutes per turnaround.',
      'fact', 'reviewed', cite('src-06', 5),
      ['ent-cedar-slip', 'ent-cascadia-charger'], MACBOOK, timestamps(52)),
    claim('clm-18', 'ent-adr09',
      'Raw vessel telemetry frames remain immutable in cold object storage while derived summaries feed Shore Operations Desk.',
      'fact', 'reviewed', cite('src-07', 4),
      ['ent-marrow-pulse', 'ent-elena', 'ent-marcus'], MACBOOK, timestamps(43)),
    claim('clm-19', 'ent-adr09',
      'Autonomous agents cannot overwrite raw calibration logs; proposed corrections queue for human review with explicit rationale.',
      'fact', 'reviewed', cite('src-07', 5),
      ['ent-elena', 'ent-marcus'], MACBOOK, timestamps(43)),
    claim('clm-20', 'ent-lfp-pack',
      'Compartment bulkhead B-2 requires A-60 mineral wool insulation and zoned water-mist drenching per battery string.',
      'fact', 'reviewed', cite('src-08', 4),
      ['ent-solstice'], WEB, timestamps(34)),
    claim('clm-21', 'ent-lfp-pack',
      'Off-gassing sensors must activate forced deck exhaust within 1.5 seconds of hydrogen-fluoride threshold detection.',
      'fact', 'reviewed', cite('src-08', 5),
      ['ent-marrow-pulse'], WEB, timestamps(34)),
    claim('clm-22', 'ent-tide-dispatch',
      'December king-tide ebb currents through Marrow Narrows reach 4.6 knots, raising westbound hull drag energy 19%.',
      'fact', 'reviewed', cite('src-09', 4),
      ['ent-hannah', 'ent-solstice'], RESEARCH, timestamps(24)),
    claim('clm-23', 'ent-cascadia-charger',
      'Liquid-cooled MCS umbilical assembly came in 14% below estimate at $312,000 per berth.',
      'fact', 'unreviewed', cite('src-10', 4),
      ['ent-priya', 'ent-marrow-terminal'], MACBOOK, timestamps(17)),
    claim('clm-24', 'ent-cascadia-charger',
      'MCS cable reel articulation requires heated sleeves to avoid ice glaze lockup in freezing spray.',
      'interpretation', 'unreviewed', cite('src-10', 5),
      ['ent-marrow-terminal'], MACBOOK, timestamps(17)),
    claim('clm-25', 'ent-buffer-bank',
      'Nordic operators achieved 99.4% schedule reliability pairing optical pantographs with dockside peak-shaving batteries.',
      'fact', 'reviewed', cite('src-11', 4),
      ['ent-vacuum-mooring'], RESEARCH, timestamps(10)),
    claim('clm-26', 'ent-margin-ui',
      'Bridge energy displays should report state-of-charge headroom in minutes of crossing margin rather than abstract kWh.',
      'interpretation', 'unreviewed',
      cite('src-11', 'crew UI must show live state-of-charge headroom in minutes of crossing margin, not abstract kilowatt-hours.'),
      ['ent-solstice', 'ent-marrow-pulse'], RESEARCH, timestamps(10)),
    claim('clm-27', 'ent-cedar-slip',
      'A 900 kW rooftop solar canopy plus tidal micro-turbine trial could offset 24% of Cedar Point auxiliary terminal load.',
      'hypothesis', 'unreviewed',
      cite('src-12', 'a 900 kW rooftop solar canopy over the Cedar Point holding lanes plus tidal micro-turbine trials could offset 24% of auxiliary terminal load.'),
      ['ent-buffer-bank'], STUDIO, timestamps(2.8)),
    claim('clm-28', 'ent-elena',
      'Elena Vance leads the Phase 2 electrification charter and jointly approved ADR-09 with Marcus Holt.',
      'fact', 'reviewed', cite('src-07', 2, ['src-01', 'src-07']),
      ['ent-solstice', 'ent-marcus', 'ent-adr09'], MACBOOK, timestamps(42)),
    claim('clm-29', 'ent-kenji',
      'Dr. Kenji Sato recommends adopting Waste-Heat Recovery Loop before winter schedules lock.',
      'interpretation', 'unreviewed', cite('src-02', 7),
      ['ent-heat-recovery', 'ent-solstice'], RESEARCH, timestamps(118)),
    claim('clm-30', 'ent-priya',
      'Priya Nair coordinates both Substation 4 feeder upgrades and the $312k MCS umbilical procurement.',
      'fact', 'reviewed', cite('src-03', 2, ['src-03', 'src-10']),
      ['ent-substation4', 'ent-cascadia-charger'], STUDIO, timestamps(16)),
  ];

  const links = [
    link('lnk-01', 'ent-elena', 'architects', 'ent-solstice',
      'Authored Phase 2 Electrification Charter', ['src-01'], 170),
    link('lnk-02', 'ent-solstice', 'powered_by', 'ent-lfp-pack',
      '4.2 MWh Northstar LFP propulsion pack', ['src-01', 'src-05'], 170),
    link('lnk-03', 'ent-solstice', 'berths_at', 'ent-marrow-terminal',
      '11-minute rapid charge turnaround berth', ['src-01'], 170),
    link('lnk-04', 'ent-solstice', 'berths_at', 'ent-cedar-slip',
      'Eastbound landing across Marrow Bay', ['src-01', 'src-06'], 170),
    link('lnk-05', 'ent-marrow-terminal', 'hosts', 'ent-cascadia-charger',
      'Primary MCS shore-power coupler installation', ['src-01', 'src-10'], 168),
    link('lnk-06', 'ent-marrow-terminal', 'buffered_by', 'ent-buffer-bank',
      '1.8 MWh flywheel-assisted peak shaving bank', ['src-01'], 168),
    link('lnk-07', 'ent-substation4', 'feeds', 'ent-cascadia-charger',
      'Feeder supply constrained to 1.9 MW until T-19', ['src-03'], 92),
    link('lnk-08', 'ent-buffer-bank', 'shields', 'ent-substation4',
      'Prevents peak demand surcharges on Substation 4', ['src-01'], 92),
    link('lnk-09', 'ent-priya', 'liaises', 'ent-substation4',
      'Utility interconnect and transformer T-19 tracking', ['src-03'], 92),
    link('lnk-10', 'ent-priya', 'procures', 'ent-cascadia-charger',
      'Liquid-cooled MCS umbilical procurement', ['src-10'], 17),
    link('lnk-11', 'ent-kenji', 'validates', 'ent-lfp-pack',
      'Led cold-water sea trial thermal envelope tests', ['src-02'], 120),
    link('lnk-12', 'ent-kenji', 'proposes', 'ent-heat-recovery',
      'Offsets 148 kW fog cabin heating load', ['src-02'], 119, 'unreviewed'),
    link('lnk-13', 'ent-heat-recovery', 'reclaims_from', 'ent-lfp-pack',
      'Reuses glycol rapid-charge & inverter thermal loop', ['src-02'], 119, 'unreviewed'),
    link('lnk-14', 'ent-marcus', 'designs', 'ent-marrow-pulse',
      'Authored RFC-014 CBOR edge telemetry protocol', ['src-04'], 80),
    link('lnk-15', 'ent-marrow-pulse', 'instruments', 'ent-solstice',
      '20 Hz telemetry & sub-400ms thermal alert stream', ['src-04'], 80),
    link('lnk-16', 'ent-marrow-pulse', 'monitors', 'ent-lfp-pack',
      'Streams cell deltas & off-gassing thresholds', ['src-04', 'src-08'], 34),
    link('lnk-17', 'ent-adr09', 'governs', 'ent-marrow-pulse',
      'Enforces immutable raw frame storage & audit', ['src-07'], 43),
    link('lnk-18', 'ent-elena', 'approved', 'ent-adr09',
      'Co-signed ADR-09 telemetry audit invariant', ['src-07'], 43),
    link('lnk-19', 'ent-marcus', 'approved', 'ent-adr09',
      'Co-signed ADR-09 telemetry audit invariant', ['src-07'], 43),
    link('lnk-20', 'ent-cedar-slip', 'installs', 'ent-vacuum-mooring',
      'Automated mooring following seismic piling collars', ['src-06'], 52),
    link('lnk-21', 'ent-vacuum-mooring', 'extends_dwell', 'ent-cascadia-charger',
      'Recovers 2 minutes of megawatt charging dwell', ['src-06', 'src-11'], 52, 'unreviewed'),
    link('lnk-22', 'ent-hannah', 'models', 'ent-tide-dispatch',
      'Derived 11% drag reduction against 4.6-knot ebb', ['src-09'], 24, 'unreviewed'),
    link('lnk-23', 'ent-tide-dispatch', 'optimizes', 'ent-solstice',
      'Speed-curve policy for winter westbound runs', ['src-09'], 24, 'unreviewed'),
    link('lnk-24', 'ent-margin-ui', 'consumes', 'ent-marrow-pulse',
      'Translates live SoC telemetry to crossing minutes', ['src-11', 'src-04'], 10, 'unreviewed'),
    link('lnk-25', 'ent-margin-ui', 'guides_crew', 'ent-solstice',
      'Bridge situational awareness on winter crossings', ['src-11'], 10, 'unreviewed'),
    link('lnk-26', 'ent-cascadia-charger', 'charges', 'ent-solstice',
      'Megawatt turnaround charging at Berth 1', ['src-01'], 168),
  ];

  const reviews = [
    review('rev-01', 'contradiction', STUDIO, 8,
      'Reconcile Cascadia Shore Charger continuous rating: 2.4 MW charter vs. 1.9 MW Substation 4 harmonic cap',
      'Phase 2 Charter (src-01) budgets 2.4 MW continuous shore charging for the 11-minute turnaround, while Harbor Grid Interconnect Minutes (src-03) cap continuous draw at 1.9 MW until Transformer T-19 commissions in November 2027.',
      ['ent-cascadia-charger', 'clm-03', 'clm-04'], ['src-01', 'src-03'],
      [
        option('adopt-phased-cap', 'Adopt 1.9 MW interim cap + buffer boost',
          'Keep 2.4 MW hardware spec, record 1.9 MW grid limit until Nov 2027, and bridge the 0.5 MW delta with the 1.8 MWh terminal buffer.',
          'Marks clm-04 active interim constraint; clears dispute.'),
        option('supersede-charter', 'Supersede 2.4 MW charter claim',
          'Downgrade clm-03 to superseded and re-plan turnaround dwell around 1.9 MW max charging.',
          'Marks clm-03 superseded; flags schedule review.'),
        option('keep-disputed', 'Keep disputed pending harmonic filter quote',
          'Defer resolution until Priya Nair confirms active harmonic filter cost from vendor.',
          'Leaves claims disputed; adds follow-up note.'),
      ], { workItemId: 'wrk-103' }),
    review('rev-02', 'entity_merge', MACBOOK, 6.5,
      'Merge candidate "Cascadia MCS-2400" into canonical entity "Cascadia Shore Charger"?',
      'Procurement Memo (src-10) mentions "2.4 MW liquid-cooled MCS umbilical assembly" and "Cascadia MCS-2400" as the berth coupler hardware. Automated entity resolution scored 0.91 cosine similarity with "Cascadia Shore Charger".',
      ['ent-cascadia-charger'], ['src-01', 'src-10'],
      [
        option('merge-alias', 'Merge as alias of Cascadia Shore Charger',
          'Consolidate claims and procurement quotes under ent-cascadia-charger while retaining MCS-2400 as an alias.',
          'Adds alias + consolidates 2 procurement claims.'),
        option('keep-separate', 'Keep MCS Umbilical as distinct subsystem',
          'Model the liquid-cooled cable umbilical separately from the power electronics cabinet.',
          'Creates child system entity linked via component_of.'),
      ], { workItemId: 'wrk-105' }),
    review('rev-03', 'source_approval', STUDIO, 3,
      'Approve agent-authored draft "Cedar Point Microgrid Option" (src-12) for indexing?',
      'Connection codex-cli-studio submitted a speculative 900 kW rooftop solar + tidal micro-turbine note. Because trustedDirectAdd is off for exploratory agent notes, owner approval is required before promotion to accepted sources.',
      ['src-12', 'ent-cedar-slip'], ['src-12'],
      [
        option('approve', 'Approve and index into study',
          'Promote src-12 to accepted status and retain hypothesis epistemic labels on extracted claims.',
          'Marks src-12 accepted; queues extraction.'),
        option('reject', 'Hold out of baseline (block)',
          'Keep raw text archived in audit history without promoting to the active knowledge graph.',
          'Marks src-12 blocked; preserves audit trail.'),
      ], { workItemId: 'wrk-109' }),
    review('rev-04', 'directive', RESEARCH, 2.1,
      'Accept directive: Require winter SoC margin mitigation before Phase 2 schedule freeze',
      'Proposed guidance directive pairing Dr. Kenji Sato’s Waste-Heat Recovery recommendation (clm-07) with Dr. Hannah Lindqvist’s Tide-Aware Dispatch model (clm-08) to close the 17.4% reserve margin gap.',
      ['ent-heat-recovery', 'ent-tide-dispatch', 'clm-07', 'clm-08'], ['src-02', 'src-09'],
      [
        option('accept-both', 'Accept directive (pair both mitigations)',
          'Require both Waste-Heat Recovery and Tide-Aware Dispatch in winter simulation sign-off.',
          'Resolves clm-07/clm-08 tension as complementary.'),
        option('software-first', 'Prioritize Tide-Aware Dispatch trial first',
          'Test software speed-curve optimization in sea trials before committing hull plumbing changes.',
          'Marks clm-08 active trial; defers hardware retrofit.'),
        option('reject-directive', 'Reject directive',
          'Dismiss guidance and maintain current 17.4% winter floor review independently.',
          'Closes directive as rejected.'),
      ]),
    review('rev-05', 'directive', MACBOOK, 43,
      'Ratify ADR-09 immutable telemetry storage & human-gated agent corrections',
      'Confirm that all agent workers operate strictly append-only on calibration and sea-trial records.',
      ['ent-adr09', 'ent-marrow-pulse'], ['src-07'],
      [
        option('ratify', 'Ratify ADR-09',
          'Lock immutable storage invariant for all space workers.'),
        option('revise', 'Request revisions',
          'Return to Marcus Holt for narrower scope.'),
      ], { resolution: {
        optionId: 'ratify', note: 'Matches Vellum core audit invariant and USCG inspection expectations.',
        why: 'Raw sensor logs must remain verifiable for Coast Guard Subchapter K audits.',
        resolvedBy: OWNER, resolvedAt: makeIso(41),
      } }),
    review('rev-06', 'disambiguation', RESEARCH, 50,
      'Disambiguate "Marrow Bay Terminal" vs "Cedar Point Slip" berth turnarounds',
      'Ensure the 11-minute charging window attaches solely to Marrow Bay Terminal (Berth 1).',
      ['ent-marrow-terminal', 'ent-cedar-slip'], ['src-01', 'src-06'],
      [
        option('split-berths', 'Keep berths distinct',
          'Attach MCS charging to Marrow Bay Terminal and vacuum mooring pilot to Cedar Point Slip.'),
      ], { resolution: {
        optionId: 'split-berths',
        why: 'Charging infrastructure is only funded for Marrow Bay Berth 1 in Phase 2.',
        resolvedBy: OWNER, resolvedAt: makeIso(48),
      } }),
  ];

  const workItems = [
    work('wrk-111', 'verify_claims', 'queued', 85, 1, ['src-11', 'clm-25', 'clm-26'], 'v1.4.2',
      { checkVerbatimQuotes: true, topic: 'nordic-turnaround' },
      { baseSequence: 412, attempt: 0, available: 0.1, etag: 'etag-412-b9a1' }, timestamps(1.2, 0.2)),
    work('wrk-110', 'compose_summary', 'queued', 60, 1, ['ent-solstice', 'ent-cascadia-charger', 'ent-substation4'], 'v1.4.2',
      { focus: 'winter-turnaround-readiness' },
      { baseSequence: 411, attempt: 0, available: 0.5, etag: 'etag-411-f02e', dependsOn: ['wrk-108'] }, timestamps(2, 0.8)),
    work('wrk-108', 'extract_source', 'leased', 95, 0, ['src-10'], 'v1.4.2',
      { extractEntities: true, extractClaims: true },
      { baseSequence: 410, attempt: 1, available: 0.3, etag: 'etag-410-81cc',
        lease: leaseFields('lease-9d81c4', MACBOOK, 0.08, 11) }, timestamps(0.6, 0.08)),
    work('wrk-107', 'resolve_entities', 'leased', 75, 1, ['ent-lfp-pack', 'src-05', 'src-08'], 'v1.4.2',
      { similarityThreshold: 0.88 },
      { baseSequence: 409, attempt: 1, available: 0.4, etag: 'etag-409-33de',
        lease: leaseFields('lease-4a7e19', RESEARCH, 0.04, 14) }, timestamps(0.9, 0.04)),
    work('wrk-109', 'extract_source', 'needs_review', 70, 0, ['src-12'], 'v1.4.2',
      { gatedReviewId: 'rev-03' },
      { baseSequence: 408, attempt: 1, available: 3, etag: 'etag-408-c120' }, timestamps(3.1, 3)),
    work('wrk-106', 'reprocess_source', 'dead_letter', 90, 1, ['src-08'], 'v1.3.9',
      { reason: 'verbatim-citation-strict-recheck' },
      { baseSequence: 398, attempt: 3, available: 12, etag: 'etag-398-dead',
        errors: [
          failure(1, 16.5, STUDIO,
            'Citation validation failed: proposed quote "A-60 fire bulkhead + 2s exhaust" did not appear verbatim in src-08.', true),
          failure(2, 11.1, STUDIO,
            'Optimistic concurrency conflict: expectedBaseSequence 398 stale against headSequence 405.', true),
          failure(3, 5.2, RESEARCH,
            'Missing required scope read_sources: this worker connection cannot read the text of src-08.', false),
        ] }, timestamps(18, 5.2)),
    work('wrk-105', 'resolve_entities', 'dead_letter', 65, 1, ['src-03', 'src-10'], 'v1.4.0',
      { candidatePair: ['Cascadia MCS-2400', 'Cascadia Shore Charger'] },
      { baseSequence: 401, attempt: 3, available: 9, etag: 'etag-401-dead',
        errors: [
          failure(1, 13.2, MACBOOK,
            'Lease expired before commitWork after 600s without heartbeat.', true),
          failure(2, 9.8, MACBOOK,
            'Auto-merge blocked by policy: entity merge requires owner review (raised rev-02).', true),
          failure(3, 6.4, MACBOOK,
            'Max attempts reached while waiting on unresolved entity merge rev-02.', false),
        ] }, timestamps(14, 6.4)),
    work('wrk-104', 'extract_source', 'done', 80, 0, ['src-09'], 'v1.4.1',
      { extractEntities: true },
      { baseSequence: 402, attempt: 1, available: 26, etag: 'etag-404-99a0', commitSequence: 404 }, timestamps(26, 24)),
    work('wrk-103', 'verify_claims', 'done', 90, 1, ['src-03', 'clm-03', 'clm-04'], 'v1.4.0',
      { detectContradictions: true },
      { baseSequence: 391, attempt: 1, available: 95, etag: 'etag-395-18bf', commitSequence: 395 }, timestamps(95, 92)),
    work('wrk-102', 'extract_source', 'done', 80, 0, ['src-04'], 'v1.3.9',
      { extractEntities: true },
      { baseSequence: 382, attempt: 1, available: 84, etag: 'etag-385-77c2', commitSequence: 385 }, timestamps(84, 80)),
    work('wrk-101', 'extract_source', 'done', 95, 0, ['src-01'], 'v1.3.8',
      { extractEntities: true, extractClaims: true },
      { baseSequence: 360, attempt: 1, available: 180, etag: 'etag-364-110d', commitSequence: 364 }, timestamps(180, 170)),
  ];

  const audit = [
    event(412, 0.04, 'queue.claim', RESEARCH,
      'Claimed entity resolution pass for Northstar LFP pack & Coast Guard thermal notes.',
      { workItemId: 'wrk-107', entityId: 'ent-lfp-pack' },
      {
        connectionId: RESEARCH,
        workItemId: 'wrk-107',
        leaseToken: 'lease-4a7e19',
        attempt: 1,
        baseSequence: 409,
        fencedInputs: ['src-05', 'src-08'],
      },
      { agentClaimed: {
        agentProgram: 'claude-code', agentVersion: '2.1.14', model: 'claude-sonnet-4-6',
        effort: 'medium', toolsUsed: ['queue_claim', 'kb_get_entity'],
      } }),
    event(411, 0.08, 'queue.claim', MACBOOK,
      'Extracting MCS umbilical procurement pricing and icing constraints from src-10.',
      { workItemId: 'wrk-108', sourceId: 'src-10' },
      {
        connectionId: MACBOOK,
        workItemId: 'wrk-108',
        leaseToken: 'lease-9d81c4',
        attempt: 1,
      },
      { agentClaimed: {
        agentProgram: 'claude-code', agentVersion: '2.1.14', model: 'claude-opus-4-6',
        effort: 'high', tokensUsed: 18420,
      } }),
    event(410, 0.35, 'kb.search', RESEARCH,
      'Checking existing thermal containment claims before summarizing winter crossings.',
      { entityId: 'ent-lfp-pack' },
      {
        query: 'bulkhead thermal hydrogen fluoride',
        hitsReturned: 3,
      },
      {
        agentClaimed: { ...sonnet, toolsUsed: ['kb_search'] },
      }),
    event(409, 1.2, 'queue.enqueue', WEB,
      'Queued strict verbatim quote verification on Nordic turnaround claims.',
      { workItemId: 'wrk-111', sourceId: 'src-11' },
      { workItemId: 'wrk-111', priority: 85, depth: 1, instructionVersion: 'v1.4.2' }),
    event(408, 2.1, 'kb.directive.add', RESEARCH,
      'Proposed winter SoC margin mitigation directive pairing heat recovery with Tide-Aware Dispatch.',
      { directiveId: 'dir-04', reviewId: 'rev-04', entityId: 'ent-heat-recovery' },
      { directiveKind: 'guidance', reviewQueued: true, reviewId: 'rev-04' },
      { agentClaimed: { ...sonnet, effort: 'medium', tokensUsed: 9320 } }),
    event(407, 3, 'kb.source.add', STUDIO,
      'Submitted exploratory Cedar Point solar canopy & micro-turbine sizing draft for owner review.',
      { sourceId: 'src-12', reviewId: 'rev-03', workItemId: 'wrk-109' },
      {
        sourceId: 'src-12',
        status: 'pending_review',
        authoredByAgent: true,
        trustedDirectAdd: false,
        contentHash: 'sha256:d772c5e0914a',
      },
      { agentClaimed: {
        agentProgram: 'codex-cli', agentVersion: '0.42.0', model: 'gpt-5.3-codex',
        effort: 'medium', tokensUsed: 14110,
      } }),
    event(406, 5.2, 'queue.dead_letter', RESEARCH,
      'Moved wrk-106 to dead_letter after a non-retryable permission denial on src-08.',
      { workItemId: 'wrk-106', sourceId: 'src-08' },
      {
        attempt: 3,
        maxAttempts: 3,
        requiredScope: 'read_sources',
        retryable: false,
      },
      { outcome: 'rejected', agentClaimed: { ...sonnet } }),
    event(405, 6.4, 'queue.dead_letter', MACBOOK,
      'Dead-lettered entity merge worker wrk-105 after max attempts pending human decision on rev-02.',
      { workItemId: 'wrk-105', reviewId: 'rev-02', entityId: 'ent-cascadia-charger' },
      { attempt: 3, maxAttempts: 3, raisedReviewId: 'rev-02', policy: 'no-auto-merge-without-owner' },
      {
        outcome: 'rejected',
        agentClaimed: { ...opus, tokensUsed: 12050 },
      }),
    event(404, 8, 'queue.commit', STUDIO,
      'Committed Substation 4 harmonic constraint claim and opened contradiction review rev-01 against Phase 2 Charter.',
      { workItemId: 'wrk-103', claimId: 'clm-04', reviewId: 'rev-01' },
      {
        commitSequence: 395,
        checksPassed: ['lease_valid', 'base_sequence_fresh', 'verbatim_quotes_100pct'],
        savedClaimIds: ['clm-04', 'clm-09', 'clm-10'],
        raisedReviewIds: ['rev-01'],
      },
      { agentClaimed: {
        agentProgram: 'codex-cli', agentVersion: '0.42.0', model: 'gpt-5.3-codex',
        effort: 'high', tokensUsed: 24800,
      } }),
    event(403, 10, 'kb.citations.check', RESEARCH,
      'Verified verbatim quote offsets for Nordic turnaround claims before commit.',
      { sourceId: 'src-11', claimId: 'clm-25' },
      { citationsChecked: 2, validCount: 2, invalidCount: 0 },
      { agentClaimed: { ...sonnet } }),
    event(402, 11.1, 'queue.fail', STUDIO,
      'Attempt 2 on wrk-106 rejected due to stale baseSequence during concurrent index rebuild.',
      { workItemId: 'wrk-106', sourceId: 'src-08' },
      { attempt: 2, expectedBaseSequence: 398, actualHeadSequence: 405, retryable: true },
      { outcome: 'rejected', agentClaimed: { ...codex } }),
    event(401, 14, 'index.rebuild', 'system-maintenance',
      'Rebuilt SQLite FTS5 snapshot for personal-lab through headSequence 405.',
      {},
      { indexSequence: 405, documentsIndexed: 60, elapsedMs: 38 }),
    event(400, 16.5, 'queue.fail', STUDIO,
      'Server rejected paraphrased citation on wrk-106; verbatim substring check failed.',
      { workItemId: 'wrk-106', sourceId: 'src-08' },
      { attempt: 1, checkFailed: 'verbatim_quote_mismatch', retryable: true },
      { outcome: 'rejected', agentClaimed: { ...codex, tokensUsed: 8410 } }),
    event(399, 18, 'kb.source.add', WEB,
      'Added MCS umbilical procurement quote memo for berth budgeting.',
      { sourceId: 'src-10' },
      { sourceId: 'src-10', byteLength: 287 }),
    event(398, 21, 'auth.denied', 'unauthenticated',
      'Blocked unauthenticated request to /api/spaces/personal-lab/sources under fail-closed allowlist.',
      {},
      {
        reason: 'missing_bearer_or_session',
        allowlistPolicy: 'single-user-fail-closed',
        remoteIpMasked: '203.0.113.x',
      },
      { outcome: 'rejected', principalId: 'unknown-caller' }),
    event(397, 24, 'queue.commit', RESEARCH,
      'Extracted Marrow Narrows winter current drag model and Tide-Aware Dispatch hypothesis from src-09.',
      { workItemId: 'wrk-104', sourceId: 'src-09', entityId: 'ent-tide-dispatch' },
      {
        commitSequence: 404,
        savedEntityIds: ['ent-hannah', 'ent-tide-dispatch'],
        savedClaimIds: ['clm-08', 'clm-22'],
        checksPassed: ['lease_valid', 'verbatim_quotes_100pct'],
      },
      { agentClaimed: { ...sonnet, effort: 'medium', tokensUsed: 15620 } }),
    event(396, 28.5, 'kb.evidence', MACBOOK,
      'Assembled fenced evidence bundle for winter crossing reserve SoC margin analysis.',
      { entityId: 'ent-solstice' },
      { query: 'winter reserve SoC margin cabin heating', claimsBundled: 4, fencedPassages: 4 },
      { agentClaimed: { ...opus, toolsUsed: ['kb_evidence'] } }),
    event(395, 34, 'kb.source.add', WEB,
      'Recorded Coast Guard A-60 thermal containment briefing.',
      { sourceId: 'src-08' },
      { sourceId: 'src-08', status: 'accepted' }),
    event(394, 41, 'review.resolve', WEB,
      'Raw sensor logs must remain verifiable for Coast Guard Subchapter K audits.',
      { reviewId: 'rev-05', entityId: 'ent-adr09' },
      { optionId: 'ratify', resolvedBy: OWNER }),
    event(393, 43, 'kb.source.add', MACBOOK,
      'Captured ADR-09 immutable telemetry storage decision record.',
      { sourceId: 'src-07', entityId: 'ent-adr09' },
      { sourceId: 'src-07', idempotentReplay: false },
      { agentClaimed: { ...opus } }),
    event(392, 48, 'review.resolve', WEB,
      'Charging infrastructure is only funded for Marrow Bay Berth 1 in Phase 2.',
      { reviewId: 'rev-06', entityId: 'ent-marrow-terminal' },
      { optionId: 'split-berths', resolvedBy: OWNER }),
    event(391, 52, 'kb.connections.read', MACBOOK,
      'Mapped berth turnaround dependencies between Cedar Point Slip and Cascadia Shore Charger.',
      { entityId: 'ent-cedar-slip' },
      { incomingCount: 1, outgoingCount: 1 }),
    event(390, 60, 'kb.source.add', RESEARCH,
      'Added supplier cell benchmark comparing Northstar LFP-314Ah against Borealis Sodium-Ion.',
      { sourceId: 'src-05' },
      { sourceId: 'src-05', authoredByAgent: true },
      { agentClaimed: { ...sonnet } }),
    event(389, 78, 'queue.commit', STUDIO,
      'Replayed commit idempotency key after transient network timeout on wrk-102.',
      { workItemId: 'wrk-102', sourceId: 'src-04' },
      { commitSequence: 385, idempotencyKey: 'idem-wrk102-1', replayed: true },
      { outcome: 'idempotent_replay', agentClaimed: { ...codex } }),
    event(388, 80, 'queue.commit', STUDIO,
      'Extracted Marrow Pulse 20 Hz CBOR bus and Ed25519 buffering specs from RFC-014.',
      { workItemId: 'wrk-102', sourceId: 'src-04', entityId: 'ent-marrow-pulse' },
      {
        commitSequence: 385,
        savedClaimIds: ['clm-11', 'clm-12', 'clm-13'],
        checksPassed: ['lease_valid', 'verbatim_quotes_100pct'],
      },
      { agentClaimed: { ...codex, tokensUsed: 19240 } }),
    event(387, 82, 'queue.heartbeat', STUDIO,
      'Extended lease while cross-checking RFC-014 alert latency claims.',
      { workItemId: 'wrk-102' },
      { extendSeconds: 300, attempt: 1 }),
    event(386, 120, 'kb.source.read_passage', RESEARCH,
      'Fetched fenced passage from Dec 14 sea trials to verify 148 kW cabin heating draw.',
      { sourceId: 'src-02', claimId: 'clm-07' },
      { matched: true, fencedWithUntrustedDelimiter: true }),
    event(385, 170, 'queue.commit', MACBOOK,
      'Initial Phase 2 Charter extraction establishing MV Solstice, Marrow Bay Terminal, and Cascadia Shore Charger.',
      { workItemId: 'wrk-101', sourceId: 'src-01', entityId: 'ent-solstice' },
      {
        commitSequence: 364,
        savedEntityIds: ['ent-solstice', 'ent-elena', 'ent-marrow-terminal', 'ent-cascadia-charger'],
        savedClaimIds: ['clm-01', 'clm-02', 'clm-03', 'clm-05'],
      },
      { agentClaimed: { ...opus, effort: 'high', tokensUsed: 27410 } }),
  ];

  return {
    space: study('Marrow Bay Study',
      'Ferry electrification, shore-power megawatt charging, battery thermal envelopes, and distributed telemetry architecture across Marrow Bay.',
      'private', 412, 720, 0.2),
    sources, rawContents, entities, claims, links, reviews, workItems, audit,
  };
}

function buildHarborResearchDataset(): SpaceDataset {
  const rawContents = {
    'hsrc-01':
      'PUGET MARINE TARIFF SCHEDULE 44-E\n\n' +
      'Off-peak maritime rapid charging between 22:00 and 05:30 qualifies for a 38% demand-charge rebate when paired with automated load shedding.\n' +
      'Peak coincident demand charges remain the largest operational cost driver for commuter routes.',
    'hsrc-02':
      'BAINBRIDGE BERTH SHORE-POWER RETROFIT NOTES\n\n' +
      'Standardized MCS mechanical couplers reduce crew training overhead across multi-vessel fleets.\n' +
      'Port Authority favors open OCPP 2.1 telemetry bridges for tariff settlement.',
    'hsrc-03':
      'OLYMPIC FERRY BATTERY RECYCLING MEMORANDUM\n\n' +
      'Second-life LFP marine modules retain 78% capacity after retirement and serve well as stationary dockside peak-shaving banks.',
    'hsrc-04':
      'REGIONAL GRID HARMONICS BULLETIN 2026-Q4\n\n' +
      'Active front-end inverters keep total harmonic distortion below 3.2% even on older 13.8 kV coastal feeders.',
  };

  const { study, source, entity, cite, claim, link, review, work, event } =
    seed('harbor-research', 'haud', rawContents);

  const sources = [
    source('hsrc-01', 'document', 'Puget Marine Tariff Schedule 44-E',
      'tariffs/schedule-44e.md',
      'Off-peak maritime rapid charging qualifies for 38% demand-charge rebate with automated load shedding.',
      WEB, 'sha256:aa10b4c9', 90),
    source('hsrc-02', 'note', 'Bainbridge Berth Shore-Power Retrofit Notes',
      'notes/bainbridge-berth.md',
      'Standardized MCS couplers cut crew training overhead; Port Authority favors OCPP 2.1 bridges.',
      MACBOOK, 'sha256:bb21d8f3', 64),
    source('hsrc-03', 'article', 'Olympic Ferry Battery Recycling Memorandum',
      'research/second-life-lfp.md',
      'Second-life LFP marine modules retain 78% capacity and serve as dockside peak-shaving banks.',
      RESEARCH, 'sha256:cc32e7a1', 32, { authoredByAgent: true }),
    source('hsrc-04', 'clip', 'Regional Grid Harmonics Bulletin 2026-Q4',
      'https://puget-grid.example/harmonics-2026-q4',
      'Active front-end inverters keep THD under 3.2% on 13.8 kV coastal feeders.',
      WEB, 'sha256:dd43f0b2', 12),
  ];

  const entities = [
    entity('hent-tariff', 'concept', 'Tariff Schedule 44-E', ['Maritime Off-Peak Rebate'],
      'Regional utility rate offering 38% demand-charge rebates for automated off-peak maritime charging.',
      ['tariff', 'grid'], 'reviewed',
      ['hsrc-01'], timestamps(88)),
    entity('hent-bainbridge', 'place', 'Bainbridge Berth', ['Bainbridge Terminal'],
      'Neighboring commuter berth standardizing on MCS couplers and OCPP 2.1 settlement bridges.',
      ['berth', 'standards'], 'reviewed',
      ['hsrc-02'], timestamps(62)),
    entity('hent-ocpp', 'system', 'OCPP 2.1 Settlement Bridge', ['Port OCPP Gateway'],
      'Open charging telemetry bridge favored by Port Authority for utility tariff reconciliation.',
      ['protocol', 'charging'], 'unreviewed',
      ['hsrc-02'], timestamps(62)),
    entity('hent-secondlife', 'project', 'Second-Life Dockside Storage', ['Retired Marine LFP Reuse'],
      'Circular storage program repurposing 78% SoH marine LFP packs for terminal peak shaving.',
      ['battery', 'storage'], 'unreviewed',
      ['hsrc-03'], timestamps(30)),
    entity('hent-afe', 'system', 'Active Front-End Inverter', ['AFE Harmonic Filter'],
      'Power electronics stage keeping total harmonic distortion under 3.2% on legacy coastal feeders.',
      ['harmonics', 'power'], 'reviewed',
      ['hsrc-04'], timestamps(11)),
    entity('hent-mcs-std', 'decision', 'Fleet MCS Coupler Standard', ['Unified MCS Policy'],
      'Regional preference for standardized MCS couplers to cut crew cross-training overhead.',
      ['standard', 'mcs'], 'reviewed',
      ['hsrc-02'], timestamps(60)),
  ];

  const claims = [
    claim('hclm-01', 'hent-tariff',
      'Off-peak maritime rapid charging qualifies for a 38% demand-charge rebate with automated load shedding.',
      'fact', 'reviewed', cite('hsrc-01', 3),
      ['hent-ocpp'], WEB, timestamps(88)),
    claim('hclm-02', 'hent-mcs-std',
      'Standardized MCS couplers reduce crew training overhead across multi-vessel commuter fleets.',
      'interpretation', 'reviewed', cite('hsrc-02', 3),
      ['hent-bainbridge'], MACBOOK, timestamps(62)),
    claim('hclm-03', 'hent-secondlife',
      'Retired marine LFP modules retain 78% capacity and work well as stationary dockside peak-shaving banks.',
      'fact', 'unreviewed', cite('hsrc-03', 3),
      ['hent-tariff'], RESEARCH, timestamps(30)),
    claim('hclm-04', 'hent-afe',
      'Active front-end inverters hold total harmonic distortion under 3.2% on 13.8 kV coastal feeders.',
      'fact', 'reviewed', cite('hsrc-04', 3),
      ['hent-bainbridge'], WEB, timestamps(11)),
  ];

  const links = [
    link('hlnk-01', 'hent-bainbridge', 'adopts', 'hent-mcs-std',
      'Unified crew training across berths', ['hsrc-02'], 60),
    link('hlnk-02', 'hent-bainbridge', 'uses', 'hent-ocpp',
      'Tariff telemetry settlement bridge', ['hsrc-02'], 60, 'unreviewed'),
    link('hlnk-03', 'hent-ocpp', 'settles', 'hent-tariff',
      'Automates 44-E off-peak rebate verification', ['hsrc-01', 'hsrc-02'], 55, 'unreviewed'),
    link('hlnk-04', 'hent-secondlife', 'captures_rebate', 'hent-tariff',
      'Peak-shaving reduces coincident demand charges', ['hsrc-01', 'hsrc-03'], 30, 'unreviewed'),
    link('hlnk-05', 'hent-afe', 'stabilizes', 'hent-bainbridge',
      'Keeps coastal feeder THD under 3.2%', ['hsrc-04'], 11),
  ];

  const reviews = [
    review('hrev-01', 'directive', RESEARCH, 9,
      'Cross-link Active Front-End Inverter harmonic specs into Marrow Bay Study?',
      'Bulletin 2026-Q4 indicates AFE inverters hold THD < 3.2% on 13.8 kV feeders, which may unlock Marrow Bay Substation 4 headroom.',
      ['hent-afe'], ['hsrc-04'],
      [
        option('cite-afe', 'Promote reference note',
          'Record approved cross-study citation pointer.'),
        option('keep-local', 'Keep scoped to Harbor Research',
          'Do not cross-reference until utility review.'),
      ]),
  ];

  const workItems = [
    work('hwrk-01', 'verify_claims', 'queued', 70, 0, ['hsrc-04'], 'v1.4.2',
      { checkVerbatimQuotes: true },
      { baseSequence: 108, attempt: 0, available: 1, etag: 'etag-108-a1' }, timestamps(2, 1)),
    work('hwrk-02', 'extract_source', 'done', 80, 0, ['hsrc-01'], 'v1.4.1',
      {},
      { baseSequence: 102, attempt: 1, available: 90, etag: 'etag-104-b2', commitSequence: 104 }, timestamps(90, 88)),
  ];

  const audit = [
    event(108, 9, 'kb.directive.add', RESEARCH,
      'Suggested linking AFE harmonic findings to Marrow Bay Study Substation 4 investigation.',
      { reviewId: 'hrev-01', entityId: 'hent-afe' },
      { reviewId: 'hrev-01' },
      { agentClaimed: { ...sonnet } }),
    event(107, 12, 'kb.source.add', WEB,
      'Clipped Regional Grid Harmonics Bulletin 2026-Q4 for feeder comparison.',
      { sourceId: 'hsrc-04' },
      { sourceId: 'hsrc-04' }),
  ];

  return {
    space: study('Harbor Research',
      'Regional Puget Sound utility tariffs, berth lease covenants, and shore-power standards across neighboring crossings.',
      'shared', 108, 500, 5),
    sources, rawContents, entities, claims, links, reviews, workItems, audit,
  };
}

export function createSyntheticStore() {
  const datasets = new Map([buildPersonalLabDataset(), buildHarborResearchDataset()]
    .map((ds) => [ds.space.spaceId, ds]));

  const owner = { tenantId: TENANT, principalId: OWNER };
  const openedAt = Date.now();
  const connectionTime = (hoursAgo: number) => new Date(openedAt - hoursAgo * 3600_000).toISOString();
  const expiresAt = connectionTime(-24 * 24);
  const connections = new Map(
    [
      { ...newConnectionRecord(owner, {
        connectionId: 'conn_demo_claude', kind: 'oauth', name: 'Claude',
        clientOrigin: 'https://claude.ai', clientLabel: 'Claude', expiresAt,
        spacePermissions: { 'personal-lab': 'worker+companion', 'harbor-research': 'read' },
      }, connectionTime(24 * 6)), sessionGeneration: 2, reconnectedAt: connectionTime(24), lastUsedAt: connectionTime(2) },
      newConnectionRecord(owner, {
        connectionId: 'conn_demo_chatgpt', kind: 'oauth', name: 'ChatGPT',
        clientOrigin: 'https://chatgpt.com', clientLabel: 'ChatGPT', expiresAt,
        spacePermissions: { 'personal-lab': 'read' },
      }, connectionTime(24 * 6)),
    ].map((record) => [record.connectionId, record]),
  );

  function getConnection(connectionId: string): McpConnectionRecord {
    const record = connections.get(connectionId);
    if (!record) throw new ConnectionError(404, 'Connection not found');
    return record;
  }

  let idCounter = 500;

  const session: SessionInfo = {
    authenticated: true,
    mode: 'synthetic',
    allowlistMode: 'single-user-fail-closed',
    principal: {
      tenantId: TENANT,
      principalId: OWNER,
      displayName: 'Mason Allen',
      authMethod: 'microsoft',
      connectionId: WEB,
      federated: {
        provider: 'microsoft',
        issuer: 'https://login.microsoftonline.com/common/v2.0',
        subject: 'oid-mason-allowlisted',
      },
      allowedSpaces: ['*'],
      scopes: [
        'read',
        'read_sources',
        'add_source',
        'suggest',
        'queue_read',
        'queue_work',
        'queue_admin',
        'audit_read',
        'review_answer',
        'review_decide',
        'admin',
      ],
      trustedDirectAdd: true,
    },
    providers: [
      {
        provider: 'microsoft',
        label: 'Microsoft Entra ID',
        configured: true,
        primary: true,
        statusNote: 'Active primary identity · OIDC + PKCE',
      },
      {
        provider: 'google',
        label: 'Google Workspace',
        configured: false,
        statusNote: 'Ready to connect',
      },
      {
        provider: 'apple',
        label: 'Sign in with Apple',
        configured: false,
        statusNote: 'Ready to connect',
      },
    ],
    tokens: [
      {
        connectionId: MACBOOK,
        label: 'Claude Code — MacBook Pro',
        hashPrefix: 'sha256:8f41c2…e91a',
        allowedSpaces: ['personal-lab', 'harbor-research'],
        scopes: ['read', 'read_sources', 'add_source', 'suggest', 'queue_read', 'queue_work', 'audit_read'],
        dailyItemQuota: 250,
        trustedDirectAdd: true,
        enabled: true,
        createdAt: makeIso(340),
        lastUsedAt: makeIso(0.08),
      },
      {
        connectionId: STUDIO,
        label: 'Codex CLI — Studio Workstation',
        hashPrefix: 'sha256:3d90a7…41bc',
        allowedSpaces: ['personal-lab'],
        scopes: ['read', 'read_sources', 'add_source', 'suggest', 'queue_read', 'queue_work'],
        dailyItemQuota: 150,
        trustedDirectAdd: false,
        enabled: true,
        createdAt: makeIso(210),
        lastUsedAt: makeIso(3.0),
      },
      {
        connectionId: RESEARCH,
        label: 'Background Research Worker (Scoped)',
        hashPrefix: 'sha256:b712e4…08fd',
        allowedSpaces: ['personal-lab', 'harbor-research'],
        scopes: ['read', 'suggest', 'queue_read', 'queue_work'],
        dailyItemQuota: 100,
        trustedDirectAdd: false,
        enabled: true,
        createdAt: makeIso(150),
        lastUsedAt: makeIso(0.04),
      },
    ],
  };

  function getDataset(spaceId: string): SpaceDataset {
    const dataset = datasets.get(spaceId);
    if (!dataset) throw new Error('Study space unavailable.');
    return dataset;
  }

  function computeQueueStats(ds: SpaceDataset): QueueStats {
    const counts = { queued: 0, leased: 0, done: 0, needsReview: 0, deadLetter: 0, cancelled: 0 };
    let oldestQueuedAt: string | null = null;
    for (const { status, createdAt } of ds.workItems) {
      if (status === 'needs_review') counts.needsReview++;
      else if (status === 'dead_letter') counts.deadLetter++;
      else counts[status]++;
      if (status === 'queued' && (!oldestQueuedAt || createdAt < oldestQueuedAt)) oldestQueuedAt = createdAt;
    }
    return { spaceId: ds.space.spaceId, ...counts, oldestQueuedAt };
  }

  // All demo mutations below are successful actions by the viewer owner.
  function appendAudit(
    { space, audit }: SpaceDataset,
    { action, why, subjectIds, serverSeen }: Pick<AuditEntry, 'action' | 'why' | 'subjectIds' | 'serverSeen'>,
    ts = new Date().toISOString(),
  ): string {
    const sequence = ++space.headSequence;
    space.indexSequence = sequence;
    space.updatedAt = ts;
    const id = `aud-${sequence}`;
    audit.unshift({
      tenantId: TENANT, spaceId: space.spaceId, id, sequence, ts,
      action, principalId: OWNER, connectionId: WEB, why, subjectIds, outcome: 'ok', serverSeen,
    });
    return id;
  }

  function recordSource(
    ds: SpaceDataset, source: SourceRecord, text: string, type?: 'extract_text' | 'extract_source',
  ): string | undefined {
    ds.sources.unshift(source);
    ds.rawContents[source.id] = text;
    if (!type) return;

    const id = `wrk-${++idCounter}`;
    ds.workItems.unshift({
      tenantId: TENANT,
      spaceId: source.spaceId,
      id,
      type,
      status: 'queued',
      priority: 85,
      depth: 0,
      inputRefs: [source.id],
      instructionVersion: 'v1.4.2',
      payload: type === 'extract_text' ? {
        sourceId: source.id,
        sha256: source.contentHash,
        mimeType: source.mimeType,
        originalFilename: source.originalFilename,
        byteSize: source.byteLength,
        extractionHint: 'ocr',
      } : { extractEntities: true, extractClaims: true },
      dependsOn: [],
      baseSequence: ds.space.headSequence,
      attempt: 0,
      maxAttempts: 3,
      availableAt: source.createdAt,
      etag: `etag-${ds.space.headSequence + 1}-new`,
      createdBy: OWNER,
      createdAt: source.createdAt,
      updatedAt: source.createdAt,
      errors: [],
    });
    return id;
  }

  // One immutable Blob and at most one URL per file for this in-memory study.
  const originals = new Map<string, { blob: Blob; url?: string }>();

  function storeFile(
    input: UploadFileInput, bytes: Uint8Array<ArrayBuffer>, hash: string, createdAt: string,
  ): AddFileSourceResult {
    const ds = getDataset(input.spaceId);
    const mimeType = fileMime(input.file);
    const { text, pages } = extractDemoText(bytes, mimeType);
    const id = `src-${++idCounter}`;
    const base = `${TENANT}/${input.spaceId}/sources/${id}`;
    const trimmed = text.trim();
    const ready = Boolean(trimmed);
    const source: SourceRecord = {
      tenantId: TENANT,
      spaceId: input.spaceId,
      id,
      title: input.title?.trim() || input.file.name,
      kind: 'document',
      origin: input.file.name,
      ...webSourceMetadata(input),
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: WEB,
      contentHash: hash,
      byteLength: bytes.byteLength,
      blobRef: base + '/original',
      originalBlobRef: base + '/original',
      textBlobRef: ready ? base + '/text.txt' : undefined,
      originalFilename: input.file.name,
      mimeType,
      extractionStatus: ready ? 'ready' : 'needs_ocr',
      extractionMethod: !ready ? 'none' : pages ? 'pdf_text_layer' : 'backend_parser',
      pages,
      pageCount: pages?.length,
      preview: trimmed.slice(0, 180).replace(/\n+/g, ' · '),
      createdAt,
    };
    const safeType = isRasterImage(mimeType) || mimeType === 'application/pdf' ? mimeType : 'application/octet-stream';
    originals.set(base + '/original', { blob: new Blob([bytes], { type: safeType }) });
    const workItemType = input.autoEnqueue === false ? undefined : ready ? 'extract_source' : 'extract_text';
    const workItemId = recordSource(ds, source, text, workItemType);
    const auditEntryId = appendAudit(ds, {
      action: 'kb.source.upload_file',
      why: input.why.trim(),
      subjectIds: { sourceId: id, workItemId },
      serverSeen: {
        mimeType, sha256: hash, byteSize: bytes.length,
        extractionStatus: source.extractionStatus, originalFilename: source.originalFilename,
      },
    }, createdAt);
    return { source, workItemId, workItemType, idempotentReplay: false, auditEntryId };
  }

  for (const [index, seed] of demoFiles.entries()) {
    const bytes = Uint8Array.from(atob(seed.data.split(',')[1]), (char) => char.charCodeAt(0));
    storeFile({
      spaceId: 'personal-lab',
      file: new File([bytes], seed.name, { type: seed.mime }),
      title: seed.title,
      why: seed.why,
      autoEnqueue: isRasterImage(seed.mime),
    }, bytes, seed.hash, makeIso(0.2 - index * 0.1));
  }

  return {
    getSession(): SessionInfo {
      return session;
    },

    listSpaces(): SpaceRecord[] {
      return Array.from(datasets.values(), (d) => ({ ...d.space }));
    },

    listConnections(): McpConnectionRecord[] {
      return structuredClone([...connections.values()]);
    },

    updateConnectionGrants(connectionId: string, input: Omit<UpdateConnectionGrantsInput, 'connectionId'>): McpConnectionRecord {
      const previous = getConnection(connectionId);
      connectionReason(input.why, 'Change connection permissions');
      const record = updatedConnection(previous, { ...input, connectionId }, new Date().toISOString());
      for (const spaceId of Object.keys(record.spacePermissions)) {
        if (!datasets.has(spaceId)) throw new ConnectionError(400, 'Invalid space in permissions');
      }
      connections.set(connectionId, record);
      return structuredClone(record);
    },

    revokeConnection(connectionId: string, why?: string): McpConnectionRecord {
      const previous = getConnection(connectionId);
      connectionReason(why, 'Revoke connection');
      if (previous.status === 'revoked') return structuredClone(previous);
      const at = new Date().toISOString();
      const record = { ...previous, status: 'revoked' as const, updatedAt: at, revokedAt: at };
      connections.set(connectionId, record);
      return structuredClone(record);
    },

    async createSpace(input: CreateSpaceInput): Promise<SpaceRecord> {
      const space = newSpaceRecord(session.principal!, input, new Date().toISOString());
      if (datasets.has(space.spaceId)) throw new SpaceCreationError(409, 'Space already exists');
      datasets.set(space.spaceId, {
        space, sources: [], rawContents: Object.create(null), entities: [], claims: [], links: [],
        reviews: [], workItems: [],
        audit: [{
          tenantId: TENANT, spaceId: space.spaceId, id: 'aud-0', sequence: 0, ts: space.createdAt,
          action: 'space.create', principalId: OWNER, connectionId: WEB, why: SPACE_CREATED_REASON,
          subjectIds: {}, outcome: 'ok', serverSeen: {},
        }],
      });
      return structuredClone(space);
    },

    getOverview(spaceId: string): ViewerOverviewResponse {
      const ds = getDataset(spaceId);
      const openReviews = ds.reviews.filter((r) => r.status === 'open').length;
      return {
        space: { ...ds.space },
        counts: {
          sources: ds.sources.length,
          entities: ds.entities.length,
          claims: ds.claims.length,
          links: ds.links.length,
          openReviews,
          auditEntries: ds.audit.length,
        },
        queue: computeQueueStats(ds),
        recentAudit: ds.audit.slice(0, 6),
      };
    },

    getGraph(spaceId: string): GraphResponse {
      const ds = getDataset(spaceId);
      const claimCountByEntity = claimCounts(ds.claims);
      return {
        spaceId: ds.space.spaceId,
        nodes: ds.entities.map((e) => ({
          id: e.id,
          kind: e.kind,
          name: e.name,
          summary: e.summary,
          tags: e.tags,
          reviewState: e.reviewState,
          claimCount: claimCountByEntity.get(e.id) ?? 0,
          sourceCount: e.derivedFrom.length,
        })),
        edges: ds.links.map((l) => ({
          id: l.id,
          from: l.fromEntityId,
          to: l.toEntityId,
          relation: l.relation,
          reason: l.reason,
        })),
      };
    },

    search(
      spaceId: string,
      query: string,
      opts?: { kinds?: SearchHitItem['kind'][]; limit?: number },
    ): SearchResponse {
      const started = performance.now();
      const ds = getDataset(spaceId);
      const q = query.trim().toLowerCase();
      const kinds = opts?.kinds;
      const limit = opts?.limit ?? 30;
      const wants = (kind: SearchHitItem['kind']) => !kinds?.length || kinds.includes(kind);
      const tokens = q.split(/\s+/);
      function scoreText(text: string) {
        const lower = text.toLowerCase();
        let score = 0;
        for (const token of tokens) {
          if (lower.startsWith(token)) score += 3;
          else if (lower.includes(token)) score += 1.5;
        }
        return score;
      }

      // Preserve dataset order for ties. Empty queries don't need to read or
      // concatenate the raw source bodies, which can be much larger than previews.
      const hits: SearchHitItem[] = [];
      if (wants('entity')) {
        for (const e of ds.entities) {
          const score = q ? scoreText(`${e.name} ${e.aliases.join(' ')} ${e.summary} ${e.tags.join(' ')} ${e.kind}`) : 1;
          if (!score) continue;
          hits.push({
            kind: 'entity', id: e.id, title: e.name, snippet: e.summary,
            rank: score + (q && e.name.toLowerCase().includes(q) ? 4 : 0),
            entityKind: e.kind, reviewState: e.reviewState, sourceIds: e.derivedFrom,
          });
        }
      }
      if (wants('claim')) {
        for (const c of ds.claims) {
          const rank = q ? scoreText(`${c.statement} ${c.quotes.map((qt) => qt.quote).join(' ')} ${c.status} ${c.reviewState}`) : 1;
          if (!rank) continue;
          hits.push({
            kind: 'claim', id: c.id, title: c.statement, snippet: c.quotes[0]?.quote ?? c.statement,
            rank, reviewState: c.reviewState, sourceIds: c.derivedFrom,
          });
        }
      }
      if (wants('source')) {
        for (const s of ds.sources) {
          const rank = q ? scoreText(`${s.title} ${s.preview} ${s.origin} ${ds.rawContents[s.id] ?? ''}`) : 1;
          if (!rank) continue;
          hits.push({
            kind: 'source', id: s.id, title: s.title, snippet: s.preview,
            rank, reviewState: s.status, sourceIds: [s.id],
            url: s.url, capturedAt: s.capturedAt,
          });
        }
      }

      hits.sort((a, b) => b.rank - a.rank);

      return {
        spaceId: ds.space.spaceId,
        query,
        hits: hits.slice(0, limit),
        totalMatched: hits.length,
        hasMore: hits.length > limit,
        confidence: hits.length ? 'low' : 'none',
        hasStrongEvidence: false,
        abstentionRecommended: true,
        abstentionReason: 'Synthetic preview only',
        indexSequence: ds.space.indexSequence,
        headSequence: ds.space.headSequence,
        elapsedMs: Math.max(1, Math.round(performance.now() - started)),
      };
    },

    listSources(spaceId: string): { sources: SourceRecord[] } {
      const ds = getDataset(spaceId);
      return { sources: [...ds.sources] };
    },

    getSource(spaceId: string, sourceId: string): { source: SourceRecord; rawContent: string } | null {
      const ds = getDataset(spaceId);
      const source = ds.sources.find((s) => s.id === sourceId);
      if (!source) return null;
      return { source, rawContent: ds.rawContents[sourceId] ?? source.preview };
    },

    async uploadFileSource(input: UploadFileInput): Promise<AddFileSourceResult> {
      const issue = fileProblem(input.file);
      if (issue) throw new Error(issue);
      if (!input.why.trim()) throw new Error('An audit rationale is required.');
      const bytes = new Uint8Array(await input.file.arrayBuffer());
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
      return storeFile(input, bytes, hash, new Date().toISOString());
    },

    getSourceFileUrl(spaceId: string, sourceId: string, inline = false): string {
      const source = getDataset(spaceId).sources.find((s) => s.id === sourceId);
      const original = source?.originalBlobRef && originals.get(source.originalBlobRef);
      if (!original) throw new Error('Original file unavailable.');
      if (inline && original.blob.type === 'application/octet-stream') throw new Error('Download only.');
      return original.url ??= URL.createObjectURL(original.blob);
    },

    releaseOriginals(): void {
      for (const original of originals.values()) {
        if (original.url) URL.revokeObjectURL(original.url);
      }
      originals.clear();
    },

    addSource(input: AddSourceInput): AddSourceResult {
      const ds = getDataset(input.spaceId);
      const sourceId = `src-${++idCounter}`;
      const now = new Date().toISOString();
      const source: SourceRecord = {
        tenantId: TENANT,
        spaceId: ds.space.spaceId,
        id: sourceId,
        title: input.title.trim(),
        kind: input.kind ?? 'note',
        origin: input.origin?.trim() || `manual://${sourceId}`,
        ...webSourceMetadata(input),
        status: 'accepted',
        authoredByAgent: Boolean(input.authoredByAgent),
        addedBy: OWNER,
        connectionId: WEB,
        contentHash: `sha256:${idCounter.toString(16)}a94e`,
        byteLength: utf8Length(input.content),
        blobRef: `blobs/${ds.space.spaceId}/${sourceId}.txt`,
        preview: input.content.trim().slice(0, 180),
        createdAt: now,
      };
      const type = input.autoEnqueueExtract === false ? undefined : 'extract_source';
      const workItemId = recordSource(ds, source, input.content, type);

      const auditEntryId = appendAudit(ds, {
        action: 'kb.source.add',
        why: input.why.trim() || `Added source "${source.title}" from Human Viewer.`,
        subjectIds: { sourceId, workItemId },
        serverSeen: {
          sourceId,
          byteLength: source.byteLength,
          autoEnqueuedWorkItem: workItemId ?? null,
        },
      });

      return { source, workItemId, idempotentReplay: false, auditEntryId };
    },

    listEntities(spaceId: string): { entities: EntityRecord[] } {
      const ds = getDataset(spaceId);
      return { entities: [...ds.entities] };
    },

    getEntityPage(spaceId: string, entityId: string, maxBytes?: number): EntityPageResult {
      const ds = getDataset(spaceId);
      const entity = ds.entities.find(e => e.id === entityId);
      if (!entity) return { status: 'not_found' };
      const claims = ds.claims.filter(c => c.subjectEntityId === entityId);
      const links = ds.links.filter(l => l.fromEntityId === entityId || l.toEntityId === entityId);
      const subjects = new Set([entityId, ...claims.map(c => c.id), ...links.map(l => l.id)]);
      const related = ds.reviews.filter(r => r.subjectIds.some(id => subjects.has(id)));
      const directives = related.flatMap(r => {
        if (r.kind !== 'directive' || r.status !== 'resolved' || !r.resolution ||
            !['ratify', 'accept-both'].includes(r.resolution.optionId ?? '')) return [];
        const selected = r.options.find(option => option.id === r.resolution?.optionId);
        return [{ id: r.id, targetId: entityId, kind: 'guidance' as const,
          summary: selected?.description ?? r.detail, resolvedAt: r.resolution.resolvedAt }];
      });
      return composeEntityPage(entity, {
        ownerId: ds.space.ownerId, source: id => ds.sources.find(s => s.id === id),
        entity: id => ds.entities.find(e => e.id === id), directives,
        claims: claims.filter(c => c.reviewState !== 'superseded' && !c.supersededAt && !c.supersededByDirectiveId),
        links: links.filter(l => l.reviewState !== 'superseded' && !l.supersededAt && !l.collapsedByEntityMerge),
        reviews: related.filter(r => r.status === 'open'),
      }, maxBytes);
    },

    getEntity(spaceId: string, entityId: string): { entity: EntityRecord; claims: ClaimRecord[]; links: LinkRecord[] } | null {
      const ds = getDataset(spaceId);
      const entity = ds.entities.find((e) => e.id === entityId);
      if (!entity) return null;
      const claims = ds.claims.filter((c) => c.subjectEntityId === entityId);
      const links = ds.links.filter((l) => l.fromEntityId === entityId || l.toEntityId === entityId);
      return { entity, claims, links };
    },

    listClaims(
      spaceId: string,
      opts?: { entityId?: string; reviewState?: ClaimRecord['reviewState'] },
    ): { claims: ClaimRecord[] } {
      const ds = getDataset(spaceId);
      const claims = ds.claims.filter((c) =>
        (!opts?.entityId || c.subjectEntityId === opts.entityId) &&
        (!opts?.reviewState || c.reviewState === opts.reviewState));
      return { claims };
    },

    listReviews(spaceId: string, status?: ReviewRecord['status']): ReviewRecord[] {
      const ds = getDataset(spaceId);
      const list = status ? ds.reviews.filter((r) => r.status === status) : ds.reviews;
      return list.map((r) => ({ ...r }));
    },

    resolveSourceApprovalBatch(spaceId: string, input: SourceApprovalBatchInput) {
      const ds = getDataset(spaceId);
      return runSourceApprovalBatch(spaceId, input, ({ reviewId, optionId, note, why }) => {
        requireSourceApproval(ds.reviews.find(r => r.id === reviewId));
        return this.resolveReview(spaceId, reviewId, { optionId, note, why });
      });
    },

    resolveReview(
      spaceId: string,
      reviewId: string,
      payload: Omit<ResolveReviewInput, 'spaceId' | 'reviewId'>,
    ): ResolveReviewResult {
      const ds = getDataset(spaceId);
      const target = ds.reviews.find((r) => r.id === reviewId);
      if (!target) throw new Error(`Review not found: ${reviewId}`);
      // Match the server: a decision is final and must be one that was offered.
      if (target.status !== 'open') {
        if (!repeatsAnswer(target, payload) && !repeatsSourceApproval(target, payload)) throw new Error('Review unavailable or already resolved');
        const auditEntryId = appendAudit(ds, {
          action: 'review.resolve',
          why: payload.why.trim(),
          subjectIds: { reviewId: target.id, sourceId: target.kind === 'source_approval' ? target.sourceIds[0] : target.answerSourceId },
          serverSeen: { reviewId: target.id, idempotentReplay: true },
        });
        return { review: { ...target }, auditEntryId, idempotentReplay: true };
      }
      const dismiss = payload.optionId === 'dismiss';
      if (payload.optionId !== undefined && !(dismiss && takesAnswer(target.kind)) &&
          !target.options.some(option => option.id === payload.optionId))
        throw new Error('Unknown review option');
      validateResolution(target, payload);
      const now = new Date().toISOString();
      target.status = dismiss ? 'dismissed' : 'resolved';
      delete target.claimedByPrincipalId;
      delete target.claimedByConnectionId;
      delete target.claimExpiresAt;
      target.resolution = {
        optionId: payload.optionId,
        note: payload.note?.trim() || undefined,
        why: payload.why.trim(),
        resolvedBy: OWNER,
        resolvedAt: now,
      };
      const { answerText } = payload;
      if (answerText !== undefined) {
        const id = `src-${++idCounter}`;
        const source = answerSource(target, answerText, { principalId: OWNER, connectionId: WEB }, {
          id, blobRef: `blobs/${ds.space.spaceId}/${id}.txt`, contentHash: `sha256:${idCounter.toString(16)}a94e`,
          createdAt: now,
        });
        target.answerText = answerText;
        target.answerSourceId = id;
        const workItemId = recordSource(ds, source, answerText, 'extract_source');
        ds.workItems.find((w) => w.id === workItemId)!.payload = answerExtraction(target, answerText, id).payload!;
      }

      // Propagate intuitive state updates into synthetic claims/sources/entities
      if (target.kind === 'source_approval') {
        const src = ds.sources.find((s) => target.subjectIds.includes(s.id));
        if (src) {
          src.status = payload.optionId === 'reject' ? 'blocked' : 'accepted';
        }
        const wrk = ds.workItems.find((w) => w.id === target.workItemId);
        if (wrk && wrk.status === 'needs_review') {
          wrk.status = payload.optionId === 'reject' ? 'cancelled' : 'queued';
          wrk.updatedAt = now;
        }
      } else if ((target.kind === 'contradiction' && payload.optionId && !dismiss && payload.optionId !== 'keep-disputed') ||
                 (target.kind === 'directive' && payload.optionId === 'accept-both')) {
        for (const c of ds.claims) {
          if (target.subjectIds.includes(c.id)) {
            c.reviewState =
              payload.optionId === 'supersede-charter' && c.id === 'clm-03' ? 'superseded' : 'reviewed';
            c.updatedAt = now;
          }
        }
        if (target.kind === 'contradiction') {
          for (const e of ds.entities) {
            if (target.subjectIds.includes(e.id) && e.reviewState === 'disputed') {
              e.reviewState = 'reviewed';
              e.updatedAt = now;
            }
          }
        }
      }

      const auditEntryId = appendAudit(ds, {
        action: 'review.resolve',
        why: payload.why.trim(),
        subjectIds: {
          reviewId: target.id, sourceId: target.kind === 'source_approval' ? target.sourceIds[0] : target.answerSourceId,
          entityId: target.subjectIds.find((id) => id.startsWith('ent-')),
        },
        serverSeen: {
          reviewId: target.id,
          kind: target.kind,
          optionId: payload.optionId,
          noteProvided: Boolean(payload.note?.trim()),
          resolvedBy: OWNER,
        },
      });

      return { review: { ...target }, auditEntryId };
    },

    getQueue(spaceId: string, status?: WorkItemStatus): { stats: QueueStats; items: WorkItem[] } {
      const ds = getDataset(spaceId);
      const items = status ? ds.workItems.filter((w) => w.status === status) : ds.workItems;
      return {
        stats: computeQueueStats(ds),
        items: items.map((w) => ({ ...w, errors: [...w.errors] })),
      };
    },

    requeueWorkItem(spaceId: string, workItemId: string, why: string): { workItem: WorkItem; auditEntryId: string } {
      const ds = getDataset(spaceId);
      const item = ds.workItems.find((w) => w.id === workItemId);
      if (!item) throw new Error(`Work item not found: ${workItemId}`);
      const now = new Date().toISOString();
      item.status = 'queued';
      item.attempt = 0;
      item.leaseToken = undefined;
      item.leasedByConnection = undefined;
      item.leasedByPrincipal = undefined;
      item.leasedAt = undefined;
      item.leaseExpiresAt = undefined;
      item.baseSequence = ds.space.headSequence;
      item.etag = `etag-${ds.space.headSequence + 1}-rq`;
      item.updatedAt = now;

      const auditEntryId = appendAudit(ds, {
        action: 'queue.requeue',
        why: why.trim(),
        subjectIds: { workItemId: item.id },
        serverSeen: {
          workItemId: item.id,
          previousStatus: 'dead_letter',
          newStatus: 'queued',
          resetAttempts: true,
        },
      });

      return { workItem: { ...item }, auditEntryId };
    },

    queryAudit(filter: AuditQueryFilter): AuditQueryResult {
      const ds = getDataset(filter.spaceId);
      const subject = filter.subjectId?.trim().toLowerCase();
      const text = filter.text?.trim().toLowerCase();
      const since = filter.since ? Date.parse(filter.since) : NaN;
      const until = filter.until ? Date.parse(filter.until) : NaN;
      const checkTime = !Number.isNaN(since) || !Number.isNaN(until);
      function matches(entry: AuditEntry) {
        if (filter.action && entry.action !== filter.action) return false;
        if (filter.connectionId && entry.connectionId !== filter.connectionId) return false;
        if (checkTime) {
          const time = Date.parse(entry.ts);
          // A missing or invalid bound compares false, leaving that end open.
          if (Number.isNaN(time) || time < since || time > until) return false;
        }
        if (subject && !Object.values(entry.subjectIds).some((v) =>
          typeof v === 'string' && v.toLowerCase().includes(subject))) return false;
        return !text || entry.why.toLowerCase().includes(text) ||
          entry.action.toLowerCase().includes(text) || entry.connectionId.toLowerCase().includes(text) ||
          JSON.stringify(entry.serverSeen).toLowerCase().includes(text);
      }
      const list = filter.action || filter.connectionId || checkTime || subject || text
        ? ds.audit.filter(matches) : ds.audit;
      const totalMatched = list.length;
      const offset = filter.cursor ? Math.max(0, Number.parseInt(filter.cursor, 10) || 0) : 0;
      const limit = filter.limit ?? 100;
      const page = list.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      return {
        entries: page,
        nextCursor: nextOffset < totalMatched ? String(nextOffset) : undefined,
        totalMatched,
      };
    },
  };
}

export type SyntheticStore = ReturnType<typeof createSyntheticStore>;
