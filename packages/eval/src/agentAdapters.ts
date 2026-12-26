import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { READ_TOOLS, type Endpoint } from './mcpClient.js';

export type Program = 'claude' | 'codex' | 'antigravity';
export interface AgentContext {
  cwd: string;
  home: string;
  model: string;
  prompt: string;
  endpoint: Endpoint;
}
export interface AgentCompletion {
  output: string;
  trace: string[];
  tokens: number;
}
export interface HeadlessAdapter {
  run(ctx: AgentContext): Promise<AgentCompletion>;
}

function privateFile(file: string, data: unknown) {
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  return file;
}

// Use fresh HOME and working directory. No inherited profiles, MCP config, hooks,
// repo variables or unrelated provider credentials. No shell interpolation.
export function prepareCli(program: Program, ctx: AgentContext) {
  const { home, model, prompt, endpoint: { url, token } } = ctx;
  if (!model.trim() || model.startsWith('-') || /[\r\n]/.test(model)) throw new Error('Pin an explicit model');
  const headers = { Authorization: 'Bearer ' + token };
  const tmp = join(home, 'tmp');
  mkdirSync(tmp);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, LANG: 'en_US.UTF-8' };
  switch (program) {
    case 'claude': {
      env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
      env.CLAUDE_CONFIG_DIR = home;
      env.ENABLE_TOOL_SEARCH = 'false';
      const config = privateFile(join(home, 'mcp.json'), { mcpServers: { vellum: { type: 'http', url, headers } } });
      return { command: 'claude', env, args: [
        '--bare', '--strict-mcp-config', '--mcp-config', config, '--no-session-persistence',
        '--tools', '', '--allowedTools', READ_TOOLS.map(t => 'mcp__vellum__' + t).join(','),
        '--disallowedTools', 'Bash,Read,Write,Edit,Glob,Grep,WebFetch,WebSearch,Task,Agent,Skill',
        '--permission-mode', 'dontAsk', '--output-format', 'stream-json', '--verbose', '--model', model, '-p', prompt,
      ] };
    }
    case 'codex': {
      env.CODEX_HOME = home;
      env.CODEX_API_KEY = process.env.CODEX_API_KEY;
      env.VELLUM_READER = token;
      privateFile(join(home, 'config.toml'), [
        'approval_policy = "never"', 'default_permissions = "recall"', 'web_search = "disabled"',
        '[permissions.recall.filesystem]', '":workspace_roots" = "deny"',
        '[permissions.recall.network]', 'enabled = false',
        '[features]', 'shell_tool = false', 'shell_snapshot = false', 'unified_exec = false', 'apps = false', 'multi_agent = false',
        'view_image = false', 'image_generation = false', 'hooks = false',
        '[mcp_servers.vellum]', 'required = true', 'url = ' + JSON.stringify(url),
        'bearer_token_env_var = "VELLUM_READER"', 'enabled_tools = ' + JSON.stringify(READ_TOOLS),
      ].join('\n'));
      return { command: 'codex', env, args: [
        'exec', '--strict-config', '--skip-git-repo-check', '--ephemeral',
        '--json', '--model', model, prompt,
      ] };
    }
    case 'antigravity': {
      env.GEMINI_API_KEY = process.env.GEMINI_API_KEY;
      const dir = join(home, '.gemini', 'config');
      mkdirSync(dir, { recursive: true });
      privateFile(join(dir, 'mcp_config.json'), { mcpServers: { vellum: {
        serverUrl: url, headers, enabledTools: READ_TOOLS,
        tools: Object.fromEntries(READ_TOOLS.map(t => [t, { eager: true }])),
      } } });
      const config = privateFile(join(home, 'settings.json'), {
        modelProvider: 'gemini', toolPermission: 'request-review', agentMode: 'default',
        permissions: {
          allow: READ_TOOLS.map(t => `mcp(vellum/${t})`),
          deny: ['read_file(*)','write_file(*)','command(*)','unsandboxed(*)','read_url(*)','execute_url(*)','download_url(*)'],
        },
      });
      return { command: 'agy', env, args: [
        '--settings', config, '--disable-slash-commands', '--no-server', '--sandbox',
        '--output-format', 'stream-json', '--model', model, '-p', prompt,
      ] };
    }
    default:
      throw new Error('Unsupported agent adapter');
  }
}

