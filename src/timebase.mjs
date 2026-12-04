// 时间基准与跨轨可比条件。
//
// 关键口径（对应任务书）：
// 1. 每条单轨观测有自己的时间基准 base 与采样粒度 granularity；
// 2. combined 视图要求各轨共用同一参考 base（show.archiveRule = 'same-base'）；
// 3. 对照窗口必须落在参考仪器有效期 interval 内，且交叠采样足以配对；
// 4. 历史原点改变（base 切换）后，即使 at / 数值相同也绝不允许拼接成一条序列；
// 5. 内容时间（frame.at，按各自 base 坐标）与终端操作时间（report.at / 挂载 span）
//    是两个坐标面：参考有效期校验针对内容窗口，不针对播放器播报时刻。

import { CODE, DomainError } from './errors.mjs';
import { covers, normalizeSpan, pairSamples, pointInInterval } from './util.mjs';

export class TimeReference {
  /**
   * @param {object} spec
   * @param {string} spec.id 基准标识，如 b1 / b2 / d2
   * @param {[number,number]} spec.interval 参考仪器有效期（该 base 坐标内闭区间）
   * @param {number} [spec.granularity=1] 采样粒度（刻度）
   * @param {string} [spec.origin] 原点说明；origin 不同即不同基准，数值同号也不可拼
   */
  constructor(spec) {
    if (!spec || typeof spec.id !== 'string') throw new Error('TimeReference 需要 id');
    this.id = spec.id;
    this.interval = normalizeSpan(spec.interval ?? [0, Infinity], `reference ${spec.id} interval`);
    this.granularity = Number.isFinite(spec.granularity) && spec.granularity > 0 ? spec.granularity : 1;
    this.origin = spec.origin ?? `origin:${spec.id}`;
    this.note = spec.note ?? '';
  }

  toJSON() {
    return { id: this.id, interval: this.interval, granularity: this.granularity, origin: this.origin, note: this.note };
  }

  static fromJSON(json) {
    return new TimeReference(json);
  }
}

/**
 * 把若干同基准帧拼成连续序列。跨 base 直接拒绝——
 * 这是“历史原点改变后数值即使相同也不可以拼”的硬性执行点。
 * @returns {{base:string, points:Array}}
 */
export function concatSameBase(frames, { allowMapped = false, mapping = null } = {}) {
  const bases = new Set(frames.map((f) => f.base).filter(Boolean));
  if (bases.size > 1 && !allowMapped) {
    throw new DomainError(CODE.ORIGIN_MISMATCH,
      `禁止拼接不同时间原点的序列：${[...bases].join(' / ')}；数值或时刻相同也不能跨原点拼接`,
      { bases: [...bases] });
  }
  if (bases.size > 1 && allowMapped && !mapping) {
    throw new DomainError(CODE.ORIGIN_MISMATCH, '跨原点拼接必须提供经过认证的基准映射', { bases: [...bases] });
  }
  const base = [...bases][0] ?? null;
  const points = [...frames].sort((a, b) => a.at - b.at).map((f) => ({
    at: f.at, value: f.value ?? f.readings?.[f.metric] ?? null, frameId: f.id, base: f.base,
  }));
  return { base, points, mapped: allowMapped && bases.size > 1 };
}

/**
 * 评估一组轨道在给定内容窗口内是否达到“同一可比条件”。
 *
 * @param {object} input
 * @param {Array<{trackId:string, baseId?:string, frames:Array}>} input.sides
 * @param {[number,number]} [input.window] 对照内容窗口（缺省取两侧样本并集）
 * @param {Map<string, TimeReference>} input.references
 * @param {number} [input.minPairs=1] 至少需要的配对点数
 * @param {number} [input.tolerance] 配对容差，缺省取两轨粒度最大值
 * @returns {ComparisonPlan}
 */
