import assert from 'node:assert/strict';
import test from 'node:test';
import { TimeReference, compareTracks, concatSameBase, evaluateSingleTrack } from '../src/timebase.mjs';
import { DomainError } from '../src/errors.mjs';

const refs = new Map([
  ['b1', new TimeReference({ id: 'b1', interval: [3, 10], granularity: 1 })],
  ['b2', new TimeReference({ id: 'b2', interval: [10, 20], granularity: 2 })],
]);

const frame = (id, at, base, extra = {}) => ({ id, at, base, source: 'archive', value: at, ...extra });

test('同基准同刻两轨 → ready 且可画变化（≥2 对）', () => {
  const plan = compareTracks({
    references: refs,
    window: [8, 9],
    sides: [
      { trackId: 'left', baseId: 'b1', frames: [frame('l1', 8, 'b1', { value: 1 }), frame('l2', 9, 'b1', { value: 2 })] },
      { trackId: 'right', baseId: 'b1', frames: [frame('r1', 8, 'b1', { value: 9 }), frame('r2', 9, 'b1', { value: 8 })] },
    ],
  });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.mayDraw, true);
  assert.equal(plan.canDrawChange, true);
  assert.equal(plan.pairedCount, 2);
  assert.deepEqual(plan.pairs[0].t, 8);
});

test('b1 旧基准 vs b2 新基准 → blocked BASE_MISMATCH，禁止绘制', () => {
  const plan = compareTracks({
    references: refs,
    window: [9, 11],
    sides: [
      { trackId: 'left', baseId: 'b1', frames: [frame('m4', 9, 'b1')] },
      { trackId: 'right', baseId: 'b2', frames: [frame('m3', 10, 'b2')] },
    ],
  });
  assert.equal(plan.status, 'blocked');
  assert.equal(plan.mayDraw, false);
  assert.equal(plan.reasons[0].code, 'BASE_MISMATCH');
  assert.deepEqual(plan.base.split('|').sort(), ['b1', 'b2']);
});

test('内容窗口超出参考仪器有效期 → blocked OUTSIDE_VALIDITY（校验内容时间而非播放时刻）', () => {
  const plan = compareTracks({
    references: refs,
    window: [11, 12], // b1 有效期止于 10；即使回放播报发生在 t=12 也不能用 b1 认证
    sides: [
      { trackId: 'left', baseId: 'b1', frames: [frame('x', 11, 'b1')] },
      { trackId: 'right', baseId: 'b1', frames: [frame('y', 11, 'b1')] },
    ],
  });
  assert.equal(plan.status, 'blocked');
  assert.equal(plan.reasons[0].code, 'OUTSIDE_VALIDITY');
});

test('交叠采样不足 / 缺轨 → waiting INSUFFICIENT_OVERLAP', () => {
  const plan = compareTracks({
    references: refs,
    window: [10, 16],
    minPairs: 2,
    sides: [
      { trackId: 'left', baseId: 'b2', frames: [frame('l', 10, 'b2')] },
      { trackId: 'right', baseId: 'b2', frames: [frame('r', 10, 'b2')] },
    ],
  });
  assert.equal(plan.status, 'waiting');
  assert.equal(plan.reasons[0].code, 'INSUFFICIENT_OVERLAP');
});

test('基准未登记有效期 → waiting REFERENCE_UNKNOWN（可由交换参考补齐）', () => {
  const plan = compareTracks({
    references: new Map(),
    window: [0, 4],
    sides: [
      { trackId: 'left', baseId: 'bx', frames: [frame('l', 1, 'bx'), frame('l2', 3, 'bx')] },
      { trackId: 'right', baseId: 'bx', frames: [frame('r', 1, 'bx'), frame('r2', 3, 'bx')] },
    ],
  });
  assert.equal(plan.status, 'waiting');
  assert.equal(plan.reasons[0].code, 'REFERENCE_UNKNOWN');
});

test('不同历史原点即使 at/数值完全相同也禁止拼接（ORIGIN_MISMATCH）', () => {
  const sameNumbers = [frame('old', 5, 'b1', { value: 42 }), frame('new', 5, 'b2', { value: 42 })];
  assert.throws(() => concatSameBase(sameNumbers), (e) => e instanceof DomainError && e.code === 'ORIGIN_MISMATCH');
  const merged = concatSameBase([frame('a', 1, 'b1'), frame('b', 2, 'b1')]);
  assert.equal(merged.base, 'b1');
  assert.equal(merged.points.length, 2);
});

test('不同采样粒度按最大粒度容差配对', () => {
  const plan = compareTracks({
    references: refs,
    window: [10, 12],
    sides: [
      { trackId: 'left', baseId: 'b2', granularity: 2, frames: [frame('l0', 10, 'b2'), frame('l1', 12, 'b2')] },
      { trackId: 'right', baseId: 'b2', granularity: 2, frames: [frame('r0', 10, 'b2'), frame('r1', 12, 'b2')] },
    ],
  });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.pairedCount, 2);
});

test('单轨独立视图：自身基准/有效期/采样齐备即 ready，混基冲突时可继续', () => {
  const ev = evaluateSingleTrack({
    side: { trackId: 'left', baseId: 'b1', frames: [frame('m4', 9, 'b1')] },
    window: [9, 9], references: refs,
  });
  assert.equal(ev.status, 'ready');
  assert.equal(ev.pairedCount, 1);
  const bad = evaluateSingleTrack({
    side: { trackId: 'left', baseId: 'b1', frames: [frame('x', 12, 'b1')] },
    window: [12, 12], references: refs,
  });
  assert.equal(bad.status, 'blocked');
  assert.equal(bad.reasons[0].code, 'OUTSIDE_VALIDITY');
});
