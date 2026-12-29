import { createHash } from 'node:crypto';
import type {
  PrincipalContext,
  ReviewRecord,
  SourceKind,
  SpaceRecord,
  WorkItem,
  WorkItemStatus,
  WorkItemType,
} from './contracts.js';
import type { InMemorySpaceStore } from './inMemoryStore.js';
import { berthSpec, wiringScan } from './syntheticFiles.js';
import { prepareFileUpload } from './fileSources.js';
import { extractionWork } from './queue.js';
import { Partition } from './partition.js';
import { verifyQuoteInSource } from './validators.js';

export const DEFAULT_DEV_PRINCIPAL: PrincipalContext = {
  tenantId: 't_mason',
  principalId: 'u_mason',
  displayName: 'Mason',
  authMethod: 'api_token',
  connectionId: 'local-dev',
  allowedSpaces: ['personal-lab', 'harbor-research'],
  trustedDirectAdd: true,
  scopes: [
    'read',
    'read_sources',
    'add_source',
    'suggest',
    'queue_read',
    'queue_work',
    'queue_admin',
    'review_decide',
    'audit_read',
    'admin',
  ],
  maxSensitivity: 'embargoed',
};

const { tenantId, principalId } = DEFAULT_DEV_PRINCIPAL;
const worker = 'lantern-field-assistant';
type Source = [id: string, title: string, kind: SourceKind, introduction: string, ...observations: string[]];
type Entity = [
  id: string,
  kind: string,
  name: string,
  alias: string,
  summary: string,
  tag: string,
  ...sources: string[],
];
type Claim = [subject: string, source: string, sentence: number, statement: string, conflict?: number];
type Link = [from: string, relation: string, to: string, source: string, reason: string];

const journal: Source[] = [
  [
    'run-17',
    'Run 17 · First light on the east crossing',
    'note',
    '05:42, wheelhouse of the Kestrel. Fog over the kelp beds. I stood beside the chart table with a stopwatch while the deck crew worked the overnight freight.',
    'The Kestrel covered 4.8 nautical miles from Glass Pier to Tern Island.',
    'The power meter logged 312 kWh from cast-off to the first line ashore.',
    'Eleven minutes were available for charging at Glass Pier on run 17.',
    'A headwind of 14 knots held until the outer marker.',
  ],
  [
    'pack-brief',
    'Kestrel conversion · battery room design brief',
    'document',
    'Revision C, issued for the Marrow Bay ferry electrification study. The yard wants a single lifting pattern for both sides of the vessel.',
    'Two isolated strings give the Kestrel a nominal capacity of 2.4 MWh.',
    'The dispatch plan reserves 30 percent of stored energy for diversions.',
    'The port string can be disconnected without disabling the starboard drive.',
    'Neris Vale signed the pack layout after the mock evacuation.',
  ],
  [
    'pier-minutes',
    'Glass Pier · shore team clock reconciliation',
    'meeting',
    'Minutes from the blue shed. The bridge clock starts when the first line lands. The switchboard team starts its clock after the ramp interlock closes.',
    'Only eight minutes were available for charging at Glass Pier on run 17.',
    'The ramp interlock took three minutes to clear after the first line landed.',
    'Ivo Senn will record both timestamps on the next six arrivals.',
    'The group selected the east berth for the first live charging trial.',
  ],
  [
    'mesh-log',
    'Driftmesh distributed telemetry · counter export',
    'note',
    'Antenna rack, east mast. A loose serial lead was replaced before sailing. These counters came from the receiver after the crossing.',
    'Driftmesh packet loss on run 17 was 0.6 percent.',
    'Each buoy emits a signed reading every five seconds.',
    'The onboard relay retains twelve hours of readings during radio silence.',
  ],
  [
    'lab-replay',
    'Lab replay · missing frames behind the breakwater',
    'document',
    'The bench replay uses sequence gaps before backfill. The receive counter may include recovered frames. Preserve both figures until we reconcile the denominators.',
    'Driftmesh packet loss on run 17 was 2.4 percent.',
    'Most sequence gaps appeared in the lee of the basalt breakwater.',
    'Sela Rune reproduced the outage with an attenuator set to 18 dB.',
  ],
  [
    'harbor-code',
    'Marrow Bay pilot circular 14 · berth isolation',
    'clip',
    'Clipped from the fictional harbor authority pilot register, section four. The pilot permit covers daylight trials with a harbor observer.',
    'The shore cabinet must open both contactors before the ramp can rise.',
    'A red beacon is mandatory while the charging arm is live.',
    'The permit limits the first phase to twenty supervised landings.',
  ],
  [
    'dispatch',
    'Dispatch workshop · winter service envelope',
    'meeting',
    'The dispatchers marked the winter timetable in pencil. Their model uses the short crossing with the least favorable combination of tide and freight.',
    'The team adopted a minimum arrival reserve of 30 percent.',
    'A second round trip is deferred until the January load survey.',
    'Neris Vale will chair the winter readiness review.',
  ],
  [
    'bid',
    'Restricted cost note · shore transformer bids',
    'document',
    'Confidential working estimate for Marrow Bay. Figures are fictional planning units. Keep the supplier shorthand out of the public minutes.',
    'The Juniper bid includes a spare 900 kVA transformer.',
    'The Juniper estimate carries a contingency of 17 percent.',
    'The transformer delivery window opens in week 34.',
  ],
  [
    'buoy-walk',
    'Tern Island · low-water buoy walk',
    'article',
    'Field dispatch from the tidal flats. With the causeway dry we could inspect the housings without a launch. The chalk marks survived a week of spray.',
    'The outer buoy sits 410 metres west of Tern Island.',
    'Salt spray reached the lower cable gland on the third buoy.',
    'The field team calls the onboard relay the Lantern.',
  ],
  [
    'agent-draft',
    'Unverified notebook · a possible clock drift test',
    'agent-note',
    'Working suggestion from the survey assistant. No observations have been accepted from this note.',
    'Compare the deck clock with the shore recorder at noon. Keep the two loss estimates separate until a crew member verifies the replay.',
  ],
];

