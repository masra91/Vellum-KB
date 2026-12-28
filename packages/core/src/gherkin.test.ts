import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
