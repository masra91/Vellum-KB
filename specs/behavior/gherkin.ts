import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';

type Step = { text: string; line: number; doc?: string; table?: string[][] };
type Scenario = { name: string; steps: Step[] };
type Run<World> = (world: World, step: Readonly<Step>, ...params: string[]) => void | Promise<void>;

function cells(line: string) {
  return Array.from(line.slice(1).matchAll(/((?:\\.|[^|\\])*)\|/g), ([, cell]) =>
    cell!.trim().replace(/\\([n|\\])/g, (_, c) => c === 'n' ? '\n' : c));
}

export function parseFeature(source: string) {
  const lines = source.split(/\r?\n/);
  const scenarios: Scenario[] = [], background: Step[] = [];
  let name = '', steps: Step[] | undefined, outline: Scenario | undefined;
  let columns: string[] | undefined, rowCount = 0, examples = false;
  const fail = (i: number, message: string): never => { throw Error(`Line ${i + 1}: ${message}`); };
  function finishExamples(i: number) {
    if (examples && !rowCount) fail(i, 'Examples need at least one data row');
    if (outline && !examples) fail(i, 'Scenario Outline needs Examples');
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('#') || line.startsWith('@')) continue;
    const heading = /^(Feature|Background|Scenario Outline|Scenario|Examples):\s*(.*)$/.exec(line);
    const step = /^(?:Given|When|Then|And|But)\s+(.+)$/.exec(line);
    const previous = steps?.at(-1);
    if (heading?.[1] === 'Feature' && !name) name = heading[2]!;
    else if (heading?.[1] === 'Background' && name && !steps) steps = background;
    else if (heading && name && ['Scenario', 'Scenario Outline'].includes(heading[1]!)) {
      finishExamples(i);
      const scenario = { name: heading[2]!, steps: steps = [] };
      outline = heading[1] === 'Scenario Outline' ? scenario : undefined;
      if (!outline) scenarios.push(scenario);
      examples = false;
    } else if (heading?.[1] === 'Examples' && outline) {
      if (examples && !rowCount) fail(i, 'Examples need at least one data row');
      examples = true;
      columns = undefined;
      rowCount = 0;
    } else if (step && steps && !examples) steps.push({ text: step[1]!, line: i + 1 });
    else if (line.startsWith('"""') && previous && !examples && previous.doc === undefined && !previous.table) {
      const indent = lines[i]!.search(/\S/), body: string[] = [];
      while (++i < lines.length && lines[i]!.trim() !== '"""') {
        body.push(lines[i]!.replace(new RegExp(`^ {0,${indent}}`), ''));
      }
      if (i === lines.length) fail(i - 1, 'Unclosed doc string');
      previous.doc = body.join('\n');
    } else if (line.startsWith('|') && line.endsWith('|')) {
      const row = cells(line);
      if (examples && outline) {
        if (!columns) { columns = row; continue; }
        if (row.length !== columns.length) fail(i, 'Examples row width differs from its header');
        const substitute = (value: string) => value.replace(/<([^<>]+)>/g, (_, key) => {
          const index = columns!.indexOf(key);
          return index < 0 ? fail(i, `Unknown example column "${key}"`) : row[index]!;
        });
        scenarios.push({
          name: `${substitute(outline.name)} [example line ${i + 1}]`,
          steps: outline.steps.map(step => ({
            ...step, text: substitute(step.text), doc: step.doc === undefined ? undefined : substitute(step.doc),
            table: step.table?.map(row => row.map(substitute)),
          })),
        });
        rowCount++;
      } else if (previous && previous.doc === undefined) (previous.table ??= []).push(row);
      else fail(i, 'Table needs a step or Examples');
    } else if (heading || !name || previous || examples) fail(i, `Unexpected Gherkin: ${line}`);
  }
  finishExamples(lines.length - 1);
  if (!name || !scenarios.length || scenarios.some(scenario => !scenario.name || !scenario.steps.length)) {
    throw Error('Expected a named feature with named, non-empty scenarios');
  }
  return { name, background, scenarios };
}

function template(pattern: string) {
  const parts = pattern.split(/(\{\w+\})/);
  if (parts.length === 1) return (text: string) => text === pattern ? [] : undefined;
  const matcher = new RegExp('^' + parts.map((part, i) => i % 2
    ? String.raw`("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"']+)`
    : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('') + '$');
  return (text: string) => matcher.exec(text)?.slice(1).map(value =>
    /^["']/.test(value) ? value.slice(1, -1).replace(/\\(["'\\])/g, '$1') : value);
}

/** Define bindings once and create a fresh world inside each native Vitest test. */
export function bindFeature<World>(
  featurePath: string | URL,
  defineSteps: (bind: (pattern: string, run: Run<World>) => void) => () => World | Promise<World>,
) {
  const feature = parseFeature(readFileSync(featurePath, 'utf8'));
  const bindings: { pattern: string; match: ReturnType<typeof template>; run: Run<World>; used: boolean }[] = [];
  const world = defineSteps((pattern, run) => bindings.push({ pattern, match: template(pattern), run, used: false }));
  const scenarios = feature.scenarios.map(scenario => ({
    name: scenario.name,
    steps: [...feature.background, ...scenario.steps].map(step => {
      const matches = bindings.flatMap(binding => {
        const params = binding.match(step.text);
        return params ? [{ binding, params }] : [];
      });
      if (matches.length !== 1) {
        const problem = matches.length ? `Ambiguous (${matches.map(m => m.binding.pattern).join(', ')})` : 'Unbound';
        throw Error(`${featurePath}:${step.line}: ${problem} step "${step.text}" in "${scenario.name}"`);
      }
      const { binding, params } = matches[0]!;
      binding.used = true;
      return (world: World) => binding.run(world, step, ...params);
    }),
  }));
  const unused = bindings.filter(binding => !binding.used);
  if (unused.length) throw Error(`${featurePath}: Unused bindings: ${unused.map(binding => binding.pattern).join(', ')}`);
  describe(feature.name, () => {
    for (const scenario of scenarios) it(scenario.name, async () => {
      const context = await world();
      for (const run of scenario.steps) await run(context);
    });
  });
}
