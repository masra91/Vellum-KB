import { type SpaceDataset, WEB, MACBOOK, RESEARCH, timestamps, sonnet, option, seed } from './demoSeed';

export function buildHarborResearchDataset(): SpaceDataset {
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
