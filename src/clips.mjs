// 演示剪辑的发布生命周期与观众实领凭证。
//
// 状态机：
//   draft ──check──► ready ──publish──► sent ──audience.claim──► claimed
//     │                │                    │
//     └── check 缺轨 ──► delayed（查明画面缺轨后延迟发；补齐后可重新 check/publish）
//
// 已发出（sent/claimed）的剪辑只能追加补注/更正，永不改写已发布版本；
// 观众实领后，凭 ticket 可打开“当时的时间范围 + 版本”快照。
// 更正已发布演示剪辑时：补注留痕；若内容被晚到校对改变，另起不可变新版本，
// 旧领取凭证仍指向旧版本。

import { CODE, DomainError } from './errors.mjs';
import { compareTracks, checkLabelConsistency, evaluateSingleTrack } from './timebase.mjs';
import { stableDigest, uid } from './util.mjs';

export const CLIP_STATUS = Object.freeze({
  DRAFT: 'draft',
  READY: 'ready',
  DELAYED: 'delayed',
  SENT: 'sent',
  CLAIMED: 'claimed',
});

export const MODE_LABEL = Object.freeze({
  live: '实况（合成观测盒）',
  replay: '演示回放（合成资料，非现场实时证据）',
  independent: '独立历史视图（单轨，不暗示与他侧同刻）',
});

export function makeClip(spec) {
  const mode = ['live', 'replay', 'independent'].includes(spec.mode) ? spec.mode : 'replay';
  return {
    id: spec.id ?? uid('clip'),
    showId: spec.showId,
    viewId: spec.viewId ?? null,
    title: spec.title ?? '未命名剪辑',
    mode,
    label: spec.label ?? MODE_LABEL[mode],
    base: spec.base ?? null,
    range: spec.range ?? null, // {from,to} 内容时间范围（基准坐标）
    sides: (spec.sides ?? []).map((s) => ({
      trackId: s.trackId,
      baseId: s.baseId ?? s.base ?? spec.base ?? null,
      frameIds: s.frameIds ?? null, // 显式帧；缺省时按 track 登记的 archives 解析
      granularity: s.granularity ?? null,
      declaredMode: s.declaredMode ?? mode,
    })),
    status: CLIP_STATUS.DRAFT,
    delayReason: null,
    missingTracks: [],
    evaluation: null,
    versions: [], // 不可变版本快照
    currentVersion: 0,
    sentAt: null,
    sentTo: [],
    claims: [], // {ticketId, audienceId, at, version}
    annotations: [], // {id,at,kind:'note'|'addendum'|'correction',text,by,appliesToVersion,evidenceFrameIds}
    createdAt: spec.at ?? null,
    updatedAt: spec.at ?? null,
  };
}

/** 解析一条 side 的实际帧。 */
export function resolveSideFrames(side, ctx) {
  const { store, tracks } = ctx;
  if (Array.isArray(side.frameIds) && side.frameIds.length) {
    return store.byIds(side.frameIds);
  }
  const track = tracks.get(side.trackId);
  if (track?.archiveFrameIds?.length) return store.byIds(track.archiveFrameIds);
  return [];
}

/** 评估剪辑是否达到可发布的可比条件；结果挂到 clip.evaluation 并返回。 */
export function evaluateClip(clip, ctx, { minPairs = 1 } = {}) {
  const sides = clip.sides.map((side) => ({
    ...side,
    frames: resolveSideFrames(side, ctx),
  }));
  const window = clip.range ? [clip.range.from, clip.range.to] : null;
  const plan = sides.length === 1
    ? evaluateSingleTrack({ side: sides[0], window, references: ctx.references })
    : compareTracks({ sides, window, references: ctx.references, minPairs });
  const labelViolations = checkLabelConsistency(sides);
  const evaluation = {
    at: ctx.at ?? null,
    status: plan.status,
    comparable: plan.comparable,
    mayDraw: plan.mayDraw,
    canDrawChange: plan.canDrawChange,
    base: plan.base,
    commonValid: plan.commonValid,
    pairs: plan.pairs,
    pairedCount: plan.pairedCount,
    reasons: [...plan.reasons, ...labelViolations.map((v) => ({ code: v.code, message: v.message, trackId: v.trackId }))],
    missing: plan.missing,
  };
  clip.evaluation = evaluation;
  clip.updatedAt = ctx.at ?? clip.updatedAt;
  if (evaluation.status === 'ready' && labelViolations.length === 0) {
    if (clip.status === CLIP_STATUS.DRAFT || clip.status === CLIP_STATUS.DELAYED) clip.status = CLIP_STATUS.READY;
    clip.delayReason = null;
    clip.missingTracks = [];
  } else if (clip.status === CLIP_STATUS.DRAFT || clip.status === CLIP_STATUS.READY) {
    clip.status = CLIP_STATUS.DRAFT;
  }
  return evaluation;
}

