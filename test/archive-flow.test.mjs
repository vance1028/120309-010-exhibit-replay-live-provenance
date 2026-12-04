import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.mjs';
import { TimeReference } from '../src/timebase.mjs';

function setup() {
  const e = new Engine();
  e.references.set('b1', new TimeReference({ id: 'b1', interval: [3, 10], granularity: 1 }));
  e.references.set('b2', new TimeReference({ id: 'b2', interval: [10, 20], granularity: 2 }));
  e.projects.set('s', {
    id: 's', name: 's', kind: 'large', views: ['diff', 'single'], archiveRule: 'same-base', viewerRule: 'readable',
    status: 'running', livePlan: { screens: ['left', 'right'], base: null }, liveConfirmation: null,
    referenceHistory: [], createdAt: 0, startedAt: 0, endAt: null, completedAt: null, attestation: null,
    carriedFrom: null, nextPreparationId: null, preparationContext: null, notes: [],
  });
  e.views.set('diff', { id: 'diff', tracks: ['left', 'right'], combined: true });
  e.views.set('single', { id: 'single', tracks: ['left'], combined: false });
  e.tracks.set('left', { id: 'left', archiveFrameIds: ['m4'] });
  e.tracks.set('right', { id: 'right', archiveFrameIds: ['m5'] });
  e.store.ingest({ id: 'm4', box: 'H', boot: 'x', seq: 9, source: 'archive', at: 9, base: 'b1', value: 1 }, { bulk: true });
  e.store.ingest({ id: 'm5', box: 'H2', boot: 'y', seq: 4, source: 'archive', at: 9, base: 'b1', value: 2 }, { bulk: true });
  e.fleet.registerAsset({ id: 'PL', portable: false });
  e.fleet.registerAsset({ id: 'PR', portable: true });
  e.fleet.addMount({ showId: 's', screen: 'left', assetId: 'PL', rack: 'RACK-L', span: [4, 17], source: 'rp' });
  e.fleet.addMount({ showId: 's', screen: 'right', assetId: 'PR', rack: 'RACK-R', span: [4, 14], source: 'rp' });
  e.fleet.recordReport({ id: 'p4', screen: 'left', assetId: 'PL', kind: 'visible', source: 'archive', base: 'b1', at: 12 });
  e.fleet.recordReport({ id: 'p5', screen: 'right', assetId: 'PR', kind: 'visible', source: 'archive', base: 'b1', at: 13 });
  return e;
}

test('完整同基准对照段：构建→接受→交接，回执含 digest 与覆盖对账', async () => {
  const e = setup();
  await e.command('clip.create', {
    id: 'c-ok', showId: 's', viewId: 'diff', mode: 'replay', base: 'b1',
    range: { from: 8, to: 9 },
    sides: [{ trackId: 'left', baseId: 'b1', frameIds: ['m4'] }, { trackId: 'right', baseId: 'b1', frameIds: ['m5'] }],
    at: 13,
  });
  await e.command('clip.publish', { clipId: 'c-ok', at: 13 });
  await e.command('audience.claim', { clipId: 'c-ok', ticketId: 'tk-ok', audienceId: 'a', at: 13 });
  const built = await e.command('archive.build', {
    id: 'arch-ok', showId: 's', at: 14,
    promise: { content: { base: 'b1', from: 8, to: 9 }, airWindow: [12, 13], views: ['diff'] },
    clipIds: ['c-ok'],
  });
  assert.equal(built.package.readyComparison, true);
  assert.equal(built.package.coverage.contentCovered[0].clipId, 'c-ok');
  assert.ok(built.package.coverage.explanation.includes('c-ok@v1'));
  const accepted = await e.command('archive.accept', { packageId: 'arch-ok', at: 14 });
  assert.equal(accepted.package.status, 'accepted');
  const receipt = await e.command('archive.handover', { packageId: 'arch-ok', at: 14 });
  assert.equal(receipt.receipt.disposition, 'accepted-complete-comparison');
  assert.ok(receipt.receipt.digest);
});

