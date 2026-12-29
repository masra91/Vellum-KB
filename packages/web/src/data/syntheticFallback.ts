import type {
  AddFileSourceResult,
  AddSourceInput,
  AddSourceResult,
  AuditEntry,
  AuditQueryFilter,
  AuditQueryResult,
  ClaimRecord,
  ConnectionScope,
  EntityRecord,
  GraphResponse,
  LinkRecord,
  PrincipalContext,
  QueueStats,
  ReviewRecord,
  SearchHitItem,
  SearchResponse,
  SensitivityLabel,
  SourceRecord,
  SpaceRecord,
  ViewerOverviewResponse,
  WorkItem,
  WorkItemStatus,
} from '@vellum/core';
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
  maxSensitivity: SensitivityLabel;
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
  withheldSources: number;
  withheldEntities: number;
  withheldClaims: number;
}

const TENANT = 'tenant-mason-local';
const OWNER = 'principal-mason';

function makeIso(hoursAgo: number): string {
  const base = Date.parse('2026-12-25T23:30:00Z');
  return new Date(base - hoursAgo * 3600_000).toISOString();
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function makeFutureIso(minutesAhead: number): string {
  return new Date(Date.now() + minutesAhead * 60_000).toISOString();
}

function buildPersonalLabDataset(): SpaceDataset {
  const spaceId = 'personal-lab';
  const space: SpaceRecord = {
    tenantId: TENANT,
    spaceId,
    name: 'Marrow Bay Study',
    description:
      'Ferry electrification, shore-power megawatt charging, battery thermal envelopes, and distributed telemetry architecture across Marrow Bay.',
    ownerId: OWNER,
    visibility: 'private',
    defaultSensitivity: 'internal',
    members: [
      {
        principalId: OWNER,
        role: 'owner',
        maxSensitivity: 'embargoed',
        addedAt: makeIso(720),
        addedBy: OWNER,
      },
    ],
    headSequence: 412,
    indexSequence: 412,
    createdAt: makeIso(720),
    updatedAt: makeIso(0.2),
  };

  const rawContents: Record<string, string> = {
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
      'Classification: confidential\n\n' +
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

  const sources: SourceRecord[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-01',
      title: 'Marrow Bay Ferry Electrification — Phase 2 Charter',
      kind: 'document',
      origin: 'docs/charters/phase2-electrification.md',
      sensitivity: 'internal',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'web-owner-session',
      contentHash: 'sha256:9f3b1e8c4d2a',
      byteLength: utf8Length(rawContents['src-01']),
      blobRef: 'blobs/personal-lab/src-01.txt',
      preview:
        'MV Solstice will transition from twin diesel-electric generators to a 4.2 MWh LFP battery pack by Q3 2027 with 2.4 MW MCS shore charging.',
      createdAt: makeIso(180),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-02',
      title: 'Field Log — Cold Water Sea Trials (Dec 14)',
      kind: 'note',
      origin: 'field-notes/sea-trials-2026-12-14.md',
      sensitivity: 'internal',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'web-owner-session',
      contentHash: 'sha256:4a7c8201e9fb',
      byteLength: utf8Length(rawContents['src-02']),
      blobRef: 'blobs/personal-lab/src-02.txt',
      preview:
        'Cell-to-cell delta stayed under 2.8°C at 6.2°C sea temp; cabin heating drew 148 kW reducing SoC reserve margin to 17.4%.',
      createdAt: makeIso(124),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-03',
      title: 'Harbor Grid Interconnect Review — Minutes',
      kind: 'meeting',
      origin: 'meetings/harbor-grid-substation4.md',
      sensitivity: 'internal',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'claude-code-macbook',
      contentHash: 'sha256:1c9e55d0a312',
      byteLength: utf8Length(rawContents['src-03']),
      blobRef: 'blobs/personal-lab/src-03.txt',
      preview:
        'Transformer T-19 delayed until Nov 2027; utility engineers cap Cascadia Shore Charger at 1.9 MW continuous until upgrade completes.',
      createdAt: makeIso(96),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-04',
      title: 'Telemetry Edge Bus RFC-014 — Marrow Pulse Protocol',
      kind: 'document',
      origin: 'rfcs/rfc-014-marrow-pulse.md',
      sensitivity: 'shareable',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'codex-cli-studio',
      contentHash: 'sha256:7d20b8f19c4e',
      byteLength: utf8Length(rawContents['src-04']),
      blobRef: 'blobs/personal-lab/src-04.txt',
      preview:
        'Deterministic 20 Hz CBOR frame stream with Ed25519 signing, 72h NVMe buffering, and sub-400ms alert latency.',
      createdAt: makeIso(84),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-05',
      title: 'Agent Synthesis — Battery Cell Supplier Benchmark',
      kind: 'agent-note',
      origin: 'agent://claude-research-worker/benchmark-lfp',
      sensitivity: 'internal',
      status: 'accepted',
      authoredByAgent: true,
      addedBy: OWNER,
      connectionId: 'claude-research-worker',
      contentHash: 'sha256:5e04d7a8b119',
      byteLength: utf8Length(rawContents['src-05']),
      blobRef: 'blobs/personal-lab/src-05.txt',
      preview:
        'Northstar LFP-314Ah passes DNV propagation tests with 4,800 cycles to 80% SoH; Borealis Sodium-Ion lacks Subchapter K approval.',
      createdAt: makeIso(62),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-06',
      title: 'Cedar Point Slip Structural Survey',
      kind: 'document',
      origin: 'reports/cedar-point-geotech.pdf',
      sensitivity: 'internal',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'web-owner-session',
      contentHash: 'sha256:812fa639ce10',
      byteLength: utf8Length(rawContents['src-06']),
      blobRef: 'blobs/personal-lab/src-06.txt',
      preview:
        'Seismic collar reinforcement needed before automated vacuum mooring cuts berth alignment from 2m 40s to 38 seconds.',
      createdAt: makeIso(54),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-07',
      title: 'ADR-09 — Telemetry Storage & Audit Invariant',
      kind: 'note',
      origin: 'adr/adr-09-audit-invariant.md',
      sensitivity: 'shareable',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'claude-code-macbook',
      contentHash: 'sha256:3b907f4c6e22',
      byteLength: utf8Length(rawContents['src-07']),
      blobRef: 'blobs/personal-lab/src-07.txt',
      preview:
        'Raw vessel telemetry frames remain immutable in cold storage; agent corrections require human review with explicit rationale.',
      createdAt: makeIso(44),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-08',
      title: 'Coast Guard Safety Briefing — Thermal Containment',
      kind: 'meeting',
      origin: 'compliance/uscg-thermal-b2.md',
      sensitivity: 'confidential',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'web-owner-session',
      contentHash: 'sha256:a91c4e72f051',
      byteLength: utf8Length(rawContents['src-08']),
      blobRef: 'blobs/personal-lab/src-08.txt',
      preview:
        'Bulkhead B-2 requires A-60 mineral wool insulation, zoned water-mist drenching, and 1.5s exhaust response on HF detection.',
      createdAt: makeIso(35),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-09',
      title: 'Weather & Current Model — Marrow Bay Winter Crossings',
      kind: 'article',
      origin: 'research/marrow-narrows-hydrodynamics.md',
      sensitivity: 'shareable',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'claude-research-worker',
      contentHash: 'sha256:c04d819e22b7',
      byteLength: utf8Length(rawContents['src-09']),
      blobRef: 'blobs/personal-lab/src-09.txt',
      preview:
        '4.6-knot ebb currents raise westbound drag 19%; Tide-Aware Dispatch trims peak draw 11% within 45s schedule tolerance.',
      createdAt: makeIso(26),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-10',
      title: 'Procurement Memo — Shore Charger Thermal Cabling',
      kind: 'note',
      origin: 'procurement/mcs-umbilical-quote.md',
      sensitivity: 'confidential',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'web-owner-session',
      contentHash: 'sha256:e4410a9d883c',
      byteLength: utf8Length(rawContents['src-10']),
      blobRef: 'blobs/personal-lab/src-10.txt',
      preview:
        'Liquid-cooled MCS umbilical quoted at $312,000 per berth (14% under budget); heated reel sleeves required for freezing spray.',
      createdAt: makeIso(18),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-11',
      title: 'Clip — Nordic Electric Ferry Turnaround Study (2026)',
      kind: 'clip',
      origin: 'https://marine-electrification.example/nordic-turnaround-2026',
      sensitivity: 'shareable',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'web-owner-session',
      contentHash: 'sha256:6b80e3f21a09',
      byteLength: utf8Length(rawContents['src-11']),
      blobRef: 'blobs/personal-lab/src-11.txt',
      preview:
        '99.4% schedule reliability using automated pantographs + dockside buffer batteries; show headroom in crossing minutes.',
      createdAt: makeIso(11),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'src-12',
      title: 'Agent Draft — Cedar Point Microgrid Option',
      kind: 'agent-note',
      origin: 'agent://codex-worker/cedar-point-solar-draft',
      sensitivity: 'internal',
      status: 'pending_review',
      authoredByAgent: true,
      addedBy: OWNER,
      connectionId: 'codex-cli-studio',
      contentHash: 'sha256:d772c5e0914a',
      byteLength: utf8Length(rawContents['src-12']),
      blobRef: 'blobs/personal-lab/src-12.txt',
      preview:
        '900 kW rooftop solar canopy + tidal micro-turbine trial could offset 24% of Cedar Point auxiliary load; awaiting owner approval.',
      createdAt: makeIso(3),
    },
  ];

  const entities: EntityRecord[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-solstice',
      kind: 'project',
      name: 'MV Solstice Electrification',
      aliases: ['Solstice Phase 2', 'Hull 14 Retrofit'],
      summary:
        'Flagship conversion of commuter ferry MV Solstice from twin diesel-electric generators to a 4.2 MWh LFP battery pack and automated rapid charging.',
      tags: ['ferry', 'electrification', 'phase-2'],
      sensitivity: 'internal',
      confidence: 0.97,
      reviewState: 'reviewed',
      derivedFrom: ['src-01', 'src-02', 'src-08'],
      createdAt: makeIso(178),
      updatedAt: makeIso(4),
      version: 5,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-elena',
      kind: 'person',
      name: 'Elena Vance',
      aliases: ['E. Vance'],
      summary: 'Chief Marine Architect authoring the Phase 2 electrification charter and co-signing ADR-09 telemetry audit invariants.',
      tags: ['architecture', 'lead'],
      sensitivity: 'internal',
      confidence: 0.98,
      reviewState: 'reviewed',
      derivedFrom: ['src-01', 'src-03', 'src-07'],
      createdAt: makeIso(178),
      updatedAt: makeIso(40),
      version: 3,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-kenji',
      kind: 'person',
      name: 'Dr. Kenji Sato',
      aliases: ['Kenji Sato'],
      summary: 'Thermal Systems Lead overseeing cold-water sea trials, glycol pre-conditioning validation, and cabin heating load budgets.',
      tags: ['thermal', 'battery', 'sea-trials'],
      sensitivity: 'internal',
      confidence: 0.96,
      reviewState: 'reviewed',
      derivedFrom: ['src-02'],
      createdAt: makeIso(122),
      updatedAt: makeIso(22),
      version: 2,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-marcus',
      kind: 'person',
      name: 'Marcus Holt',
      aliases: ['M. Holt'],
      summary: 'Distributed Telemetry Lead designing the Marrow Pulse 20 Hz CBOR bus and offline NVMe signing buffers.',
      tags: ['telemetry', 'edge', 'security'],
      sensitivity: 'shareable',
      confidence: 0.95,
      reviewState: 'reviewed',
      derivedFrom: ['src-03', 'src-04', 'src-07'],
      createdAt: makeIso(95),
      updatedAt: makeIso(19),
      version: 3,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-priya',
      kind: 'person',
      name: 'Priya Nair',
      aliases: ['P. Nair'],
      summary: 'Utility Liaison coordinating Harbor Grid Substation 4 interconnect headroom and MCS umbilical procurement.',
      tags: ['grid', 'procurement', 'utility'],
      sensitivity: 'internal',
      confidence: 0.93,
      reviewState: 'reviewed',
      derivedFrom: ['src-03', 'src-10'],
      createdAt: makeIso(94),
      updatedAt: makeIso(17),
      version: 2,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-hannah',
      kind: 'person',
      name: 'Dr. Hannah Lindqvist',
      aliases: ['H. Lindqvist'],
      summary: 'Oceanography Advisor modeling Marrow Narrows winter king-tide ebb currents and hydrodynamic drag curves.',
      tags: ['oceanography', 'hydrodynamics'],
      sensitivity: 'shareable',
      confidence: 0.92,
      reviewState: 'unreviewed',
      derivedFrom: ['src-09'],
      createdAt: makeIso(25),
      updatedAt: makeIso(25),
      version: 1,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-marrow-terminal',
      kind: 'place',
      name: 'Marrow Bay Terminal',
      aliases: ['MBT Berth 1'],
      summary: 'Primary commuter ferry berth hosting the Cascadia Shore Charger, 1.8 MWh buffer bank, and 11-minute turnaround loop.',
      tags: ['berth', 'terminal', 'charging'],
      sensitivity: 'internal',
      confidence: 0.97,
      reviewState: 'reviewed',
      derivedFrom: ['src-01', 'src-03', 'src-10'],
      createdAt: makeIso(177),
      updatedAt: makeIso(16),
      version: 4,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-cedar-slip',
      kind: 'place',
      name: 'Cedar Point Slip',
      aliases: ['Cedar Point Berth'],
      summary: 'Eastbound ferry landing requiring seismic piling collar upgrades ahead of automated vacuum mooring installation.',
      tags: ['berth', 'mooring', 'structural'],
      sensitivity: 'internal',
      confidence: 0.94,
      reviewState: 'unreviewed',
      derivedFrom: ['src-01', 'src-06', 'src-12'],
      createdAt: makeIso(176),
      updatedAt: makeIso(3),
      version: 3,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-substation4',
      kind: 'place',
      name: 'Harbor Grid Substation 4',
      aliases: ['Substation 4', 'HG-S4'],
      summary: 'Utility distribution substation feeding Marrow Bay Terminal with 3.1 MW daytime headroom; transformer T-19 delayed until Nov 2027.',
      tags: ['grid', 'utility', 'bottleneck'],
      sensitivity: 'internal',
      confidence: 0.95,
      reviewState: 'disputed',
      derivedFrom: ['src-01', 'src-03'],
      createdAt: makeIso(96),
      updatedAt: makeIso(8),
      version: 2,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-cascadia-charger',
      kind: 'system',
      name: 'Cascadia Shore Charger',
      aliases: ['Cascadia MCS-2400', 'Berth 1 Charger'],
      summary:
        'High-power liquid-cooled Megawatt Charging System at Marrow Bay Terminal; continuous rating is currently disputed between 2.4 MW charter spec and 1.9 MW harmonic limit.',
      tags: ['mcs', 'charging', 'power'],
      sensitivity: 'internal',
      confidence: 0.91,
      reviewState: 'disputed',
      derivedFrom: ['src-01', 'src-03', 'src-10'],
      createdAt: makeIso(175),
      updatedAt: makeIso(5),
      version: 4,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-marrow-pulse',
      kind: 'system',
      name: 'Marrow Pulse Edge Bus',
      aliases: ['RFC-014 Telemetry Bus', 'Pulse CBOR Stream'],
      summary: '20 Hz Ed25519-signed CBOR telemetry fabric over redundant fiber + private 5G with 72h NVMe buffering and <400ms thermal alert SLA.',
      tags: ['telemetry', 'cbor', 'ed25519'],
      sensitivity: 'shareable',
      confidence: 0.96,
      reviewState: 'reviewed',
      derivedFrom: ['src-04', 'src-07'],
      createdAt: makeIso(83),
      updatedAt: makeIso(14),
      version: 3,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-lfp-pack',
      kind: 'system',
      name: 'Northstar LFP-314Ah Pack',
      aliases: ['4.2 MWh Battery Pack', 'LFP Marine Array'],
      summary: 'DNV-certified 4.2 MWh lithium iron phosphate marine propulsion battery with glycol thermal loop and A-60 bulkhead containment.',
      tags: ['battery', 'lfp', 'safety'],
      sensitivity: 'confidential',
      confidence: 0.94,
      reviewState: 'reviewed',
      derivedFrom: ['src-01', 'src-02', 'src-05', 'src-08'],
      createdAt: makeIso(174),
      updatedAt: makeIso(12),
      version: 4,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-vacuum-mooring',
      kind: 'system',
      name: 'Automated Vacuum Mooring',
      aliases: ['Auto-Mooring Arms'],
      summary: 'Hydraulic vacuum pads that cut berth alignment from 2m 40s to 38 seconds, recovering two minutes of megawatt charge dwell per turnaround.',
      tags: ['mooring', 'turnaround'],
      sensitivity: 'internal',
      confidence: 0.91,
      reviewState: 'unreviewed',
      derivedFrom: ['src-06', 'src-11'],
      createdAt: makeIso(53),
      updatedAt: makeIso(11),
      version: 2,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-buffer-bank',
      kind: 'system',
      name: 'Terminal Peak-Shaving Buffer',
      aliases: ['1.8 MWh Flywheel Buffer'],
      summary: '1.8 MWh stationary flywheel-assisted dockside battery absorbing fast-charge spikes to prevent Substation 4 peak demand penalties.',
      tags: ['storage', 'peak-shaving', 'grid'],
      sensitivity: 'internal',
      confidence: 0.93,
      reviewState: 'reviewed',
      derivedFrom: ['src-01', 'src-11'],
      createdAt: makeIso(170),
      updatedAt: makeIso(11),
      version: 2,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-tide-dispatch',
      kind: 'concept',
      name: 'Tide-Aware Dispatch',
      aliases: ['Dynamic Speed-Curve Optimization'],
      summary: 'Hydrodynamic routing policy adjusting propulsion draw against 4.6-knot Marrow Narrows ebb currents to cut peak power 11%.',
      tags: ['dispatch', 'energy-model'],
      sensitivity: 'shareable',
      confidence: 0.89,
      reviewState: 'unreviewed',
      derivedFrom: ['src-09'],
      createdAt: makeIso(25),
      updatedAt: makeIso(25),
      version: 1,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-heat-recovery',
      kind: 'concept',
      name: 'Waste-Heat Recovery Loop',
      aliases: ['Glycol Cabin Recovery'],
      summary: 'Thermal coupling that reclaims inverter & rapid-charge glycol heat to offset the 148 kW winter cabin heating penalty.',
      tags: ['thermal', 'efficiency'],
      sensitivity: 'internal',
      confidence: 0.86,
      reviewState: 'unreviewed',
      derivedFrom: ['src-02'],
      createdAt: makeIso(121),
      updatedAt: makeIso(121),
      version: 1,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-adr09',
      kind: 'decision',
      name: 'ADR-09 Immutable Telemetry Audit',
      aliases: ['Telemetry Audit Invariant'],
      summary: 'Binding architectural decision prohibiting agents from mutating raw calibration logs; all proposed changes enter human review with rationale.',
      tags: ['adr', 'governance', 'audit'],
      sensitivity: 'shareable',
      confidence: 0.99,
      reviewState: 'reviewed',
      derivedFrom: ['src-07'],
      createdAt: makeIso(43),
      updatedAt: makeIso(43),
      version: 1,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'ent-margin-ui',
      kind: 'decision',
      name: 'Crossing-Minute SoC Telemetry UI',
      aliases: ['Bridge Headroom Metric'],
      summary: 'Crew-facing display convention presenting reserve energy as remaining crossing minutes rather than raw kilowatt-hours.',
      tags: ['ux', 'bridge', 'decision'],
      sensitivity: 'shareable',
      confidence: 0.88,
      reviewState: 'unreviewed',
      derivedFrom: ['src-11', 'src-02'],
      createdAt: makeIso(10),
      updatedAt: makeIso(10),
      version: 1,
    },
  ];

  const claims: ClaimRecord[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-01',
      subjectEntityId: 'ent-solstice',
      statement: 'MV Solstice transitions from twin diesel-electric generators to a 4.2 MWh LFP battery pack by Q3 2027.',
      status: 'fact',
      confidence: 0.97,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-01',
          quote: 'MV Solstice will transition from twin diesel-electric generators to a 4.2 MWh LFP battery pack by Q3 2027.',
        },
      ],
      derivedFrom: ['src-01'],
      relatedEntityIds: ['ent-lfp-pack'],
      createdByConnection: 'claude-code-macbook',
      workItemId: 'wrk-101',
      createdAt: makeIso(170),
      updatedAt: makeIso(150),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-02',
      subjectEntityId: 'ent-solstice',
      statement: 'The vessel runs 18 daily round trips with a strict 11-minute turnaround window at Marrow Bay Terminal.',
      status: 'fact',
      confidence: 0.96,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-01',
          quote: 'The vessel operates 18 daily round trips between Marrow Bay Terminal and Cedar Point Slip, with a strict 11-minute turnaround window at Marrow Bay.',
        },
      ],
      derivedFrom: ['src-01'],
      relatedEntityIds: ['ent-marrow-terminal', 'ent-cedar-slip'],
      createdByConnection: 'claude-code-macbook',
      workItemId: 'wrk-101',
      createdAt: makeIso(170),
      updatedAt: makeIso(150),
    },
    // CONTRADICTION PAIR 1: Cascadia Shore Charger continuous power rating (2.4 MW vs 1.9 MW)
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-03',
      subjectEntityId: 'ent-cascadia-charger',
      statement: 'Phase 2 Charter specifies the Cascadia Shore Charger at 2.4 MW continuous output using liquid-cooled MCS couplers.',
      status: 'fact',
      confidence: 0.93,
      sensitivity: 'internal',
      reviewState: 'disputed',
      quotes: [
        {
          sourceId: 'src-01',
          quote: 'Shore-side charging relies on the Cascadia Shore Charger rated at 2.4 MW continuous output using liquid-cooled MCS couplers.',
        },
      ],
      derivedFrom: ['src-01'],
      relatedEntityIds: ['ent-marrow-terminal', 'ent-substation4'],
      contradictsClaimIds: ['clm-04'],
      createdByConnection: 'claude-code-macbook',
      workItemId: 'wrk-101',
      createdAt: makeIso(169),
      updatedAt: makeIso(8),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-04',
      subjectEntityId: 'ent-cascadia-charger',
      statement: 'Harbor Grid harmonic audit caps Cascadia Shore Charger at 1.9 MW continuous until transformer T-19 commissions in November 2027.',
      status: 'fact',
      confidence: 0.95,
      sensitivity: 'internal',
      reviewState: 'disputed',
      quotes: [
        {
          sourceId: 'src-03',
          quote: 'Independent audit by Harbor Grid engineers concluded the Cascadia Shore Charger can safely sustain only 1.9 MW continuous without breaching harmonic distortion limits until T-19 commissions.',
        },
      ],
      derivedFrom: ['src-03'],
      relatedEntityIds: ['ent-substation4', 'ent-priya'],
      contradictsClaimIds: ['clm-03'],
      createdByConnection: 'codex-cli-studio',
      workItemId: 'wrk-103',
      createdAt: makeIso(92),
      updatedAt: makeIso(8),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-05',
      subjectEntityId: 'ent-buffer-bank',
      statement: 'A 1.8 MWh stationary flywheel-assisted battery bank buffers peak demand at Marrow Bay Terminal.',
      status: 'fact',
      confidence: 0.94,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-01',
          quote: 'the terminal buffer will pair with a 1.8 MWh stationary flywheel-assisted battery bank.',
        },
      ],
      derivedFrom: ['src-01'],
      relatedEntityIds: ['ent-marrow-terminal', 'ent-substation4'],
      createdByConnection: 'claude-code-macbook',
      createdAt: makeIso(168),
      updatedAt: makeIso(168),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-06',
      subjectEntityId: 'ent-lfp-pack',
      statement: 'Glycol pre-conditioning kept cell-to-cell thermal delta below 2.8°C during 2.1 MW cycles in 6.2°C sea water.',
      status: 'fact',
      confidence: 0.96,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-02',
          quote: 'Under 2.1 MW regenerative braking and rapid-charge cycles, cell-to-cell delta remained below 2.8°C thanks to the glycol pre-conditioning loop.',
        },
      ],
      derivedFrom: ['src-02'],
      relatedEntityIds: ['ent-kenji', 'ent-solstice'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(120),
      updatedAt: makeIso(90),
    },
    // CONTRADICTION PAIR 2: Reserve SoC margin / winter schedule feasibility
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-07',
      subjectEntityId: 'ent-heat-recovery',
      statement: 'Winter auxiliary cabin heating drew 148 kW in fog, dropping reserve SoC margin from 22% to 17.4% (below the 20% charter floor).',
      status: 'fact',
      confidence: 0.95,
      sensitivity: 'internal',
      reviewState: 'disputed',
      quotes: [
        {
          sourceId: 'src-02',
          quote: 'auxiliary cabin heating drew 148 kW during morning fog crossings, reducing effective state-of-charge reserve margin from 22% to 17.4%.',
        },
      ],
      derivedFrom: ['src-02'],
      relatedEntityIds: ['ent-solstice', 'ent-kenji'],
      contradictsClaimIds: ['clm-08'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(119),
      updatedAt: makeIso(14),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-08',
      subjectEntityId: 'ent-tide-dispatch',
      statement: 'Tide-Aware Dispatch trims peak propulsion draw by 11% on winter runs, potentially restoring reserve SoC margin without hardware retrofit.',
      status: 'hypothesis',
      confidence: 0.81,
      sensitivity: 'shareable',
      reviewState: 'disputed',
      quotes: [
        {
          sourceId: 'src-09',
          quote: 'Dynamic speed-curve optimization ("Tide-Aware Dispatch") trims peak propulsion draw by 11% while arriving within 45 seconds of schedule.',
        },
      ],
      derivedFrom: ['src-09'],
      relatedEntityIds: ['ent-hannah', 'ent-solstice'],
      contradictsClaimIds: ['clm-07'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(24),
      updatedAt: makeIso(14),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-09',
      subjectEntityId: 'ent-substation4',
      statement: 'Substation 4 currently holds 3.1 MW of unallocated daytime feeder headroom.',
      status: 'fact',
      confidence: 0.94,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-03',
          quote: 'Substation 4 currently has 3.1 MW of unallocated feeder headroom during daytime crossings.',
        },
      ],
      derivedFrom: ['src-03'],
      relatedEntityIds: ['ent-priya'],
      createdByConnection: 'codex-cli-studio',
      createdAt: makeIso(92),
      updatedAt: makeIso(92),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-10',
      subjectEntityId: 'ent-substation4',
      statement: 'Utility transformer upgrade T-19 is delayed until November 2027 due to switchgear lead times.',
      status: 'fact',
      confidence: 0.95,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-03',
          quote: 'utility transformer upgrade T-19 is delayed until November 2027 due to switchgear lead times.',
        },
      ],
      derivedFrom: ['src-03'],
      relatedEntityIds: ['ent-priya', 'ent-cascadia-charger'],
      createdByConnection: 'codex-cli-studio',
      createdAt: makeIso(92),
      updatedAt: makeIso(92),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-11',
      subjectEntityId: 'ent-marrow-pulse',
      statement: 'Marrow Pulse streams deterministic 20 Hz CBOR frames over redundant fiber with private 5G fallback.',
      status: 'fact',
      confidence: 0.97,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-04',
          quote: 'Marrow Pulse replaces legacy NMEA-2000 polling with a deterministic CBOR frame stream at 20 Hz over dual-redundant fiber and private 5G fallback.',
        },
      ],
      derivedFrom: ['src-04'],
      relatedEntityIds: ['ent-marcus'],
      createdByConnection: 'codex-cli-studio',
      createdAt: makeIso(80),
      updatedAt: makeIso(80),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-12',
      subjectEntityId: 'ent-marrow-pulse',
      statement: 'Edge nodes sign batches with Ed25519 hardware keys and retain 72 hours of local NVMe buffer near Orcas Bluff.',
      status: 'fact',
      confidence: 0.96,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-04',
          quote: 'Every vessel edge node signs batches with Ed25519 hardware keys and buffers up to 72 hours locally on NVMe in case cellular backhaul drops near Orcas Bluff.',
        },
      ],
      derivedFrom: ['src-04'],
      relatedEntityIds: ['ent-marcus', 'ent-adr09'],
      createdByConnection: 'codex-cli-studio',
      createdAt: makeIso(80),
      updatedAt: makeIso(80),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-13',
      subjectEntityId: 'ent-marrow-pulse',
      statement: 'Thermal runaway alerts must reach Shore Operations Desk in under 400 milliseconds end-to-end.',
      status: 'fact',
      confidence: 0.95,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-04',
          quote: 'Target end-to-end alert latency from thermal runaway sensor to Shore Operations Desk is under 400 milliseconds.',
        },
      ],
      derivedFrom: ['src-04'],
      relatedEntityIds: ['ent-lfp-pack'],
      createdByConnection: 'codex-cli-studio',
      createdAt: makeIso(80),
      updatedAt: makeIso(80),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-14',
      subjectEntityId: 'ent-lfp-pack',
      statement: 'Northstar LFP-314Ah prismatic cells pass DNV propagation tests with 4,800 cycles to 80% state-of-health at 1C.',
      status: 'fact',
      confidence: 0.91,
      sensitivity: 'internal',
      reviewState: 'unreviewed',
      quotes: [
        {
          sourceId: 'src-05',
          quote: 'Northstar LFP-314Ah passes DNV marine propagation tests with 4,800 cycles to 80% SoH at 1C continuous.',
        },
      ],
      derivedFrom: ['src-05'],
      relatedEntityIds: ['ent-solstice'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(60),
      updatedAt: makeIso(60),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-15',
      subjectEntityId: 'ent-lfp-pack',
      statement: 'Borealis Sodium-Ion lacks Coast Guard Subchapter K type approval despite stronger -10°C cold-cranking.',
      status: 'interpretation',
      confidence: 0.87,
      sensitivity: 'internal',
      reviewState: 'unreviewed',
      quotes: [
        {
          sourceId: 'src-05',
          quote: 'Borealis Sodium-Ion shows stronger cold-cranking at -10°C but lacks Coast Guard Subchapter K type approval for passenger ferries.',
        },
      ],
      derivedFrom: ['src-05'],
      relatedEntityIds: ['ent-solstice'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(60),
      updatedAt: makeIso(60),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-16',
      subjectEntityId: 'ent-cedar-slip',
      statement: 'Timber wing-wall pilings at Cedar Point Slip require seismic collar reinforcement before installing mooring arms.',
      status: 'fact',
      confidence: 0.94,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-06',
          quote: 'Timber wing-wall pilings at Cedar Point Slip require seismic collar reinforcement prior to installing automated mooring arms.',
        },
      ],
      derivedFrom: ['src-06'],
      relatedEntityIds: ['ent-vacuum-mooring'],
      createdByConnection: 'claude-code-macbook',
      createdAt: makeIso(52),
      updatedAt: makeIso(52),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-17',
      subjectEntityId: 'ent-vacuum-mooring',
      statement: 'Automated vacuum mooring cuts berth alignment from 2m 40s to 38 seconds, recovering nearly 2 minutes per turnaround.',
      status: 'fact',
      confidence: 0.95,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-06',
          quote: 'Automated vacuum mooring cuts berth alignment time from 2m 40s down to 38 seconds, recovering nearly 2 minutes per turnaround for shore charging.',
        },
      ],
      derivedFrom: ['src-06'],
      relatedEntityIds: ['ent-cedar-slip', 'ent-cascadia-charger'],
      createdByConnection: 'claude-code-macbook',
      createdAt: makeIso(52),
      updatedAt: makeIso(52),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-18',
      subjectEntityId: 'ent-adr09',
      statement: 'Raw vessel telemetry frames remain immutable in cold object storage while derived summaries feed Shore Operations Desk.',
      status: 'fact',
      confidence: 0.99,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-07',
          quote: 'All raw vessel telemetry frames are stored immutable in cold object storage while derived operational summaries feed the Shore Operations Desk.',
        },
      ],
      derivedFrom: ['src-07'],
      relatedEntityIds: ['ent-marrow-pulse', 'ent-elena', 'ent-marcus'],
      createdByConnection: 'claude-code-macbook',
      createdAt: makeIso(43),
      updatedAt: makeIso(43),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-19',
      subjectEntityId: 'ent-adr09',
      statement: 'Autonomous agents cannot overwrite raw calibration logs; proposed corrections queue for human review with explicit rationale.',
      status: 'fact',
      confidence: 0.99,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-07',
          quote: 'No autonomous agent may overwrite raw calibration logs; proposed corrections enter a human review queue with explicit rationale.',
        },
      ],
      derivedFrom: ['src-07'],
      relatedEntityIds: ['ent-elena', 'ent-marcus'],
      createdByConnection: 'claude-code-macbook',
      createdAt: makeIso(43),
      updatedAt: makeIso(43),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-20',
      subjectEntityId: 'ent-lfp-pack',
      statement: 'Compartment bulkhead B-2 requires A-60 mineral wool insulation and zoned water-mist drenching per battery string.',
      status: 'fact',
      confidence: 0.98,
      sensitivity: 'confidential',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-08',
          quote: 'Compartment bulkhead B-2 requires A-60 fire-rated mineral wool insulation plus dedicated water-mist drenching zoned per battery string.',
        },
      ],
      derivedFrom: ['src-08'],
      relatedEntityIds: ['ent-solstice'],
      createdByConnection: 'web-owner-session',
      createdAt: makeIso(34),
      updatedAt: makeIso(34),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-21',
      subjectEntityId: 'ent-lfp-pack',
      statement: 'Off-gassing sensors must activate forced deck exhaust within 1.5 seconds of hydrogen-fluoride threshold detection.',
      status: 'fact',
      confidence: 0.97,
      sensitivity: 'confidential',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-08',
          quote: 'Gas-detection off-gassing sensors must trigger forced deck exhaust within 1.5 seconds of hydrogen-fluoride threshold detection.',
        },
      ],
      derivedFrom: ['src-08'],
      relatedEntityIds: ['ent-marrow-pulse'],
      createdByConnection: 'web-owner-session',
      createdAt: makeIso(34),
      updatedAt: makeIso(34),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-22',
      subjectEntityId: 'ent-tide-dispatch',
      statement: 'December king-tide ebb currents through Marrow Narrows reach 4.6 knots, raising westbound hull drag energy 19%.',
      status: 'fact',
      confidence: 0.93,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-09',
          quote: 'King-tide ebb currents through Marrow Narrows peak at 4.6 knots in December, increasing hull drag energy expenditure by 19% on westbound runs.',
        },
      ],
      derivedFrom: ['src-09'],
      relatedEntityIds: ['ent-hannah', 'ent-solstice'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(24),
      updatedAt: makeIso(24),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-23',
      subjectEntityId: 'ent-cascadia-charger',
      statement: 'Liquid-cooled MCS umbilical assembly came in 14% below estimate at $312,000 per berth.',
      status: 'fact',
      confidence: 0.95,
      sensitivity: 'confidential',
      reviewState: 'unreviewed',
      quotes: [
        {
          sourceId: 'src-10',
          quote: 'Vendor quote for 2.4 MW liquid-cooled MCS umbilical assembly came in 14% below estimate at $312,000 per berth.',
        },
      ],
      derivedFrom: ['src-10'],
      relatedEntityIds: ['ent-priya', 'ent-marrow-terminal'],
      createdByConnection: 'claude-code-macbook',
      createdAt: makeIso(17),
      updatedAt: makeIso(17),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-24',
      subjectEntityId: 'ent-cascadia-charger',
      statement: 'MCS cable reel articulation requires heated sleeves to avoid ice glaze lockup in freezing spray.',
      status: 'interpretation',
      confidence: 0.9,
      sensitivity: 'confidential',
      reviewState: 'unreviewed',
      quotes: [
        {
          sourceId: 'src-10',
          quote: 'Cable reel articulation requires heated sleeves to prevent ice glaze lockup during freezing spray events.',
        },
      ],
      derivedFrom: ['src-10'],
      relatedEntityIds: ['ent-marrow-terminal'],
      createdByConnection: 'claude-code-macbook',
      createdAt: makeIso(17),
      updatedAt: makeIso(17),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-25',
      subjectEntityId: 'ent-buffer-bank',
      statement: 'Nordic operators achieved 99.4% schedule reliability pairing optical pantographs with dockside peak-shaving batteries.',
      status: 'fact',
      confidence: 0.92,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-11',
          quote: 'Norwegian fjord operators achieved 99.4% schedule reliability using automated optical pantographs paired with dockside peak-shaving batteries.',
        },
      ],
      derivedFrom: ['src-11'],
      relatedEntityIds: ['ent-vacuum-mooring'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(10),
      updatedAt: makeIso(10),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-26',
      subjectEntityId: 'ent-margin-ui',
      statement: 'Bridge energy displays should report state-of-charge headroom in minutes of crossing margin rather than abstract kWh.',
      status: 'interpretation',
      confidence: 0.9,
      sensitivity: 'shareable',
      reviewState: 'unreviewed',
      quotes: [
        {
          sourceId: 'src-11',
          quote: 'crew UI must show live state-of-charge headroom in minutes of crossing margin, not abstract kilowatt-hours.',
        },
      ],
      derivedFrom: ['src-11'],
      relatedEntityIds: ['ent-solstice', 'ent-marrow-pulse'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(10),
      updatedAt: makeIso(10),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-27',
      subjectEntityId: 'ent-cedar-slip',
      statement: 'A 900 kW rooftop solar canopy plus tidal micro-turbine trial could offset 24% of Cedar Point auxiliary terminal load.',
      status: 'hypothesis',
      confidence: 0.72,
      sensitivity: 'internal',
      reviewState: 'unreviewed',
      quotes: [
        {
          sourceId: 'src-12',
          quote: 'a 900 kW rooftop solar canopy over the Cedar Point holding lanes plus tidal micro-turbine trials could offset 24% of auxiliary terminal load.',
        },
      ],
      derivedFrom: ['src-12'],
      relatedEntityIds: ['ent-buffer-bank'],
      createdByConnection: 'codex-cli-studio',
      createdAt: makeIso(2.8),
      updatedAt: makeIso(2.8),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-28',
      subjectEntityId: 'ent-elena',
      statement: 'Elena Vance leads the Phase 2 electrification charter and jointly approved ADR-09 with Marcus Holt.',
      status: 'fact',
      confidence: 0.98,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-07',
          quote: 'Status: Accepted by Elena Vance & Marcus Holt',
        },
      ],
      derivedFrom: ['src-01', 'src-07'],
      relatedEntityIds: ['ent-solstice', 'ent-marcus', 'ent-adr09'],
      createdByConnection: 'claude-code-macbook',
      createdAt: makeIso(42),
      updatedAt: makeIso(42),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-29',
      subjectEntityId: 'ent-kenji',
      statement: 'Dr. Kenji Sato recommends adopting Waste-Heat Recovery Loop before winter schedules lock.',
      status: 'interpretation',
      confidence: 0.91,
      sensitivity: 'internal',
      reviewState: 'unreviewed',
      quotes: [
        {
          sourceId: 'src-02',
          quote: 'Recommendation: adopt Waste-Heat Recovery Loop before winter schedules lock.',
        },
      ],
      derivedFrom: ['src-02'],
      relatedEntityIds: ['ent-heat-recovery', 'ent-solstice'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(118),
      updatedAt: makeIso(118),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'clm-30',
      subjectEntityId: 'ent-priya',
      statement: 'Priya Nair coordinates both Substation 4 feeder upgrades and the $312k MCS umbilical procurement.',
      status: 'fact',
      confidence: 0.94,
      sensitivity: 'internal',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'src-03',
          quote: 'Attendees: Elena Vance, Priya Nair (Utility Liaison), Marcus Holt',
        },
      ],
      derivedFrom: ['src-03', 'src-10'],
      relatedEntityIds: ['ent-substation4', 'ent-cascadia-charger'],
      createdByConnection: 'codex-cli-studio',
      createdAt: makeIso(16),
      updatedAt: makeIso(16),
    },
  ];

  const links: LinkRecord[] = [
    { tenantId: TENANT, spaceId, id: 'lnk-01', fromEntityId: 'ent-elena', toEntityId: 'ent-solstice', relation: 'architects', reason: 'Authored Phase 2 Electrification Charter', sourceIds: ['src-01'], confidence: 0.98, reviewState: 'reviewed', createdAt: makeIso(170) },
    { tenantId: TENANT, spaceId, id: 'lnk-02', fromEntityId: 'ent-solstice', toEntityId: 'ent-lfp-pack', relation: 'powered_by', reason: '4.2 MWh Northstar LFP propulsion pack', sourceIds: ['src-01', 'src-05'], confidence: 0.97, reviewState: 'reviewed', createdAt: makeIso(170) },
    { tenantId: TENANT, spaceId, id: 'lnk-03', fromEntityId: 'ent-solstice', toEntityId: 'ent-marrow-terminal', relation: 'berths_at', reason: '11-minute rapid charge turnaround berth', sourceIds: ['src-01'], confidence: 0.97, reviewState: 'reviewed', createdAt: makeIso(170) },
    { tenantId: TENANT, spaceId, id: 'lnk-04', fromEntityId: 'ent-solstice', toEntityId: 'ent-cedar-slip', relation: 'berths_at', reason: 'Eastbound landing across Marrow Bay', sourceIds: ['src-01', 'src-06'], confidence: 0.96, reviewState: 'reviewed', createdAt: makeIso(170) },
    { tenantId: TENANT, spaceId, id: 'lnk-05', fromEntityId: 'ent-marrow-terminal', toEntityId: 'ent-cascadia-charger', relation: 'hosts', reason: 'Primary MCS shore-power coupler installation', sourceIds: ['src-01', 'src-10'], confidence: 0.96, reviewState: 'reviewed', createdAt: makeIso(168) },
    { tenantId: TENANT, spaceId, id: 'lnk-06', fromEntityId: 'ent-marrow-terminal', toEntityId: 'ent-buffer-bank', relation: 'buffered_by', reason: '1.8 MWh flywheel-assisted peak shaving bank', sourceIds: ['src-01'], confidence: 0.94, reviewState: 'reviewed', createdAt: makeIso(168) },
    { tenantId: TENANT, spaceId, id: 'lnk-07', fromEntityId: 'ent-substation4', toEntityId: 'ent-cascadia-charger', relation: 'feeds', reason: 'Feeder supply constrained to 1.9 MW until T-19', sourceIds: ['src-03'], confidence: 0.95, reviewState: 'reviewed', createdAt: makeIso(92) },
    { tenantId: TENANT, spaceId, id: 'lnk-08', fromEntityId: 'ent-buffer-bank', toEntityId: 'ent-substation4', relation: 'shields', reason: 'Prevents peak demand surcharges on Substation 4', sourceIds: ['src-01'], confidence: 0.93, reviewState: 'reviewed', createdAt: makeIso(92) },
    { tenantId: TENANT, spaceId, id: 'lnk-09', fromEntityId: 'ent-priya', toEntityId: 'ent-substation4', relation: 'liaises', reason: 'Utility interconnect and transformer T-19 tracking', sourceIds: ['src-03'], confidence: 0.94, reviewState: 'reviewed', createdAt: makeIso(92) },
    { tenantId: TENANT, spaceId, id: 'lnk-10', fromEntityId: 'ent-priya', toEntityId: 'ent-cascadia-charger', relation: 'procures', reason: 'Liquid-cooled MCS umbilical procurement', sourceIds: ['src-10'], confidence: 0.93, reviewState: 'reviewed', createdAt: makeIso(17) },
    { tenantId: TENANT, spaceId, id: 'lnk-11', fromEntityId: 'ent-kenji', toEntityId: 'ent-lfp-pack', relation: 'validates', reason: 'Led cold-water sea trial thermal envelope tests', sourceIds: ['src-02'], confidence: 0.96, reviewState: 'reviewed', createdAt: makeIso(120) },
    { tenantId: TENANT, spaceId, id: 'lnk-12', fromEntityId: 'ent-kenji', toEntityId: 'ent-heat-recovery', relation: 'proposes', reason: 'Offsets 148 kW fog cabin heating load', sourceIds: ['src-02'], confidence: 0.91, reviewState: 'unreviewed', createdAt: makeIso(119) },
    { tenantId: TENANT, spaceId, id: 'lnk-13', fromEntityId: 'ent-heat-recovery', toEntityId: 'ent-lfp-pack', relation: 'reclaims_from', reason: 'Reuses glycol rapid-charge & inverter thermal loop', sourceIds: ['src-02'], confidence: 0.88, reviewState: 'unreviewed', createdAt: makeIso(119) },
    { tenantId: TENANT, spaceId, id: 'lnk-14', fromEntityId: 'ent-marcus', toEntityId: 'ent-marrow-pulse', relation: 'designs', reason: 'Authored RFC-014 CBOR edge telemetry protocol', sourceIds: ['src-04'], confidence: 0.97, reviewState: 'reviewed', createdAt: makeIso(80) },
    { tenantId: TENANT, spaceId, id: 'lnk-15', fromEntityId: 'ent-marrow-pulse', toEntityId: 'ent-solstice', relation: 'instruments', reason: '20 Hz telemetry & sub-400ms thermal alert stream', sourceIds: ['src-04'], confidence: 0.96, reviewState: 'reviewed', createdAt: makeIso(80) },
    { tenantId: TENANT, spaceId, id: 'lnk-16', fromEntityId: 'ent-marrow-pulse', toEntityId: 'ent-lfp-pack', relation: 'monitors', reason: 'Streams cell deltas & off-gassing thresholds', sourceIds: ['src-04', 'src-08'], confidence: 0.95, reviewState: 'reviewed', createdAt: makeIso(34) },
    { tenantId: TENANT, spaceId, id: 'lnk-17', fromEntityId: 'ent-adr09', toEntityId: 'ent-marrow-pulse', relation: 'governs', reason: 'Enforces immutable raw frame storage & audit', sourceIds: ['src-07'], confidence: 0.99, reviewState: 'reviewed', createdAt: makeIso(43) },
    { tenantId: TENANT, spaceId, id: 'lnk-18', fromEntityId: 'ent-elena', toEntityId: 'ent-adr09', relation: 'approved', reason: 'Co-signed ADR-09 telemetry audit invariant', sourceIds: ['src-07'], confidence: 0.98, reviewState: 'reviewed', createdAt: makeIso(43) },
    { tenantId: TENANT, spaceId, id: 'lnk-19', fromEntityId: 'ent-marcus', toEntityId: 'ent-adr09', relation: 'approved', reason: 'Co-signed ADR-09 telemetry audit invariant', sourceIds: ['src-07'], confidence: 0.98, reviewState: 'reviewed', createdAt: makeIso(43) },
    { tenantId: TENANT, spaceId, id: 'lnk-20', fromEntityId: 'ent-cedar-slip', toEntityId: 'ent-vacuum-mooring', relation: 'installs', reason: 'Automated mooring following seismic piling collars', sourceIds: ['src-06'], confidence: 0.93, reviewState: 'reviewed', createdAt: makeIso(52) },
    { tenantId: TENANT, spaceId, id: 'lnk-21', fromEntityId: 'ent-vacuum-mooring', toEntityId: 'ent-cascadia-charger', relation: 'extends_dwell', reason: 'Recovers 2 minutes of megawatt charging dwell', sourceIds: ['src-06', 'src-11'], confidence: 0.91, reviewState: 'unreviewed', createdAt: makeIso(52) },
    { tenantId: TENANT, spaceId, id: 'lnk-22', fromEntityId: 'ent-hannah', toEntityId: 'ent-tide-dispatch', relation: 'models', reason: 'Derived 11% drag reduction against 4.6-knot ebb', sourceIds: ['src-09'], confidence: 0.92, reviewState: 'unreviewed', createdAt: makeIso(24) },
    { tenantId: TENANT, spaceId, id: 'lnk-23', fromEntityId: 'ent-tide-dispatch', toEntityId: 'ent-solstice', relation: 'optimizes', reason: 'Speed-curve policy for winter westbound runs', sourceIds: ['src-09'], confidence: 0.9, reviewState: 'unreviewed', createdAt: makeIso(24) },
    { tenantId: TENANT, spaceId, id: 'lnk-24', fromEntityId: 'ent-margin-ui', toEntityId: 'ent-marrow-pulse', relation: 'consumes', reason: 'Translates live SoC telemetry to crossing minutes', sourceIds: ['src-11', 'src-04'], confidence: 0.87, reviewState: 'unreviewed', createdAt: makeIso(10) },
    { tenantId: TENANT, spaceId, id: 'lnk-25', fromEntityId: 'ent-margin-ui', toEntityId: 'ent-solstice', relation: 'guides_crew', reason: 'Bridge situational awareness on winter crossings', sourceIds: ['src-11'], confidence: 0.88, reviewState: 'unreviewed', createdAt: makeIso(10) },
    { tenantId: TENANT, spaceId, id: 'lnk-26', fromEntityId: 'ent-cascadia-charger', toEntityId: 'ent-solstice', relation: 'charges', reason: 'Megawatt turnaround charging at Berth 1', sourceIds: ['src-01'], confidence: 0.97, reviewState: 'reviewed', createdAt: makeIso(168) },
  ];

  const reviews: ReviewRecord[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'rev-01',
      kind: 'contradiction',
      status: 'open',
      question: 'Reconcile Cascadia Shore Charger continuous rating: 2.4 MW charter vs. 1.9 MW Substation 4 harmonic cap',
      detail:
        'Phase 2 Charter (src-01) budgets 2.4 MW continuous shore charging for the 11-minute turnaround, while Harbor Grid Interconnect Minutes (src-03) cap continuous draw at 1.9 MW until Transformer T-19 commissions in November 2027.',
      subjectIds: ['ent-cascadia-charger', 'clm-03', 'clm-04'],
      sourceIds: ['src-01', 'src-03'],
      options: [
        {
          id: 'adopt-phased-cap',
          label: 'Adopt 1.9 MW interim cap + buffer boost',
          description: 'Keep 2.4 MW hardware spec, record 1.9 MW grid limit until Nov 2027, and bridge the 0.5 MW delta with the 1.8 MWh terminal buffer.',
          effect: 'Marks clm-04 active interim constraint; clears dispute.',
        },
        {
          id: 'supersede-charter',
          label: 'Supersede 2.4 MW charter claim',
          description: 'Downgrade clm-03 to superseded and re-plan turnaround dwell around 1.9 MW max charging.',
          effect: 'Marks clm-03 superseded; flags schedule review.',
        },
        {
          id: 'keep-disputed',
          label: 'Keep disputed pending harmonic filter quote',
          description: 'Defer resolution until Priya Nair confirms active harmonic filter cost from vendor.',
          effect: 'Leaves claims disputed; adds follow-up note.',
        },
      ],
      raisedByConnection: 'codex-cli-studio',
      workItemId: 'wrk-103',
      createdAt: makeIso(8),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'rev-02',
      kind: 'entity_merge',
      status: 'open',
      question: 'Merge candidate "Cascadia MCS-2400" into canonical entity "Cascadia Shore Charger"?',
      detail:
        'Procurement Memo (src-10) mentions "2.4 MW liquid-cooled MCS umbilical assembly" and "Cascadia MCS-2400" as the berth coupler hardware. Automated entity resolution scored 0.91 cosine similarity with "Cascadia Shore Charger".',
      subjectIds: ['ent-cascadia-charger'],
      sourceIds: ['src-01', 'src-10'],
      options: [
        {
          id: 'merge-alias',
          label: 'Merge as alias of Cascadia Shore Charger',
          description: 'Consolidate claims and procurement quotes under ent-cascadia-charger while retaining MCS-2400 as an alias.',
          effect: 'Adds alias + consolidates 2 procurement claims.',
        },
        {
          id: 'keep-separate',
          label: 'Keep MCS Umbilical as distinct subsystem',
          description: 'Model the liquid-cooled cable umbilical separately from the power electronics cabinet.',
          effect: 'Creates child system entity linked via component_of.',
        },
      ],
      raisedByConnection: 'claude-code-macbook',
      workItemId: 'wrk-105',
      createdAt: makeIso(6.5),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'rev-03',
      kind: 'source_approval',
      status: 'open',
      question: 'Approve agent-authored draft "Cedar Point Microgrid Option" (src-12) for indexing?',
      detail:
        'Connection codex-cli-studio submitted a speculative 900 kW rooftop solar + tidal micro-turbine note. Because trustedDirectAdd is off for exploratory agent notes, owner approval is required before promotion to accepted sources.',
      subjectIds: ['src-12', 'ent-cedar-slip'],
      sourceIds: ['src-12'],
      options: [
        {
          id: 'approve-source',
          label: 'Approve and index into study',
          description: 'Promote src-12 to accepted status and retain hypothesis epistemic labels on extracted claims.',
          effect: 'Marks src-12 accepted; enqueues verify_claims.',
        },
        {
          id: 'block-source',
          label: 'Hold out of baseline (block)',
          description: 'Keep raw text archived in audit history without promoting to the active knowledge graph.',
          effect: 'Marks src-12 blocked; preserves audit trail.',
        },
      ],
      raisedByConnection: 'codex-cli-studio',
      workItemId: 'wrk-109',
      createdAt: makeIso(3),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'rev-04',
      kind: 'directive',
      status: 'open',
      question: 'Accept directive: Require winter SoC margin mitigation before Phase 2 schedule freeze',
      detail:
        'Proposed guidance directive pairing Dr. Kenji Sato’s Waste-Heat Recovery recommendation (clm-07) with Dr. Hannah Lindqvist’s Tide-Aware Dispatch model (clm-08) to close the 17.4% reserve margin gap.',
      subjectIds: ['ent-heat-recovery', 'ent-tide-dispatch', 'clm-07', 'clm-08'],
      sourceIds: ['src-02', 'src-09'],
      options: [
        {
          id: 'accept-both',
          label: 'Accept directive (pair both mitigations)',
          description: 'Require both Waste-Heat Recovery and Tide-Aware Dispatch in winter simulation sign-off.',
          effect: 'Resolves clm-07/clm-08 tension as complementary.',
        },
        {
          id: 'software-first',
          label: 'Prioritize Tide-Aware Dispatch trial first',
          description: 'Test software speed-curve optimization in sea trials before committing hull plumbing changes.',
          effect: 'Marks clm-08 active trial; defers hardware retrofit.',
        },
        {
          id: 'reject-directive',
          label: 'Reject directive',
          description: 'Dismiss guidance and maintain current 17.4% winter floor review independently.',
          effect: 'Closes directive as rejected.',
        },
      ],
      raisedByConnection: 'claude-research-worker',
      createdAt: makeIso(2.1),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'rev-05',
      kind: 'directive',
      status: 'resolved',
      question: 'Ratify ADR-09 immutable telemetry storage & human-gated agent corrections',
      detail: 'Confirm that all agent workers operate strictly append-only on calibration and sea-trial records.',
      subjectIds: ['ent-adr09', 'ent-marrow-pulse'],
      sourceIds: ['src-07'],
      options: [
        { id: 'ratify', label: 'Ratify ADR-09', description: 'Lock immutable storage invariant for all space workers.' },
        { id: 'revise', label: 'Request revisions', description: 'Return to Marcus Holt for narrower scope.' },
      ],
      raisedByConnection: 'claude-code-macbook',
      createdAt: makeIso(43),
      resolution: {
        optionId: 'ratify',
        note: 'Matches Vellum core audit invariant and USCG inspection expectations.',
        why: 'Raw sensor logs must remain verifiable for Coast Guard Subchapter K audits.',
        resolvedBy: OWNER,
        resolvedAt: makeIso(41),
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'rev-06',
      kind: 'disambiguation',
      status: 'resolved',
      question: 'Disambiguate "Marrow Bay Terminal" vs "Cedar Point Slip" berth turnarounds',
      detail: 'Ensure the 11-minute charging window attaches solely to Marrow Bay Terminal (Berth 1).',
      subjectIds: ['ent-marrow-terminal', 'ent-cedar-slip'],
      sourceIds: ['src-01', 'src-06'],
      options: [
        { id: 'split-berths', label: 'Keep berths distinct', description: 'Attach MCS charging to Marrow Bay Terminal and vacuum mooring pilot to Cedar Point Slip.' },
      ],
      raisedByConnection: 'claude-research-worker',
      createdAt: makeIso(50),
      resolution: {
        optionId: 'split-berths',
        why: 'Charging infrastructure is only funded for Marrow Bay Berth 1 in Phase 2.',
        resolvedBy: OWNER,
        resolvedAt: makeIso(48),
      },
    },
  ];

  const workItems: WorkItem[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-111',
      type: 'verify_claims',
      status: 'queued',
      priority: 85,
      depth: 1,
      inputRefs: ['src-11', 'clm-25', 'clm-26'],
      instructionVersion: 'v1.4.2',
      payload: { checkVerbatimQuotes: true, topic: 'nordic-turnaround' },
      dependsOn: [],
      baseSequence: 412,
      attempt: 0,
      maxAttempts: 3,
      availableAt: makeIso(0.1),
      etag: 'etag-412-b9a1',
      createdBy: OWNER,
      createdAt: makeIso(1.2),
      updatedAt: makeIso(0.2),
      errors: [],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-110',
      type: 'compose_summary',
      status: 'queued',
      priority: 60,
      depth: 1,
      inputRefs: ['ent-solstice', 'ent-cascadia-charger', 'ent-substation4'],
      instructionVersion: 'v1.4.2',
      payload: { focus: 'winter-turnaround-readiness' },
      dependsOn: ['wrk-108'],
      baseSequence: 411,
      attempt: 0,
      maxAttempts: 3,
      availableAt: makeIso(0.5),
      etag: 'etag-411-f02e',
      createdBy: OWNER,
      createdAt: makeIso(2.0),
      updatedAt: makeIso(0.8),
      errors: [],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-108',
      type: 'extract_source',
      status: 'leased',
      priority: 95,
      depth: 0,
      inputRefs: ['src-10'],
      instructionVersion: 'v1.4.2',
      payload: { extractEntities: true, extractClaims: true },
      dependsOn: [],
      baseSequence: 410,
      attempt: 1,
      maxAttempts: 3,
      leaseToken: 'lease-9d81c4',
      leasedByConnection: 'claude-code-macbook',
      leasedByPrincipal: OWNER,
      leasedAt: makeIso(0.08),
      leaseExpiresAt: makeFutureIso(11),
      availableAt: makeIso(0.3),
      etag: 'etag-410-81cc',
      createdBy: OWNER,
      createdAt: makeIso(0.6),
      updatedAt: makeIso(0.08),
      errors: [],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-107',
      type: 'resolve_entities',
      status: 'leased',
      priority: 75,
      depth: 1,
      inputRefs: ['ent-lfp-pack', 'src-05', 'src-08'],
      instructionVersion: 'v1.4.2',
      payload: { similarityThreshold: 0.88 },
      dependsOn: [],
      baseSequence: 409,
      attempt: 1,
      maxAttempts: 3,
      leaseToken: 'lease-4a7e19',
      leasedByConnection: 'claude-research-worker',
      leasedByPrincipal: OWNER,
      leasedAt: makeIso(0.04),
      leaseExpiresAt: makeFutureIso(14),
      availableAt: makeIso(0.4),
      etag: 'etag-409-33de',
      createdBy: OWNER,
      createdAt: makeIso(0.9),
      updatedAt: makeIso(0.04),
      errors: [],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-109',
      type: 'extract_source',
      status: 'needs_review',
      priority: 70,
      depth: 0,
      inputRefs: ['src-12'],
      instructionVersion: 'v1.4.2',
      payload: { gatedReviewId: 'rev-03' },
      dependsOn: [],
      baseSequence: 408,
      attempt: 1,
      maxAttempts: 3,
      availableAt: makeIso(3),
      etag: 'etag-408-c120',
      createdBy: OWNER,
      createdAt: makeIso(3.1),
      updatedAt: makeIso(3),
      errors: [],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-106',
      type: 'reprocess_source',
      status: 'dead_letter',
      priority: 90,
      depth: 1,
      inputRefs: ['src-08'],
      instructionVersion: 'v1.3.9',
      payload: { reason: 'verbatim-citation-strict-recheck' },
      dependsOn: [],
      baseSequence: 398,
      attempt: 3,
      maxAttempts: 3,
      availableAt: makeIso(12),
      etag: 'etag-398-dead',
      createdBy: OWNER,
      createdAt: makeIso(18),
      updatedAt: makeIso(5.2),
      errors: [
        {
          attempt: 1,
          at: makeIso(16.5),
          connectionId: 'codex-cli-studio',
          message: 'Citation validation failed: proposed quote "A-60 fire bulkhead + 2s exhaust" did not appear verbatim in src-08.',
          retryable: true,
        },
        {
          attempt: 2,
          at: makeIso(11.1),
          connectionId: 'codex-cli-studio',
          message: 'Optimistic concurrency conflict: expectedBaseSequence 398 stale against headSequence 405.',
          retryable: true,
        },
        {
          attempt: 3,
          at: makeIso(5.2),
          connectionId: 'claude-research-worker',
          message: 'Sensitivity ceiling exceeded: worker connection maxSensitivity=internal cannot read confidential source src-08.',
          retryable: false,
        },
      ],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-105',
      type: 'resolve_entities',
      status: 'dead_letter',
      priority: 65,
      depth: 1,
      inputRefs: ['src-03', 'src-10'],
      instructionVersion: 'v1.4.0',
      payload: { candidatePair: ['Cascadia MCS-2400', 'Cascadia Shore Charger'] },
      dependsOn: [],
      baseSequence: 401,
      attempt: 3,
      maxAttempts: 3,
      availableAt: makeIso(9),
      etag: 'etag-401-dead',
      createdBy: OWNER,
      createdAt: makeIso(14),
      updatedAt: makeIso(6.4),
      errors: [
        {
          attempt: 1,
          at: makeIso(13.2),
          connectionId: 'claude-code-macbook',
          message: 'Lease expired before commitWork after 600s without heartbeat.',
          retryable: true,
        },
        {
          attempt: 2,
          at: makeIso(9.8),
          connectionId: 'claude-code-macbook',
          message: 'Auto-merge blocked by policy: entity merge requires owner review (raised rev-02).',
          retryable: true,
        },
        {
          attempt: 3,
          at: makeIso(6.4),
          connectionId: 'claude-code-macbook',
          message: 'Max attempts reached while waiting on unresolved entity merge rev-02.',
          retryable: false,
        },
      ],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-104',
      type: 'extract_source',
      status: 'done',
      priority: 80,
      depth: 0,
      inputRefs: ['src-09'],
      instructionVersion: 'v1.4.1',
      payload: { extractEntities: true },
      dependsOn: [],
      baseSequence: 402,
      attempt: 1,
      maxAttempts: 3,
      availableAt: makeIso(26),
      etag: 'etag-404-99a0',
      commitSequence: 404,
      createdBy: OWNER,
      createdAt: makeIso(26),
      updatedAt: makeIso(24),
      errors: [],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-103',
      type: 'verify_claims',
      status: 'done',
      priority: 90,
      depth: 1,
      inputRefs: ['src-03', 'clm-03', 'clm-04'],
      instructionVersion: 'v1.4.0',
      payload: { detectContradictions: true },
      dependsOn: [],
      baseSequence: 391,
      attempt: 1,
      maxAttempts: 3,
      availableAt: makeIso(95),
      etag: 'etag-395-18bf',
      commitSequence: 395,
      createdBy: OWNER,
      createdAt: makeIso(95),
      updatedAt: makeIso(92),
      errors: [],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-102',
      type: 'extract_source',
      status: 'done',
      priority: 80,
      depth: 0,
      inputRefs: ['src-04'],
      instructionVersion: 'v1.3.9',
      payload: { extractEntities: true },
      dependsOn: [],
      baseSequence: 382,
      attempt: 1,
      maxAttempts: 3,
      availableAt: makeIso(84),
      etag: 'etag-385-77c2',
      commitSequence: 385,
      createdBy: OWNER,
      createdAt: makeIso(84),
      updatedAt: makeIso(80),
      errors: [],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'wrk-101',
      type: 'extract_source',
      status: 'done',
      priority: 95,
      depth: 0,
      inputRefs: ['src-01'],
      instructionVersion: 'v1.3.8',
      payload: { extractEntities: true, extractClaims: true },
      dependsOn: [],
      baseSequence: 360,
      attempt: 1,
      maxAttempts: 3,
      availableAt: makeIso(180),
      etag: 'etag-364-110d',
      commitSequence: 364,
      createdBy: OWNER,
      createdAt: makeIso(180),
      updatedAt: makeIso(170),
      errors: [],
    },
  ];

  const audit: AuditEntry[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-412',
      sequence: 412,
      ts: makeIso(0.04),
      action: 'queue.claim',
      principalId: OWNER,
      connectionId: 'claude-research-worker',
      why: 'Claimed entity resolution pass for Northstar LFP pack & Coast Guard thermal notes.',
      subjectIds: { workItemId: 'wrk-107', entityId: 'ent-lfp-pack' },
      outcome: 'ok',
      serverSeen: {
        connectionId: 'claude-research-worker',
        workItemId: 'wrk-107',
        leaseToken: 'lease-4a7e19',
        attempt: 1,
        baseSequence: 409,
        fencedInputs: ['src-05'],
        withheldInputs: ['src-08'],
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        agentVersion: '2.1.14',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        toolsUsed: ['queue_claim', 'kb_get_entity'],
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-411',
      sequence: 411,
      ts: makeIso(0.08),
      action: 'queue.claim',
      principalId: OWNER,
      connectionId: 'claude-code-macbook',
      why: 'Extracting MCS umbilical procurement pricing and icing constraints from src-10.',
      subjectIds: { workItemId: 'wrk-108', sourceId: 'src-10' },
      outcome: 'ok',
      serverSeen: {
        connectionId: 'claude-code-macbook',
        workItemId: 'wrk-108',
        leaseToken: 'lease-9d81c4',
        attempt: 1,
        sensitivityGranted: 'confidential',
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        agentVersion: '2.1.14',
        model: 'claude-opus-4-6',
        effort: 'high',
        tokensUsed: 18420,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-410',
      sequence: 410,
      ts: makeIso(0.35),
      action: 'kb.search',
      principalId: OWNER,
      connectionId: 'claude-research-worker',
      why: 'Checking existing thermal containment claims before summarizing winter crossings.',
      subjectIds: { entityId: 'ent-lfp-pack' },
      outcome: 'withheld_by_sensitivity',
      serverSeen: {
        query: 'bulkhead thermal hydrogen fluoride',
        hitsReturned: 3,
        withheldCount: 2,
        connectionMaxSensitivity: 'internal',
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-sonnet-4-6',
        toolsUsed: ['kb_search'],
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-409',
      sequence: 409,
      ts: makeIso(1.2),
      action: 'queue.enqueue',
      principalId: OWNER,
      connectionId: 'web-owner-session',
      why: 'Queued strict verbatim quote verification on Nordic turnaround claims.',
      subjectIds: { workItemId: 'wrk-111', sourceId: 'src-11' },
      outcome: 'ok',
      serverSeen: {
        workItemId: 'wrk-111',
        priority: 85,
        depth: 1,
        instructionVersion: 'v1.4.2',
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-408',
      sequence: 408,
      ts: makeIso(2.1),
      action: 'kb.directive.add',
      principalId: OWNER,
      connectionId: 'claude-research-worker',
      why: 'Proposed winter SoC margin mitigation directive pairing heat recovery with Tide-Aware Dispatch.',
      subjectIds: { directiveId: 'dir-04', reviewId: 'rev-04', entityId: 'ent-heat-recovery' },
      outcome: 'ok',
      serverSeen: {
        directiveKind: 'guidance',
        reviewQueued: true,
        reviewId: 'rev-04',
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        tokensUsed: 9320,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-407',
      sequence: 407,
      ts: makeIso(3.0),
      action: 'kb.source.add',
      principalId: OWNER,
      connectionId: 'codex-cli-studio',
      why: 'Submitted exploratory Cedar Point solar canopy & micro-turbine sizing draft for owner review.',
      subjectIds: { sourceId: 'src-12', reviewId: 'rev-03', workItemId: 'wrk-109' },
      outcome: 'ok',
      serverSeen: {
        sourceId: 'src-12',
        status: 'pending_review',
        authoredByAgent: true,
        trustedDirectAdd: false,
        contentHash: 'sha256:d772c5e0914a',
      },
      agentClaimed: {
        agentProgram: 'codex-cli',
        agentVersion: '0.42.0',
        model: 'gpt-5.3-codex',
        effort: 'medium',
        tokensUsed: 14110,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-406',
      sequence: 406,
      ts: makeIso(5.2),
      action: 'queue.dead_letter',
      principalId: OWNER,
      connectionId: 'claude-research-worker',
      why: 'Moved wrk-106 to dead_letter after non-retryable sensitivity ceiling denial on confidential src-08.',
      subjectIds: { workItemId: 'wrk-106', sourceId: 'src-08' },
      outcome: 'rejected',
      serverSeen: {
        attempt: 3,
        maxAttempts: 3,
        requiredSensitivity: 'confidential',
        connectionMaxSensitivity: 'internal',
        retryable: false,
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-sonnet-4-6',
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-405',
      sequence: 405,
      ts: makeIso(6.4),
      action: 'queue.dead_letter',
      principalId: OWNER,
      connectionId: 'claude-code-macbook',
      why: 'Dead-lettered entity merge worker wrk-105 after max attempts pending human decision on rev-02.',
      subjectIds: { workItemId: 'wrk-105', reviewId: 'rev-02', entityId: 'ent-cascadia-charger' },
      outcome: 'rejected',
      serverSeen: {
        attempt: 3,
        maxAttempts: 3,
        raisedReviewId: 'rev-02',
        policy: 'no-auto-merge-without-owner',
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-opus-4-6',
        tokensUsed: 12050,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-404',
      sequence: 404,
      ts: makeIso(8.0),
      action: 'queue.commit',
      principalId: OWNER,
      connectionId: 'codex-cli-studio',
      why: 'Committed Substation 4 harmonic constraint claim and opened contradiction review rev-01 against Phase 2 Charter.',
      subjectIds: { workItemId: 'wrk-103', claimId: 'clm-04', reviewId: 'rev-01' },
      outcome: 'ok',
      serverSeen: {
        commitSequence: 395,
        checksPassed: ['lease_valid', 'base_sequence_fresh', 'verbatim_quotes_100pct', 'sensitivity_ok'],
        savedClaimIds: ['clm-04', 'clm-09', 'clm-10'],
        raisedReviewIds: ['rev-01'],
      },
      agentClaimed: {
        agentProgram: 'codex-cli',
        agentVersion: '0.42.0',
        model: 'gpt-5.3-codex',
        effort: 'high',
        tokensUsed: 24800,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-403',
      sequence: 403,
      ts: makeIso(10.0),
      action: 'kb.citations.check',
      principalId: OWNER,
      connectionId: 'claude-research-worker',
      why: 'Verified verbatim quote offsets for Nordic turnaround claims before commit.',
      subjectIds: { sourceId: 'src-11', claimId: 'clm-25' },
      outcome: 'ok',
      serverSeen: {
        citationsChecked: 2,
        validCount: 2,
        invalidCount: 0,
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-sonnet-4-6',
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-402',
      sequence: 402,
      ts: makeIso(11.1),
      action: 'queue.fail',
      principalId: OWNER,
      connectionId: 'codex-cli-studio',
      why: 'Attempt 2 on wrk-106 rejected due to stale baseSequence during concurrent index rebuild.',
      subjectIds: { workItemId: 'wrk-106', sourceId: 'src-08' },
      outcome: 'rejected',
      serverSeen: {
        attempt: 2,
        expectedBaseSequence: 398,
        actualHeadSequence: 405,
        retryable: true,
      },
      agentClaimed: {
        agentProgram: 'codex-cli',
        model: 'gpt-5.3-codex',
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-401',
      sequence: 401,
      ts: makeIso(14.0),
      action: 'index.rebuild',
      principalId: OWNER,
      connectionId: 'system-maintenance',
      why: 'Rebuilt SQLite FTS5 snapshot for personal-lab through headSequence 405.',
      subjectIds: {},
      outcome: 'ok',
      serverSeen: {
        indexSequence: 405,
        documentsIndexed: 60,
        elapsedMs: 38,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-400',
      sequence: 400,
      ts: makeIso(16.5),
      action: 'queue.fail',
      principalId: OWNER,
      connectionId: 'codex-cli-studio',
      why: 'Server rejected paraphrased citation on wrk-106; verbatim substring check failed.',
      subjectIds: { workItemId: 'wrk-106', sourceId: 'src-08' },
      outcome: 'rejected',
      serverSeen: {
        attempt: 1,
        checkFailed: 'verbatim_quote_mismatch',
        retryable: true,
      },
      agentClaimed: {
        agentProgram: 'codex-cli',
        model: 'gpt-5.3-codex',
        tokensUsed: 8410,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-399',
      sequence: 399,
      ts: makeIso(18.0),
      action: 'kb.source.add',
      principalId: OWNER,
      connectionId: 'web-owner-session',
      why: 'Added confidential MCS umbilical procurement quote memo for berth budgeting.',
      subjectIds: { sourceId: 'src-10' },
      outcome: 'ok',
      serverSeen: {
        sourceId: 'src-10',
        sensitivity: 'confidential',
        byteLength: utf8Length(rawContents['src-10']),
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-398',
      sequence: 398,
      ts: makeIso(21.0),
      action: 'auth.denied',
      principalId: 'unknown-caller',
      connectionId: 'unauthenticated',
      why: 'Blocked unauthenticated request to /api/spaces/personal-lab/sources under fail-closed allowlist.',
      subjectIds: {},
      outcome: 'rejected',
      serverSeen: {
        reason: 'missing_bearer_or_session',
        allowlistPolicy: 'single-user-fail-closed',
        remoteIpMasked: '203.0.113.x',
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-397',
      sequence: 397,
      ts: makeIso(24.0),
      action: 'queue.commit',
      principalId: OWNER,
      connectionId: 'claude-research-worker',
      why: 'Extracted Marrow Narrows winter current drag model and Tide-Aware Dispatch hypothesis from src-09.',
      subjectIds: { workItemId: 'wrk-104', sourceId: 'src-09', entityId: 'ent-tide-dispatch' },
      outcome: 'ok',
      serverSeen: {
        commitSequence: 404,
        savedEntityIds: ['ent-hannah', 'ent-tide-dispatch'],
        savedClaimIds: ['clm-08', 'clm-22'],
        checksPassed: ['lease_valid', 'verbatim_quotes_100pct'],
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        tokensUsed: 15620,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-396',
      sequence: 396,
      ts: makeIso(28.5),
      action: 'kb.evidence',
      principalId: OWNER,
      connectionId: 'claude-code-macbook',
      why: 'Assembled fenced evidence bundle for winter crossing reserve SoC margin analysis.',
      subjectIds: { entityId: 'ent-solstice' },
      outcome: 'ok',
      serverSeen: {
        query: 'winter reserve SoC margin cabin heating',
        claimsBundled: 4,
        fencedPassages: 4,
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-opus-4-6',
        toolsUsed: ['kb_evidence'],
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-395',
      sequence: 395,
      ts: makeIso(34.0),
      action: 'kb.source.add',
      principalId: OWNER,
      connectionId: 'web-owner-session',
      why: 'Recorded Coast Guard A-60 thermal containment briefing under confidential classification.',
      subjectIds: { sourceId: 'src-08' },
      outcome: 'ok',
      serverSeen: {
        sourceId: 'src-08',
        sensitivity: 'confidential',
        status: 'accepted',
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-394',
      sequence: 394,
      ts: makeIso(41.0),
      action: 'review.resolve',
      principalId: OWNER,
      connectionId: 'web-owner-session',
      why: 'Raw sensor logs must remain verifiable for Coast Guard Subchapter K audits.',
      subjectIds: { reviewId: 'rev-05', entityId: 'ent-adr09' },
      outcome: 'ok',
      serverSeen: {
        optionId: 'ratify',
        resolvedBy: OWNER,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-393',
      sequence: 393,
      ts: makeIso(43.0),
      action: 'kb.source.add',
      principalId: OWNER,
      connectionId: 'claude-code-macbook',
      why: 'Captured ADR-09 immutable telemetry storage decision record.',
      subjectIds: { sourceId: 'src-07', entityId: 'ent-adr09' },
      outcome: 'ok',
      serverSeen: {
        sourceId: 'src-07',
        sensitivity: 'shareable',
        idempotentReplay: false,
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-opus-4-6',
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-392',
      sequence: 392,
      ts: makeIso(48.0),
      action: 'review.resolve',
      principalId: OWNER,
      connectionId: 'web-owner-session',
      why: 'Charging infrastructure is only funded for Marrow Bay Berth 1 in Phase 2.',
      subjectIds: { reviewId: 'rev-06', entityId: 'ent-marrow-terminal' },
      outcome: 'ok',
      serverSeen: {
        optionId: 'split-berths',
        resolvedBy: OWNER,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-391',
      sequence: 391,
      ts: makeIso(52.0),
      action: 'kb.connections.read',
      principalId: OWNER,
      connectionId: 'claude-code-macbook',
      why: 'Mapped berth turnaround dependencies between Cedar Point Slip and Cascadia Shore Charger.',
      subjectIds: { entityId: 'ent-cedar-slip' },
      outcome: 'ok',
      serverSeen: {
        incomingCount: 1,
        outgoingCount: 1,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-390',
      sequence: 390,
      ts: makeIso(60.0),
      action: 'kb.source.add',
      principalId: OWNER,
      connectionId: 'claude-research-worker',
      why: 'Added supplier cell benchmark comparing Northstar LFP-314Ah against Borealis Sodium-Ion.',
      subjectIds: { sourceId: 'src-05' },
      outcome: 'ok',
      serverSeen: {
        sourceId: 'src-05',
        authoredByAgent: true,
        sensitivity: 'internal',
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-sonnet-4-6',
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-389',
      sequence: 389,
      ts: makeIso(78.0),
      action: 'queue.commit',
      principalId: OWNER,
      connectionId: 'codex-cli-studio',
      why: 'Replayed commit idempotency key after transient network timeout on wrk-102.',
      subjectIds: { workItemId: 'wrk-102', sourceId: 'src-04' },
      outcome: 'idempotent_replay',
      serverSeen: {
        commitSequence: 385,
        idempotencyKey: 'idem-wrk102-1',
        replayed: true,
      },
      agentClaimed: {
        agentProgram: 'codex-cli',
        model: 'gpt-5.3-codex',
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-388',
      sequence: 388,
      ts: makeIso(80.0),
      action: 'queue.commit',
      principalId: OWNER,
      connectionId: 'codex-cli-studio',
      why: 'Extracted Marrow Pulse 20 Hz CBOR bus and Ed25519 buffering specs from RFC-014.',
      subjectIds: { workItemId: 'wrk-102', sourceId: 'src-04', entityId: 'ent-marrow-pulse' },
      outcome: 'ok',
      serverSeen: {
        commitSequence: 385,
        savedClaimIds: ['clm-11', 'clm-12', 'clm-13'],
        checksPassed: ['lease_valid', 'verbatim_quotes_100pct'],
      },
      agentClaimed: {
        agentProgram: 'codex-cli',
        model: 'gpt-5.3-codex',
        tokensUsed: 19240,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-387',
      sequence: 387,
      ts: makeIso(82.0),
      action: 'queue.heartbeat',
      principalId: OWNER,
      connectionId: 'codex-cli-studio',
      why: 'Extended lease while cross-checking RFC-014 alert latency claims.',
      subjectIds: { workItemId: 'wrk-102' },
      outcome: 'ok',
      serverSeen: {
        extendSeconds: 300,
        attempt: 1,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-386',
      sequence: 386,
      ts: makeIso(120.0),
      action: 'kb.source.read_passage',
      principalId: OWNER,
      connectionId: 'claude-research-worker',
      why: 'Fetched fenced passage from Dec 14 sea trials to verify 148 kW cabin heating draw.',
      subjectIds: { sourceId: 'src-02', claimId: 'clm-07' },
      outcome: 'ok',
      serverSeen: {
        matched: true,
        fencedWithUntrustedDelimiter: true,
      },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'aud-385',
      sequence: 385,
      ts: makeIso(170.0),
      action: 'queue.commit',
      principalId: OWNER,
      connectionId: 'claude-code-macbook',
      why: 'Initial Phase 2 Charter extraction establishing MV Solstice, Marrow Bay Terminal, and Cascadia Shore Charger.',
      subjectIds: { workItemId: 'wrk-101', sourceId: 'src-01', entityId: 'ent-solstice' },
      outcome: 'ok',
      serverSeen: {
        commitSequence: 364,
        savedEntityIds: ['ent-solstice', 'ent-elena', 'ent-marrow-terminal', 'ent-cascadia-charger'],
        savedClaimIds: ['clm-01', 'clm-02', 'clm-03', 'clm-05'],
      },
      agentClaimed: {
        agentProgram: 'claude-code',
        model: 'claude-opus-4-6',
        effort: 'high',
        tokensUsed: 27410,
      },
    },
  ];

  return {
    space,
    sources,
    rawContents,
    entities,
    claims,
    links,
    reviews,
    workItems,
    audit,
    withheldSources: 1,
    withheldEntities: 1,
    withheldClaims: 2,
  };
}

function buildHarborResearchDataset(): SpaceDataset {
  const spaceId = 'harbor-research';
  const space: SpaceRecord = {
    tenantId: TENANT,
    spaceId,
    name: 'Harbor Research',
    description: 'Regional Puget Sound utility tariffs, berth lease covenants, and shore-power standards across neighboring crossings.',
    ownerId: OWNER,
    visibility: 'shared',
    defaultSensitivity: 'shareable',
    members: [
      {
        principalId: OWNER,
        role: 'owner',
        maxSensitivity: 'embargoed',
        addedAt: makeIso(500),
        addedBy: OWNER,
      },
    ],
    headSequence: 108,
    indexSequence: 108,
    createdAt: makeIso(500),
    updatedAt: makeIso(5),
  };

  const rawContents: Record<string, string> = {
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

  const sources: SourceRecord[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'hsrc-01',
      title: 'Puget Marine Tariff Schedule 44-E',
      kind: 'document',
      origin: 'tariffs/schedule-44e.md',
      sensitivity: 'shareable',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'web-owner-session',
      contentHash: 'sha256:aa10b4c9',
      byteLength: utf8Length(rawContents['hsrc-01']),
      blobRef: 'blobs/harbor-research/hsrc-01.txt',
      preview: 'Off-peak maritime rapid charging qualifies for 38% demand-charge rebate with automated load shedding.',
      createdAt: makeIso(90),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hsrc-02',
      title: 'Bainbridge Berth Shore-Power Retrofit Notes',
      kind: 'note',
      origin: 'notes/bainbridge-berth.md',
      sensitivity: 'shareable',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'claude-code-macbook',
      contentHash: 'sha256:bb21d8f3',
      byteLength: utf8Length(rawContents['hsrc-02']),
      blobRef: 'blobs/harbor-research/hsrc-02.txt',
      preview: 'Standardized MCS couplers cut crew training overhead; Port Authority favors OCPP 2.1 bridges.',
      createdAt: makeIso(64),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hsrc-03',
      title: 'Olympic Ferry Battery Recycling Memorandum',
      kind: 'article',
      origin: 'research/second-life-lfp.md',
      sensitivity: 'internal',
      status: 'accepted',
      authoredByAgent: true,
      addedBy: OWNER,
      connectionId: 'claude-research-worker',
      contentHash: 'sha256:cc32e7a1',
      byteLength: utf8Length(rawContents['hsrc-03']),
      blobRef: 'blobs/harbor-research/hsrc-03.txt',
      preview: 'Second-life LFP marine modules retain 78% capacity and serve as dockside peak-shaving banks.',
      createdAt: makeIso(32),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hsrc-04',
      title: 'Regional Grid Harmonics Bulletin 2026-Q4',
      kind: 'clip',
      origin: 'https://puget-grid.example/harmonics-2026-q4',
      sensitivity: 'shareable',
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'web-owner-session',
      contentHash: 'sha256:dd43f0b2',
      byteLength: utf8Length(rawContents['hsrc-04']),
      blobRef: 'blobs/harbor-research/hsrc-04.txt',
      preview: 'Active front-end inverters keep THD under 3.2% on 13.8 kV coastal feeders.',
      createdAt: makeIso(12),
    },
  ];

  const entities: EntityRecord[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'hent-tariff',
      kind: 'concept',
      name: 'Tariff Schedule 44-E',
      aliases: ['Maritime Off-Peak Rebate'],
      summary: 'Regional utility rate offering 38% demand-charge rebates for automated off-peak maritime charging.',
      tags: ['tariff', 'grid'],
      sensitivity: 'shareable',
      confidence: 0.96,
      reviewState: 'reviewed',
      derivedFrom: ['hsrc-01'],
      createdAt: makeIso(88),
      updatedAt: makeIso(88),
      version: 1,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hent-bainbridge',
      kind: 'place',
      name: 'Bainbridge Berth',
      aliases: ['Bainbridge Terminal'],
      summary: 'Neighboring commuter berth standardizing on MCS couplers and OCPP 2.1 settlement bridges.',
      tags: ['berth', 'standards'],
      sensitivity: 'shareable',
      confidence: 0.94,
      reviewState: 'reviewed',
      derivedFrom: ['hsrc-02'],
      createdAt: makeIso(62),
      updatedAt: makeIso(62),
      version: 1,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hent-ocpp',
      kind: 'system',
      name: 'OCPP 2.1 Settlement Bridge',
      aliases: ['Port OCPP Gateway'],
      summary: 'Open charging telemetry bridge favored by Port Authority for utility tariff reconciliation.',
      tags: ['protocol', 'charging'],
      sensitivity: 'shareable',
      confidence: 0.91,
      reviewState: 'unreviewed',
      derivedFrom: ['hsrc-02'],
      createdAt: makeIso(62),
      updatedAt: makeIso(62),
      version: 1,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hent-secondlife',
      kind: 'project',
      name: 'Second-Life Dockside Storage',
      aliases: ['Retired Marine LFP Reuse'],
      summary: 'Circular storage program repurposing 78% SoH marine LFP packs for terminal peak shaving.',
      tags: ['battery', 'storage'],
      sensitivity: 'internal',
      confidence: 0.89,
      reviewState: 'unreviewed',
      derivedFrom: ['hsrc-03'],
      createdAt: makeIso(30),
      updatedAt: makeIso(30),
      version: 1,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hent-afe',
      kind: 'system',
      name: 'Active Front-End Inverter',
      aliases: ['AFE Harmonic Filter'],
      summary: 'Power electronics stage keeping total harmonic distortion under 3.2% on legacy coastal feeders.',
      tags: ['harmonics', 'power'],
      sensitivity: 'shareable',
      confidence: 0.93,
      reviewState: 'reviewed',
      derivedFrom: ['hsrc-04'],
      createdAt: makeIso(11),
      updatedAt: makeIso(11),
      version: 1,
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hent-mcs-std',
      kind: 'decision',
      name: 'Fleet MCS Coupler Standard',
      aliases: ['Unified MCS Policy'],
      summary: 'Regional preference for standardized MCS couplers to cut crew cross-training overhead.',
      tags: ['standard', 'mcs'],
      sensitivity: 'shareable',
      confidence: 0.92,
      reviewState: 'reviewed',
      derivedFrom: ['hsrc-02'],
      createdAt: makeIso(60),
      updatedAt: makeIso(60),
      version: 1,
    },
  ];

  const claims: ClaimRecord[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'hclm-01',
      subjectEntityId: 'hent-tariff',
      statement: 'Off-peak maritime rapid charging qualifies for a 38% demand-charge rebate with automated load shedding.',
      status: 'fact',
      confidence: 0.96,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'hsrc-01',
          quote: 'Off-peak maritime rapid charging between 22:00 and 05:30 qualifies for a 38% demand-charge rebate when paired with automated load shedding.',
        },
      ],
      derivedFrom: ['hsrc-01'],
      relatedEntityIds: ['hent-ocpp'],
      createdByConnection: 'web-owner-session',
      createdAt: makeIso(88),
      updatedAt: makeIso(88),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hclm-02',
      subjectEntityId: 'hent-mcs-std',
      statement: 'Standardized MCS couplers reduce crew training overhead across multi-vessel commuter fleets.',
      status: 'interpretation',
      confidence: 0.92,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'hsrc-02',
          quote: 'Standardized MCS mechanical couplers reduce crew training overhead across multi-vessel fleets.',
        },
      ],
      derivedFrom: ['hsrc-02'],
      relatedEntityIds: ['hent-bainbridge'],
      createdByConnection: 'claude-code-macbook',
      createdAt: makeIso(62),
      updatedAt: makeIso(62),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hclm-03',
      subjectEntityId: 'hent-secondlife',
      statement: 'Retired marine LFP modules retain 78% capacity and work well as stationary dockside peak-shaving banks.',
      status: 'fact',
      confidence: 0.9,
      sensitivity: 'internal',
      reviewState: 'unreviewed',
      quotes: [
        {
          sourceId: 'hsrc-03',
          quote: 'Second-life LFP marine modules retain 78% capacity after retirement and serve well as stationary dockside peak-shaving banks.',
        },
      ],
      derivedFrom: ['hsrc-03'],
      relatedEntityIds: ['hent-tariff'],
      createdByConnection: 'claude-research-worker',
      createdAt: makeIso(30),
      updatedAt: makeIso(30),
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hclm-04',
      subjectEntityId: 'hent-afe',
      statement: 'Active front-end inverters hold total harmonic distortion under 3.2% on 13.8 kV coastal feeders.',
      status: 'fact',
      confidence: 0.95,
      sensitivity: 'shareable',
      reviewState: 'reviewed',
      quotes: [
        {
          sourceId: 'hsrc-04',
          quote: 'Active front-end inverters keep total harmonic distortion below 3.2% even on older 13.8 kV coastal feeders.',
        },
      ],
      derivedFrom: ['hsrc-04'],
      relatedEntityIds: ['hent-bainbridge'],
      createdByConnection: 'web-owner-session',
      createdAt: makeIso(11),
      updatedAt: makeIso(11),
    },
  ];

  const links: LinkRecord[] = [
    { tenantId: TENANT, spaceId, id: 'hlnk-01', fromEntityId: 'hent-bainbridge', toEntityId: 'hent-mcs-std', relation: 'adopts', reason: 'Unified crew training across berths', sourceIds: ['hsrc-02'], confidence: 0.94, reviewState: 'reviewed', createdAt: makeIso(60) },
    { tenantId: TENANT, spaceId, id: 'hlnk-02', fromEntityId: 'hent-bainbridge', toEntityId: 'hent-ocpp', relation: 'uses', reason: 'Tariff telemetry settlement bridge', sourceIds: ['hsrc-02'], confidence: 0.92, reviewState: 'unreviewed', createdAt: makeIso(60) },
    { tenantId: TENANT, spaceId, id: 'hlnk-03', fromEntityId: 'hent-ocpp', toEntityId: 'hent-tariff', relation: 'settles', reason: 'Automates 44-E off-peak rebate verification', sourceIds: ['hsrc-01', 'hsrc-02'], confidence: 0.9, reviewState: 'unreviewed', createdAt: makeIso(55) },
    { tenantId: TENANT, spaceId, id: 'hlnk-04', fromEntityId: 'hent-secondlife', toEntityId: 'hent-tariff', relation: 'captures_rebate', reason: 'Peak-shaving reduces coincident demand charges', sourceIds: ['hsrc-01', 'hsrc-03'], confidence: 0.88, reviewState: 'unreviewed', createdAt: makeIso(30) },
    { tenantId: TENANT, spaceId, id: 'hlnk-05', fromEntityId: 'hent-afe', toEntityId: 'hent-bainbridge', relation: 'stabilizes', reason: 'Keeps coastal feeder THD under 3.2%', sourceIds: ['hsrc-04'], confidence: 0.93, reviewState: 'reviewed', createdAt: makeIso(11) },
  ];

  const reviews: ReviewRecord[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'hrev-01',
      kind: 'directive',
      status: 'open',
      question: 'Cross-link Active Front-End Inverter harmonic specs into Marrow Bay Study?',
      detail: 'Bulletin 2026-Q4 indicates AFE inverters hold THD < 3.2% on 13.8 kV feeders, which may unlock Marrow Bay Substation 4 headroom.',
      subjectIds: ['hent-afe'],
      sourceIds: ['hsrc-04'],
      options: [
        { id: 'cite-afe', label: 'Promote reference note', description: 'Record approved cross-study citation pointer.' },
        { id: 'keep-local', label: 'Keep scoped to Harbor Research', description: 'Do not cross-reference until utility review.' },
      ],
      raisedByConnection: 'claude-research-worker',
      createdAt: makeIso(9),
    },
  ];

  const workItems: WorkItem[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'hwrk-01',
      type: 'verify_claims',
      status: 'queued',
      priority: 70,
      depth: 0,
      inputRefs: ['hsrc-04'],
      instructionVersion: 'v1.4.2',
      payload: { checkVerbatimQuotes: true },
      dependsOn: [],
      baseSequence: 108,
      attempt: 0,
      maxAttempts: 3,
      availableAt: makeIso(1),
      etag: 'etag-108-a1',
      createdBy: OWNER,
      createdAt: makeIso(2),
      updatedAt: makeIso(1),
      errors: [],
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'hwrk-02',
      type: 'extract_source',
      status: 'done',
      priority: 80,
      depth: 0,
      inputRefs: ['hsrc-01'],
      instructionVersion: 'v1.4.1',
      payload: {},
      dependsOn: [],
      baseSequence: 102,
      attempt: 1,
      maxAttempts: 3,
      availableAt: makeIso(90),
      etag: 'etag-104-b2',
      commitSequence: 104,
      createdBy: OWNER,
      createdAt: makeIso(90),
      updatedAt: makeIso(88),
      errors: [],
    },
  ];

  const audit: AuditEntry[] = [
    {
      tenantId: TENANT,
      spaceId,
      id: 'haud-108',
      sequence: 108,
      ts: makeIso(9),
      action: 'kb.directive.add',
      principalId: OWNER,
      connectionId: 'claude-research-worker',
      why: 'Suggested linking AFE harmonic findings to Marrow Bay Study Substation 4 investigation.',
      subjectIds: { reviewId: 'hrev-01', entityId: 'hent-afe' },
      outcome: 'ok',
      serverSeen: { reviewId: 'hrev-01' },
      agentClaimed: { agentProgram: 'claude-code', model: 'claude-sonnet-4-6' },
    },
    {
      tenantId: TENANT,
      spaceId,
      id: 'haud-107',
      sequence: 107,
      ts: makeIso(12),
      action: 'kb.source.add',
      principalId: OWNER,
      connectionId: 'web-owner-session',
      why: 'Clipped Regional Grid Harmonics Bulletin 2026-Q4 for feeder comparison.',
      subjectIds: { sourceId: 'hsrc-04' },
      outcome: 'ok',
      serverSeen: { sourceId: 'hsrc-04', sensitivity: 'shareable' },
    },
  ];

  return {
    space,
    sources,
    rawContents,
    entities,
    claims,
    links,
    reviews,
    workItems,
    audit,
    withheldSources: 0,
    withheldEntities: 0,
    withheldClaims: 0,
  };
}

export function createSyntheticStore() {
  const datasets = new Map<string, SpaceDataset>([
    ['personal-lab', buildPersonalLabDataset()],
    ['harbor-research', buildHarborResearchDataset()],
  ]);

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
      connectionId: 'web-owner-session',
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
        'review_decide',
        'admin',
      ],
      maxSensitivity: 'embargoed',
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
        connectionId: 'claude-code-macbook',
        label: 'Claude Code — MacBook Pro',
        hashPrefix: 'sha256:8f41c2…e91a',
        allowedSpaces: ['personal-lab', 'harbor-research'],
        scopes: ['read', 'read_sources', 'add_source', 'suggest', 'queue_read', 'queue_work', 'audit_read'],
        maxSensitivity: 'confidential',
        dailyItemQuota: 250,
        trustedDirectAdd: true,
        enabled: true,
        createdAt: makeIso(340),
        lastUsedAt: makeIso(0.08),
      },
      {
        connectionId: 'codex-cli-studio',
        label: 'Codex CLI — Studio Workstation',
        hashPrefix: 'sha256:3d90a7…41bc',
        allowedSpaces: ['personal-lab'],
        scopes: ['read', 'read_sources', 'add_source', 'suggest', 'queue_read', 'queue_work'],
        maxSensitivity: 'internal',
        dailyItemQuota: 150,
        trustedDirectAdd: false,
        enabled: true,
        createdAt: makeIso(210),
        lastUsedAt: makeIso(3.0),
      },
      {
        connectionId: 'claude-research-worker',
        label: 'Background Research Worker (Scoped)',
        hashPrefix: 'sha256:b712e4…08fd',
        allowedSpaces: ['personal-lab', 'harbor-research'],
        scopes: ['read', 'suggest', 'queue_read', 'queue_work'],
        maxSensitivity: 'internal',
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
    const counts = {
      queued: 0,
      leased: 0,
      done: 0,
      needsReview: 0,
      deadLetter: 0,
      cancelled: 0,
    };
    let oldestQueuedAt: string | null = null;
    for (const item of ds.workItems) {
      if (item.status === 'queued') {
        counts.queued++;
        if (!oldestQueuedAt || item.createdAt < oldestQueuedAt) {
          oldestQueuedAt = item.createdAt;
        }
      } else if (item.status === 'leased') counts.leased++;
      else if (item.status === 'done') counts.done++;
      else if (item.status === 'needs_review') counts.needsReview++;
      else if (item.status === 'dead_letter') counts.deadLetter++;
      else if (item.status === 'cancelled') counts.cancelled++;
    }
    return {
      spaceId: ds.space.spaceId,
      ...counts,
      oldestQueuedAt,
    };
  }

  function appendAudit(
    ds: SpaceDataset,
    entry: Omit<AuditEntry, 'tenantId' | 'spaceId' | 'id' | 'sequence' | 'ts'>,
    ts = new Date().toISOString(),
  ): AuditEntry {
    ds.space.headSequence += 1;
    ds.space.indexSequence = ds.space.headSequence;
    ds.space.updatedAt = ts;
    const created: AuditEntry = {
      tenantId: TENANT,
      spaceId: ds.space.spaceId,
      id: `aud-${ds.space.headSequence}`,
      sequence: ds.space.headSequence,
      ts,
      ...entry,
    };
    ds.audit.unshift(created);
    return created;
  }

  function enqueue(ds: SpaceDataset, source: SourceRecord, type: 'extract_text' | 'extract_source'): string {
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
    const ready = Boolean(text.trim());
    const source: SourceRecord = {
      tenantId: TENANT,
      spaceId: input.spaceId,
      id,
      title: input.title?.trim() || input.file.name,
      kind: 'document',
      origin: input.file.name,
      sensitivity: input.sensitivity,
      status: 'accepted',
      authoredByAgent: false,
      addedBy: OWNER,
      connectionId: 'web-owner-session',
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
      preview: text.trim().slice(0, 180).replace(/\n+/g, ' · '),
      createdAt,
    };
    const safeType = isRasterImage(mimeType) || mimeType === 'application/pdf' ? mimeType : 'application/octet-stream';
    originals.set(base + '/original', { blob: new Blob([bytes], { type: safeType }) });
    ds.sources.unshift(source);
    ds.rawContents[id] = text;
    const workItemType = input.autoEnqueue === false ? undefined : ready ? 'extract_source' : 'extract_text';
    const workItemId = workItemType && enqueue(ds, source, workItemType);
    const audit = appendAudit(ds, {
      action: 'kb.source.upload_file',
      principalId: OWNER,
      connectionId: source.connectionId,
      why: input.why.trim(),
      subjectIds: { sourceId: id, workItemId },
      outcome: 'ok',
      serverSeen: {
        mimeType, sha256: hash, byteSize: bytes.length, sensitivity: source.sensitivity,
        extractionStatus: source.extractionStatus, originalFilename: source.originalFilename,
      },
    }, createdAt);
    return { source, workItemId, workItemType, idempotentReplay: false, auditEntryId: audit.id };
  }

  for (const [index, seed] of demoFiles.entries()) {
    const bytes = Uint8Array.from(atob(seed.data.split(',')[1]), (char) => char.charCodeAt(0));
    storeFile({
      spaceId: 'personal-lab',
      file: new File([bytes], seed.name, { type: seed.mime }),
      title: seed.title,
      sensitivity: 'internal',
      why: seed.why,
      autoEnqueue: isRasterImage(seed.mime),
    }, bytes, seed.hash, makeIso(0.2 - index * 0.1));
  }

  return {
    getSession(): SessionInfo {
      return session;
    },

    listSpaces(): SpaceRecord[] {
      return Array.from(datasets.values()).map((d) => ({ ...d.space }));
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
      const claimCountByEntity = new Map<string, number>();
      for (const c of ds.claims) {
        claimCountByEntity.set(c.subjectEntityId, (claimCountByEntity.get(c.subjectEntityId) ?? 0) + 1);
      }
      return {
        spaceId: ds.space.spaceId,
        nodes: ds.entities.map((e) => ({
          id: e.id,
          kind: e.kind,
          name: e.name,
          summary: e.summary,
          tags: e.tags,
          confidence: e.confidence,
          reviewState: e.reviewState,
          claimCount: claimCountByEntity.get(e.id) ?? 0,
          sourceCount: e.derivedFrom.length,
          sensitivity: e.sensitivity,
        })),
        edges: ds.links.map((l) => ({
          id: l.id,
          from: l.fromEntityId,
          to: l.toEntityId,
          relation: l.relation,
          reason: l.reason,
          confidence: l.confidence,
        })),
        withheldCount: ds.withheldEntities,
      };
    },

    search(
      spaceId: string,
      query: string,
      opts?: { kinds?: Array<'entity' | 'claim' | 'source'>; limit?: number },
    ): SearchResponse {
      const started = performance.now();
      const ds = getDataset(spaceId);
      const q = query.trim().toLowerCase();
      const allowedKinds = new Set(opts?.kinds && opts.kinds.length > 0 ? opts.kinds : ['entity', 'claim', 'source']);
      const limit = opts?.limit ?? 30;
      const tokens = q ? q.split(/\s+/).filter(Boolean) : [];

      const scoreText = (haystack: string): number => {
        if (tokens.length === 0) return 1;
        const lower = haystack.toLowerCase();
        let score = 0;
        for (const tok of tokens) {
          if (lower.includes(tok)) {
            score += lower.startsWith(tok) ? 3 : 1.5;
          }
        }
        return score;
      };

      const hits: SearchHitItem[] = [];

      if (allowedKinds.has('entity')) {
        for (const e of ds.entities) {
          const score = scoreText(`${e.name} ${e.aliases.join(' ')} ${e.summary} ${e.tags.join(' ')} ${e.kind}`);
          if (score > 0) {
            hits.push({
              kind: 'entity',
              id: e.id,
              title: e.name,
              snippet: e.summary,
              rank: score + (e.name.toLowerCase().includes(q) && q ? 4 : 0),
              sensitivity: e.sensitivity,
              entityKind: e.kind,
              reviewState: e.reviewState,
              sourceIds: e.derivedFrom,
            });
          }
        }
      }

      if (allowedKinds.has('claim')) {
        for (const c of ds.claims) {
          const quoteText = c.quotes.map((qt) => qt.quote).join(' ');
          const score = scoreText(`${c.statement} ${quoteText} ${c.status} ${c.reviewState}`);
          if (score > 0) {
            hits.push({
              kind: 'claim',
              id: c.id,
              title: c.statement,
              snippet: c.quotes[0]?.quote ?? c.statement,
              rank: score,
              sensitivity: c.sensitivity,
              reviewState: c.reviewState,
              sourceIds: c.derivedFrom,
            });
          }
        }
      }

      if (allowedKinds.has('source')) {
        for (const s of ds.sources) {
          const raw = ds.rawContents[s.id] ?? '';
          const score = scoreText(`${s.title} ${s.preview} ${s.origin} ${raw}`);
          if (score > 0) {
            hits.push({
              kind: 'source',
              id: s.id,
              title: s.title,
              snippet: s.preview,
              rank: score,
              sensitivity: s.sensitivity,
              reviewState: s.status,
              sourceIds: [s.id],
            });
          }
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
        withheldCount: ds.withheldClaims + ds.withheldSources,
        indexSequence: ds.space.indexSequence,
        headSequence: ds.space.headSequence,
        elapsedMs: Math.max(1, Math.round(performance.now() - started)),
      };
    },

    listSources(spaceId: string): { sources: SourceRecord[]; withheldCount: number } {
      const ds = getDataset(spaceId);
      return { sources: [...ds.sources], withheldCount: ds.withheldSources };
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
      idCounter += 1;
      const sourceId = `src-${idCounter}`;
      const now = new Date().toISOString();
      const source: SourceRecord = {
        tenantId: TENANT,
        spaceId: ds.space.spaceId,
        id: sourceId,
        title: input.title.trim(),
        kind: input.kind ?? 'note',
        origin: input.origin?.trim() || `manual://${sourceId}`,
        sensitivity: input.sensitivity ?? 'internal',
        status: 'accepted',
        authoredByAgent: Boolean(input.authoredByAgent),
        addedBy: OWNER,
        connectionId: 'web-owner-session',
        contentHash: `sha256:${idCounter.toString(16)}a94e`,
        byteLength: utf8Length(input.content),
        blobRef: `blobs/${ds.space.spaceId}/${sourceId}.txt`,
        preview: input.content.trim().slice(0, 180),
        createdAt: now,
      };
      ds.sources.unshift(source);
      ds.rawContents[sourceId] = input.content;

      const workItemId = input.autoEnqueueExtract === false ? undefined : enqueue(ds, source, 'extract_source');

      const auditEntry = appendAudit(ds, {
        action: 'kb.source.add',
        principalId: OWNER,
        connectionId: 'web-owner-session',
        why: input.why.trim() || `Added source "${source.title}" from Human Viewer.`,
        subjectIds: { sourceId, workItemId },
        outcome: 'ok',
        serverSeen: {
          sourceId,
          sensitivity: source.sensitivity,
          byteLength: source.byteLength,
          autoEnqueuedWorkItem: workItemId ?? null,
        },
      });

      return {
        source,
        workItemId,
        idempotentReplay: false,
        auditEntryId: auditEntry.id,
      };
    },

    listEntities(spaceId: string): { entities: EntityRecord[]; withheldCount: number } {
      const ds = getDataset(spaceId);
      return { entities: [...ds.entities], withheldCount: ds.withheldEntities };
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
    ): { claims: ClaimRecord[]; withheldCount: number } {
      const ds = getDataset(spaceId);
      let list = [...ds.claims];
      if (opts?.entityId) list = list.filter((c) => c.subjectEntityId === opts.entityId);
      if (opts?.reviewState) list = list.filter((c) => c.reviewState === opts.reviewState);
      return { claims: list, withheldCount: ds.withheldClaims };
    },

    listReviews(spaceId: string, status?: ReviewRecord['status']): ReviewRecord[] {
      const ds = getDataset(spaceId);
      const list = status ? ds.reviews.filter((r) => r.status === status) : ds.reviews;
      return list.map((r) => ({ ...r }));
    },

    resolveReview(
      spaceId: string,
      reviewId: string,
      payload: { optionId: string; note?: string; why: string },
    ): { review: ReviewRecord; auditEntryId: string } {
      const ds = getDataset(spaceId);
      const target = ds.reviews.find((r) => r.id === reviewId);
      if (!target) throw new Error(`Review not found: ${reviewId}`);
      // Match the server: a decision is final and must be one that was offered.
      if (target.status !== 'open') throw new Error('Review unavailable or already resolved');
      if (!target.options.some((o) => o.id === payload.optionId)) throw new Error('Unknown review option');
      const now = new Date().toISOString();
      target.status = 'resolved';
      target.resolution = {
        optionId: payload.optionId,
        note: payload.note?.trim() || undefined,
        why: payload.why.trim(),
        resolvedBy: OWNER,
        resolvedAt: now,
      };

      // Propagate intuitive state updates into synthetic claims/sources/entities
      if (target.kind === 'source_approval') {
        const src = ds.sources.find((s) => target.subjectIds.includes(s.id));
        if (src) {
          src.status = payload.optionId === 'block-source' ? 'blocked' : 'accepted';
        }
        const wrk = ds.workItems.find((w) => w.id === target.workItemId);
        if (wrk && wrk.status === 'needs_review') {
          wrk.status = payload.optionId === 'block-source' ? 'cancelled' : 'queued';
          wrk.updatedAt = now;
        }
      } else if (target.kind === 'contradiction' && payload.optionId !== 'keep-disputed') {
        for (const c of ds.claims) {
          if (target.subjectIds.includes(c.id)) {
            c.reviewState =
              payload.optionId === 'supersede-charter' && c.id === 'clm-03' ? 'superseded' : 'reviewed';
            c.updatedAt = now;
          }
        }
        for (const e of ds.entities) {
          if (target.subjectIds.includes(e.id) && e.reviewState === 'disputed') {
            e.reviewState = 'reviewed';
            e.updatedAt = now;
          }
        }
      } else if (target.kind === 'directive' && payload.optionId === 'accept-both') {
        for (const c of ds.claims) {
          if (target.subjectIds.includes(c.id)) {
            c.reviewState = 'reviewed';
            c.updatedAt = now;
          }
        }
      }

      const auditEntry = appendAudit(ds, {
        action: 'review.resolve',
        principalId: OWNER,
        connectionId: 'web-owner-session',
        why: payload.why.trim(),
        subjectIds: { reviewId: target.id, entityId: target.subjectIds.find((id) => id.startsWith('ent-')) },
        outcome: 'ok',
        serverSeen: {
          reviewId: target.id,
          kind: target.kind,
          optionId: payload.optionId,
          noteProvided: Boolean(payload.note?.trim()),
          resolvedBy: OWNER,
        },
      });

      return { review: { ...target }, auditEntryId: auditEntry.id };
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

      const auditEntry = appendAudit(ds, {
        action: 'queue.requeue',
        principalId: OWNER,
        connectionId: 'web-owner-session',
        why: why.trim(),
        subjectIds: { workItemId: item.id },
        outcome: 'ok',
        serverSeen: {
          workItemId: item.id,
          previousStatus: 'dead_letter',
          newStatus: 'queued',
          resetAttempts: true,
        },
      });

      return { workItem: { ...item }, auditEntryId: auditEntry.id };
    },

    queryAudit(filter: AuditQueryFilter): AuditQueryResult {
      const ds = getDataset(filter.spaceId);
      let list = [...ds.audit];
      if (filter.action) list = list.filter((e) => e.action === filter.action);
      if (filter.connectionId) list = list.filter((e) => e.connectionId === filter.connectionId);
      if (filter.subjectId?.trim()) {
        const s = filter.subjectId.trim().toLowerCase();
        list = list.filter((e) =>
          Object.values(e.subjectIds).some((v) => typeof v === 'string' && v.toLowerCase().includes(s)),
        );
      }
      if (filter.since) {
        const sinceMs = Date.parse(filter.since);
        if (!Number.isNaN(sinceMs)) {
          list = list.filter((e) => Date.parse(e.ts) >= sinceMs);
        }
      }
      if (filter.until) {
        const untilMs = Date.parse(filter.until);
        if (!Number.isNaN(untilMs)) {
          list = list.filter((e) => Date.parse(e.ts) <= untilMs);
        }
      }
      if (filter.text?.trim()) {
        const q = filter.text.trim().toLowerCase();
        list = list.filter(
          (e) =>
            e.why.toLowerCase().includes(q) ||
            e.action.toLowerCase().includes(q) ||
            e.connectionId.toLowerCase().includes(q) ||
            JSON.stringify(e.serverSeen).toLowerCase().includes(q),
        );
      }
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
