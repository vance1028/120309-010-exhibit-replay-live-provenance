import assert from 'node:assert/strict';
import test from 'node:test';
import { PlayerFleet } from '../src/fleet.mjs';
import { DomainError } from '../src/errors.mjs';

function fleetWithBooths() {
  const f = new PlayerFleet();
  f.registerAsset({ id: 'PL', portable: false });
  f.registerAsset({ id: 'PR', portable: true });
  f.addMount({ showId: 's', screen: 'left', assetId: 'PL', rack: '大展位·左架 RACK-L', span: [4, 17], source: 'pack-s-left' });
  f.addMount({ showId: 's', screen: 'right', assetId: 'PR', rack: '大展位·右架 RACK-R', span: [4, 14], source: 'pack-s-right' });
  f.addMount({ showId: 'z', screen: 'right', assetId: 'PR', rack: '流动展位·右架 RACK-Z', span: [14, 21], source: 'pack-z' });
  return f;
}

test('旧播放机只能整包切换：包未到位拒绝；loaded 后 switchPackage 产生 visible', () => {
  const f = fleetWithBooths();
  assert.throws(() => f.switchPackage({ assetId: 'PL', packageId: 'pkg-x', at: 10 }),
    (e) => e.code === 'PACKAGE_NOT_LOADED');
  f.loadPackage({ assetId: 'PL', at: 9, screen: 'left', package: { id: 'pkg-x', source: 'archive', base: 'b1' } });
  const r = f.switchPackage({ assetId: 'PL', packageId: 'pkg-x', at: 10 });
  assert.equal(r.report.kind, 'visible');
  assert.equal(r.report.assetId, 'PL');
  assert.equal(r.mount.showId, 's');
});

test('旧播放机请求临时单轨切换被 WHOLE_PACKAGE_ONLY 拒绝；新屏允许', () => {
  const f = fleetWithBooths();
  assert.throws(() => f.switchTrack({ assetId: 'PL', trackId: 'left', at: 10 }),
    (e) => e.code === 'WHOLE_PACKAGE_ONLY' && /整包/.test(e.message));
  const r = f.switchTrack({ assetId: 'PR', trackId: 'right', at: 12, base: 'b2', temporary: true });
  assert.equal(r.report.trackId, 'right');
  assert.equal(r.report.temporary, true);
  assert.equal(f.tempTracks.get('PR').trackId, 'right');
});

test('同一资产挂载时段内部重叠被拒绝；首尾相接的换场允许', () => {
  const f = fleetWithBooths();
  assert.throws(() => f.addMount({ showId: 'm', screen: 'left', assetId: 'PL', rack: 'x', span: [10, 12] }),
    (e) => e.code === 'MOUNT_CONFLICT');
  // PL 原挂载 [4,17]，先截到 17 之后再挂下一场 [17, 30]（端点相接）
  const pl = f.mounts.find((m) => m.assetId === 'PL');
  pl.span[1] = 17;
  const m2 = f.addMount({ showId: 'm2', screen: 'left', assetId: 'PL', rack: '流动·左架', span: [17, 30], source: 'pack-m2' });
  assert.equal(m2.showId, 'm2');
});

test('设备被另一端拿走：旧场挂载关闭、接管留痕、PR 旧回显对 s 归档失效', () => {
  const f = fleetWithBooths();
  // 模拟 s 期间 PR 的两条播报
  f.recordReport({ id: 'p3', screen: 'right', assetId: 'PR', kind: 'visible', source: 'live', base: 'b2', at: 11 });
  f.recordReport({ id: 'p5', screen: 'right', assetId: 'PR', kind: 'visible', source: 'archive', base: 'b1', at: 13 });
  const take = f.takeOver({ assetId: 'PR', at: 14, byShowId: 'z', fromShowId: 's', rack: '流动展位·右架 RACK-Z', source: 'z-pack' });
  assert.equal(take.byShowId, 'z');
  const sMount = f.mounts.find((m) => m.showId === 's' && m.assetId === 'PR');
  assert.equal(sMount.span[1], 14);
  const intervals = f.deriveIntervals('s', { upTo: 16 });
  const pr = intervals.filter((i) => i.assetId === 'PR');
  assert.ok(pr.length >= 2);
  assert.ok(pr.every((i) => i.archiveUsable === false), pr.map((i) => i.staleReason));
  assert.match(pr[0].staleReason, /被 z 实际拿走/);
});