function snapshot(clip, at, extra = {}) {
  const payload = {
    clipId: clip.id,
    version: clip.currentVersion + 1,
    at,
    showId: clip.showId,
    viewId: clip.viewId,
    title: clip.title,
    mode: clip.mode,
    label: clip.label,
    base: clip.base,
    range: clip.range ? { ...clip.range } : null,
    sides: clip.sides.map((s) => ({ trackId: s.trackId, baseId: s.baseId, frameIds: s.frameIds })),
    evaluationDigest: clip.evaluation ? stableDigest({
      base: clip.evaluation.base, range: clip.range, pairs: clip.evaluation.pairs.map((p) => p.t),
    }) : null,
    ...extra,
  };
  payload.digest = stableDigest(payload);
  clip.currentVersion = payload.version;
  clip.versions.push(payload);
  return payload;
}

/** 查明缺轨 / 条件不足后延迟发出（未真正发出的剪辑）。 */
export function delayClip(clip, { at, reason, evaluation } = {}) {
  const ev = evaluation ?? clip.evaluation;
  clip.status = CLIP_STATUS.DELAYED;
  clip.delayReason = reason ?? (ev?.reasons.map((r) => r.message).join('；') ?? '画面缺轨或未达同一可比条件');
  clip.missingTracks = ev?.missing ?? [];
  clip.updatedAt = at ?? clip.updatedAt;
  return clip;
}

/** 真正发出剪辑：生成不可变 v1 快照。拒绝把未就绪剪辑直接发出。 */
export function publishClip(clip, { at, sentTo = [], force = false } = {}) {
  if (clip.status === CLIP_STATUS.SENT || clip.status === CLIP_STATUS.CLAIMED) {
    throw new DomainError(CODE.CLIP_NOT_READY, `剪辑 ${clip.id} 已发出（v${clip.currentVersion}），更正请走补注/新版本`, {
      clipId: clip.id, status: clip.status,
    });
  }
  const ev = clip.evaluation;
  if (!force && (!ev || ev.status !== 'ready' || ev.reasons.length > 0)) {
    delayClip(clip, { at });
    throw new DomainError(CODE.CLIP_NOT_READY,
      `剪辑 ${clip.id} 未达可比条件，已置为延迟发布：${clip.delayReason}`,
      { clipId: clip.id, status: clip.status, missingTracks: clip.missingTracks, reasons: ev?.reasons ?? [] });
  }
  const version = snapshot(clip, at, { sentTo });
  clip.status = CLIP_STATUS.SENT;
  clip.sentAt = at ?? clip.sentAt;
  clip.sentTo = sentTo;
  clip.updatedAt = at ?? clip.updatedAt;
  return { clip, version };
}

/** 观众实际扫描领取（必须针对已发出版本）。 */
export function claimClip(clip, { ticketId, audienceId, at, version = null }) {
  if (clip.status !== CLIP_STATUS.SENT && clip.status !== CLIP_STATUS.CLAIMED) {
    throw new DomainError(CODE.CLIP_NOT_SENT, `剪辑 ${clip.id} 尚未真正发出，不能产生观众实领`, { clipId: clip.id, status: clip.status });
  }
  const ver = version ?? clip.currentVersion;
  if (!clip.versions.some((v) => v.version === ver)) {
    throw new DomainError(CODE.NOT_FOUND, `剪辑 ${clip.id} 不存在版本 v${ver}`);
  }
  const claim = { ticketId, audienceId: audienceId ?? 'anonymous-audience', at: at ?? null, version: ver, claimedRange: clip.range ? { ...clip.range } : null };
  clip.claims.push(claim);
  clip.status = CLIP_STATUS.CLAIMED;
  clip.updatedAt = at ?? clip.updatedAt;
  return claim;
}

