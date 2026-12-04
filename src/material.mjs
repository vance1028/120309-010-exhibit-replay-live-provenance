// 现场资料 / 合成展位资料装载器。
// 资料 schema 见 README.md：frames / points / views / players / tickets /
// shows / assets / mounts / tracks / references。

import { TimeReference } from './timebase.mjs';
import { createProject } from './showflow.mjs';
import { makeClip, seedClaimedClip, MODE_LABEL } from './clips.mjs';

/**
 * @param {import('./engine.mjs').Engine} engine
 * @param {object} data 资料 JSON
 * @param {object} [opts]
 * @param {string} [opts.source='material'] 来源标记
 * @param {boolean} [opts.includeFrames=true] 是否导入 frames（HTTP 实时拉取时可关闭）
 */
export function loadMaterial(engine, data, opts = {}) {
  const source = opts.source ?? 'material';
  const counts = { references: 0, assets: 0, boxConfigs: 0, tracks: 0, views: 0, projects: 0, mounts: 0, reports: 0, frames: 0, tickets: 0, clips: 0 };
  const warnings = [];

  // 1) 参考仪器有效期
  for (const r of data.references ?? []) {
    engine.references.set(r.id, new TimeReference({
      id: r.id, interval: r.interval, granularity: r.granularity ?? 1,
      origin: r.origin ?? `origin:${r.id}`, note: r.note ?? '',
    }));
    counts.references++;
  }

  // 2) 物理资产（播放机能力）
  for (const a of data.assets ?? []) {
    engine.fleet.registerAsset({ id: a.id, portable: a.portable === true, kind: a.kind });
    counts.assets++;
  }

  // 3) 盒子配置有效起止（旧盒缺 base 帧据此补位置配置）
  for (const p of data.points ?? []) {
    engine.boxConfigs.push({ box: p.box, boot: p.boot ?? null, base: p.base, span: [p.span[0], p.span[1]] });
    counts.boxConfigs++;
  }

  // 4) 显示轨与可播放回放片段绑定
  for (const t of data.tracks ?? []) {
    engine.tracks.set(t.id, {
      id: t.id,
      metric: t.metric ?? null,
      archiveFrameIds: t.archives ?? [],
    });
    counts.tracks++;
  }

  // 5) 逻辑视图（combined 决定是否要求共用 base）
  for (const v of data.views ?? []) {
    engine.views.set(v.id, { id: v.id, tracks: v.tracks ?? [], combined: v.combined === true });
    counts.views++;
  }

  // 6) 场次项目
  const declaredShowIds = new Set((data.shows ?? []).map((s) => s.id));
  for (const s of data.shows ?? []) {
    const project = createProject({
      id: s.id, name: s.name ?? `展位项目 ${s.id}`,
      kind: s.kind ?? 'large', views: s.views ?? [],
      archiveRule: s.archiveRule ?? 'same-base', viewerRule: s.viewerRule ?? 'readable',
      liveScreens: s.liveScreens ?? ['left', 'right'], liveBase: s.liveBase ?? null,
    }, s.createdAt ?? 0);
    project.status = 'running';
    project.startedAt = s.startedAt ?? 0;
    engine.projects.set(project.id, project);
    counts.projects++;
  }

  // 7) 真实架位挂载（先于播放器播报，供 asset 链接）
  for (const m of data.mounts ?? []) {
    try {
      engine.fleet.addMount({
        id: m.id ?? `mount-${m.show}-${m.screen}-${m.asset}`,
        showId: m.show, screen: m.screen, assetId: m.asset,
        rack: m.rack ?? `${m.show}/${m.screen}（资料挂载）`,
        span: m.span, source: m.source ?? null, note: m.note ?? null,
      });
      counts.mounts++;
      if (!declaredShowIds.has(m.show)) {
        // 挂载引用了未在 shows 声明的流动场次（如资料中的 z）：建立轻量项目记录
        if (!engine.projects.has(m.show)) {
          const stub = createProject({ id: m.show, name: `${m.show}（资料挂载场次）`, kind: 'mobile', views: [] }, m.span[0]);
          stub.status = 'running';
          engine.projects.set(m.show, stub);
          counts.projects++;
        }
      }
    } catch (error) {
      warnings.push({ stage: 'mounts', id: m.id ?? `${m.show}/${m.screen}`, code: error.code, message: error.message });
    }
  }

  // 8) 播放器缓存 / 实际显示播报
  for (const p of data.players ?? []) {
    try {
      engine.fleet.recordReport({
        id: p.id, screen: p.screen, assetId: p.asset ?? null, portable: p.portable,
        kind: p.kind, source: p.source, base: p.base, at: p.at,
        packageId: p.packageId ?? null, trackId: p.trackId ?? null,
        temporary: p.temporary === true, origin: 'material', showId: p.show ?? null,
      });
      counts.reports++;
    } catch (error) {
      warnings.push({ stage: 'players', id: p.id, code: error.code, message: error.message });
    }
  }

  // 9) 观测帧（批量导入不做晚到分类）
  if (opts.includeFrames !== false) {
    for (const f of data.frames ?? []) {
      const r = engine.store.ingest(f, { bulk: true, source });
      if (!r.duplicate) counts.frames++;
      for (const w of r.warnings) warnings.push({ stage: 'frames', id: f.id, ...w });
    }
  }

  // 10) 观众已实领剪辑凭证 → 还原为 claimed 剪辑快照
  for (const t of data.tickets ?? []) {
    try {
      const view = engine.views.get(t.view);
      const showId = (data.shows ?? []).find((s) => (s.views ?? []).includes(t.view))?.id
        ?? [...engine.projects.values()].find((p) => p.views.includes(t.view))?.id ?? null;
      const trackIds = view?.tracks ?? [];
      const frameIds = trackIds.flatMap((tid) => engine.tracks.get(tid)?.archiveFrameIds ?? []);
      const frames = engine.store.byIds(frameIds);
      const ats = frames.map((f) => f.at);
      const range = ats.length ? { from: Math.min(...ats), to: Math.max(...ats) } : null;
      const clip = makeClip({
        id: `clip-from-ticket-${t.id}`,
        showId, viewId: t.view,
        title: `观众实领剪辑 ${t.id}（${t.view} / ${t.base ?? '无基准'}）`,
        mode: 'independent',
        label: `${MODE_LABEL.independent}；资料凭证 source=${t.source ?? 'unknown'} base=${t.base ?? '?'}`,
        base: t.base ?? null, range,
        sides: trackIds.map((tid) => ({ trackId: tid, baseId: t.base ?? null })),
        at: t.at,
      });
      clip.provenanceSource = t.source ?? null;
      engine.clips.set(clip.id, clip);
      seedClaimedClip(clip, { ticketId: t.id, audienceId: t.audienceId ?? 'field-audience', at: t.at });
      engine.tickets.set(t.id, {
        id: t.id, clipId: clip.id, view: t.view, source: t.source, base: t.base,
        kind: t.kind ?? 'collected', at: t.at, version: 1,
      });
      counts.tickets++;
      counts.clips++;
    } catch (error) {
      warnings.push({ stage: 'tickets', id: t.id, code: error.code, message: error.message });
    }
  }

  engine.event('material.loaded', { source, counts, warnings: warnings.length });
  return { source, counts, warnings };
}
