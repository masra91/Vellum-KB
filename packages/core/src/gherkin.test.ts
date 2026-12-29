import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { bindFeature, parseFeature } from '../../../specs/behavior/gherkin.js';

test('parses a background, tagged scenarios, example blocks, doc strings and escaped table cells', () => {
  const feature = parseFeature(String.raw`
@privacy
Feature: Library privacy
  Protect private records.

  Background:
    Given a private library

  # A normal scenario can follow an outline.
  @spec
  Scenario Outline: A <role> reads
    Given a <role> requests a record
    And supplies a reason
      """text/plain
      Read <role>'s record
        Keep this indentation
      """
    When the library replies
      | role   | note           |
      | <role> | one\|two\nthree |
    Then the reply is safe
    But the record stays private

    Examples: First group
      | role   |
      | owner  |
    Examples: Second group
      | role   |
      | reader |

  Scenario: Anonymous read
    When a visitor requests a record
    Then access is denied`.replaceAll('\n', '\r\n'));

  expect(feature.name).toBe('Library privacy');
  expect(feature.background.map(s => s.text)).toEqual(['a private library']);
  expect(feature.scenarios.map(s => s.name)).toEqual([
    expect.stringMatching(/^A owner reads/),
    expect.stringMatching(/^A reader reads/),
    'Anonymous read',
  ]);
  expect(feature.scenarios[0]!.steps.map(step => step.text)).toEqual([
    'a owner requests a record', 'supplies a reason', 'the library replies',
    'the reply is safe', 'the record stays private',
  ]);
  expect(feature.scenarios[0]!.steps[1]!.doc).toBe("Read owner's record\n  Keep this indentation");
  expect(feature.scenarios[1]!.steps[2]!.table).toEqual([
    ['role', 'note'], ['reader', 'one|two\nthree'],
  ]);
});

test.each([
  ['    Given a document\n      """\n      open', /Unclosed doc string/],
  ['    Then <role> reads\n  Examples:\n    | name |\n    | visitor |', /Unknown example column "role"/],
  ['    Then <role> reads\n  Examples:\n    | role |\n    | visitor | extra |', /row width/],
  ['    Then <role> reads', /needs Examples/],
])('fails on malformed Gherkin', (body, error) => {
  expect(() => parseFeature('Feature: Read\n  Scenario Outline: Read\n' + body)).toThrow(error);
});


test.each([
  [[], /binding.feature:3: Unbound step "a reader signs in"/],
  [['a {role} signs in', 'a reader signs in'], /binding.feature:3: Ambiguous/],
  [['a {role} signs in', 'a reader signs out'], /Unused bindings: a reader signs out/],
] as const)('rejects invalid binding sets %j during collection', (patterns, error) => {
  const dir = mkdtempSync(join(tmpdir(), 'vellum-gherkin-'));
  try {
    const path = join(dir, 'binding.feature');
    writeFileSync(path, 'Feature: Sign in\n  Scenario: Reader signs in\n    Given a reader signs in');
    expect(() => bindFeature(path, bind => {
      for (const pattern of patterns) bind(pattern, () => {});
      return () => ({});
    })).toThrow(error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('specs/INDEX.md achieves 100% bound behavior coverage with clean observable Gherkin', () => {
  const repoRoot = resolve(import.meta.dirname, '../../..');
  const indexText = readFileSync(join(repoRoot, 'specs/INDEX.md'), 'utf8');
  const rows = [...indexText.matchAll(/^\|\s*(\d{2})\s*\|[^|]+\|\s*`([^`]+)`\s*\|[^|]+\|\s*([^|]+?)\s*\|$/gm)];
  expect(rows.length).toBeGreaterThanOrEqual(10);

  const indexedFeatures = new Set<string>();
  for (const [, num, featureRel, status] of rows) {
    expect(status, `Domain ${num} must be bound`).toMatch(/^\*\*Bound \(PR #\d+\)\*\*$/);
    const fullPath = join(repoRoot, featureRel!);
    expect(existsSync(fullPath), `Missing feature file ${featureRel}`).toBe(true);
    const content = readFileSync(fullPath, 'utf8');
    const parsed = parseFeature(content, featureRel!);
    expect(parsed.scenarios.length, `${featureRel} must define at least one scenario`).toBeGreaterThan(0);
    indexedFeatures.add(basename(featureRel!));
  }

  const behaviorDir = join(repoRoot, 'specs/behavior');
  const diskFeatures = readdirSync(behaviorDir).filter(f => f.endsWith('.feature')).sort();
  expect(new Set(diskFeatures)).toEqual(indexedFeatures);

  const specTestDirs = [
    join(repoRoot, 'packages/azure-store/test/specs'),
    join(repoRoot, 'packages/mcp-server/src/__tests__/specs'),
    join(repoRoot, 'packages/web/src/__tests__/specs'),
  ];
  const specSources = specTestDirs
    .filter(dir => existsSync(dir))
    .flatMap(dir => readdirSync(dir).filter(f => f.endsWith('.spec.test.ts')).map(f => readFileSync(join(dir, f), 'utf8')))
    .join('\n');

  const forbidden: Array<[RegExp, string]> = [
    [/data-testid|\[role=|aria-/, 'UI selector'],
    [/\/\^|\(\?:|\\d\+|\(\[\^"\]\+\)/, 'Cucumber regex'],
    [/\b(AzureSpaceStore|InMemorySpaceStore|VellumApiClient|SyntheticFallbackStore|createVellumHttpHandler|bindFeature|border-left|border-inline-start)\b/, 'internal identifier'],
    [/\.(tsx?|css)\b/, 'source file extension'],
  ];

  for (const file of diskFeatures) {
    expect(specSources, `${file} must be bound in a *.spec.test.ts file`).toContain(file);
    const content = readFileSync(join(behaviorDir, file), 'utf8');
    for (const [pattern, label] of forbidden) {
      expect(content, `${file} must not contain ${label}`).not.toMatch(pattern);
    }
  }
});