/** 已发剪辑的补注 / 更正留痕；不修改任何已发布快照。 */
export function annotateClip(clip, { at, text, kind = 'addendum', by = 'editor', evidenceFrameIds = [], appliesToVersion = null }) {
  if (clip.status !== CLIP_STATUS.SENT && clip.status !== CLIP_STATUS.CLAIMED) {
    throw new DomainError(CODE.CLIP_NOT_SENT, `剪辑 ${clip.id} 尚未发出，无需补注（请先发布）`, { clipId: clip.id });
  }
  if (typeof text !== 'string' || !text.trim()) {
    throw new DomainError(CODE.BAD_REQUEST, '补注文本不能为空');
  }
  const note = {
    id: uid('note'),
    at: at ?? clip.updatedAt,
    kind: ['note', 'addendum', 'correction'].includes(kind) ? kind : 'addendum',
    text: text.trim(),
    by,
    appliesToVersion: appliesToVersion ?? clip.currentVersion,
    evidenceFrameIds,
  };
  clip.annotations.push(note);
  clip.updatedAt = note.at;
  return note;
}

/**
 * 更正已发布演示剪辑：
 * - 始终追加 correction 补注（已领凭证可见说明）；
 * - 若提供 correctedSides / correctedRange（例如晚到实况校对后数值修订），
 *   生成新不可变版本，旧领取仍打开旧版本。
 */
export function correctClip(clip, { at, text, by = 'editor', evidenceFrameIds = [], corrected = null }) {
  const note = annotateClip(clip, { at, text: `【更正】${text}`, kind: 'correction', by, evidenceFrameIds });
  let newVersion = null;
  if (corrected) {
    if (corrected.range) clip.range = corrected.range;
    if (Array.isArray(corrected.sides)) clip.sides = corrected.sides;
    if (corrected.title) clip.title = corrected.title;
    // 重新评估并固化新版本
    if (clip.evaluation) clip.evaluation = { ...clip.evaluation };
    newVersion = snapshot(clip, at, { correctionNoteId: note.id, correctedFromVersion: note.appliesToVersion });
    clip.currentVersion = newVersion.version;
  }
  clip.updatedAt = at ?? clip.updatedAt;
  return { note, newVersion };
}

/** 资料导入：把已有观众实领凭证（inputs.tickets）还原为已领取的不可变 v1 剪辑。 */
export function seedClaimedClip(clip, { ticketId, audienceId = 'field-audience', at }) {
  const payload = {
    clipId: clip.id,
    version: 1,
    at: at ?? clip.createdAt,
    showId: clip.showId,
    viewId: clip.viewId,
    title: clip.title,
    mode: clip.mode,
    label: clip.label,
    base: clip.base,
    range: clip.range ? { ...clip.range } : null,
    sides: clip.sides.map((s) => ({ trackId: s.trackId, baseId: s.baseId, frameIds: s.frameIds })),
    seededFromTicket: ticketId,
  };
  payload.digest = stableDigest(payload);
  clip.currentVersion = 1;
  clip.versions.push(payload);
  clip.status = CLIP_STATUS.CLAIMED;
  clip.sentAt = at ?? clip.createdAt;
  clip.claims.push({ ticketId, audienceId, at: at ?? null, version: 1, claimedRange: clip.range ? { ...clip.range } : null });
  return clip;
}

/** 打开观众凭票对应的“当时时间范围 + 版本”。 */
export function openClaimSnapshot(clip, ticketId) {
  const claim = clip.claims.find((c) => c.ticketId === ticketId);
  if (!claim) throw new DomainError(CODE.NOT_FOUND, `剪辑 ${clip.id} 上找不到领取凭证 ${ticketId}`);
  const version = clip.versions.find((v) => v.version === claim.version) ?? null;
  return {
    clipId: clip.id,
    ticketId,
    audienceId: claim.audienceId,
    claimedAt: claim.at,
    version: claim.version,
    range: claim.claimedRange ?? clip.range,
    versionSnapshot: version,
    currentVersion: clip.currentVersion,
    annotationsAfterClaim: clip.annotations.filter((n) => (n.at ?? -Infinity) >= (claim.at ?? -Infinity)),
    allAnnotations: clip.annotations,
  };
}

export function clipToJSON(clip) {
  return structuredClone(clip);
}

export function clipFromJSON(json) {
  return json; // 已是纯数据
}
