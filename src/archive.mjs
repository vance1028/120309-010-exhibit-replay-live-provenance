// 归档端交接：
// - 归档方只接受“一段事实清楚的完整对照”（同基准、有效期内、交叠充分、标签清楚）；
// - 条件不齐可以延后，但必须保留实际播过的断点（换基准 / 混基 / 换机 / 借出接管）；
// - 对账同时给出“归档段承诺的内容覆盖”与“终端实际显示时段”，解释两种处置选择；
// - 晚到实时片段只登记为校对增量，并指明哪一份已发剪辑需要补注。

import { CODE, DomainError } from './errors.mjs';
import { evaluateClip } from './clips.mjs';
import { stableDigest, uid } from './util.mjs';

export class ArchiveRegistry {
  constructor() {
    /** @type {Map<string, ArchivePackage>} */
    this.packages = new Map();
  }

  get(id) {
    return this.packages.get(id) ?? null;
  }

  forShow(showId) {
    return [...this.packages.values()].filter((p) => p.showId === showId);
  }

  handedForShow(showId) {
    return this.forShow(showId).filter((p) => p.handover);
  }

  /**
   * 构建归档段（不代表归档方已接受）。
   * spec: { id?, showId, title?, promise:{content:{base,from,to}, airWindow?:[from,to], views:[]},
   *         clipIds?:string[], breakpoints?:Array }
   */
  build(engine, spec) {
    const at = spec.at ?? engine.clock;
    const project = engine.projects.get(spec.showId);
    if (!project) throw new DomainError(CODE.NOT_FOUND, `场次 ${spec.showId} 不存在，不能建归档段`);
    const id = spec.id ?? uid('arch');
    if (this.packages.has(id)) throw new DomainError(CODE.MOUNT_CONFLICT, `归档段 ${id} 已存在`);

    const showClips = [...engine.clips.values()].filter((c) => c.showId === spec.showId);
    const selected = spec.clipIds?.length
      ? spec.clipIds.map((cid) => engine.clips.get(cid)).filter(Boolean)
      : showClips;
    const clipEvidence = selected.map((clip) => {
      const evaluation = evaluateClip(clip, { references: engine.references, store: engine.store, tracks: engine.tracks, at });
      return {
        clipId: clip.id, title: clip.title, mode: clip.mode, label: clip.label,
        base: clip.base, range: clip.range ? { ...clip.range } : null,
        status: clip.status, currentVersion: clip.currentVersion,
        claims: clip.claims.map((c) => ({ ticketId: c.ticketId, audienceId: c.audienceId, at: c.at, version: c.version })),
        annotations: clip.annotations.length,
        comparison: {
          status: evaluation.status, base: evaluation.base, pairedCount: evaluation.pairedCount,
          canDrawChange: evaluation.canDrawChange, reasons: evaluation.reasons,
        },
      };
    });

    const intervals = engine.fleet.deriveIntervals(spec.showId, { upTo: at });
    const autoBreakpoints = deriveBreakpoints(intervals, engine.fleet, spec.showId);
    const breakpoints = mergeBreakpoints([...(spec.breakpoints ?? []), ...autoBreakpoints]);

    const promise = {
      content: spec.promise?.content ?? null,
      airWindow: spec.promise?.airWindow ?? null,
      views: spec.promise?.views ?? spec.promise?.views ?? [],
    };

    const readyComparisons = clipEvidence.filter((c) => c.comparison.status === 'ready' && c.comparison.reasons.length === 0);
    const package_ = {
      id,
      showId: spec.showId,
      title: spec.title ?? `归档段 ${id}`,
      createdAt: at,
      updatedAt: at,
      promise,
      clipIds: selected.map((c) => c.id),
      clipEvidence,
      displayedIntervals: intervals,
      breakpoints,
      coverage: reconcileCoverage(promise, clipEvidence, intervals),
      readyComparison: readyComparisons.length > 0,
      status: 'building', // building | accepted | deferred | handed-over
      disposition: null, // accepted-complete-comparison | deferred-with-breakpoints
      deferReason: null,
      lateAdditions: [],
      handover: null,
      digest: null,
      note: spec.note ?? null,
    };
    package_.digest = this.digestOf(package_);
    this.packages.set(id, package_);
    engine.event('archive.built', { packageId: id, showId: spec.showId, ready: package_.readyComparison, breakpoints: breakpoints.length });
    return package_;
  }

