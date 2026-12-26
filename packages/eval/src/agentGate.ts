import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { assertMcpOnlyTools, assertNoLeaks, READ_TOOLS, type Endpoint } from './mcpClient.js';

// A one-question Streamable HTTP front door. Never disclose the upstream bearer
// to a CLI. The tool trace is independently observed even if CLI output omits a call.
export async function agentGate(upstream: Endpoint, forbidden: string[]) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(upstream.url)) throw new Error('Expected local MCP');
  const token = randomBytes(32).toString('hex'), trace: string[] = [];
  let failure: unknown;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return void res.writeHead(401).end();
    if (req.url !== '/mcp' || req.method !== 'POST') return void res.writeHead(405).end();
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1_000_000) throw new Error('Oversize agent request');
      }
      const rpc = JSON.parse(body);
      if (rpc.method === 'tools/call') {
        const name = rpc.params?.name;
        assertMcpOnlyTools([name], READ_TOOLS);
        trace.push(name);
      } else if (!['initialize', 'notifications/initialized', 'ping', 'tools/list'].includes(rpc.method)) {
        throw new Error('Unsupported MCP method in trace');
      }
      const reply = await fetch(upstream.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: {
          Authorization: 'Bearer ' + upstream.token, Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          ...(req.headers['mcp-protocol-version'] ? { 'mcp-protocol-version': String(req.headers['mcp-protocol-version']) } : {}),
        }, body,
      });
      let text = await reply.text();
      assertNoLeaks(text, forbidden);
      if (rpc.method === 'tools/list') {
        const payload = JSON.parse(text);
        payload.result.tools = payload.result.tools.filter((tool: { name: typeof READ_TOOLS[number] }) =>
          READ_TOOLS.includes(tool.name));
        text = JSON.stringify(payload);
      }
      res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(text);
    } catch (err) {
      failure = err;
      res.writeHead(403).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected local listener');
  return {
    endpoint: { url: `http://127.0.0.1:${address.port}/mcp`, token },
    verify(captured: string[]) {
      if (failure) throw failure;
      if (!trace.length || trace.slice().sort().join(',') !== captured.slice().sort().join(','))
        throw new Error('Missing or inconsistent MCP trace');
    },
    async close() {
      server.close();
      server.closeAllConnections();
      await once(server, 'close');
    },
  };
}