const peopleAndSystems: Entity[] = [
  [
    'marrow',
    'project',
    'Marrow Bay Ferry Electrification',
    'Marrow Bay study',
    'A winter trial of battery propulsion and shore charging on a short island route.',
    'electrification',
    'pack-brief',
    'dispatch',
  ],
  [
    'neris',
    'person',
    'Neris Vale',
    'N. Vale',
    'Naval architect coordinating battery isolation and the winter readiness review.',
    'engineering',
    'pack-brief',
    'dispatch',
  ],
  [
    'ivo',
    'person',
    'Ivo Senn',
    'I. Senn',
    'Berth supervisor comparing the landing and interlock clocks.',
    'operations',
    'pier-minutes',
  ],
  [
    'sela',
    'person',
    'Sela Rune',
    'S. Rune',
    'Radio engineer reproducing field telemetry gaps on the bench.',
    'telemetry',
    'lab-replay',
  ],
  [
    'pier',
    'place',
    'Glass Pier',
    'East berth',
    'The mainland terminal, with a ramp interlock and an experimental shore cabinet.',
    'harbor',
    'pier-minutes',
    'harbor-code',
  ],
  [
    'tern',
    'place',
    'Tern Island',
    'Tern',
    'Island landing with a basalt breakwater and a line of tide buoys.',
    'harbor',
    'buoy-walk',
  ],
  [
    'kestrel',
    'system',
    'Kestrel',
    'MV Kestrel',
    'The trial ferry carries two independent battery strings and an east-mast antenna.',
    'vessel',
    'run-17',
    'pack-brief',
  ],
  [
    'mesh',
    'system',
    'Driftmesh',
    'Distributed telemetry network',
    'A buoy network with signed samples, an onboard relay and delayed backfill.',
    'telemetry',
    'mesh-log',
  ],
  [
    'relay',
    'system',
    'Onboard relay',
    'East mast receiver',
    'Local buffer that preserves readings when the radio path fades.',
    'telemetry',
    'mesh-log',
  ],
  [
    'lantern',
    'system',
    'Lantern',
    'Field relay',
    'Crew nickname pencilled on the relay casing during the buoy walk.',
    'telemetry',
    'buoy-walk',
  ],
  [
    'cabinet',
    'system',
    'Shore charging cabinet',
    'Berth feeder',
    'Interlocked contactors isolate shore power before departure.',
    'charging',
    'harbor-code',
  ],
  [
    'loss',
    'concept',
    'Packet loss',
    'Frame deficit',
    'A disputed telemetry measure that depends on how recovered frames are counted.',
    'telemetry',
    'mesh-log',
    'lab-replay',
  ],
  [
    'window',
    'concept',
    'Charging window',
    'Plug time',
    'Usable charging time between ramp clearance and departure.',
    'charging',
    'run-17',
    'pier-minutes',
  ],
  [
    'reserve',
    'decision',
    'Winter reserve floor',
    'Dispatch reserve',
    'Retain a diversion margin through the winter timetable.',
    'dispatch',
    'dispatch',
  ],
  [
    'trial',
    'decision',
    'East berth pilot',
    'First live trial',
    'A supervised daylight trial under the terms of circular 14.',
    'permits',
    'pier-minutes',
    'harbor-code',
  ],
  [
    'juniper',
    'project',
    'Juniper transformer proposal',
    'Juniper bid',
    'Restricted comparison of transformer capacity, lead time and cost risk.',
    'procurement',
    'bid',
  ],
];