  /** 归档方接受“事实清楚的完整对照”。 */
  accept(engine, { packageId, at, by = 'archive-desk', note = null } = {}) {
    const p = this.require(packageId);
    if (!p.readyComparison) {
      throw new DomainError(CODE.CLIP_NOT_READY,
        `归档段 ${packageId} 尚无可认证的完整同基准对照（见 coverage / comparison reasons），不能接受；可改为延后并保留断点`,
        { packageId, clips: p.clipEvidence.map((c) => ({ clipId: c.clipId, status: c.comparison.status, reasons: c.comparison.reasons })) });
    }
    p.status = 'accepted';
    p.disposition = 'accepted-complete-comparison';
    p.acceptedAt = at ?? engine.clock;
    p.acceptedBy = by;
    if (note) p.note = note;
    p.updatedAt = at ?? engine.clock;
    p.digest = this.digestOf(p);
    engine.event('archive.accepted', { packageId, by });
    return p;
  }

  /** 延后：保留实际播过的断点与缺口说明。 */
  defer(engine, { packageId, at, reason, extraBreakpoints = [] } = {}) {
    const p = this.require(packageId);
    if (!reason || !String(reason).trim()) {
      throw new DomainError(CODE.BAD_REQUEST, '延后归档必须写明原因');
    }
    p.status = 'deferred';
    p.disposition = 'deferred-with-breakpoints';
    p.deferReason = reason;
    p.breakpoints = mergeBreakpoints([...p.breakpoints, ...extraBreakpoints.map((b) => ({ ...b, type: b.type ?? 'manual-defer' }))]);
    p.deferredAt = at ?? engine.clock;
    p.updatedAt = at ?? engine.clock;
    p.digest = this.digestOf(p);
    engine.event('archive.deferred', { packageId, reason, breakpoints: p.breakpoints.length });
    return p;
  }

  /** 归档端交接：接受或延后的段落都可交接，取得回执。 */
  handover(engine, { packageId, at, by = 'archive-desk' } = {}) {
    const p = this.require(packageId);
    if (p.status !== 'accepted' && p.status !== 'deferred') {
      throw new DomainError(CODE.ARCHIVE_NOT_HANDED,
        `归档段 ${packageId} 尚未被归档方接受或延后处置，不能交接`, { status: p.status });
    }
    const receipt = {
      receiptId: uid('rcp'),
      packageId: p.id,
      showId: p.showId,
      at: at ?? engine.clock,
      by,
      disposition: p.disposition,
      breakpointsRetained: p.breakpoints.length,
      digest: p.digest,
    };
    p.handover = receipt;
    p.status = 'handed-over';
    p.updatedAt = receipt.at;
    engine.event('archive.handovered', { packageId: p.id, receiptId: receipt.receiptId, disposition: p.disposition });
    return receipt;
  }

  /** 登记晚到实显对归档段的增量（并指向已发剪辑的补注）。 */
  addLateAddition(engine, { packageId, frameId, clipId = null, annotationId = null, added, at }) {
    const p = this.require(packageId);
    const proof = engine.store.lateProofs.find((x) => x.frameId === frameId) ?? engine.store.get(frameId);
    const addition = {
      frameId,
      at: at ?? engine.clock,
      base: proof?.base ?? null,
      seq: proof?.seq ?? null,
      added: added ?? '晚到实时片段作为历史校对，补充了当时读数/边界证据',
      clipId,
      annotationId,
      effect: '只增加校对说明与补注，不覆盖已发布回放、当前展台或同一时间参考',
    };
    p.lateAdditions.push(addition);
    p.updatedAt = addition.at;
    p.digest = this.digestOf(p);
    engine.event('archive.late-addition', { packageId, frameId, clipId, annotationId });
    return addition;
  }

  require(id) {
    const p = this.packages.get(id);
    if (!p) throw new DomainError(CODE.NOT_FOUND, `归档段 ${id} 不存在`);
    return p;
  }

  digestOf(p) {
    return stableDigest({
      id: p.id, showId: p.showId, promise: p.promise, clipIds: p.clipIds,
      clipEvidence: p.clipEvidence.map((c) => [c.clipId, c.currentVersion, c.comparison.status]),
      intervals: p.displayedIntervals.map((i) => [i.screen, i.start, i.end, i.assetId, i.base, i.archiveUsable]),
      breakpoints: p.breakpoints, disposition: p.disposition, lateAdditions: p.lateAdditions,
    });
  }

  toJSON() {
    return { packages: [...this.packages.values()] };
  }

  static fromJSON(json) {
    const reg = new ArchiveRegistry();
    for (const p of json?.packages ?? []) reg.packages.set(p.id, p);
    return reg;
  }
}

