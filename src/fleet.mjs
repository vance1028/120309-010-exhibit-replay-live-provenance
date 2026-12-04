// 播放机 / 显示机舰队、真实架位挂载与设备借出接管。
//
// - assets.portable=false：旧播放机，缓存只有整个播放包，只能整包到位后实际切换整包；
// - assets.portable=true ：新屏，支持临时单轨切换；
// - mounts 是显示机实际在展位（真实架位 rack）与所用片源 source 的时间段；
// - 同一台屏被另一端实际拿走（takeOver）后，它遗留的已载包/回显不能再为旧场次的
//   归档片段作证；但这不会停止不依赖该屏的独立内容。

import { CODE, DomainError } from './errors.mjs';
import { uid } from './util.mjs';

export class PlayerFleet {
  constructor() {
    /** @type {Map<string,{id:string,portable:boolean,kind?:string}>} */
    this.assets = new Map();
    /** @type {Array<Mount>} */
    this.mounts = [];
    /** @type {Map<string, PlayerReport>} */
    this.reports = new Map();
    /** assetId -> Map(packageId -> {package,at}) */
    this.loadedPackages = new Map();
    /** assetId -> 当前临时单轨 */
    this.tempTracks = new Map();
    /** 设备被另一端实际拿走的记录 */
    this.takeovers = [];
    /** 同展位内更换显示机记录 */
    this.replacements = [];
  }

  registerAsset(spec) {
    if (!spec?.id) throw new DomainError(CODE.BAD_REQUEST, '资产缺少 id');
    const asset = { id: spec.id, portable: spec.portable === true, kind: spec.kind ?? (spec.portable ? 'portable-track' : 'whole-package') };
    this.assets.set(asset.id, asset);
    return asset;
  }

  /**
   * 挂载到真实架位。同一资产的挂载时段不得内部重叠；首尾相接（借出/归还换场）允许。
   */
  addMount(spec) {
    const { showId, screen, assetId, rack, span, source } = spec;
    if (!showId || !screen || !assetId || !rack) {
      throw new DomainError(CODE.BAD_REQUEST, '挂载必须包含 showId/screen/assetId/rack（真实架位）');
    }
    if (!Array.isArray(span) || span.length !== 2 || span[0] > span[1]) {
      throw new DomainError(CODE.BAD_REQUEST, `挂载 ${assetId} 的 span 必须是 [from,to]`);
    }
    // 确定性 id 的挂载重复装载（服务启动资料 + 剧本装载同一资料）视为同一事实。
    if (spec.id) {
      const existing = this.mounts.find((m) => m.id === spec.id);
      if (existing) return existing;
    }
    if (!this.assets.has(assetId)) this.registerAsset({ id: assetId, portable: spec.portable ?? false });
    for (const m of this.mounts) {
      if (m.assetId !== assetId) continue;
      const overlap = Math.max(m.span[0], span[0]) < Math.min(m.span[1], span[1]);
      if (overlap) {
        throw new DomainError(CODE.MOUNT_CONFLICT,
          `播放机 ${assetId} 在架位时段 ${span.join('~')} 与既有挂载 ${m.span.join('~')}（${m.showId}/${m.rack}）内部重叠`,
          { existing: m, incoming: spec });
      }
    }
    const mount = {
      id: spec.id ?? uid('mount'),
      showId, screen, assetId, rack,
      span: [span[0], span[1]],
      source: source ?? null,
      note: spec.note ?? null,
    };
    this.mounts.push(mount);
    return mount;
  }

  mountAt(assetId, t) {
    const hits = this.mounts.filter((m) => m.assetId === assetId && t >= m.span[0] && t <= m.span[1]);
    if (!hits.length) return null;
    // 边界时刻可能同时属于旧段终点与新段起点：取最近开始的挂载。
    return hits.sort((a, b) => b.span[0] - a.span[0])[0];
  }

  mountsForShow(showId) {
    return this.mounts.filter((m) => m.showId === showId);
  }

  /** 登记一条播放器状态播报（materials 中的 players 或命令产生）。 */
  recordReport(spec) {
    const id = spec.id ?? uid('rep');
    const portable = spec.portable ?? (spec.assetId ? this.assets.get(spec.assetId)?.portable : undefined);
    const report = {
      id,
      screen: spec.screen ?? null,
      assetId: spec.assetId ?? null,
      portable: portable === true,
      kind: spec.kind ?? 'visible', // loaded | visible
      source: spec.source ?? null, // live | archive
      base: spec.base ?? null,
      at: spec.at ?? 0,
      packageId: spec.packageId ?? null,
      trackId: spec.trackId ?? null,
      temporary: spec.temporary === true,
      origin: spec.origin ?? 'material',
      showId: spec.showId ?? null,
    };
    if (!report.assetId) report.assetId = this.linkAsset(report);
    if (report.assetId && report.packageId && report.kind === 'loaded') {
      this.markPackageLoaded(report.assetId, report.packageId, { at: report.at, source: report.source, base: report.base });
    }
    this.reports.set(id, report);
    return report;
  }

