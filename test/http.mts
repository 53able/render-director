// Tests of src/http.mts that need no vork: the route http.request logs, unparsable request targets, the level and
// fields of http.request, and version ids from v1000 on over /runs/ and mcp.mts. The servers run in this process with
// a Director whose Renderer never starts vork.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createDirector } from '../src/director.mts';
import { createHttp, parseTarget, routeOf } from '../src/http.mts';
import { setupLogging, shutdownLogging } from '../src/log.mts';
import type { Scene } from '../src/policy.mts';
import type { Renderer } from '../src/vork.mts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vd-http-')));
let pass = 0, failures = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`); }
  catch (e: any) { failures++; console.log(`FAIL ${name}\n     ${e.stack?.split('\n').slice(0, 3).join('\n     ')}`); }
}

const logged: Record<string, unknown>[] = [];
setupLogging({ dir: path.join(tmp, 'log'), level: 'debug', stderrLevel: 'fatal', testSink: (e) => logged.push(e) });
const starter = JSON.parse(fs.readFileSync(path.join(ROOT, 'scenes', 'starter.json'), 'utf8')) as Scene;
const renderer: Renderer = { version: 'fake 1.0', render: async () => ({ ok: false, code: 1, timedOut: false, log: 'not used', seconds: 0 }) };
const runs = path.join(tmp, 'runs'); fs.mkdirSync(runs);
const director = createDirector({ runs, project: null, renderer, starter });
const web = createHttp({ director, root: ROOT, publicDir: path.join(ROOT, 'dist'), vorkVersion: 'fake 1.0', model: 'none', port: 0 });
await new Promise<void>((ok) => web.server.listen(0, '127.0.0.1', ok));
web.port = (web.server.address() as AddressInfo).port;
const BASE = `http://127.0.0.1:${web.port}`;
const seen = new Set<unknown>();
/** The http.request event of the request answered last; it is written on finish, which can come after the response. */
const lastRequest = async (): Promise<Record<string, any>> => {
  for (let i = 0; i < 100; i++) {
    const e = logged.findLast((x) => x.event === 'http.request');
    if (e && !seen.has(e)) { seen.add(e); return e; }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('no new http.request');
};

await check('routeOf logs a normalized route, never the raw path', async () => {
  const cases: [string, string][] = [
    ['/', '/static'], ['/app.js', '/static'], ['/whatever/v001/x', '/static'],
    ['/runs/v001/draft.png', '/runs/*'], ['/runs/anything', '/runs/*'],
    ['/api/jobs/abc', '/api/jobs/:id'], ['/api/jobs/abc/cancel', '/api/jobs/:id/cancel'], ['/api/jobs/a/b', '/api/other'],
    ['/api/state', '/api/state'], ['/api/agent/propose', '/api/agent/propose'], ['/api/secret-v001', '/api/other'],
  ];
  for (const [p, want] of cases) assert.equal(routeOf(p), want, p);
  assert.equal(routeOf(parseTarget('/api/state?token=SECRET')!.pathname), '/api/state');
  assert.equal(routeOf(parseTarget('/runs/v001/draft.png?0123456789abcdef')!.pathname), '/runs/*');
});

await check('parseTarget returns null for a target new URL rejects', async () => {
  assert.equal(parseTarget('//x:99999'), null);
  assert.equal(parseTarget('/api/state')!.pathname, '/api/state');
  assert.equal(parseTarget(undefined)!.pathname, '/');
});

await check('an unparsable request target is answered 400 with route /invalid, and the server keeps running', async () => {
  const reply = await new Promise<string>((ok, bad) => {
    const s = net.connect(web.port, '127.0.0.1', () => s.write(`GET //x:99999 HTTP/1.1\r\nHost: 127.0.0.1:${web.port}\r\nConnection: close\r\n\r\n`));
    let text = ''; s.on('data', (d) => { text += d; }); s.on('end', () => ok(text)); s.on('error', bad);
  });
  assert.match(reply, /^HTTP\/1\.1 400 /);
  const e = await lastRequest();
  assert.deepEqual([e.route, e.status, e.level], ['/invalid', 400, 'INFO']);
  assert.equal((await fetch(`${BASE}/`)).status, 200);
  await lastRequest();
});

await check('a GET refused with 403 (a tab with a stale session polling) is logged at debug', async () => {
  for (const p of ['/api/state', '/api/jobs/abc']) {
    assert.equal((await fetch(`${BASE}${p}`)).status, 403);
    const e = await lastRequest();
    assert.deepEqual([e.route, e.status, e.level], [routeOf(p), 403, 'DEBUG']);
  }
  const post = await fetch(`${BASE}/api/decide`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(post.status, 403);
  assert.equal((await lastRequest()).level, 'INFO');
  // A GET 404 is debug too; a GET with a wrong agent token (401) stays at info.
  assert.equal((await fetch(`${BASE}/no-such-file.txt`)).status, 404);
  const missing = await lastRequest();
  assert.deepEqual([missing.route, missing.status, missing.level], ['/static', 404, 'DEBUG']);
  assert.equal((await fetch(`${BASE}/api/agent/status`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const unauth = await lastRequest();
  assert.deepEqual([unauth.route, unauth.status, unauth.level], ['/api/agent/status', 401, 'INFO']);
});

await check('a 500 from an unexpected exception logs http.request at error with errorType and no token', async () => {
  director.agentRender = async () => { throw new RangeError('unexpected'); };
  const r = await fetch(`${BASE}/api/agent/render?version=v001`, { headers: { authorization: `Bearer ${web.agentToken}` } });
  assert.equal(r.status, 500); assert.deepEqual(await r.json(), { error: 'internal error' });
  const e = await lastRequest();
  assert.deepEqual([e.route, e.status, e.level, e.errorType, e.error], ['/api/agent/render', 500, 'ERROR', 'RangeError', 'unexpected']);
  assert.match(e.reqId, /^[0-9a-f]{8}$/);
  const all = JSON.stringify(logged);
  assert.ok(!all.includes(web.agentToken), 'agentToken in the log'); assert.ok(!all.includes('version=v001'), 'raw query in the log');
});

await check('#66 elapsed of a job is measured on the clock of the Director', async () => {
  let now = 1_000_000; const dir = path.join(tmp, 'clock'); fs.mkdirSync(dir);
  const pair = 'pair-token-of-the-clock-test'; const before = process.env.RENDER_DIRECTOR_PAIR_TOKEN;
  process.env.RENDER_DIRECTOR_PAIR_TOKEN = pair;
  const d = createDirector({ runs: dir, project: null, renderer, starter, clock: () => now });
  const app = createHttp({ director: d, root: ROOT, publicDir: path.join(ROOT, 'dist'), vorkVersion: 'fake 1.0', model: 'none', port: 0 });
  if (before === undefined) delete process.env.RENDER_DIRECTOR_PAIR_TOKEN; else process.env.RENDER_DIRECTOR_PAIR_TOKEN = before;
  try {
    await new Promise<void>((ok) => app.server.listen(0, '127.0.0.1', ok));
    app.port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${app.port}`;
    const paired = await fetch(`${base}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: pair }) });
    const cookie = paired.headers.get('set-cookie')!.split(';')[0];
    const job = d.newJob('render', 'v001'); now += 1234;
    const r = await fetch(`${base}/api/jobs/${job.id}`, { headers: { cookie } });
    assert.equal(r.status, 200); assert.equal((await r.json() as { elapsed: number }).elapsed, 1234);
  } finally {
    app.server.closeAllConnections();
    await new Promise((r) => app.server.close(r));
  }
});

await check('#62 the version after v999 is served by /runs/ and accepted by every MCP tool that takes a version', async () => {
  // A project whose history already holds v001..v999, so the next proposal is numbered v1000.
  const project = path.join(tmp, 'project'); const vork = path.join(project, '.vork');
  fs.mkdirSync(path.join(vork, 'v999'), { recursive: true });
  const versions = Array.from({ length: 999 }, (_, i) => ({ id: `v${String(i + 1).padStart(3, '0')}`, parent: null, origin: 'starter', instruction: null, proposal: null, status: 'accepted', created: new Date(0).toISOString(), renders: {} }));
  fs.writeFileSync(path.join(vork, 'state.json'), JSON.stringify({ versions, head: 'v999' }));
  fs.writeFileSync(path.join(vork, 'v999', 'scene.json'), JSON.stringify(starter));
  const drawing: Renderer = {
    version: 'fake 1.0',
    render: async ({ dir, profile }) => {
      const file = path.join(dir, `${profile}.png`); fs.writeFileSync(file, `png of ${profile}`);
      return { ok: true, file, seconds: 0, width: 1, height: 1, ids: Buffer.alloc(2), objects: [], exposure: { mean: 0, clipped: 0, near_black: 0 }, settings: { integrator: null, samples: 1, denoiser: null }, warnings: [] };
    },
  };
  const pair = 'pair-token-of-the-v1000-test'; const before = process.env.RENDER_DIRECTOR_PAIR_TOKEN;
  process.env.RENDER_DIRECTOR_PAIR_TOKEN = pair;
  const app = createHttp({ director: createDirector({ runs: vork, project, renderer: drawing, starter }), root: ROOT, publicDir: path.join(ROOT, 'dist'), vorkVersion: 'fake 1.0', model: 'none', port: 0 });
  if (before === undefined) delete process.env.RENDER_DIRECTOR_PAIR_TOKEN; else process.env.RENDER_DIRECTOR_PAIR_TOKEN = before;
  const client = new Client({ name: 'test', version: '0' });
  try {
    await new Promise<void>((ok) => app.server.listen(0, '127.0.0.1', ok));
    app.port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${app.port}`;
    // mcp.mts uses the Director named in server.json instead of starting one.
    fs.writeFileSync(path.join(vork, 'server.json'), JSON.stringify({ url: base, agentToken: app.agentToken, project }));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'mcp.mts'), '--project', project], stderr: 'pipe' }));
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args }) as unknown as { isError?: boolean; content: { type: string; text?: string }[] };
      assert.ok(!r.isError, `${name}: ${r.content[0]?.text}`);
      return JSON.parse(r.content[0].text!) as Record<string, any>;
    };
    const proposal = { scene: starter, interpretation: 'same scene', claimed_changes: [] };
    assert.equal((await tool('propose_scene', proposal)).version, 'v1000');
    assert.equal((await tool('get_scene', { version: 'v1000' })).version, 'v1000');
    assert.equal((await tool('get_render', { version: 'v1000', profile: 'draft' })).version, 'v1000');
    assert.equal((await tool('propose_scene', { ...proposal, base: 'v1000' })).version, 'v1001');
    assert.equal((await tool('request_adoption', { version: 'v1000', slug: 'hero', reason: 'fits' })).status, 'pending_human_approval');

    const paired = await fetch(`${base}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: pair }) });
    const cookie = paired.headers.get('set-cookie')!.split(';')[0];
    for (const name of ['v1000/draft.png', 'v1000/draft.ids.bin', 'v1000/previs.png'])
      assert.equal((await fetch(`${base}/runs/${name}`, { headers: { cookie } })).status, 200, name);
    fs.writeFileSync(path.join(vork, 'v1000', 'draft.png'), 'not what Director recorded');
    assert.equal((await fetch(`${base}/runs/v1000/draft.png`, { headers: { cookie } })).status, 404);

    // An id shorter than three digits is still not a version id.
    const short = await client.callTool({ name: 'get_scene', arguments: { version: 'v99' } }) as unknown as { isError?: boolean };
    assert.ok(short.isError, 'v99 accepted');
  } finally {
    await client.close();
    app.server.closeAllConnections();
    await new Promise((r) => app.server.close(r));
  }
});

await new Promise((r) => web.server.close(r));
shutdownLogging();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
