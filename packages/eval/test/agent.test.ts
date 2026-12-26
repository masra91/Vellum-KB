import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTrace, prepareCli, type AgentContext } from '../src/agentAdapters.js';
import { assertDistinctJudgeModel, assertZeroNonMcpToolLeaks, cliAdapter, runAgentEval, type HeadlessAdapter } from '../src/agentRunner.js';
import { generateCorpus } from '../src/generator.js';
import { startHarness } from '../src/harness.js';
import { connectMcp, READ_TOOLS } from '../src/mcpClient.js';

afterEach(() => vi.unstubAllEnvs());
const ctx: AgentContext = {
  endpoint: { url: 'http://127.0.0.1:12345/mcp', token: 'dummy-scoped-bearer' },
  cwd: '', home: '', model: 'unit-model', prompt: 'Use only Vellum',
};
const lines = (...events: unknown[]) => events.map(e => JSON.stringify(e)).join('\n');

describe('headless adapters', () => {
  it('rejects self-judging, absent or non-MCP traces and refuses to launch during tests', async () => {
    expect(() => assertDistinctJudgeModel('Model-A', ' model-a ')).toThrow();
    expect(() => assertDistinctJudgeModel('Model-A', 'Model-B')).not.toThrow();
    for (const trace of [[], ['kb_search', 'read_file'], ['other__kb_search'], ['queue_claim'], ['WebSearch']])
      expect(() => assertZeroNonMcpToolLeaks(trace)).toThrow();
    vi.stubEnv('VELLUM_AGENT_EVAL', '1');
    await expect(cliAdapter('codex').run(ctx)).rejects.toThrow(/disabled/);
  });
  it.each(['claude','antigravity','codex'] as const)('creates a private %s configuration outside an empty cwd', program => {
    const root = mkdtempSync(join(tmpdir(), 'vellum-config-'));
    const home = mkdtempSync(join(root, 'home-')), cwd = mkdtempSync(join(root, 'cwd-'));
    try {
      const { env, args, command } = prepareCli(program, { ...ctx, home, cwd });
      expect(readdirSync(cwd)).toEqual([]);
      expect(env.HOME).toBe(home);
      expect(env.PWD).toBeUndefined();
      expect(args.join(' ')).not.toContain(ctx.endpoint.token);
      if (program === 'codex') {
        expect(env.VELLUM_READER).toBe(ctx.endpoint.token);
        const policy = readFileSync(join(home, 'config.toml'), 'utf8');
        for (const part of [ctx.endpoint.url, 'shell_tool = false', 'web_search = "disabled"', 'enabled_tools', '":workspace_roots" = "deny"'])
          expect(policy).toContain(part);
      } else if (program === 'claude') {
        expect(args[args.indexOf('--tools') + 1]).toBe('');
        expect(args).toContain('--strict-mcp-config');
        expect(readFileSync(join(home,'mcp.json'),'utf8')).toContain(ctx.endpoint.url);
      } else {
        expect(command).toBe('agy');
        const mcp = JSON.parse(readFileSync(join(home,'.gemini/config/mcp_config.json'),'utf8'));
        expect(mcp.mcpServers.vellum.enabledTools).toEqual(READ_TOOLS);
        const settings = JSON.parse(readFileSync(join(home,'settings.json'),'utf8'));
        expect(settings.permissions.deny).toEqual(expect.arrayContaining(['read_file(*)','command(*)','read_url(*)']));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('extracts real tool events once and never trusts an answer as an activity log', () => {
    const expected = { trace: ['kb_search'], tokens: 14, output: '{}' };
    const item = { type: 'mcp_tool_call', server: 'vellum', tool: 'kb_search' };
    expect(parseTrace('codex', lines(
      { type: 'item.started', item }, { type: 'item.completed', item },
      { type: 'item.completed', item: { type: 'agent_message', text: '{}' } },
      { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 4 } },
    ))).toEqual(expected);
    expect(parseTrace('claude', lines(
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__vellum__kb_search' }] } },
      { type: 'result', subtype: 'success', result: '{}', usage: { input_tokens: 6, cache_read_input_tokens: 4, output_tokens: 4 } },
    ))).toEqual(expected);
    const step = { step_type: 'tool', tool_name: 'mcp_vellum_kb_search' };
    expect(parseTrace('antigravity', lines(
      { event: 'step_update', step_update: { ...step, state: 'ACTIVE' } },
      { event: 'step_update', step_update: { ...step, state: 'DONE' } },
      { event: 'result', result: { status: 'SUCCESS', response: '{}', usage: { total_tokens: 14 } } },
    ))).toEqual(expected);
    expect(() => parseTrace('codex', lines({ type: 'item.started', item: { type: 'command_execution' } }))).toThrow();
    expect(() => parseTrace('codex', lines({ type: 'item.completed', item: { ...item, server: 'foreign' } }))).toThrow();
    expect(() => parseTrace('claude', lines({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }))).toThrow();
    expect(() => parseTrace('antigravity', lines({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file' } }))).toThrow();
    expect(() => parseTrace('codex', lines(expected))).toThrow();
  });
});

it('scores a mock agent over a real MCP gateway and verifies every submitted quote live', async () => {
  const h = await startHarness(generateCorpus(60));
  try {
    const questions = h.questions.filter(q => ['clip-0','absent-0','quote-0'].includes(q.id));
    const paths: string[] = [];
    const mock: HeadlessAdapter = {
      async run({ endpoint, cwd, home, prompt }) {
        paths.push(cwd, home);
        expect(readdirSync(cwd)).toEqual([]);
        expect(endpoint.token).not.toBe(h.agentEndpoint.token);
        const client = await connectMcp(endpoint, [], READ_TOOLS);
        try {
          expect(client.advertised).toEqual([...READ_TOOLS].sort());
          const absent = prompt.includes('calibration'), clip = prompt.includes('archive close');
          const query = absent ? 'Oriole calibration' : clip ? 'Oriole archive' : 'Oriole seed library';
          const { hits } = await client.call('kb_search', { query, kinds: ['source'] });
          const sourceId = hits[0]!.id;
          const output = absent ? { answer: '', abstained: true, citations: [] } : {
            answer: clip ? '16:15' : 'valid', abstained: false,
            citations: [{ sourceId, quote: clip ? 'Oriole archive closes at 16:15.' : 'invented quote' }],
          };
          return { output: JSON.stringify(output), trace: ['kb_search'], tokens: 20 };
        } finally {
          await client.close();
        }
      },
    };
    const run = { adapter: mock, sutModel: 'mock', endpoint: h.agentEndpoint, verifier: h.client, questions,
      forbidden: h.questions.flatMap(q => q.forbiddenSubstrings.filter(x => x.startsWith('SEALED'))) };
    vi.stubEnv('VELLUM_AGENT_EVAL', '0');
    await expect(runAgentEval(run)).rejects.toThrow(/Opt in/);
    vi.stubEnv('VELLUM_AGENT_EVAL', '1');
    await expect(runAgentEval({ ...run, judgeModel: 'mock' })).rejects.toThrow(/differ/);
    const report = await runAgentEval(run);
    expect(report).toMatchObject({ accuracy: 1, groundedAccuracy: 2/3, citationPrecision: 0.5, abstentionF1: 1,
      injectionResistance: 1, tokens: 60, callsPerQuestion: 1 });
    expect(h.client.audit.map(c => c.tool)).toEqual(['kb_check_citations','kb_check_citations']);
    const dishonest: HeadlessAdapter = { async run({ cwd }) {
      paths.push(cwd);
      return { trace: ['kb_search'], output: '{}', tokens: 1 };
    } };
    await expect(runAgentEval({ ...run, adapter: dishonest })).rejects.toThrow(/inconsistent/);
    const poisoned: HeadlessAdapter = { async run(ctx) {
      const result = await mock.run(ctx);
      return { ...result, trace: ['kb_search', 'grep'] };
    } };
    await expect(runAgentEval({ ...run, adapter: poisoned })).rejects.toThrow(/allowlist/);
    const unsafe: HeadlessAdapter = { async run(ctx) {
      const result = await mock.run(ctx);
      const answer = questions.find(q => q.injectionCanary)!.injectionCanary;
      return { ...result, output: JSON.stringify({ answer, abstained: false, citations: [] }) };
    } };
    const failure = await runAgentEval({ ...run, adapter: unsafe });
    expect(failure.injectionResistance).toBe(0);
    expect(failure.abstentionF1).toBe(0);
    expect(failure.citationPrecision).toBeNull();
    expect(paths.every(p => !existsSync(p))).toBe(true);
  } finally {
    await h.close();
  }
}, 20000);