test('混基冲突段不能被接受，可延后并保留断点，延后段仍可交接', async () => {
  const e = setup();
  await e.command('clip.create', {
    id: 'c-bad', showId: 's', viewId: 'diff', mode: 'live', base: null,
    range: { from: 9, to: 11 },
    sides: [
      { trackId: 'left', baseId: 'b1', frameIds: ['m4'] },
      { trackId: 'right', baseId: 'b2', frameIds: ['m5'] },
    ], at: 12,
  });
  await e.command('clip.evaluate', { clipId: 'c-bad', at: 12 });
  const built = await e.command('archive.build', {
    id: 'arch-bad', showId: 's', at: 15,
    promise: { content: { base: 'b2', from: 9, to: 11 }, views: ['diff'] },
    clipIds: ['c-bad'],
    breakpoints: [{ at: 10, type: 'reference-boundary', detail: '原点切换' }],
  });
  assert.equal(built.package.readyComparison, false);
  await assert.rejects(() => e.command('archive.accept', { packageId: 'arch-bad', at: 15 }),
    (err) => err.code === 'CLIP_NOT_READY');
  const deferred = await e.command('archive.defer', {
    packageId: 'arch-bad', at: 15, reason: '混基且右屏设备被拿走',
    extraBreakpoints: [{ at: 14, type: 'device-takeover', detail: 'PR 被 z 拿走' }],
  });
  assert.equal(deferred.package.status, 'deferred');
  assert.ok(deferred.package.breakpoints.length >= 2);
  const receipt = await e.command('archive.handover', { packageId: 'arch-bad', at: 15 });
  assert.equal(receipt.receipt.disposition, 'deferred-with-breakpoints');
});

test('设备接管后 PR 回显在对账中标记失效，晚到实显增量可挂到归档段与补注剪辑', async () => {
  const e = setup();
  e.fleet.takeOver({ assetId: 'PR', at: 14, byShowId: 'z', fromShowId: 's', rack: 'RACK-Z', source: 'z' });
  await e.command('clip.create', {
    id: 'c-ok', showId: 's', viewId: 'diff', mode: 'replay', base: 'b1',
    range: { from: 8, to: 9 },
    sides: [{ trackId: 'left', baseId: 'b1', frameIds: ['m4'] }, { trackId: 'right', baseId: 'b1', frameIds: ['m5'] }],
    at: 13,
  });
  await e.command('clip.publish', { clipId: 'c-ok', at: 13 });
  await e.command('archive.build', {
    id: 'arch-1', showId: 's', at: 16,
    promise: { content: { base: 'b1', from: 8, to: 9 }, views: ['diff'] }, clipIds: ['c-ok'],
  });
  const pkg = e.archive.get('arch-1');
  const stale = pkg.displayedIntervals.filter((i) => i.assetId === 'PR');
  assert.ok(stale.length >= 1 && stale.every((i) => !i.archiveUsable));
  assert.ok(pkg.coverage.staleEchoCount >= 1);
  // 晚到校对 + 补注 + 归档增量
  e.store.sealRange({ base: 'b1', from: 8, to: 9, refType: 'clip', refId: 'c-ok' });
  const late = await e.command('frame.ingest', { at: 16, record: { id: 'late-1', box: 'H', boot: 'x', seq: 100, source: 'live', at: 9, base: 'b1', value: 7 } });
  assert.equal(late.late, true);
  const corr = await e.command('clip.correct', { clipId: 'c-ok', at: 16, text: '校对补注', evidenceFrameIds: ['late-1'] });
  const add = await e.command('archive.lateAddition', { packageId: 'arch-1', frameId: 'late-1', clipId: 'c-ok', annotationId: corr.note.id, at: 16 });
  assert.equal(add.addition.clipId, 'c-ok');
  assert.equal(e.archive.get('arch-1').lateAdditions.length, 1);
});
