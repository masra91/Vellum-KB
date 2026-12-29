import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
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

const repoRoot = resolve(import.meta.dirname, '../../..');
const behaviorDir = join(repoRoot, 'specs/behavior');

function behaviorRows(index: string) {
  const lines = index.split(/\r?\n/).map(line => line.trim());
  const header = lines.findIndex(line => /^\|\s*#\s*\|\s*Domain\s*\|/.test(line));
  const end = lines.indexOf('## Authoring Rules', header + 1);
  if (header < 0 || end < 0 || !/^\|(?:\s*:?-+:?\s*\|){5}$/.test(lines[header + 1]!))
    throw Error('Missing Behavior Specifications table or Authoring Rules');
  // Validate every row, including planned domains that have no feature path yet.
  return lines.slice(header + 2, end).filter(Boolean).map(line => {
    const cells = line.split('|').map(cell => cell.trim());
    const [, num, domain, path, scope, status] = cells;
    if (cells.length !== 7 || cells[0] || cells[6] || !/^\d+$/.test(num!) || !domain || !scope)
      throw Error('Malformed behavior row: ' + line);
    expect(status, `Domain ${num} must be bound`).toMatch(/^\*\*Bound \(PR #\d+\)\*\*$/);
    const file = /^`specs\/behavior\/([^`/\\]+\.feature)`$/.exec(path!)?.[1];
    if (!file) throw Error('Missing behavior feature path for domain ' + num);
    return file;
  });
}

// Only stop at proven exits. A return in a helper or one possible branch
// does not prevent a later registration in the enclosing suite.
function definitelyExits(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt)) return stmt.statements.some(definitelyExits);
  if (!ts.isIfStatement(stmt)) return false;
  let condition = stmt.expression;
  while (ts.isParenthesizedExpression(condition)) condition = condition.expression;
  if (condition.kind === ts.SyntaxKind.TrueKeyword) return definitelyExits(stmt.thenStatement);
  return !!stmt.elseStatement && definitelyExits(stmt.elseStatement) &&
    (condition.kind === ts.SyntaxKind.FalseKeyword || definitelyExits(stmt.thenStatement));
}

// Recognize the repository's two registration forms: direct top-level calls
// and calls inside describe.each. Ignore comments, strings and dormant helpers.
function boundFeatures(path: string, text: string) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const importsBinder = source.statements.some(node => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.importClause?.isTypeOnly)
      return false;
    const bindings = node.importClause?.namedBindings;
    return resolve(dirname(path), node.moduleSpecifier.text.replace(/\.js$/, '')) === join(behaviorDir, 'gherkin') &&
      bindings && ts.isNamedImports(bindings) && bindings.elements.some(b =>
        !b.isTypeOnly && !b.propertyName && b.name.text === 'bindFeature');
  });
  const paths: string[] = [];
  function registrations(statements: ts.NodeArray<ts.Statement>) {
    for (const stmt of statements) {
      if (definitelyExits(stmt)) break;
      if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) continue;
      const { expression: callee, arguments: [target, callback] } = stmt.expression;
      if (!target || !callback || !ts.isArrowFunction(callback)) continue;
      if (ts.isCallExpression(callee) && callee.expression.getText(source) === 'describe.each' && ts.isBlock(callback.body)) {
        const arg = callee.arguments[0];
        const cases = arg && ts.isAsExpression(arg) ? arg.expression : arg;
        if (cases && ts.isArrayLiteralExpression(cases) && cases.elements.length &&
            cases.elements.every(c => !ts.isSpreadElement(c) && !ts.isOmittedExpression(c)))
          registrations(callback.body.statements);
      }
      if (!ts.isIdentifier(callee) || callee.text !== 'bindFeature' || !ts.isNewExpression(target) ||
          target.expression.getText(source) !== 'URL') continue;
      const [file, base] = target.arguments ?? [];
      if (file && ts.isStringLiteral(file) && base?.getText(source) === 'import.meta.url')
        paths.push(fileURLToPath(new URL(file.text, pathToFileURL(path))));
    }
  }
  if (importsBinder) registrations(source.statements);
  return paths;
}

test('rejects planned and pathless domains even after a complete set of bindings', () => {
  const index = readFileSync(join(repoRoot, 'specs/INDEX.md'), 'utf8');
  const withRow = (row: string) => index.replace('## Authoring Rules', row + '\n## Authoring Rules');
  expect(() => behaviorRows(withRow('| 101 | Future | — | core | Planned |'))).toThrow(/101 must be bound/);
  expect(() => behaviorRows(withRow('| 11 | New | | core | **Bound (PR #7)** |'))).toThrow(/feature path/);
});

const path = join(behaviorDir, 'example.spec.test.ts');
const header = "import { bindFeature } from './gherkin.js';\n";
const call = "bindFeature<ReturnType<typeof world>>(new URL('./sample.feature', import.meta.url), bind => world);";

test('only a binding call with the actual feature URL registers coverage', () => {
  expect(boundFeatures(path, header + call)).toEqual([join(behaviorDir, 'sample.feature')]);
  expect(boundFeatures(path, header + `// ${call}\n/* ${call} */\n"${call}"\nfunction dead() { ${call} }`)).toEqual([]);
  expect(boundFeatures(path, header + call.replace('bindFeature', 'other'))).toEqual([]);
  expect(boundFeatures(path, call)).toEqual([]);
  expect(boundFeatures(path, header + `describe.skip('ignored', () => { ${call} })`)).toEqual([]);
  expect(boundFeatures(path, header + call.replace('./sample', '../sample'))).not.toContain(join(behaviorDir, 'sample.feature'));
});

test.each(['[]', '[...[]]', '[,]', '[1, , 2] as const', '[1, ...cases]'])(
  'does not count registrations in unproven describe.each(%s) cases', cases => {
    expect(boundFeatures(path, header + `describe.each(${cases})('suite', () => { ${call} })`)).toEqual([]);
  },
);

test.each([
  'return;', 'throw Error();', '{ return; }', '{ throw Error(); }', 'if (true) return;',
  'if (flag) { return; } else { return; }', 'if (false) {} else throw Error();',
  '{ setup(); if ((true)) { if (flag) return; else { throw Error(); } } }',
])('stops counting registrations after %s', stop => {
  const suite = (body: string) => header + `describe.each([1] as const)('suite', () => { ${body} });`;
  expect(boundFeatures(path, suite(stop + call))).toEqual([]);
  expect(boundFeatures(path, suite(call + stop + call))).toEqual([join(behaviorDir, 'sample.feature')]);
});

test('keeps reachable registrations after conditional exits and nested functions', () => {
  const body = '{ if (flag) return; } if (false) throw Error(); if (flag) {} else return; function helper() { return; }';
  expect(boundFeatures(path, header + `describe.each([1])('suite', () => { ${body} ${call} })`))
    .toEqual([join(behaviorDir, 'sample.feature')]);
});

test('specs/INDEX.md achieves 100% bound behavior coverage with clean observable Gherkin', () => {
  const rows = behaviorRows(readFileSync(join(repoRoot, 'specs/INDEX.md'), 'utf8'));
  expect(rows.length).toBeGreaterThanOrEqual(10);
  const indexedFeatures = new Set(rows);
  expect(indexedFeatures.size).toBe(rows.length);
  const diskFeatures = readdirSync(behaviorDir, { encoding: 'utf8', recursive: true }).filter(f => f.endsWith('.feature')).sort();
  expect(new Set(diskFeatures)).toEqual(indexedFeatures);

  const specTestDirs = [
    join(repoRoot, 'packages/azure-store/test/specs'),
    join(repoRoot, 'packages/mcp-server/src/__tests__/specs'),
    join(repoRoot, 'packages/web/src/__tests__/specs'),
  ];
  const bindings = new Set(specTestDirs.filter(dir => existsSync(dir)).flatMap(dir =>
    readdirSync(dir).filter(f => f.endsWith('.spec.test.ts')).flatMap(f => {
      const path = join(dir, f);
      return boundFeatures(path, readFileSync(path, 'utf8'));
    })));

  const forbidden: Array<[RegExp, string]> = [
    [/data-testid|\[role=|aria-/, 'UI selector'],
    [/\/\^|\(\?:|\\d\+|\(\[\^"\]\+\)/, 'Cucumber regex'],
    [/\b(AzureSpaceStore|InMemorySpaceStore|VellumApiClient|SyntheticFallbackStore|createVellumHttpHandler|bindFeature|border-left|border-inline-start)\b/, 'internal identifier'],
    [/\.(tsx?|css)\b/, 'source file extension'],
  ];

  for (const file of diskFeatures) {
    const path = join(behaviorDir, file);
    expect(existsSync(path), `Missing feature file ${file}`).toBe(true);
    expect(bindings, `${file} must be bound in a *.spec.test.ts file`).toContain(path);
    const content = readFileSync(path, 'utf8');
    expect(parseFeature(content).scenarios.length, `${file} must define at least one scenario`).toBeGreaterThan(0);
    for (const [pattern, label] of forbidden) {
      expect(content, `${file} must not contain ${label}`).not.toMatch(pattern);
    }
  }
});
