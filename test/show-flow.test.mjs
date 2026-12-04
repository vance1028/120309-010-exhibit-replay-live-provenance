import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.mjs';
import { loadMaterial } from '../src/material.mjs';
import { DomainError } from '../src/errors.mjs';
import { TimeReference } from '../src/timebase.mjs';

async function loadDynamic() {
  const data = JSON.parse(await readFile(new URL('../materials/dynamic-booth.json', import.meta.url), 'utf8'));
  const e = new Engine();
  await e.command('project.create', {
    id: 'm2', name: '动态流动展位', kind: 'mobile',
    views: ['m2-single-left', 'm2-diff'], liveScreens: ['left', 'right'], liveBase: 'd2', at: 15,
  });
  const summary = loadMaterial(e, data, { source: 'dynamic' });
  return { e, data, summary };
}

test('上一场多屏实显未到也可开启下一场准备，但不代填前一场结束/归档完成', async () => {
  const e = new Engine();
  await e.command('project.create', { id: 's', name: '大展位', kind: 'large', views: ['diff'], at: 0 });
  const prep = await e.command('show.prepareNext', {
    currentShowId: 's', at: 15,
    next: { id: 'm2', name: '流动展位', kind: 'mobile', views: ['diff'] },
  });
  assert.equal(prep.next.status, 'preparing');
  assert.ok(prep.next.preparationContext.openBlockers.length >= 1);
  const s = e.projects.get('s');
  assert.equal(s.endAt, null);
  assert.equal(s.completedAt, null);
  assert.notEqual(s.status, 'completed');
  await assert.rejects(() => e.command('show.complete', { showId: 's', at: 15 }),
    (err) => err instanceof DomainError && err.code === 'CARRYOVER_OPEN');
});

test('归档交接 + replay-final 显式收场后前一场可完成；live 路径需多屏确认', async () => {
  const e = new Engine();
  await e.command('project.create', { id: 's', name: 's', kind: 'large', views: ['diff'], liveScreens: ['left', 'right'], liveBase: 'b1', at: 0 });
  e.references.set('b1', new TimeReference({ id: 'b1', interval: [0, 20], granularity: 1 }));
  e.fleet.registerAsset({ id: 'PL', portable: false });
  e.fleet.registerAsset({ id: 'PR', portable: true });
  e.fleet.addMount({ showId: 's', screen: 'left', assetId: 'PL', rack: 'L', span: [0, 30] });
  e.fleet.addMount({ showId: 's', screen: 'right', assetId: 'PR', rack: 'R', span: [0, 30] });
  // 无归档 → 即使声明 replay-final 也不能完成
  await assert.rejects(() => e.command('show.complete', { showId: 's', at: 10, attestation: { kind: 'replay-final' } }),
    (err) => err.code === 'CARRYOVER_OPEN' && /归档端交接/.test(err.message));
  // 造一个已交接归档段
  e.archive.packages.set('a1', {
    id: 'a1', showId: 's', status: 'handed-over', disposition: 'accepted-complete-comparison',
    handover: { receiptId: 'r1', at: 10, digest: 'x' }, breakpoints: [],
  });
  const done = await e.command('show.complete', { showId: 's', at: 17, attestation: { kind: 'replay-final', note: '统一回放收场' } });
  assert.equal(done.project.status, 'completed');
  assert.equal(done.project.endAt, 17);
  // 已完成场次不能重复完成
  await assert.rejects(() => e.command('show.complete', { showId: 's', at: 18 }),
    (err) => err.code === 'SHOW_ALREADY_COMPLETED' || err.code === 'CARRYOVER_OPEN');
});

test('动态新展位资料装载后 d2 双轨 4 对带值配对可评估为 ready', async () => {
  const { e, summary } = await loadDynamic();
  assert.equal(summary.warnings.length, 0);
  assert.equal(summary.counts.frames, 18);
  await e.command('clip.create', {
    id: 'd2diff', showId: 'm2', viewId: 'm2-diff', mode: 'live', base: 'd2',
    range: { from: 10, to: 16 },
    sides: [
      { trackId: 'd-left', baseId: 'd2', frameIds: ['dl2-1', 'dl2-2', 'dl2-3', 'dl2-4'] },
      { trackId: 'd-right', baseId: 'd2', frameIds: ['dr2-1', 'dr2-2', 'dr2-3', 'dr2-4'] },
    ], at: 37,
  });
  const ev = await e.command('clip.evaluate', { clipId: 'd2diff', at: 37 });
  assert.equal(ev.evaluation.status, 'ready');
  assert.equal(ev.evaluation.pairedCount, 4);
  assert.equal(ev.evaluation.canDrawChange, true);
  assert.equal(ev.evaluation.pairs[0].left.value, 3.0);
  assert.equal(ev.evaluation.pairs[0].right.value, 19.4);
});

test('m2 多屏实况确认依赖两屏 visible：PL loaded 不够，切换后确认成功', async () => {
  const { e } = await loadDynamic();
  await e.command('show.start', { showId: 'm2', at: 30 });
  // 资料中 m2-pl-loaded@30（PL 仅 loaded），m2-pr-visible@30（PR visible d2）
  const early = await e.command('show.confirmLive', { showId: 'm2', at: 30, base: 'd2' }).catch((err) => err);
  assert.ok(early instanceof DomainError && early.code === 'LIVE_NOT_CONFIRMED');
  assert.ok(early.details.confirmation.missing.some((m) => m.screen === 'left'));
  // PL 整包实际切换
  await e.command('player.switchPackage', { assetId: 'PL', packageId: 'pack-m2-d2-whole-v1', at: 34, showId: 'm2' });
  const ok = await e.command('show.confirmLive', { showId: 'm2', at: 34, base: 'd2' });
  assert.equal(ok.confirmation.confirmed, true);
  assert.deepEqual(ok.confirmation.evidence.map((x) => x.screen).sort(), ['left', 'right']);
});