export function compareTracks({ sides, window = null, references, minPairs = 1, tolerance = undefined }) {
  const reasons = [];
  const missing = [];
  if (!Array.isArray(sides) || sides.length < 2) {
    return plan('waiting', null, null, [], reasons.concat({ code: CODE.BAD_REQUEST, message: '对照至少需要两条轨道' }), missing, false);
  }

  // 1) 基准一致性：显式 baseId 与帧自带 base 合并考虑。
  const baseIds = new Set();
  for (const side of sides) {
    if (side.baseId) baseIds.add(side.baseId);
    for (const f of side.frames ?? []) if (f.base) baseIds.add(f.base);
  }
  if (baseIds.size === 0) {
    return plan('waiting', null, null, [],
      [{ code: CODE.BASE_UNRESOLVED, message: '各轨均未携带时间基准，旧盒只给时刻与编号时需由盒子配置/片源包补 base' }],
      sides.map((s) => s.trackId), false);
  }
  if (baseIds.size > 1) {
    return plan('blocked', [...baseIds].sort().join('|'), null, [],
      [{
        code: CODE.BASE_MISMATCH,
        message: `各轨时间基准不一致（${[...baseIds].join('、')}）：不能用新基准坐标绘制旧基准帧，更不能把回放旧帧标成实时`,
        bases: [...baseIds],
      }],
      sides.map((s) => s.trackId), false);
  }
  const base = [...baseIds][0];
  const ref = references?.get?.(base) ?? null;
  if (!ref) {
    return plan('waiting', base, null, [],
      [{ code: CODE.REFERENCE_UNKNOWN, message: `基准 ${base} 缺少参考仪器有效期登记，无法认证对照窗口` }],
      sides.map((s) => s.trackId), false);
  }

  // 2) 窗口确定与有效期覆盖（校验内容时间，不是播放操作时间）。
  let win = window ? normalizeSpan(window, 'window') : null;
  const allAts = sides.flatMap((s) => (s.frames ?? []).map((f) => f.at));
  if (!win && allAts.length) win = [Math.min(...allAts), Math.max(...allAts)];
  if (!win) {
    return plan('waiting', base, ref.interval, [],
      [{ code: CODE.INSUFFICIENT_OVERLAP, message: '没有可比较的采样时刻' }],
      sides.map((s) => s.trackId), false);
  }
  if (!covers(ref.interval, win)) {
    const outside = [];
    if (win[0] < ref.interval[0]) outside.push(`from ${win[0]} < 有效起点 ${ref.interval[0]}`);
    if (win[1] > ref.interval[1]) outside.push(`to ${win[1]} > 有效终点 ${ref.interval[1]}`);
    return plan('blocked', base, ref.interval, [],
      [{ code: CODE.OUTSIDE_VALIDITY, message: `对照窗口 ${win.join('~')} 超出参考仪器 ${base} 有效期 ${ref.interval.join('~')}：${outside.join('；')}` }],
      sides.map((s) => s.trackId), false);
  }

  // 3) 窗口内采样与交叠配对（粒度可能不同，用最大粒度做容差）。
  const inWindow = (frames) => frames.filter((f) => pointInInterval(f.at, win));
  const perSide = sides.map((s) => ({ trackId: s.trackId, frames: inWindow(s.frames ?? []) }));
  for (const side of perSide) {
    if (side.frames.length === 0) missing.push(side.trackId);
  }
  const tol = tolerance ?? Math.max(...sides.map((s) => s.granularity ?? ref.granularity ?? 1));
  const pairs = pairSamples(perSide[0].frames, perSide[1].frames, tol);
  if (perSide.some((s) => s.frames.length === 0)) {
    return plan('waiting', base, ref.interval, pairs,
      [{ code: CODE.INSUFFICIENT_OVERLAP, message: `轨道 ${missing.join('、')} 在窗口 ${win.join('~')} 内没有采样，交叠不足以对照` }],
      missing, false);
  }
  if (pairs.length < minPairs) {
    return plan('waiting', base, ref.interval, pairs,
      [{ code: CODE.INSUFFICIENT_OVERLAP, message: `仅 ${pairs.length} 个同刻配对点，少于要求的 ${minPairs}；需等待所有轨达到同一可比条件` }],
      sides.map((s) => s.trackId), false);
  }

  return plan('ready', base, ref.interval, pairs, [], [], pairs.length >= 2, {
    granularity: ref.granularity, tolerance: tol, window: win,
  });
}

function plan(status, base, commonValid, pairs, reasons, missing, canDrawChange = false, extra = {}) {
  return {
    status, // ready | waiting | blocked
    comparable: status === 'ready',
    mayDraw: status === 'ready',
    canDrawChange,
    base,
    commonValid,
    pairs,
    pairedCount: pairs.length,
    reasons,
    missing,
    ...extra,
  };
}