test('设备接管不影响不依赖该屏的 PL 独立内容时段证据', () => {
  const f = fleetWithBooths();
  f.recordReport({ id: 'p4', screen: 'left', assetId: 'PL', kind: 'visible', source: 'archive', base: 'b1', at: 12 });
  f.takeOver({ assetId: 'PR', at: 14, byShowId: 'z', fromShowId: 's', rack: 'RACK-Z', source: 'z' });
  const intervals = f.deriveIntervals('s', { upTo: 16 });
  const pl = intervals.filter((i) => i.assetId === 'PL');
  assert.ok(pl.length >= 1 && pl.every((i) => i.archiveUsable === true));
  // t=15 左屏 PL 仍在 s 架位
  const ev = f.liveEvidence('s', { at: 15, screens: ['left'] });
  // PL 只有 archive 播报，不构成 live 证据 → missing；但挂载仍在
  assert.equal(ev.confirmed, false);
  assert.equal(f.mountAt('PL', 15).showId, 's');
});

test('多屏实况确认：loaded 不算；两屏 visible + 在架 + 未接管才 confirmed', () => {
  const f = fleetWithBooths();
  // PL 只有 loaded 包
  f.recordReport({ id: 'p2', screen: 'left', assetId: 'PL', kind: 'loaded', source: 'live', base: 'b2', at: 11, packageId: 'live-pack' });
  // PR 已 visible live b2
  f.recordReport({ id: 'p3', screen: 'right', assetId: 'PR', kind: 'visible', source: 'live', base: 'b2', at: 11 });
  const early = f.liveEvidence('s', { at: 12, base: 'b2', screens: ['left', 'right'] });
  assert.equal(early.confirmed, false);
  assert.ok(early.missing.some((m) => m.screen === 'left' && /没有.*visible/.test(m.reason)));
  // PL 实际整包切换后
  f.markPackageLoaded('PL', 'live-pack', { at: 11, source: 'live', base: 'b2' });
  f.switchPackage({ assetId: 'PL', packageId: 'live-pack', at: 12, showId: 's' });
  const ok = f.liveEvidence('s', { at: 13, base: 'b2', screens: ['left', 'right'] });
  assert.equal(ok.confirmed, true, JSON.stringify(ok.missing));
  assert.deepEqual(ok.evidence.map((e) => e.screen).sort(), ['left', 'right']);
});

test('更换显示机：旧机架位截到切换刻，新机挂同一 rack 与片源', () => {
  const f = fleetWithBooths();
  f.registerAsset({ id: 'PL2', portable: false });
  const rec = f.replaceDisplay({ showId: 's', screen: 'left', oldAssetId: 'PL', newAssetId: 'PL2', at: 15, rack: '大展位·左架 RACK-L', source: 'pack-s-left-v2', until: 17 });
  assert.equal(rec.newAssetId, 'PL2');
  const oldMount = f.mounts.find((m) => m.assetId === 'PL');
  assert.equal(oldMount.span[1], 15);
  const newMount = f.mounts.find((m) => m.assetId === 'PL2');
  assert.equal(newMount.rack, '大展位·左架 RACK-L');
  assert.equal(newMount.source, 'pack-s-left-v2');
});

test('舰队状态可序列化恢复', () => {
  const f = fleetWithBooths();
  f.switchTrack({ assetId: 'PR', trackId: 'right', at: 12 });
  const restored = PlayerFleet.fromJSON(f.toJSON());
  assert.equal(restored.assets.size, 2);
  assert.equal(restored.mounts.length, 3);
  assert.equal(restored.tempTracks.get('PR').trackId, 'right');
});
