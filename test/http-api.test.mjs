import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BOOTH = join(ROOT, 'tools', 'booth-server.mjs');
const SITE = join(ROOT, 'tools', 'local-site.mjs');

async function spawnJsonServer(program, args) {
  const child = spawn(process.execPath, [program, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
  const rl = createInterface({ input: child.stdout });
  const first = await Promise.race([
    once(rl, 'line'),
    once(child, 'exit').then(([code]) => { throw new Error(`server exited early code=${code}`); }),
  ]);
  const banner = JSON.parse(first[0]);
  const base = `http://127.0.0.1:${banner.port}`;
  let closed = false;
  return {
    child, rl, base, banner,
    async close() {
      if (closed) return;
      closed = true;
      rl.close();
      if (!child.killed) child.kill('SIGTERM');
      await once(child, 'exit').catch(() => {});
    },
  };
}

const miniMaterial = {
  references: [{ id: 'b1', interval: [0, 10], granularity: 1 }],
  views: [
    { id: 'diff', tracks: ['left', 'right'], combined: true },
    { id: 'single', tracks: ['left'], combined: false },
  ],
  tracks: [
    { id: 'left', archives: ['f1'] },
    { id: 'right', archives: ['f2'] },
  ],
  shows: [{ id: 'h', name: 'HTTP 验证场', views: ['single', 'diff'], archiveRule: 'same-base', viewerRule: 'readable' }],
  frames: [
    { id: 'f1', box: 'B1', boot: 'x', seq: 1, source: 'archive', at: 4, base: 'b1', metric: 'wind', value: 1.1 },
    { id: 'f2', box: 'B2', boot: 'y', seq: 1, source: 'archive', at: 4, base: 'b1', metric: 'temp', value: 20.2 },
  ],
};

test('booth-server HTTP 全流程：命令总线/观众实领/归档交接/409 规则/静态控制台/持久化重启/本地拉取', { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'booth-http-'));
  const material = join(dir, 'material.json');
  const state = join(dir, 'state.json');
  await writeFile(material, JSON.stringify(miniMaterial));

  const server = await spawnJsonServer(BOOTH, [material, '0', '--state', state]);
  t.after(() => server.close());
  const api = async (path, options) => {
    const res = await fetch(server.base + path, { signal: AbortSignal.timeout(5000), ...options });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  };
  const cmd = (command, args) => api('/api/commands', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command, args }),
  });

  const health = await api('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);

  const index = await fetch(server.base + '/', { signal: AbortSignal.timeout(5000) });
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  const html = await index.text();
  assert.match(html, /低空|展台/);

  // 404 / 400
  const unknown = await cmd('nope.command', {});
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'COMMAND_UNKNOWN');
  const badBody = await fetch(server.base + '/api/commands', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not-json' });
  assert.equal(badBody.status, 400);

  // 建剪辑 → 发布 → 观众实领 → 凭票打开
  let r = await cmd('clip.create', {
    id: 'http-c1', showId: 'h', viewId: 'diff', title: 'HTTP 对照', mode: 'replay', base: 'b1',
    range: { from: 4, to: 4 },
    sides: [{ trackId: 'left', baseId: 'b1' }, { trackId: 'right', baseId: 'b1' }], at: 5,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await cmd('clip.publish', { clipId: 'http-c1', at: 5 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.version.version, 1);
  r = await cmd('audience.claim', { clipId: 'http-c1', ticketId: 'http-t1', audienceId: 'web-aud', at: 6 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ticket = await api('/api/tickets/http-t1');
  assert.equal(ticket.status, 200);
  assert.equal(ticket.body.snapshot.version, 1);
  assert.deepEqual(ticket.body.snapshot.range, { from: 4, to: 4 });

  r = await cmd('clip.annotate', { clipId: 'http-c1', at: 6, text: 'HTTP 补注' });
  assert.equal(r.status, 200);

  // 归档构建/接受/交接 → 场次完成
  r = await cmd('archive.build', { id: 'arch-h', showId: 'h', at: 7, promise: { content: { base: 'b1', from: 4, to: 4 }, views: ['diff'] }, clipIds: ['http-c1'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.package.readyComparison, true);
  r = await cmd('archive.accept', { packageId: 'arch-h', at: 7 });
  assert.equal(r.status, 200);
  r = await cmd('archive.handover', { packageId: 'arch-h', at: 7 });
  assert.equal(r.status, 200);
  assert.ok(r.body.result.receipt.receiptId);
  r = await cmd('show.complete', { showId: 'h', at: 8, attestation: { kind: 'replay-final', note: 'HTTP 验证回放收场' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.project.status, 'completed');

  // 混基剪辑发布 → 409 领域规则
  await cmd('clip.create', {
    id: 'http-bad', showId: 'h', viewId: 'diff', mode: 'live', base: null,
    range: { from: 4, to: 5 },
    sides: [
      { trackId: 'left', baseId: 'b1', frameIds: ['f1'] },
      { trackId: 'right', baseId: 'b2', frameIds: ['f2'] },
    ], at: 8,
  });
  const blocked = await cmd('clip.publish', { clipId: 'http-bad', at: 8 });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error.code, 'CLIP_NOT_READY');

  // 从本地数据终端拉取新流（独立 feed 文件）
  const feedFile = join(dir, 'feed.json');
  await writeFile(feedFile, JSON.stringify({
    frames: [
      { id: 'pf1', box: 'PB', boot: '0', seq: 1, source: 'live', at: 1, base: 'b1' },
      { id: 'pf2', box: 'PB', boot: '0', seq: 2, source: 'live', at: 2, base: 'b1' },
    ],
  }));
  const site = await spawnJsonServer(SITE, [feedFile, '0']);
  t.after(() => site.close());
  const pulled = await api('/api/ingest/local-site', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseUrl: site.base, stream: 'frames', size: 10 }),
  });
  assert.equal(pulled.status, 200, JSON.stringify(pulled.body));
  assert.equal(pulled.body.result.ingested, 2);

  // 持久化重启：状态恢复，不再重复装载资料
  await server.close();
  const server2 = await spawnJsonServer(BOOTH, [material, '0', '--state', state]);
  t.after(() => server2.close());
  const restored = await (await fetch(server2.base + '/api/state', { signal: AbortSignal.timeout(5000) })).json();
  assert.equal(restored.projects.find((p) => p.id === 'h').status, 'completed');
  assert.ok(restored.tickets.some((t) => t.id === 'http-t1'));
  assert.ok(restored.clips.some((c) => c.id === 'http-c1' && c.status === 'claimed'));
  assert.ok(restored.archive.packages.some((p) => p.id === 'arch-h' && p.handover));
  assert.ok(restored.store.frames.some((f) => f.id === 'pf1'));
});
