import assert from 'node:assert/strict';
import test from 'node:test';
import { Engine } from '../src/engine.mjs';
import { TimeReference } from '../src/timebase.mjs';
import { DomainError } from '../src/errors.mjs';

function buildEngine() {
  const e = new Engine();
  e.references.set('b1', new TimeReference({ id: 'b1', interval: [0, 20], granularity: 1 }));
  e.projects.set('p', { id: 'p', name: 'p', kind: 'large', views: ['diff'], archiveRule: 'same-base', viewerRule: 'readable', status: 'running', livePlan: { screens: ['left', 'right'], base: 'b1' }, liveConfirmation: null, referenceHistory: [], createdAt: 0, endAt: null, completedAt: null, attestation: null, carriedFrom: null, nextPreparationId: null, preparationContext: null, notes: [] });
  const rows = [
    ['L1', 0, 1.1], ['L2', 2, 1.4], ['L3', 4, 1.2],
    ['R1', 0, 20.1], ['R2', 2, 20.4], ['R3', 4, 20.2],
  ];
  for (const [id, at, value] of rows) {
    e.store.ingest({ id, box: id[0], boot: 'x', seq: at + 1, source: 'archive', at, base: 'b1', metric: id[0] === 'L' ? 'wind' : 'temp', value }, { bulk: true });
  }
  e.tracks.set('left', { id: 'left', metric: 'wind', archiveFrameIds: ['L1', 'L2', 'L3'] });
  e.tracks.set('right', { id: 'right', metric: 'temp', archiveFrameIds: ['R1', 'R2', 'R3'] });
  e.views.set('diff', { id: 'diff', tracks: ['left', 'right'], combined: true });
  return e;
}

function diffClipArgs(over = {}) {
  return {
    showId: 'p', viewId: 'diff', title: '对照剪辑', mode: 'replay', base: 'b1',
    range: { from: 0, to: 4 },
    sides: [
      { trackId: 'left', baseId: 'b1', frameIds: ['L1', 'L2', 'L3'] },
      { trackId: 'right', baseId: 'b1', frameIds: ['R1', 'R2', 'R3'] },
    ],
    at: 10, ...over,
  };
}

test('缺轨/混基剪辑发布被拒并自动转为 delayed（未真正发出）', async () => {
  const e = buildEngine();
  const created = await e.command('clip.create', diffClipArgs({
    id: 'bad', range: { from: 0, to: 4 },
    sides: [
      { trackId: 'left', baseId: 'b1', frameIds: ['L1'] },
      { trackId: 'right', baseId: 'b2', frameIds: ['R1'] },
    ],
  }));
  const ev = await e.command('clip.evaluate', { clipId: 'bad', at: 10 });
  assert.equal(ev.evaluation.status, 'blocked');
  await assert.rejects(() => e.command('clip.publish', { clipId: 'bad', at: 10 }), (err) => err.code === 'CLIP_NOT_READY');
  const clip = e.clips.get('bad');
  assert.equal(clip.status, 'delayed');
  assert.equal(clip.sentAt, null);
  assert.equal(clip.versions.length, 0);
});

test('就绪剪辑发布固化 v1；观众实领后凭票打开当时范围与版本', async () => {
  const e = buildEngine();
  await e.command('clip.create', diffClipArgs({ id: 'c1' }));
  const pub = await e.command('clip.publish', { clipId: 'c1', at: 11, sentTo: ['hall'] });
  assert.equal(pub.version.version, 1);
  assert.equal(e.clips.get('c1').status, 'sent');
  const claim = await e.command('audience.claim', { clipId: 'c1', ticketId: 'tk1', audienceId: 'a1', at: 12 });
  assert.equal(claim.ticket.version, 1);
  assert.equal(e.clips.get('c1').status, 'claimed');
  const opened = await e.command('ticket.open', { ticketId: 'tk1' });
  assert.deepEqual(opened.snapshot.range, { from: 0, to: 4 });
  assert.equal(opened.snapshot.versionSnapshot.sides.length, 2);
  assert.ok(opened.snapshot.versionSnapshot.digest);
});

test('未发出剪辑不能被观众领取（CLIP_NOT_SENT）', async () => {
  const e = buildEngine();
  await e.command('clip.create', diffClipArgs({ id: 'c0' }));
  await assert.rejects(() => e.command('audience.claim', { clipId: 'c0', ticketId: 'tk0', at: 11 }),
    (err) => err.code === 'CLIP_NOT_SENT');
});

test('已发剪辑可补注；更正产生 v2 时旧领取仍打开 v1，补注随凭证可见', async () => {
  const e = buildEngine();
  await e.command('clip.create', diffClipArgs({ id: 'c2' }));
  await e.command('clip.publish', { clipId: 'c2', at: 11 });
  await e.command('audience.claim', { clipId: 'c2', ticketId: 'tk2', audienceId: 'a2', at: 12 });
  const note = await e.command('clip.annotate', { clipId: 'c2', at: 13, text: '补注：解说词以合成资料为准', kind: 'addendum' });
  assert.equal(note.note.kind, 'addendum');
  const corrected = await e.command('clip.correct', {
    clipId: 'c2', at: 14, text: 'L3 读数更正为 1.9', evidenceFrameIds: ['L3'],
    corrected: { sides: [
      { trackId: 'left', baseId: 'b1', frameIds: ['L1', 'L2', 'L3'] },
      { trackId: 'right', baseId: 'b1', frameIds: ['R1', 'R2', 'R3'] },
    ] },
  });
  assert.equal(corrected.note.kind, 'correction');
  assert.equal(corrected.newVersion.version, 2);
  assert.equal(e.clips.get('c2').currentVersion, 2);
  // 旧凭证仍指向 v1 快照
  const opened = await e.command('ticket.open', { ticketId: 'tk2' });
  assert.equal(opened.snapshot.version, 1);
  assert.equal(opened.snapshot.versionSnapshot.version, 1);
  assert.equal(opened.snapshot.allAnnotations.length, 2);
  assert.equal(opened.snapshot.allAnnotations[1].evidenceFrameIds[0], 'L3');
});

test('重复凭证号被拒绝；剪辑不能重复发布', async () => {
  const e = buildEngine();
  await e.command('clip.create', diffClipArgs({ id: 'c3' }));
  await e.command('clip.publish', { clipId: 'c3', at: 11 });
  await e.command('audience.claim', { clipId: 'c3', ticketId: 'dup', at: 12 });
  await assert.rejects(() => e.command('audience.claim', { clipId: 'c3', ticketId: 'dup', at: 13 }),
    (err) => err.code === 'MOUNT_CONFLICT');
  await assert.rejects(() => e.command('clip.publish', { clipId: 'c3', at: 13 }),
    (err) => err instanceof DomainError && err.code === 'CLIP_NOT_READY');
});