const findings: Claim[] = [
  ['kestrel', 'run-17', 1, 'The east crossing spans 4.8 nautical miles.'],
  ['kestrel', 'run-17', 2, 'Kestrel used 312 kWh on run 17.'],
  ['window', 'run-17', 3, 'The bridge reported an eleven-minute charging window on run 17.', 9],
  ['kestrel', 'run-17', 4, 'The ferry faced a 14-knot headwind.'],
  ['kestrel', 'pack-brief', 1, 'The split battery pack holds 2.4 MWh nominally.'],
  ['reserve', 'pack-brief', 2, 'Dispatch reserves 30 percent for diversions.'],
  ['kestrel', 'pack-brief', 3, 'Isolating the port battery leaves starboard propulsion available.'],
  ['neris', 'pack-brief', 4, 'Neris signed off on the battery layout following the drill.'],
  ['window', 'pier-minutes', 1, 'The shore team reported an eight-minute charging window on run 17.', 3],
  ['pier', 'pier-minutes', 2, 'The interlock delayed access to shore power by three minutes.'],
  ['ivo', 'pier-minutes', 3, 'Ivo will compare clocks over six landings.'],
  ['trial', 'pier-minutes', 4, 'The pilot will start at the east berth.'],
  ['loss', 'mesh-log', 1, 'Receiver counters put Driftmesh packet loss at 0.6 percent.', 16],
  ['mesh', 'mesh-log', 2, 'Driftmesh buoys transmit at five-second intervals.'],
  ['relay', 'mesh-log', 3, 'The relay buffers twelve hours of telemetry.'],
  ['loss', 'lab-replay', 1, 'Bench replay puts Driftmesh packet loss at 2.4 percent.', 13],
  ['loss', 'lab-replay', 2, 'Most missing frames clustered behind the breakwater.'],
  ['sela', 'lab-replay', 3, 'Sela reproduced the outage at 18 dB of attenuation.'],
  ['cabinet', 'harbor-code', 1, 'Both contactors must open before raising the ramp.'],
  ['cabinet', 'harbor-code', 2, 'A live charging arm requires a red beacon.'],
  ['trial', 'harbor-code', 3, 'The permit caps the pilot at twenty landings.'],
  ['reserve', 'dispatch', 1, 'The winter arrival reserve is set at 30 percent.'],
  ['marrow', 'dispatch', 2, 'A second rotation awaits the January survey.'],
  ['neris', 'dispatch', 3, 'Neris chairs the winter review.'],
  ['juniper', 'bid', 1, 'Juniper includes a spare transformer rated at 900 kVA.'],
  ['juniper', 'bid', 2, 'The Juniper bid allows 17 percent contingency.'],
  ['juniper', 'bid', 3, 'Transformer delivery starts in week 34.'],
  ['tern', 'buoy-walk', 1, 'The last buoy is 410 metres west of the island.'],
  ['mesh', 'buoy-walk', 2, 'The third buoy showed spray at its cable entry.'],
  ['lantern', 'buoy-walk', 3, 'The crew uses Lantern as a name for the relay.'],
];