/**
 * 单轨独立读数 / 独立历史视图评估：不要求与他轨同基，
 * 但仍需明确基准、参考有效期覆盖内容窗口、至少一个采样。
 * 该读数可以在对照屏被闸门挡住时继续展示（任务书“能够独立解释的一块读数可继续展示”）。
 */
export function evaluateSingleTrack({ side, window = null, references, minSamples = 1 }) {
  const frames = side.frames ?? [];
  const base = side.baseId ?? frames.map((f) => f.base).find(Boolean) ?? null;
  if (!base) {
    return {
      status: 'waiting', comparable: false, mayDraw: true, canDrawChange: frames.length >= 2,
      base: null, commonValid: null, pairs: [], pairedCount: frames.length,
      reasons: [{ code: CODE.BASE_UNRESOLVED, message: `单轨 ${side.trackId} 缺少时间基准，旧盒仅有时刻/编号时需由配置补 base` }],
      missing: [side.trackId],
    };
  }
  const ref = references?.get?.(base) ?? null;
  if (!ref) {
    return {
      status: 'waiting', comparable: false, mayDraw: true, canDrawChange: frames.length >= 2,
      base, commonValid: null, pairs: [], pairedCount: frames.length,
      reasons: [{ code: CODE.REFERENCE_UNKNOWN, message: `单轨基准 ${base} 缺少参考仪器有效期登记` }],
      missing: [side.trackId],
    };
  }
  const win = window ? normalizeSpan(window, 'window')
    : frames.length ? [Math.min(...frames.map((f) => f.at)), Math.max(...frames.map((f) => f.at))] : null;
  if (!win) {
    return {
      status: 'waiting', comparable: false, mayDraw: false, canDrawChange: false, base, commonValid: ref.interval,
      pairs: [], pairedCount: 0, reasons: [{ code: CODE.INSUFFICIENT_OVERLAP, message: `单轨 ${side.trackId} 没有采样` }], missing: [side.trackId],
    };
  }
  const inside = frames.filter((f) => pointInInterval(f.at, win) && pointInInterval(f.at, ref.interval));
  if (!covers(ref.interval, win)) {
    return {
      status: 'blocked', comparable: false, mayDraw: false, canDrawChange: false, base, commonValid: ref.interval,
      pairs: [], pairedCount: inside.length,
      reasons: [{ code: CODE.OUTSIDE_VALIDITY, message: `单轨窗口 ${win.join('~')} 超出 ${base} 参考有效期 ${ref.interval.join('~')}（历史原点不同不可拼接）` }],
      missing: [side.trackId],
    };
  }
  if (inside.length < minSamples) {
    return {
      status: 'waiting', comparable: false, mayDraw: true, canDrawChange: inside.length >= 2, base, commonValid: ref.interval,
      pairs: [], pairedCount: inside.length,
      reasons: [{ code: CODE.INSUFFICIENT_OVERLAP, message: `单轨 ${side.trackId} 窗口内有效采样不足 ${minSamples}` }],
      missing: [side.trackId],
    };
  }
  return {
    status: 'ready', comparable: true, mayDraw: true, canDrawChange: inside.length >= 2,
    base, commonValid: ref.interval,
    pairs: inside.map((f) => ({ t: f.at, left: samplePointLite(f), right: null })),
    pairedCount: inside.length, reasons: [], missing: [], window: win,
  };
}

function samplePointLite(frame) {
  return { frameId: frame.id, at: frame.at, value: frame.value ?? frame.readings?.[frame.metric] ?? null, metric: frame.metric ?? null };
}

/**
 * 标签一致性检查：声称 live 的一侧不得只由 archive 帧构成。
 * 防止“右屏新基准 + 左屏旧回放帧标作实时”的伪对照。
 */
export function checkLabelConsistency(sides) {
  const violations = [];
  for (const side of sides) {
    if (side.declaredMode === 'live') {
      const sources = new Set((side.frames ?? []).map((f) => f.source).filter(Boolean));
      if (sources.size > 0 && ![...sources].includes('live')) {
        violations.push({
          code: CODE.LABEL_CONTRADICTION,
          trackId: side.trackId,
          message: `轨道 ${side.trackId} 被标为实时，但所用帧来源全部是 archive（回放），禁止以实时名义绘制`,
        });
      }
    }
  }
  return violations;
}
