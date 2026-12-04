import assert from 'node:assert/strict';
import test from 'node:test';
import { ObservationStore, detectProtocol } from '../src/ingest.mjs';

test('协议识别：无 capture 为旧盒 legacy，带 capture 为新盒 modern', () => {
  assert.equal(detectProtocol({ id: 'm1', seq: 8, at: 8 }), 'legacy');
  assert.equal(detectProtocol({ id: 'm3', capture: 'c2', base: 'b2', at: 10 }), 'modern');
});

test('seq 作用域按 (box,boot) 隔离：跨盒同号互不覆盖，同 id 幂等', () => {
  const store = new ObservationStore();
  store.ingest({ id: 'm1', box: 'L', boot: 'a', seq: 8, source: 'live', at: 8 }, { bulk: true });
  store.ingest({ id: 'm2', box: 'H', boot: 'x', seq: 8, source: 'archive', at: 8 }, { bulk: true });
  assert.equal(store.framesForBoot('L', 'a')[0].id, 'm1');
  assert.equal(store.framesForBoot('H', 'x')[0].id, 'm2');
  const again = store.ingest({ id: 'm1', box: 'L', boot: 'a', seq: 8, source: 'live', at: 8 }, { bulk: true });
  assert.equal(again.duplicate, true);
  assert.equal(store.all().length, 2);
});

test('新盒 capture 边界链连续时无断链告警', () => {
  const store = new ObservationStore();
  const w1 = store.ingest({ id: 'n1', box: 'N', boot: 'q', seq: 1, source: 'live', capture: 'prev-boundary', base: 'b2', at: 10 }, { bulk: true });
  const w2 = store.ingest({ id: 'n2', box: 'N', boot: 'q', seq: 2, source: 'live', capture: 'n1', base: 'b2', at: 12 }, { bulk: true });
  assert.equal(w1.warnings.length, 0);
  assert.equal(w2.warnings.length, 0);
  assert.equal(store.byBoot.get('N::q').chainLast, 'n2');
});

test('晚到的大序号实时片段在已封闭区间内被分类为 late-proof，且不改动账本现状', () => {
  const store = new ObservationStore();
  store.ingest({ id: 'old1', box: 'L', boot: 'a', seq: 1, source: 'archive', at: 9, base: 'b1' }, { bulk: true });
  store.sealRange({ base: 'b1', from: 8, to: 9, refType: 'clip', refId: 'clip-v1', sealedAt: 13 });
  const late = store.ingest({ id: 'late99', box: 'L', boot: 'a', seq: 99, source: 'live', at: 9, base: 'b1', value: 99 }, { arrivedAt: 16 });
  assert.equal(late.late, true);
  assert.equal(late.linkedRange.refId, 'clip-v1');
  assert.equal(store.lateProofs.length, 1);
  assert.equal(store.lateProofs[0].role, 'historical-proofreading');
  // 存储层不提供任何“当前展台状态”写入；帧仍可按 id 查到，序号大但不覆盖 old1
  assert.equal(store.get('old1').value ?? null, null);
  assert.equal(store.get('late99').seq, 99);
  assert.equal(store.all().length, 2);
});

test('未封闭时早于本 boot 最大时刻到达的 live 帧也判为晚到校对', () => {
  const store = new ObservationStore();
  store.ingest({ id: 'a', box: 'B', boot: '0', seq: 3, source: 'live', at: 20 }, { arrivedAt: 5 });
  const late = store.ingest({ id: 'b', box: 'B', boot: '0', seq: 99, source: 'live', at: 12 }, { arrivedAt: 9 });
  assert.equal(late.late, true);
});

test('序列化/恢复保留帧、晚到证据与封闭区间', () => {
  const store = new ObservationStore();
  store.ingest({ id: 'f1', box: 'B', boot: '0', seq: 1, source: 'live', at: 1, base: 'b' }, { bulk: true });
  store.sealRange({ base: 'b', from: 1, to: 1, refType: 'clip', refId: 'c1' });
  const restored = ObservationStore.fromJSON(store.toJSON());
  assert.equal(restored.get('f1').base, 'b');
  assert.equal(restored.closedRanges[0].refId, 'c1');
  assert.equal(restored.framesForBoot('B', '0').length, 1);
});