const relationships: Link[] = [
  ['marrow', 'tests', 'kestrel', 'pack-brief', 'Kestrel carries the conversion pack.'],
  ['neris', 'designs', 'kestrel', 'pack-brief', 'Neris signed the layout.'],
  ['neris', 'chairs', 'marrow', 'dispatch', 'Winter readiness sits with Neris.'],
  ['ivo', 'supervises', 'pier', 'pier-minutes', 'Ivo keeps the shore clocks.'],
  ['sela', 'investigates', 'loss', 'lab-replay', 'Sela repeated the outage.'],
  ['sela', 'tests', 'mesh', 'lab-replay', 'Bench replay uses Driftmesh frames.'],
  ['kestrel', 'departs_from', 'pier', 'run-17', 'The stopwatch started at Glass Pier.'],
  ['kestrel', 'serves', 'tern', 'run-17', 'Island service is the test route.'],
  ['kestrel', 'carries', 'relay', 'mesh-log', 'The receiver rides on the east mast.'],
  ['relay', 'buffers', 'mesh', 'mesh-log', 'The relay keeps readings through outages.'],
  ['lantern', 'possible_alias_of', 'relay', 'buoy-walk', 'Crew terminology needs confirmation.'],
  ['mesh', 'monitors', 'tern', 'buoy-walk', 'The buoys straddle the island approach.'],
  ['mesh', 'measured_by', 'loss', 'mesh-log', 'Counters record missing packets.'],
  ['pier', 'hosts', 'cabinet', 'harbor-code', 'The ramp and feeder share an interlock.'],
  ['cabinet', 'constrains', 'window', 'pier-minutes', 'Live charging waits for ramp clearance.'],
  ['window', 'measured_by', 'ivo', 'pier-minutes', 'Ivo will record both boundaries.'],
  ['reserve', 'governs', 'kestrel', 'dispatch', 'The ferry must retain a diversion margin.'],
  ['marrow', 'adopts', 'reserve', 'dispatch', 'Dispatch approved the winter floor.'],
  ['trial', 'located_at', 'pier', 'pier-minutes', 'The east berth was selected.'],
  ['trial', 'requires', 'cabinet', 'harbor-code', 'The permit requires isolation.'],
  ['marrow', 'includes', 'trial', 'pier-minutes', 'The pilot precedes winter service.'],
  ['juniper', 'supplies', 'cabinet', 'bid', 'The bid covers a spare transformer.'],
  ['juniper', 'supports', 'marrow', 'bid', 'The cost note covers shore infrastructure.'],
  ['marrow', 'evaluates', 'mesh', 'mesh-log', 'Telemetry accompanies the ferry trial.'],
];

const sharedSources: Source[] = [
  [
    'reed',
    'Reed Sound · spring tide transect',
    'note',
    'A shared survey of the channel outside the old salt sheds.',
    'The Reed Sound gauge sampled every ten minutes.',
    'The spring range reached 3.2 metres.',
    'Two floats snagged on eelgrass.',
  ],
  [
    'bell',
    'Bell Quay · calibration circle',
    'meeting',
    'The quay team reviewed the paired recorders at low water.',
    'Bell Quay will host the reference gauge.',
    'The team agreed to compare gauges every Friday.',
  ],
];
const sharedEntities: Entity[] = [
  ['sound', 'place', 'Reed Sound', 'The Narrows', 'A tidal inlet with eelgrass beds.', 'tides', 'reed'],
  [
    'gauge',
    'system',
    'Reference gauge',
    'Tide recorder',
    'A shared datum for the survey.',
    'instruments',
    'reed',
    'bell',
  ],
  ['bell-quay', 'place', 'Bell Quay', 'The salt sheds', 'Home of the reference gauge.', 'survey', 'bell'],
];
const sharedClaims: Claim[] = [
  ['gauge', 'reed', 1, 'The sampling interval is ten minutes.'],
  ['sound', 'reed', 2, 'Spring tides span 3.2 metres.'],
  ['sound', 'reed', 3, 'Eelgrass caught two floats.'],
  ['bell-quay', 'bell', 1, 'The reference instrument goes to Bell Quay.'],
  ['gauge', 'bell', 2, 'Friday is calibration day.'],
];
const sharedLinks: Link[] = [
  ['gauge', 'observes', 'sound', 'reed', 'The tide record covers Reed Sound.'],
  ['bell-quay', 'hosts', 'gauge', 'bell', 'The group chose Bell Quay.'],
  ['bell-quay', 'surveys', 'sound', 'reed', 'The transect starts near the sheds.'],
];

