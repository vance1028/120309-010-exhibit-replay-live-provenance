// 展示项目（场次）生命周期与“下一场准备”闸门。
//
// 核心纪律：
// - 上一场尚未收到多屏真实实显时，允许开启下一场准备；
// - 但系统绝不能因此把前一场的 endAt / 归档结果写成已完成；
// - 场次完成必须有明确的归档交接（接受完整对照或延后保留断点）与编辑收尾 attestation；
//   多屏实况未确认时，只有显式声明“以回放收场”才允许完成。

import { CODE, DomainError } from './errors.mjs';
import { uid } from './util.mjs';

export const SHOW_STATUS = Object.freeze({
  PREPARING: 'preparing',
  RUNNING: 'running',
  REPLAY: 'replay-mode',
  COMPLETED: 'completed',
});

export function createProject(spec, at = 0) {
  if (!spec?.id) throw new DomainError(CODE.BAD_REQUEST, '新项目需要 id');
  return {
    id: spec.id,
    name: spec.name ?? `展示项目 ${spec.id}`,
    kind: ['large', 'mobile', 'dynamic'].includes(spec.kind) ? spec.kind : 'large',
    booth: spec.booth ?? { label: '合成展位（无真实位置）' },
    views: spec.views ?? ['single', 'diff'],
    archiveRule: spec.archiveRule ?? 'same-base',
    viewerRule: spec.viewerRule ?? 'readable',
    status: SHOW_STATUS.PREPARING,
    livePlan: { screens: spec.liveScreens ?? ['left', 'right'], base: spec.liveBase ?? null },
    liveConfirmation: null,
    referenceHistory: [],
    createdAt: at,
    startedAt: null,
    endAt: null,
    completedAt: null,
    attestation: null,
    carriedFrom: spec.carriedFrom ?? null,
    nextPreparationId: null,
    preparationContext: null,
    notes: [],
  };
}

/** 计算场次完成前仍缺什么（不抛错，供编辑台展示）。 */
export function completionBlockers(engine, project, at) {
  const blockers = [];
  if (project.status === SHOW_STATUS.COMPLETED) {
    return [{ code: CODE.SHOW_ALREADY_COMPLETED, message: `场次 ${project.id} 已完成于 t=${project.completedAt}` }];
  }
  const handed = engine.archive.handedForShow(project.id);
  if (handed.length === 0) {
    blockers.push({
      code: CODE.ARCHIVE_NOT_HANDED,
      message: '尚无归档端交接记录：需要归档方接受一段完整对照，或对冲突段做“延后并保留断点”的交接',
    });
  }
  const liveOk = project.liveConfirmation?.confirmed === true;
  if (!liveOk && project.attestation?.kind !== 'replay-final') {
    blockers.push({
      code: CODE.LIVE_NOT_CONFIRMED,
      message: `尚未收到 ${project.livePlan.screens.join('、')} 多屏真实实显；可先确认实况，或由编辑显式声明以清楚标注的统一回放收场（replay-final）`,
      missing: project.liveConfirmation?.missing ?? project.livePlan.screens,
    });
  }
  return blockers;
}

/**
 * 开启下一场准备。即使前一场多屏实显未到也允许；
 * 只建立 preparing 项目与携带上下文，绝不修改前一场的结束时间/归档状态。
 */
export function prepareNextShow(engine, { currentShowId, next, at }) {
  const current = engine.projects.get(currentShowId);
  if (!current) throw new DomainError(CODE.NOT_FOUND, `前一场 ${currentShowId} 不存在`);
  if (!next?.id) throw new DomainError(CODE.BAD_REQUEST, '下一场准备需要 next.id');
  if (engine.projects.has(next.id)) throw new DomainError(CODE.MOUNT_CONFLICT, `场次 ${next.id} 已存在`);

  const blockers = completionBlockers(engine, current, at);
  const nextProject = createProject({ ...next, carriedFrom: currentShowId }, at);
  nextProject.preparationContext = {
    preparedAt: at,
    prevShowId: currentShowId,
    prevStatus: current.status,
    prevEndAt: current.endAt,
    prevLiveConfirmed: current.liveConfirmation?.confirmed === true,
    prevArchiveHanded: engine.archive.handedForShow(currentShowId).map((p) => ({ id: p.id, disposition: p.disposition })),
    openBlockers: blockers,
    note: '下一场可先行准备；前一场的结束与归档结果不得由本操作代填',
  };
  engine.projects.set(nextProject.id, nextProject);
  current.nextPreparationId = nextProject.id;
  engine.event('show.prepare-next', {
    currentShowId, nextShowId: nextProject.id,
    prevStillOpen: current.status !== SHOW_STATUS.COMPLETED,
    openBlockers: blockers.map((b) => b.code),
  });
  return { next: nextProject, previous: current, blockers };
}

/** 完成场次：证据齐备才落 endAt / completedAt。 */
export function completeShow(engine, { showId, at, attestation = null }) {
  const project = engine.projects.get(showId);
  if (!project) throw new DomainError(CODE.NOT_FOUND, `场次 ${showId} 不存在`);
  if (attestation) {
    if (!['live-confirmed', 'replay-final'].includes(attestation.kind)) {
      throw new DomainError(CODE.BAD_REQUEST, '收尾 attestation.kind 必须是 live-confirmed 或 replay-final');
    }
    project.attestation = { ...attestation, at: at ?? engine.clock };
  }
  const blockers = completionBlockers(engine, project, at);
  if (blockers.length) {
    throw new DomainError(CODE.CARRYOVER_OPEN,
      `场次 ${showId} 尚不能标记完成：${blockers.map((b) => b.message).join('；')}`,
      { blockers });
  }
  project.status = SHOW_STATUS.COMPLETED;
  project.endAt = at ?? engine.clock;
  project.completedAt = project.endAt;
  engine.event('show.completed', {
    showId, endAt: project.endAt,
    attestation: project.attestation?.kind ?? null,
    archive: engine.archive.handedForShow(showId).map((p) => p.id),
  });
  return project;
}