function toolName(raw: unknown, prefix: string) {
  if (typeof raw !== 'string' || !raw.startsWith(prefix)) throw new Error('Non-Vellum tool in CLI trace');
  return raw.slice(prefix.length);
}

// Parse provider event envelopes only. Model-written answers and embedded tool
// results cannot stand in for the command's observed trace or token counters.
export function parseTrace(program: Program, stdout: string): AgentCompletion {
  const trace: string[] = [];
  let output = '', tokens = NaN, finished = false;
  for (const line of stdout.split(/\r?\n/).filter(s => s.trim())) {
    const event = JSON.parse(line);
    if (finished) throw new Error('Events after terminal response');
    if (program === 'codex') {
      if (['item.started', 'item.updated', 'item.completed'].includes(event.type)) {
        const item = event.item;
        if (item.type === 'mcp_tool_call') {
          if (item.server !== 'vellum') throw new Error('Non-Vellum server');
          if (event.type === 'item.completed') trace.push(item.tool);
        } else if (item.type === 'agent_message') output = item.text;
        else if (item.type !== 'reasoning') throw new Error('Non-MCP or unknown Codex activity');
      } else if (event.type === 'turn.completed') {
        tokens = event.usage.input_tokens + event.usage.output_tokens;
        finished = true;
      } else if (!['thread.started', 'turn.started'].includes(event.type)) throw new Error('Unknown Codex event');
    } else if (program === 'claude') {
      if (event.type === 'assistant') {
        for (const block of event.message.content) {
          if (block.type === 'tool_use') trace.push(toolName(block.name, 'mcp__vellum__'));
          else if (!['text', 'thinking', 'redacted_thinking'].includes(block.type))
            throw new Error('Unknown Claude activity');
        }
      } else if (event.type === 'result' && !event.is_error && event.subtype === 'success') {
        output = event.result;
        const u = event.usage;
        tokens = u.input_tokens + u.output_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        finished = true;
      } else if (!['system', 'user', 'rate_limit_event'].includes(event.type)) throw new Error('Unknown Claude event');
    } else {
      if (event.event === 'step_update') {
        const step = event.step_update;
        if (step.subagent_info) throw new Error('Subagent in trace');
        if (step.step_type === 'tool') {
          const name = toolName(step.tool_name, 'mcp_vellum_');
          if (step.state === 'DONE') trace.push(name);
        } else if (!['user_input', 'agent_response', 'checkpoint'].includes(step.step_type))
          throw new Error('Unknown Antigravity activity');
      } else if (event.event === 'result' && event.result.status === 'SUCCESS') {
        output = event.result.response;
        tokens = event.result.usage.total_tokens;
        finished = true;
      } else if (event.event !== 'init') throw new Error('Unknown Antigravity event');
    }
  }
  if (!finished || !output || !Number.isSafeInteger(tokens) || tokens < 0) throw new Error('Incomplete agent trace');
  return { output, tokens, trace };
}

export function cliAdapter(program: Program): HeadlessAdapter {
  return {
    async run(ctx) {
      if (process.env.VELLUM_AGENT_EVAL !== '1' || process.env.VITEST) throw new Error('Live agents disabled');
      const { command, args, env } = prepareCli(program, ctx);
      if (!env.ANTHROPIC_API_KEY && !env.CODEX_API_KEY && !env.GEMINI_API_KEY)
        throw new Error('Selected CLI requires an explicit provider API key in the environment');
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(command, args, {
          env, cwd: ctx.cwd, timeout: 120000, maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL',
        }, (err, text) => err ? reject(new Error(command + ' failed or timed out')) : resolve(text));
      });
      return parseTrace(program, stdout);
    },
  };
}
