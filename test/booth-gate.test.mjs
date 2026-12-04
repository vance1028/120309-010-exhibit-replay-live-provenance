import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.mjs';
import { loadMaterial } from '../src/material.mjs';
import { DomainError } from '../src/errors.mjs';

const inputsUrl = new URL('../inputs.json', import.meta.url);
async function seedEngine() {
  const data = JSON.parse(await readFile(inputsUrl, 'utf8'));
  const engine = new Engine();
  loadMaterial(engine, data, { source: 'inputs.json' });
  return { engine, data };
}

test('种子资料 t=12：左 p4 回放 b1 / 右 p3 实况 b2 → 中屏混基阻断', async () => {
  const { engine } = await seedEngine();
  await engine.command('screen.adoptReports', { showId: 's', at: 12 });
  const sit = engine.situation('s', 12);
  assert.equal(sit.screens.left.report.id, 'p4');
  assert.equal(sit.screens.left.assignment.mode, 'replay');
  assert.equal(sit.screens.left.assignment.base, 'b1');
  assert.equal(sit.screens.right.report.id, 'p3');
  assert.equal(sit.screens.right.assignment.mode, 'live');
  assert.equal(sit.screens.right.assignment.base, 'b2');
  assert.equal(sit.center.status, 'blocked');
  assert.equal(sit.center.mayDraw, false);
  assert.match(sit.center.deniedReason, /基准不一致（b1、b2）/);
  assert.deepEqual(sit.center.renderPairs, []);
  assert.ok(sit.awaitingGroups.some((g) => g.group === 'combined:diff'));
});

test('混基时 single 独立读数与已领凭证 t 仍可继续/打开', async () => {
  const { engine } = await seedEngine();
  await engine.command('screen.adoptReports', { showId: 's', at: 12 });
  const sit = engine.situation('s', 12);
  const single = sit.independent.find((i) => i.viewId === 'single');
  assert.equal(single.status, 'ready');
  assert.equal(single.pairedCount, 1);
  const opened = await engine.command('ticket.open', { ticketId: 't' });
  assert.equal(opened.snapshot.version, 1);
  assert.deepEqual(opened.snapshot.range, { from: 9, to: 9 });
  assert.ok(opened.snapshot.versionSnapshot.digest);
});

test('两屏统一到 b1 回放（PL 整包切换 + PR 整包切换）后中屏 ready', async () => {
  const { engine } = await seedEngine();
  await engine.command('player.loadPackage', { assetId: 'PL', at: 12, package: { id: 'rp', source: 'archive', base: 'b1' } });
  await engine.command('player.switchPackage', { assetId: 'PL', packageId: 'rp', at: 12, showId: 's' });
  await engine.command('player.loadPackage', { assetId: 'PR', at: 13, package: { id: 'rp', source: 'archive', base: 'b1' } });
  await engine.command('player.switchPackage', { assetId: 'PR', packageId: 'rp', at: 13, showId: 's' });
  await engine.command('screen.adoptReports', { showId: 's', at: 13 });
  const sit = engine.situation('s', 13);
  assert.equal(sit.center.status, 'ready');
  assert.equal(sit.center.mayDraw, true);
  assert.equal(sit.center.renderPairs[0].left.frameId, 'm4');
  assert.equal(sit.center.renderPairs[0].right.frameId, 'm5');
  assert.equal(sit.center.renderPairs[0].t, 9);
});

test('保存历史视图跨历史原点（m4@b1 与 m3@b2）被 ORIGIN_MISMATCH 拒绝', async () => {
  const { engine } = await seedEngine();
  await assert.rejects(
    () => engine.command('view.saveHistory', {
      showId: 's', at: 12, name: '非法拼接', viewId: 'single',
      trackIds: ['left'], frameIds: ['m4', 'm3'],
    }),
    (e) => e instanceof DomainError && e.code === 'ORIGIN_MISMATCH',
  );
});

test('屏模式标注强制带来源口径：回放必须标注演示回放，实况标注实况', async () => {
  const { engine } = await seedEngine();
  const r1 = await engine.command('screen.set', { showId: 's', screen: 'left', mode: 'replay', base: 'b1', at: 12 });
  assert.match(r1.assignment.label, /演示回放/);
  assert.match(r1.assignment.label, /非现场实时证据/);
  const r2 = await engine.command('screen.set', { showId: 's', screen: 'right', mode: 'live', base: 'b2', at: 11 });
  assert.match(r2.assignment.label, /实况/);
  assert.doesNotMatch(r2.assignment.label, /回放/);
});

test('旧盒只给 seq/时刻时 m1 的 base 由 points 配置补出，H 盒无配置不臆造', async () => {
  const { engine } = await seedEngine();
  assert.equal(engine.resolveBaseForFrame(engine.store.get('m1')), 'b1');
  assert.equal(engine.resolveBaseForFrame(engine.store.get('m2')), null);
  assert.equal(engine.store.get('m3').protocol, 'modern');
});

test('引擎快照可序列化并从 JSON 恢复（场次/剪辑/凭证/舰队不丢）', async () => {
  const { engine } = await seedEngine();
  await engine.command('audience.claim', { clipId: 'clip-from-ticket-t', ticketId: 'x2', audienceId: 'u2', at: 11 });
  const json = JSON.stringify(engine.snapshot());
  const restored = Engine.fromJSON(JSON.parse(json));
  assert.equal(restored.projects.size, engine.projects.size);
  assert.equal(restored.clips.size, engine.clips.size);
  assert.equal(restored.tickets.has('t'), true);
  assert.equal(restored.tickets.has('x2'), true);
  assert.equal(restored.fleet.mounts.length, 3);
  assert.equal(restored.store.get('m4').base, 'b1');
});