  /** 依据 screen + portable 能力 + 当时架位把无 assetId 的资料播报链接到物理资产。 */
  linkAsset(report) {
    if (!report.screen) return null;
    const candidates = this.mounts
      .filter((m) => m.screen === report.screen)
      .map((m) => ({ m, asset: this.assets.get(m.assetId) }))
      .filter(({ asset }) => asset && asset.portable === report.portable)
      .filter(({ m }) => report.at >= m.span[0] && report.at <= m.span[1]);
    if (candidates.length === 1) return candidates[0].m.assetId;
    if (candidates.length > 1) return candidates.sort((a, b) => b.m.span[0] - a.m.span[0])[0].m.assetId;
    // 回退：同 screen 同能力的唯一资产
    const sameScreen = this.mounts.filter((m) => m.screen === report.screen)
      .map((m) => m.assetId)
      .filter((aid, i, arr) => arr.indexOf(aid) === i)
      .map((aid) => this.assets.get(aid))
      .filter((a) => a && a.portable === report.portable);
    return sameScreen.length === 1 ? sameScreen[0].id : null;
  }

  markPackageLoaded(assetId, packageId, pkg = {}) {
    if (!this.loadedPackages.has(assetId)) this.loadedPackages.set(assetId, new Map());
    this.loadedPackages.get(assetId).set(packageId, { packageId, at: pkg.at ?? null, source: pkg.source ?? null, base: pkg.base ?? null, ...pkg });
  }

  isPackageLoaded(assetId, packageId) {
    return this.loadedPackages.get(assetId)?.has(packageId) ?? false;
  }

  /** 包到位（loaded 仅表示缓存到位，不代表实际显示）。 */
  loadPackage({ assetId, package: pkg, at, screen }) {
    const asset = this.assets.get(assetId);
    if (!asset) throw new DomainError(CODE.NOT_FOUND, `播放机资产 ${assetId} 未登记`);
    this.markPackageLoaded(assetId, pkg.id, { at, ...pkg });
    const mount = this.mountAt(assetId, at) ?? (screen ? this.mounts.filter((m) => m.screen === screen).at(-1) : null);
    return this.recordReport({
      screen: mount?.screen ?? screen ?? null,
      assetId, portable: asset.portable, kind: 'loaded',
      source: pkg.source ?? null, base: pkg.base ?? null, at,
      packageId: pkg.id, origin: 'command',
    });
  }

  /**
   * 整包实际切换：旧机与新机都支持，但旧机只有这一种方式。
   * 要求包已到位（loaded）。切换后产生 visible 播报。
   */
  switchPackage({ assetId, packageId, at, showId = null, screen = null }) {
    const asset = this.assets.get(assetId);
    if (!asset) throw new DomainError(CODE.NOT_FOUND, `播放机资产 ${assetId} 未登记`);
    if (!this.isPackageLoaded(assetId, packageId)) {
      throw new DomainError(CODE.PACKAGE_NOT_LOADED,
        `播放机 ${assetId} 的整包 ${packageId} 尚未到位（只有 loaded 不能算实际切换）`, { assetId, packageId });
    }
    const pkg = this.loadedPackages.get(assetId).get(packageId);
    const mount = this.mountAt(assetId, at);
    const report = this.recordReport({
      screen: mount?.screen ?? screen ?? null,
      assetId, portable: asset.portable, kind: 'visible',
      source: pkg.source, base: pkg.base, at,
      packageId, trackId: null, origin: 'command', showId: showId ?? mount?.showId ?? null,
    });
    this.tempTracks.delete(assetId);
    return { report, mount: mount ?? null, package: pkg };
  }

  /**
   * 临时单轨切换：只有 portable 新屏支持；旧播放机调用即拒绝并说明只能整包切换。
   */
  switchTrack({ assetId, trackId, at, temporary = true, version = null, showId = null, screen = null, base = null }) {
    const asset = this.assets.get(assetId);
    if (!asset) throw new DomainError(CODE.NOT_FOUND, `播放机资产 ${assetId} 未登记`);
    if (!asset.portable) {
      throw new DomainError(CODE.WHOLE_PACKAGE_ONLY,
        `旧播放机 ${assetId}（${asset.kind}）缓存只有整个播放包，只能整包到位后实际切换，不能临时切换单轨；请改用 switchPackage`,
        { assetId, trackId, capability: 'whole-package-only' });
    }
    const mount = this.mountAt(assetId, at);
    const report = this.recordReport({
      screen: mount?.screen ?? screen ?? null,
      assetId, portable: true, kind: 'visible',
      source: 'live', base, at,
      trackId, temporary, origin: 'command', showId: showId ?? mount?.showId ?? null,
    });
    this.tempTracks.set(assetId, { trackId, at, temporary, version });
    return { report, mount: mount ?? null };
  }