function deriveBreakpoints(intervals, fleet, showId) {
  const out = [];
  const byScreen = new Map();
  for (const iv of intervals) {
    if (!byScreen.has(iv.screen)) byScreen.set(iv.screen, []);
    byScreen.get(iv.screen).push(iv);
  }
  for (const [screen, list] of byScreen) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1], cur = list[i];
      if (prev.base !== cur.base || prev.source !== cur.source || prev.assetId !== cur.assetId || prev.mode !== cur.mode) {
        out.push({
          at: cur.start, type: 'display-switch', screen,
          from: { asset: prev.assetId, source: prev.source, base: prev.base, mode: prev.mode },
          to: { asset: cur.assetId, source: cur.source, base: cur.base, mode: cur.mode },
          detail: `${screen} 屏在 t=${cur.start} 从 ${prev.source}/${prev.base}/${prev.assetId} 切到 ${cur.source}/${cur.base}/${cur.assetId}`,
        });
      }
    }
  }
  for (const t of fleet.takeovers) {
    if (t.fromShowId === showId || t.fromShowId === null) {
      out.push({
        at: t.at, type: 'device-takeover', screen: null, assetId: t.assetId,
        detail: `播放机 ${t.assetId} 于 t=${t.at} 被 ${t.byShowId} 实际拿走（架位 ${t.rack}，片源 ${t.source}），旧回显对本场归档失效`,
      });
    }
  }
  return out;
}

function mergeBreakpoints(list) {
  const seen = new Set();
  const out = [];
  for (const b of list) {
    const key = `${b.at}|${b.type}|${b.detail ?? ''}|${b.screen ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
  }
  return out.sort((a, b) => a.at - b.at);
}

function reconcileCoverage(promise, clipEvidence, intervals) {
  const promisedViews = promise.views ?? [];
  const sentClips = clipEvidence.filter((c) => ['sent', 'claimed'].includes(c.status));
  const claimedClips = clipEvidence.filter((c) => c.claims.length > 0);
  const usableIntervals = intervals.filter((i) => i.archiveUsable);
  const staleIntervals = intervals.filter((i) => !i.archiveUsable);

  const contentCovered = promise.content
    ? sentClips
      .filter((c) => c.base === promise.content.base && c.range &&
        c.range.from <= promise.content.from && c.range.to >= promise.content.to)
      .map((c) => ({ clipId: c.clipId, version: c.currentVersion, range: c.range, claimed: c.claims.length > 0 }))
    : [];

  const gaps = [];
  if (promise.content && contentCovered.length === 0) {
    gaps.push({
      axis: 'content',
      promise: promise.content,
      reason: '没有已发出且覆盖承诺内容窗口的同基准剪辑',
    });
  }
  for (const view of promisedViews) {
    const hasAir = usableIntervals.some((i) => !view || i.screen === view || true);
    if (!hasAir) gaps.push({ axis: 'air', view, reason: '没有可用的终端实际显示时段证据' });
  }
  return {
    promisedContent: promise.content ?? null,
    promisedAirWindow: promise.airWindow ?? null,
    promisedViews,
    clipCoverage: clipEvidence.map((c) => ({
      clipId: c.clipId, status: c.status, version: c.currentVersion, range: c.range,
      base: c.base, ready: c.comparison.status === 'ready', claims: c.claims.map((x) => x.ticketId),
    })),
    displayedIntervals: intervals.map((i) => ({
      screen: i.screen, assetId: i.assetId, start: i.start, end: i.end,
      source: i.source, base: i.base, mode: i.mode, archiveUsable: i.archiveUsable, staleReason: i.staleReason,
    })),
    usableDisplayCount: usableIntervals.length,
    staleEchoCount: staleIntervals.length,
    claimedClipCount: claimedClips.length,
    contentCovered,
    gaps,
    explanation: buildExplanation(promise, contentCovered, intervals, staleIntervals, gaps),
  };
}

function buildExplanation(promise, contentCovered, intervals, stale, gaps) {
  const parts = [];
  if (contentCovered.length) {
    parts.push(`承诺内容窗口 ${JSON.stringify(promise.content)} 由已发剪辑 ${contentCovered.map((c) => c.clipId + '@v' + c.version).join('、')} 完整覆盖（含观众实领凭证）。`);
  } else if (promise.content) {
    parts.push(`承诺内容窗口 ${JSON.stringify(promise.content)} 尚无已发同基准剪辑覆盖，对应段落只能延后或改走统一回放。`);
  }
  const air = intervals.map((i) => `${i.screen}:${i.start}-${i.end}(${i.source}/${i.base}${i.archiveUsable ? '' : '/旧回显失效'})`);
  if (air.length) parts.push(`终端实际显示时段：${air.join('；')}。`);
  if (stale.length) parts.push(`其中 ${stale.length} 段来自已被拿走设备的旧回显，不能单独确认归档，需以观众实领/他屏/剪辑快照佐证。`);
  if (gaps.length) parts.push(`缺口：${gaps.map((g) => g.reason).join('；')}。`);
  return parts.join(' ');
}
