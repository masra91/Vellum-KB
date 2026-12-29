// Build core and mcp-server, then run node packages/mcp-server/scripts/bench-http.mjs.
// Sequential loopback requests, 100 warmups per endpoint. A fixed store response
// isolates HTTP, authorization, SDK dispatch and decoding from retrieval costs.
import { createHash } from 'node:crypto';
import { createLocalDevAuthResolver, startVellumServer } from '../dist/index.js';

const store = {
  async search(_principal, spaceId, query, options) {
    return { spaceId, query, limit: options.limit, results: [] };
  },
};
const server = await startVellumServer({ store, auth: createLocalDevAuthResolver() });
const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const params = { name: 'kb_search', arguments: { spaceId: 'demo', query: 'survey', limit: 10 } };
const rpc = (method, params) => ({
  method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
});
try {
  console.log('endpoint, samples, p50/p95/p99 (ms), response SHA-256');
  for (const [label, url, init, n] of [
    ['REST search', '/api/spaces/demo/search?q=survey&limit=10', undefined, 2000],
    ['MCP kb_search', '/mcp', rpc('tools/call', params), 1000],
    ['MCP tools/list', '/mcp', rpc('tools/list', {}), 300],
  ]) {
    const samples = [];
    let data;
    for (let i = -100; i < n; i++) {
      const t = performance.now();
      const res = await fetch(server.url + url, init);
      data = await res.json();
      if (i >= 0) samples.push(performance.now() - t);
      const out = data.result?.content ? JSON.parse(data.result.content[0].text) : data;
      if (!res.ok || (label === 'MCP tools/list' ? data.result.tools.length !== 22 :
        out.query !== 'survey' || out.spaceId !== 'demo' || out.limit !== 10)) throw Error('Unexpected response');
    }
    samples.sort((a, b) => a - b);
    console.log(label, n, [0.5, 0.95, 0.99].map(p => samples[Math.ceil(p * n) - 1].toFixed(3)),
      createHash('sha256').update(JSON.stringify(data)).digest('hex'));
  }
} finally {
  await server.close();
}