  /**
   * 同展位更换显示机：旧机下架（挂载时段截到 at），新机挂到同一真实架位与片源。
   */
  replaceDisplay({ showId, screen, oldAssetId, newAssetId, at, rack, source, until }) {
    const oldMount = this.mounts.find((m) => m.showId === showId && m.screen === screen && m.assetId === oldAssetId && at >= m.span[0]);
    if (oldMount && oldMount.span[1] > at) oldMount.span[1] = at;
    if (!this.assets.has(newAssetId)) this.registerAsset({ id: newAssetId, portable: false });
    // 资料可能已预先登记新机在同一架位的挂载（动态新展位资料）：复用而不是重复建。
    let mount = this.mounts.find((m) => m.showId === showId && m.screen === screen && m.assetId === newAssetId &&
      at >= m.span[0] && at <= m.span[1]);
    if (!mount) {
      mount = this.addMount({
        showId, screen, assetId: newAssetId, rack: rack ?? oldMount?.rack ?? `${showId}/${screen}`,
        span: [at, until ?? at + 1000], source: source ?? oldMount?.source ?? null,
        note: '更换显示机',
      });
    } else {
      if (rack) mount.rack = rack;
      if (source) mount.source = source;
    }
    const rec = {
      id: uid('repl'), at, showId, screen, oldAssetId, newAssetId,
      rack: mount.rack, source: mount.source,
    };
    this.replacements.push(rec);
    return rec;
  }

  /**
   * 设备被另一端实际拿走：关闭旧场挂载，登记接管；旧回显此后对旧场归档失效。
   */
  takeOver({ assetId, at, byShowId, fromShowId = null, rack, source }) {
    const asset = this.assets.get(assetId);
    if (!asset) throw new DomainError(CODE.NOT_FOUND, `播放机资产 ${assetId} 未登记`);
    // 只关闭旧场次的在架挂载；新场（如资料中已登记的 z/m2 挂载）不动。
    const oldMounts = this.mounts.filter((m) => m.assetId === assetId &&
      at >= m.span[0] && at <= m.span[1] && (!fromShowId || m.showId === fromShowId));
    for (const m of oldMounts) {
      if (m.span[1] > at) m.span[1] = at;
    }
    const take = {
      id: uid('take'), assetId, at, byShowId,
      fromShowId: fromShowId ?? oldMounts[0]?.showId ?? null,
      rack: rack ?? oldMounts[0]?.rack ?? null, source: source ?? oldMounts[0]?.source ?? null,
    };
    this.takeovers.push(take);
    if (byShowId && rack) {
      const exists = this.mounts.some((m) => m.assetId === assetId && m.showId === byShowId && at >= m.span[0] && at <= m.span[1]);
      if (!exists) {
        this.addMount({ showId: byShowId, screen: oldMounts[0]?.screen ?? 'screen', assetId, rack, span: [at, at + 1000], source });
      }
    }
    return take;
  }

  /** 某资产在某场次归档交接时刻是否已被拿走（旧回显不可作证）。 */
  takeoverForOldShow(assetId, showId, now) {
    return this.takeovers.find((t) =>
      t.assetId === assetId && (t.fromShowId === showId || t.fromShowId === null) && t.at <= now);
  }

