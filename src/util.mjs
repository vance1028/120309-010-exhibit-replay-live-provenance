import { createHash, randomUUID } from 'node:crypto';

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

export function uid(prefix) {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

export function stableDigest(value) {
  const json = JSON.stringify(value, (_k, v) => (v === undefined ? null : v));
  return createHash('sha256').update(json, 'utf8').digest('hex').slice(0, 16);
}

/** 闭区间交集；无交集返回 null。所有时间轴均为逻辑整数刻。 */
export function intervalIntersection(a, b) {
  const from = Math.max(a[0], b[0]);
  const to = Math.min(a[1], b[1]);
  return from <= to ? [from, to] : null;
}

export function intervalLength(span) {
  return Math.max(0, span[1] - span[0]);
}

export function pointInInterval(t, span) {
  return Number.isFinite(t) && t >= span[0] && t <= span[1];
}

/** outer 是否完整覆盖 inner（端点闭区间）。 */
export function covers(outer, inner) {
  return inner[0] >= outer[0] && inner[1] <= outer[1];
}

export function normalizeSpan(span, name = 'span') {
  if (!Array.isArray(span) || span.length !== 2 ||
      !Number.isFinite(span[0]) || !Number.isFinite(span[1]) || span[0] > span[1]) {
    throw new Error(`参数 ${name} 必须是 [from, to] 且 from <= to`);
  }
  return [Number(span[0]), Number(span[1])];
}

export function sortByAt(frames) {
  return [...frames].sort((a, b) => (a.at - b.at) || String(a.id).localeCompare(String(b.id)));
}

/**
 * 同侧采样按时间最近邻配对（同一时间基准内）。
 * tolerance 为允许的最大时间差（默认 0，即同刻配对；粒度不同时可传入粒度）。
 * 返回 [{t, left, right, delta}]，每侧样本至多使用一次。
 */
export function pairSamples(leftFrames, rightFrames, tolerance = 0) {
  const L = sortByAt(leftFrames);
  const R = sortByAt(rightFrames);
  const usedR = new Set();
  const pairs = [];
  for (const l of L) {
    let best = -1;
    let bestDist = Infinity;
    R.forEach((r, i) => {
      if (usedR.has(i)) return;
      const d = Math.abs(r.at - l.at);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    if (best >= 0 && bestDist <= tolerance) {
      usedR.add(best);
      pairs.push({
        t: l.at,
        delta: R[best].at - l.at,
        left: samplePoint(l),
        right: samplePoint(R[best]),
      });
    }
  }
  return pairs.sort((a, b) => a.t - b.t);
}

function samplePoint(frame) {
  return {
    frameId: frame.id,
    at: frame.at,
    value: frame.value ?? frame.readings?.[frame.metric] ?? frame.reading ?? null,
    metric: frame.metric ?? null,
    source: frame.source ?? null,
    base: frame.base ?? null,
  };
}

export function deepFreeze(object) {
  if (object && typeof object === 'object' && !Object.isFrozen(object)) {
    Object.values(object).forEach(deepFreeze);
    Object.freeze(object);
  }
  return object;
}

export function ok(result) {
  return { ok: true, result };
}