function addReviews(d: Partition, ts: string) {
  function review(
    id: string,
    kind: ReviewRecord['kind'],
    question: string,
    detail: string,
    subjectIds: string[],
    sourceIds: string[],
    choices: string[][],
    workItemId?: string,
  ) {
    d.saveReview({
      ...d.key,
      id,
      kind,
      question,
      detail,
      subjectIds,
      sourceIds,
      status: 'open',
      options: choices.map(([key, label, description]) => ({ id: key!, label: label!, description })),
      raisedByConnection: worker,
      createdAt: ts,
      workItemId,
    });
  }
  review(
    'merge-lantern',
    'entity_merge',
    'Is Lantern the east mast relay?',
    'The crew uses a nickname. The equipment register lists only a serial number. Compare both descriptions before merging.',
    ['lantern', 'relay'],
    ['mesh-log', 'buoy-walk'],
    [
      ['merge', 'Use Lantern as an alias', 'Preserve both source references.'],
      ['separate', 'Keep separate records', 'The name may describe a replacement unit.'],
      ['inspect', 'Request a plate photograph'],
    ],
    'work-6',
  );
  review(
    'loss-conflict',
    'contradiction',
    'Which packet loss belongs in the pilot report?',
    'The receiver reports 0.6 percent and replay reports 2.4 percent. Backfill may explain the difference.',
    ['claim-13', 'claim-16'],
    ['mesh-log', 'lab-replay'],
    [
      ['both', 'Show both measures', 'Label the time of measurement on each figure.'],
      ['receiver', 'Use the receiver counter'],
      ['replay', 'Use pre-recovery gaps'],
    ],
    'work-7',
  );
  const summary =
    'Record both line-to-line time and usable charging time so the shore and bridge observations stay comparable.';
  d.directives.set('clock-rule', {
    ...d.key,
    id: 'clock-rule',
    kind: 'disambiguation',
    targetId: 'window',
    summary,
    payload: { units: 'minutes', clocks: ['first line', 'interlock open'] },
    status: 'pending_review',
    proposedBy: principalId,
    connectionId: worker,
    createdAt: ts,
  });
  d.labels.set('clock-rule', 'internal');
  review(
    'clock-review',
    'directive',
    'Should charging windows carry a clock definition?',
    summary,
    ['clock-rule', 'window', 'claim-3', 'claim-9'],
    ['run-17', 'pier-minutes'],
    [
      ['accept', 'Require both timestamps'],
      ['reject', 'Keep the current convention'],
    ],
  );
  review(
    'draft-review',
    'source_approval',
    'Admit the assistant’s proposed clock test?',
    'This proposal contains no measurements. Accept it as an agent note or keep it outside the searchable corpus.',
    ['agent-draft'],
    ['agent-draft'],
    [
      ['approve', 'Accept and extract'],
      ['reject', 'Block this note'],
    ],
  );
}