  /**
   * 由 visible 播报 + 挂载边界 + 接管记录推导每块屏的实际显示时段。
   * 这是“终端实际显示时段”的唯一账本来源。
   */
  deriveIntervals(showId, { upTo = Infinity } = {}) {
    const showMounts = this.mountsForShow(showId);
    const reports = [...this.reports.values()]
      .filter((r) => r.kind === 'visible')
      .map((r) => ({ r, mount: this.mountForReport(r, showMounts) }))
      .filter(({ mount }) => mount);
    const byScreen = new Map();
    for (const item of reports) {
      const screen = item.r.screen ?? item.mount.screen;
      if (!byScreen.has(screen)) byScreen.set(screen, []);
      byScreen.get(screen).push(item);
    }
    const intervals = [];
    for (const [screen, items] of byScreen) {
      items.sort((a, b) => a.r.at - b.r.at || a.r.id.localeCompare(b.r.id));
      items.forEach(({ r, mount }, i) => {
        const nextAt = items[i + 1]?.r.at;
        const takeover = this.takeoverForOldShow(r.assetId, showId, upTo === Infinity ? Number.MAX_SAFE_INTEGER : upTo);
        const ends = [mount.span[1], upTo];
        if (nextAt !== undefined && nextAt > r.at) ends.push(nextAt);
        if (takeover && takeover.at >= r.at) ends.push(takeover.at);
        const end = Math.max(r.at, Math.min(...ends.filter((x) => Number.isFinite(x))));
        const stale = Boolean(takeover && takeover.at <= (upTo === Infinity ? end : Math.max(upTo, end)));
        intervals.push({
          id: `iv-${r.id}`,
          showId, screen,
          assetId: r.assetId,
          reportId: r.id,
          rack: mount.rack,
          start: r.at, end,
          source: r.source,
          base: r.base,
          trackId: r.trackId,
          packageId: r.packageId,
          temporary: r.temporary,
          mode: r.source === 'live' ? 'live' : 'replay',
          origin: r.origin,
          archiveUsable: !stale,
          staleReason: stale ? `设备 ${r.assetId} 已于 t=${takeover.at} 被 ${takeover.byShowId} 实际拿走，旧已载包/回显不能确认 ${showId} 归档片段` : null,
        });
      });
    }
    return intervals.sort((a, b) => a.start - b.start || a.screen.localeCompare(b.screen));
  }

  mountForReport(report, showMounts) {
    if (report.assetId) {
      const byAsset = showMounts.filter((m) => m.assetId === report.assetId && report.at >= m.span[0] && report.at <= m.span[1]);
      if (byAsset.length) return byAsset.sort((a, b) => b.span[0] - a.span[0])[0];
    }
    const byScreen = showMounts.filter((m) => m.screen === report.screen && report.at >= m.span[0] && report.at <= m.span[1]);
    if (byScreen.length) return byScreen.sort((a, b) => b.span[0] - a.span[0])[0];
    return null;
  }

  /** 多屏真实实显证据：某时刻前各 required screen 是否有匹配基准的 visible 播报，且设备仍在本场挂载。 */
  liveEvidence(showId, { at, base, screens = ['left', 'right'] }) {
    const intervals = this.deriveIntervals(showId, { upTo: at });
    const evidence = [];
    const missing = [];
    for (const screen of screens) {
      const hit = intervals
        .filter((iv) => iv.screen === screen && iv.mode === 'live' && iv.start <= at &&
          (base ? iv.base === base : true) && iv.end >= iv.start)
        .sort((a, b) => b.start - a.start)[0];
      // 设备在确认时刻仍挂在本场且未被拿走
      const mountNow = this.mounts.filter((m) => m.showId === showId && m.screen === screen && at >= m.span[0] && at <= m.span[1]);
      const taken = hit ? this.takeovers.some((t) => t.assetId === hit.assetId && t.at <= at && t.fromShowId === showId) : false;
      if (hit && mountNow.length && !taken) {
        evidence.push({ screen, assetId: hit.assetId, reportId: hit.reportId, at: hit.start, base: hit.base, trackId: hit.trackId });
      } else {
        missing.push({
          screen,
          reason: !hit ? '没有该屏匹配基准的真实 visible 实显（loaded 包不算）'
            : !mountNow.length ? '该屏设备在确认时刻不在本场架位' : '设备已被另一端拿走，旧回显不算实显',
        });
      }
    }
    return { confirmed: missing.length === 0, evidence, missing, requiredScreens: screens };
  }

  toJSON() {
    return {
      assets: [...this.assets.values()],
      mounts: this.mounts,
      reports: [...this.reports.values()],
      loadedPackages: [...this.loadedPackages.entries()].map(([assetId, map]) => ({ assetId, packages: [...map.values()] })),
      tempTracks: [...this.tempTracks.entries()].map(([assetId, v]) => ({ assetId, ...v })),
      takeovers: this.takeovers,
      replacements: this.replacements,
    };
  }

  static fromJSON(json) {
    const fleet = new PlayerFleet();
    for (const a of json?.assets ?? []) fleet.registerAsset(a);
    fleet.mounts = json?.mounts ?? [];
    for (const r of json?.reports ?? []) fleet.reports.set(r.id, r);
    for (const entry of json?.loadedPackages ?? []) {
      for (const p of entry.packages ?? []) fleet.markPackageLoaded(entry.assetId, p.packageId ?? p.id, p);
    }
    for (const t of json?.tempTracks ?? []) fleet.tempTracks.set(t.assetId, { trackId: t.trackId, at: t.at, temporary: t.temporary, version: t.version });
    fleet.takeovers = json?.takeovers ?? [];
    fleet.replacements = json?.replacements ?? [];
    return fleet;
  }
}