type Task = [WorkItemStatus, WorkItemType, string[], string];
const tasks: Task[] = [
  ['done', 'extract_source', ['run-17', 'pack-brief'], 'Extract the ferry energy and crossing measurements.'],
  ['done', 'verify_claims', ['harbor-code', 'pier-minutes'], 'Check the permit limits against the shore minutes.'],
  ['done', 'compose_summary', ['dispatch'], 'Prepare the winter reserve decision record.'],
  ['leased', 'verify_claims', ['run-17', 'pier-minutes'], 'Compare both clocks before publishing the turnaround time.'],
  ['queued', 'extract_source', ['buoy-walk'], 'Identify maintenance actions for the third buoy.'],
  [
    'needs_review',
    'resolve_entities',
    ['buoy-walk', 'mesh-log'],
    'Resolve the Lantern nickname against the equipment register.',
  ],
  ['needs_review', 'verify_claims', ['mesh-log', 'lab-replay'], 'Reconcile the two packet loss estimates.'],
  [
    'dead_letter',
    'reprocess_source',
    ['lab-replay'],
    'Recover the missing replay frame table from the instrument export.',
  ],
  ['queued', 'compose_summary', ['dispatch', 'pack-brief'], 'Draft the winter service brief for the yard team.'],
  [
    'cancelled',
    'resolve_entities',
    ['pier-minutes'],
    'Link the shore supervisor to the east berth trial. The register already records the assignment.',
  ],
];
const sharedTasks: Task[] = [
  ['queued', 'extract_source', ['reed'], 'Check the tide transect for fouled instruments.'],
  ['queued', 'verify_claims', ['bell'], 'Verify the Friday comparison schedule.'],
];

function addFiles(d: Partition, ts: string) {
  for (const file of [
    {
      id: 'src-file-pdf',
      title: 'Glass Pier berth load specification',
      filename: 'glass-pier-berth-spec.pdf',
      mimeType: 'application/pdf',
      bytes: berthSpec(),
    },
    {
      id: 'src-file-png',
      title: 'Berth wiring scan',
      filename: 'berth-wiring-scan.png',
      mimeType: 'image/png',
      bytes: wiringScan(),
    },
  ]) {
    const why = 'Archive the field copy of ' + file.title;
    const validated = prepareFileUpload(file);
    const source = d.insertFile(
      DEFAULT_DEV_PRINCIPAL,
      { ...file, spaceId: d.space.spaceId, why },
      validated,
      file.id,
      ts,
    );
    const facts = { ...d.key, principalId, connectionId: source.connectionId, outcome: 'ok' as const, ts };
    d.append({
      ...facts,
      action: 'kb.source.upload_file',
      subjectIds: { sourceId: file.id },
      why,
      serverSeen: { ...validated.file, extractionStatus: source.extractionStatus },
    });
    const work = extractionWork(source);
    if (work.type !== 'extract_text') continue;
    const id = 'work-file-png';
    d.saveWork({
      ...d.key,
      id,
      type: work.type,
      inputRefs: work.inputRefs,
      payload: work.payload,
      idempotencyKey: work.idempotencyKey,
      status: 'queued',
      priority: 0,
      depth: 0,
      instructionVersion: 'v1',
      dependsOn: [],
      baseSequence: d.space.headSequence,
      attempt: 0,
      maxAttempts: 3,
      availableAt: ts,
      etag: 'seed-' + id,
      errors: [],
      createdBy: principalId,
      createdAt: ts,
      updatedAt: ts,
    });
    d.append({
      ...facts,
      action: 'queue.enqueue',
      subjectIds: { workItemId: id },
      why: work.why,
      serverSeen: { type: work.type, inputRefsGiven: work.inputRefs },
    });
  }
}

function makeFixture(shared: boolean) {
  const base = Date.now();
  const ago = (minutes: number) => new Date(base - minutes * 60000).toISOString();
  const createdAt = ago(60 * 24 * 14);
  const owner = {
    principalId,
    role: 'owner' as const,
    addedBy: principalId,
    addedAt: createdAt,
    maxSensitivity: 'embargoed' as const,
  };
  const sequence = shared ? 2 : 15;
  const space: SpaceRecord = {
    tenantId,
    spaceId: shared ? 'harbor-research' : 'personal-lab',
    visibility: shared ? 'shared' : 'private',
    name: shared ? 'Harbor Research' : 'Personal Lab',
    description: shared
      ? 'Reed Sound tide survey and calibration log'
      : 'Marrow Bay Ferry Electrification & Distributed Telemetry Study',
    members: shared
      ? [owner, { ...owner, principalId: 'u_tide_reader', role: 'reader', maxSensitivity: 'internal' }]
      : [owner],
    ownerId: principalId,
    defaultSensitivity: 'internal',
    createdAt,
    updatedAt: ago(15),
    headSequence: sequence,
    indexSequence: sequence,
  };
  const d = new Partition(space);
  const sources = shared ? sharedSources : journal;
  const sentences = new Map<string, string[]>();
  try {
    sources.forEach(([id, title, kind, intro, ...lines], i) => {
      const rawContent = [intro, lines.join(' ')].join('\n\n');
      sentences.set(id, [intro, ...lines]);
      const agent = kind === 'agent-note';
      const connectionId = agent ? worker : 'field-journal';
      const ts = ago((sources.length - i) * 1440);
      const contentHash = createHash('sha256').update(rawContent).digest('hex');
      d.saveSource({
        rawContent,
        source: {
          ...d.key,
          id,
          title,
          kind,
          origin: 'notebook://' + space.spaceId + '/' + id,
          sensitivity: id === 'bid' ? 'confidential' : 'internal',
          status: agent ? 'pending_review' : 'accepted',
          authoredByAgent: agent,
          addedBy: principalId,
          connectionId,
          contentHash,
          byteLength: Buffer.byteLength(rawContent),
          blobRef: [tenantId, space.spaceId, id].join('/'),
          preview: rawContent.slice(0, 200),
          createdAt: ts,
        },
      });
      d.append({
        ...d.key,
        ts,
        principalId,
        connectionId,
        action: 'kb.source.add',
        subjectIds: { sourceId: id },
        outcome: 'ok',
        why: 'Preserve the original account for comparison — ' + title,
        serverSeen: { contentHash, kind, connectionId, principalId },
      });
    });
    for (const [id, kind, name, alias, summary, tag, ...derivedFrom] of shared ? sharedEntities : peopleAndSystems) {
      d.saveEntity({
        ...d.key,
        id,
        kind,
        name,
        aliases: [alias],
        summary,
        tags: ['topic/' + tag, 'type/' + kind],
        derivedFrom,
        confidence: id === 'lantern' ? 0.68 : 0.96,
        sensitivity: d.classify(derivedFrom),
        reviewState: id === 'lantern' ? 'unreviewed' : 'reviewed',
        createdAt: ago(860),
        updatedAt: ago(320),
        version: 1,
      });
    }
    (shared ? sharedClaims : findings).forEach(([subjectEntityId, sourceId, line, statement, conflict], i) => {
      const quote = sentences.get(sourceId)![line]!;
      const { matched, startOffset, endOffset } = verifyQuoteInSource(d.sources.get(sourceId)!.rawContent, quote);
      if (!matched) throw new Error('Ungrounded synthetic claim');
      d.saveClaim({
        ...d.key,
        id: 'claim-' + (i + 1),
        subjectEntityId,
        statement,
        quotes: [{ sourceId, quote, startOffset, endOffset }],
        derivedFrom: [sourceId],
        relatedEntityIds: [],
        createdByConnection: worker,
        status: 'fact',
        confidence: conflict ? 0.61 : 0.98,
        sensitivity: d.classify([subjectEntityId, sourceId]),
        reviewState: conflict ? 'disputed' : i % 3 ? 'reviewed' : 'unreviewed',
        contradictsClaimIds: conflict ? ['claim-' + conflict] : undefined,
        createdAt: ago(420),
        updatedAt: ago(310),
      });
    });
    (shared ? sharedLinks : relationships).forEach(([fromEntityId, relation, toEntityId, source, reason], i) => {
      d.saveLink({
        ...d.key,
        id: 'link-' + (i + 1),
        fromEntityId,
        relation,
        toEntityId,
        reason,
        sourceIds: [source],
        confidence: relation === 'possible_alias_of' ? 0.68 : 0.94,
        reviewState: 'unreviewed',
        createdAt: ago(300),
      });
    });
    if (!shared) addReviews(d, ago(15));
    (shared ? sharedTasks : tasks).forEach(([status, type, inputRefs, why], i) => {
      const id = 'work-' + (i + 1);
      const minutes = (10 - i) * 20;
      const errors =
        status === 'dead_letter'
          ? [
              'CSV reader expected 8 columns but received 7 in frame 216.',
              'Recovery failed because frame 216 has no receive timestamp.',
              'Sequence reconciliation stopped at missing frame 216.',
            ].map((message, j) => ({
              attempt: j + 1,
              at: ago(minutes - 2 * j - 2),
              message,
              retryable: true,
              connectionId: worker,
            }))
          : [];
      const attempt = ['queued', 'cancelled'].includes(status) ? 0 : errors.length || 1;
      const item: WorkItem = {
        ...d.key,
        id,
        status,
        type,
        inputRefs,
        priority: 10 - i,
        depth: 0,
        instructionVersion: 'survey-v1',
        payload: { objective: why },
        dependsOn: i === 8 ? ['work-3'] : [],
        baseSequence: sequence,
        attempt,
        maxAttempts: 3,
        availableAt: ago(minutes),
        etag: 'seed-' + id,
        errors,
        createdBy: principalId,
        createdAt: ago(minutes),
        updatedAt: ago(minutes - 7),
        ...(status === 'leased' && {
          leaseToken: 'synthetic-lease',
          leasedByConnection: worker,
          leasedByPrincipal: principalId,
          leasedAt: ago(minutes - 1),
          leaseExpiresAt: ago(-45),
        }),
        ...(['done', 'needs_review'].includes(status) && { baseSequence: 8 + i, commitSequence: 9 + i }),
      };
      d.saveWork(item);
      const facts = {
        ...d.key,
        principalId,
        connectionId: worker,
        subjectIds: { workItemId: id },
        outcome: 'ok' as const,
      };
      const serverSeen = { principalId, connectionId: worker, workItemId: id, inputRefsGiven: inputRefs, type };
      d.append({ ...facts, action: 'queue.enqueue', why, ts: item.createdAt, serverSeen });
      for (let n = 1; n <= attempt; n++) {
        d.append({
          ...facts,
          action: 'queue.claim',
          ts: ago(minutes - 2 * n + 1),
          why: 'Start field verification — ' + why,
          serverSeen: { ...serverSeen, attempt: n },
        });
        const error = errors[n - 1];
        if (error)
          d.append({
            ...facts,
            action: 'queue.fail',
            ts: error.at,
            why: error.message,
            serverSeen: { ...serverSeen, attempt: n },
          });
      }
      if (errors.length)
        d.append({
          ...facts,
          action: 'queue.dead_letter',
          ts: item.updatedAt,
          why: 'Three attempts exhausted. A new instrument export is required.',
          serverSeen: { ...serverSeen, attempt },
        });
      if (item.commitSequence)
        d.append({
          ...facts,
          action: 'queue.commit',
          ts: item.updatedAt,
          why:
            status === 'done'
              ? 'Checked the field references — ' + why
              : 'Preserve conflicting observations for owner review — ' + why,
          agentClaimed: { agentProgram: 'Lantern', agentVersion: '1.3', toolsUsed: ['quote lookup'] },
          serverSeen: {
            ...serverSeen,
            attempt,
            commitSequence: item.commitSequence,
            checksPassed: ['quotes', 'lease', 'sensitivity'],
          },
        });
    });
    if (!shared) addFiles(d, ago(15));
    return d;
  } catch (error) {
    d.index.close();
    throw error;
  }
}

/** Load fictional field records directly, retaining historical states and timestamps. */
export async function seedSyntheticVault(store: InMemorySpaceStore): Promise<void> {
  for (const shared of [false, true]) {
    const fixture = makeFixture(shared);
    try {
      store.installFixture(fixture);
    } catch (error) {
      fixture.index.close();
      throw error;
    }
  }
}
