// 展台发布引擎：把接入账本、时间基准闸门、播放器舰队、剪辑、归档与场次流程
// 装配为一个可被 CLI / HTTP / 测试共用的命令总线。所有业务规则都在本模块或
// 其调用的领域模块中强制执行，HTTP 层只做传输。

import { DomainError, CODE } from './errors.mjs';
import { ObservationStore } from './ingest.mjs';
import { PlayerFleet } from './fleet.mjs';
import { ArchiveRegistry } from './archive.mjs';
import { TimeReference, compareTracks, checkLabelConsistency, evaluateSingleTrack } from './timebase.mjs';
import {
  makeClip, evaluateClip, delayClip, publishClip, claimClip,
  annotateClip, correctClip, openClaimSnapshot,
} from './clips.mjs';
import { createProject, prepareNextShow, completeShow, completionBlockers } from './showflow.mjs';
import { uid } from './util.mjs';

export class Engine {
  constructor({ clock = 0 } = {}) {
    this.clock = clock;
    this.store = new ObservationStore();
    this.references = new Map(); // baseId -> TimeReference
    this.boxConfigs = [];
    this.tracks = new Map(); // trackId -> {id, metric, archiveFrameIds}
    this.views = new Map();
    this.projects = new Map();
    this.screens = new Map(); // `${showId}:${screen}` -> ScreenAssignment
    this.savedViews = new Map();
    this.clips = new Map();
    this.tickets = new Map();
    this.fleet = new PlayerFleet();
    this.archive = new ArchiveRegistry();
    this.journal = [];
    this.pullCursors = new Map();
    this.materialSources = [];
  }

  event(type, details = {}) {
    const e = { seq: this.journal.length + 1, at: this.clock, type, ...details };
    this.journal.push(e);
    return e;
  }

  // ---------------------------------------------------------------- 命令总线
  async command(name, args = {}) {
    const handler = this.handlers().get(name);
    if (!handler) throw new DomainError(CODE.COMMAND_UNKNOWN, `未知命令 ${name}`, { known: [...this.handlers().keys()] });
    const at = Number.isFinite(args.at) ? args.at : this.clock;
    if (Number.isFinite(args.at)) this.clock = Math.max(this.clock, args.at);
    return handler(args, at);
  }

  handlers() {
    if (this._handlers) return this._handlers;
    this._handlers = new Map(Object.entries({
      'clock.set': (a) => { this.clock = a.at; return { clock: this.clock }; },

      'project.create': (a, at) => {
        if (this.projects.has(a.id)) throw new DomainError(CODE.MOUNT_CONFLICT, `场次 ${a.id} 已存在`);
        const p = createProject(a, at);
        this.projects.set(p.id, p);
        this.event('project.created', { showId: p.id, kind: p.kind });
        return { project: p };
      },

      'frame.ingest': (a, at) => {
        const r = this.store.ingest(a.record, { arrivedAt: at });
        this.event('frame.ingested', { id: r.frame.id, late: r.late, duplicate: r.duplicate });
        return r;
      },

      // 从本地数据终端（tools/local-site.mjs 的 /observations）分页拉取。
      // cursor 只是传输位置；引擎按帧 id 幂等，重复游标重读不会产生设备动作。
      'feed.pullLocalSite': async (a) => this.pullFromLocalSite(a),

      'reference.exchange': (a, at) => {
        const project = this.requireProject(a.showId);
        if (a.reference) {
          const ref = new TimeReference({
            id: a.reference.id ?? a.toBase,
            interval: a.reference.interval,
            granularity: a.reference.granularity ?? 1,
            origin: a.reference.origin, note: a.reference.note,
          });
          this.references.set(ref.id, ref);
        }
        project.referenceHistory.push({ at, from: a.fromBase ?? null, to: a.toBase, reference: a.reference ? a.reference.id ?? a.toBase : null });
        if (a.liveBase) project.livePlan.base = a.liveBase;
        this.event('reference.exchanged', { showId: a.showId, from: a.fromBase, to: a.toBase, at });
        return { exchanged: true, history: project.referenceHistory };
      },

      'screen.set': (a, at) => this.setScreen(a, at),
      'screen.adoptReports': (a, at) => this.adoptReports(a.showId, at),

      'player.loadPackage': (a, at) => {
        const report = this.fleet.loadPackage({ assetId: a.assetId, package: a.package, at, screen: a.screen });
        this.event('player.package-loaded', { assetId: a.assetId, packageId: a.package?.id, reportId: report.id });
        return { report };
      },
      'player.switchPackage': (a, at) => {
        const r = this.fleet.switchPackage({ assetId: a.assetId, packageId: a.packageId, at, showId: a.showId, screen: a.screen });
        this.event('player.package-switched', { assetId: a.assetId, packageId: a.packageId, reportId: r.report.id });
        return r;
      },
      'player.switchTrack': (a, at) => {
        const r = this.fleet.switchTrack({ assetId: a.assetId, trackId: a.trackId, at, temporary: a.temporary ?? true, version: a.version, showId: a.showId, screen: a.screen, base: a.base ?? null });
        this.event('player.track-switched', { assetId: a.assetId, trackId: a.trackId, reportId: r.report.id, temporary: true });
        return r;
      },
      'show.start': (a, at) => {
        const project = this.requireProject(a.showId);
        project.status = 'running';
        project.startedAt = project.startedAt ?? at;
        this.event('show.started', { showId: a.showId, at });
        return { project: structuredClone(project) };
      },
      'display.replace': (a, at) => {
        const rec = this.fleet.replaceDisplay({ ...a, at });
        this.event('display.replaced', rec);
        return { replacement: rec };
      },
      'device.takeOver': (a, at) => {
        const t = this.fleet.takeOver({ ...a, at });
        this.event('device.takeover', t);
        return { takeover: t };
      },

      'view.saveHistory': (a, at) => this.saveHistoryView(a, at),

      'clip.create': (a, at) => {
        this.requireProject(a.showId);
        const clip = makeClip({ ...a, at });
        this.clips.set(clip.id, clip);
        this.event('clip.created', { clipId: clip.id, showId: a.showId, viewId: a.viewId });
        return { clip };
      },
      'clip.evaluate': (a, at) => {
        const clip = this.requireClip(a.clipId);
        const evaluation = evaluateClip(clip, this.clipContext(at), { minPairs: a.minPairs ?? 1 });
        this.event('clip.evaluated', { clipId: clip.id, status: evaluation.status, paired: evaluation.pairedCount });
        return { clip: structuredClone(clip), evaluation };
      },
      'clip.delay': (a, at) => {
        const clip = this.requireClip(a.clipId);
        evaluateClip(clip, this.clipContext(at));
        delayClip(clip, { at, reason: a.reason });
        this.event('clip.delayed', { clipId: clip.id, reason: clip.delayReason, missing: clip.missingTracks });
        return { clip: structuredClone(clip) };
      },
      'clip.publish': (a, at) => {
        const clip = this.requireClip(a.clipId);
        evaluateClip(clip, this.clipContext(at));
        const result = publishClip(clip, { at, sentTo: a.sentTo ?? [] });
        if (clip.range && clip.base) {
          this.store.sealRange({ base: clip.base, from: clip.range.from, to: clip.range.to, refType: 'clip', refId: clip.id, sealedAt: at });
        }
        this.event('clip.published', { clipId: clip.id, version: result.version.version, sentTo: clip.sentTo });
        return { clip: structuredClone(clip), version: result.version };
      },
      'audience.claim': (a, at) => {
        const clip = this.requireClip(a.clipId);
        const ticketId = a.ticketId ?? uid('tk');
        if (this.tickets.has(ticketId)) throw new DomainError(CODE.MOUNT_CONFLICT, `凭证号 ${ticketId} 已存在`);
        const claim = claimClip(clip, { ticketId, audienceId: a.audienceId ?? 'audience', at, version: a.version ?? null });
        const ticket = { id: ticketId, clipId: clip.id, audienceId: claim.audienceId, at: claim.at, version: claim.version, kind: 'collected' };
        this.tickets.set(ticketId, ticket);
        this.event('audience.claimed', { ticketId, clipId: clip.id, version: claim.version });
        return { ticket, snapshot: openClaimSnapshot(clip, ticketId) };
      },
      'ticket.open': (a) => {
        const ticket = this.tickets.get(a.ticketId);
        if (!ticket) throw new DomainError(CODE.NOT_FOUND, `观众凭证 ${a.ticketId} 不存在`);
        const clip = this.requireClip(ticket.clipId);
        return { ticket, snapshot: openClaimSnapshot(clip, ticket.id) };
      },
      'clip.annotate': (a, at) => {
        const clip = this.requireClip(a.clipId);
        const note = annotateClip(clip, { at, text: a.text, kind: a.kind ?? 'addendum', by: a.by ?? 'editor', evidenceFrameIds: a.evidenceFrameIds ?? [], appliesToVersion: a.appliesToVersion ?? null });
        this.event('clip.annotated', { clipId: clip.id, noteId: note.id, kind: note.kind });
        return { note, clip: structuredClone(clip) };
      },
      'clip.correct': (a, at) => {
        const clip = this.requireClip(a.clipId);
        const result = correctClip(clip, { at, text: a.text, by: a.by ?? 'editor', evidenceFrameIds: a.evidenceFrameIds ?? [], corrected: a.corrected ?? null });
        this.event('clip.corrected', { clipId: clip.id, noteId: result.note.id, newVersion: result.newVersion?.version ?? null });
        return { note: result.note, newVersion: result.newVersion, clip: structuredClone(clip) };
      },

      'archive.build': (a, at) => ({ package: this.archive.build(this, { ...a, at }) }),
      'archive.accept': (a, at) => ({ package: this.archive.accept(this, { ...a, at }) }),
      'archive.defer': (a, at) => ({ package: this.archive.defer(this, { ...a, at }) }),
      'archive.handover': (a, at) => ({ receipt: this.archive.handover(this, { ...a, at }) }),
      'archive.lateAddition': (a, at) => ({ addition: this.archive.addLateAddition(this, { ...a, at }) }),

      'show.prepareNext': (a, at) => prepareNextShow(this, { currentShowId: a.currentShowId, next: a.next, at }),
      'show.confirmLive': (a, at) => this.confirmLive(a.showId, { at, base: a.base ?? this.projects.get(a.showId)?.livePlan.base, screens: a.screens }),
      'show.complete': (a, at) => ({ project: completeShow(this, { showId: a.showId, at, attestation: a.attestation ?? null }) }),
      'show.blockers': (a) => ({ blockers: completionBlockers(this, this.requireProject(a.showId), this.clock) }),

      'situation': (a) => this.situation(a.showId, a.at ?? this.clock),
      'state': () => this.snapshot(),
    }));
    return this._handlers;
  }

  // ---------------------------------------------------------------- 内部装配
  requireProject(id) {
    const p = this.projects.get(id);
    if (!p) throw new DomainError(CODE.NOT_FOUND, `场次 ${id} 不存在`);
    return p;
  }

  requireClip(id) {
    const c = this.clips.get(id);
    if (!c) throw new DomainError(CODE.NOT_FOUND, `剪辑 ${id} 不存在`);
    return c;
  }

  /** 旧盒来件本身只有时刻/编号时，按盒子配置有效起止补当时位置配置 base。 */
  resolveBaseForFrame(frame) {
    if (frame?.base) return frame.base;
    const cfg = this.boxConfigs.find((c) =>
      c.box === frame.box && (c.boot === null || c.boot === undefined || c.boot === frame.boot) &&
      frame.at >= c.span[0] && frame.at <= c.span[1]);
    return cfg?.base ?? null;
  }

  clipContext(at) {
    return { references: this.references, store: this.store, tracks: this.tracks, at };
  }

  setScreen(a, at) {
    this.requireProject(a.showId);
    const key = `${a.showId}:${a.screen}`;
    const prev = this.screens.get(key) ?? {};
    const assignment = {
      ...prev,
      showId: a.showId,
      screen: a.screen,
      mode: a.mode ?? prev.mode ?? 'replay', // live | replay | independent
      base: a.base ?? prev.base ?? null,
      source: a.source ?? (a.mode === 'live' ? 'live' : 'archive'),
      label: a.label ?? null,
      trackId: a.trackId ?? a.screen,
      clipId: a.clipId ?? prev.clipId ?? null,
      sideTrackId: a.sideTrackId ?? prev.sideTrackId ?? null,
      frameIds: a.frameIds ?? prev.frameIds ?? null,
      range: a.range ?? prev.range ?? null,
      updatedAt: at,
    };
    if (!assignment.label) {
      assignment.label = assignment.mode === 'live' ? '实况（合成观测盒）'
        : assignment.mode === 'independent' ? '独立历史视图（单轨，不暗示同刻）'
          : '演示回放（合成资料，非现场实时证据）';
    }
    this.screens.set(key, assignment);
    this.event('screen.set', { showId: a.showId, screen: a.screen, mode: assignment.mode, base: assignment.base, at });
    return { assignment: structuredClone(assignment) };
  }

  /** 从播放器 visible 播报还原屏分配（资料初始态势 / 设备实际切换后采用）。 */
  adoptReports(showId, at) {
    this.requireProject(showId);
    const adopted = [];
    for (const screen of ['left', 'right', 'center']) {
      const reports = [...this.fleet.reports.values()]
        .filter((r) => r.kind === 'visible' && r.screen === screen && r.at <= at)
        .filter((r) => this.fleet.mountForReport(r, this.fleet.mountsForShow(showId)))
        .sort((x, y) => y.at - x.at || y.id.localeCompare(x.id));
      const report = reports[0];
      if (!report) continue;
      const assignment = {
        showId, screen,
        mode: report.source === 'live' ? 'live' : 'replay',
        base: report.base,
        source: report.source,
        label: report.source === 'live' ? '实况（合成观测盒）' : '演示回放（合成资料，非现场实时证据）',
        trackId: report.trackId ?? screen,
        clipId: null, sideTrackId: report.trackId ?? null,
        frameIds: null,
        range: null,
        evidenceReportId: report.id,
        assetId: report.assetId,
        updatedAt: at,
      };
      this.screens.set(`${showId}:${screen}`, assignment);
      adopted.push(assignment);
    }
    this.event('screen.adopted-reports', { showId, at, screens: adopted.map((a) => a.screen) });
    return { adopted: adopted.map((a) => structuredClone(a)) };
  }

  saveHistoryView(a, at) {
    this.requireProject(a.showId);
    const trackIds = a.trackIds ?? [a.trackId ?? a.viewId];
    const frames = this.store.byIds(a.frameIds ?? []);
    // 逐轨做同原点拼接守卫；跨 base 直接拒绝。
    const perTrack = trackIds.map((trackId) => {
      const track = this.tracks.get(trackId);
      const candidate = frames.length ? frames : this.store.byIds(track?.archiveFrameIds ?? []);
      const scoped = a.base ? candidate.filter((f) => !f.base || f.base === a.base) : candidate;
      const bases = new Set(scoped.map((f) => f.base).filter(Boolean));
      if (bases.size > 1) {
        throw new DomainError(CODE.ORIGIN_MISMATCH,
          `保存历史视图 ${a.name ?? a.viewId} 时轨道 ${trackId} 混入不同原点 ${[...bases].join('、')}，即使数值相同也不可拼`, { bases: [...bases] });
      }
      return { trackId, base: a.base ?? [...bases][0] ?? null, frameIds: scoped.map((f) => f.id) };
    });
    const view = {
      id: a.id ?? uid('hview'),
      showId: a.showId,
      viewId: a.viewId ?? null,
      name: a.name ?? `独立历史视图 ${at}`,
      base: a.base ?? perTrack[0]?.base ?? null,
      range: a.range ? { from: a.range.from, to: a.range.to } : null,
      tracks: perTrack,
      granularity: a.granularity ?? null,
      kind: 'independent-history',
      savedAt: at,
      digest: uid('digest'),
    };
    this.savedViews.set(view.id, view);
    this.event('view.history-saved', { viewId: view.id, showId: a.showId, base: view.base, tracks: trackIds });
    return { view: structuredClone(view) };
  }

  confirmLive(showId, { at, base = null, screens = null }) {
    const project = this.requireProject(showId);
    const wantScreens = screens ?? project.livePlan.screens ?? ['left', 'right'];
    const wantBase = base ?? project.livePlan.base;
    const evidence = this.fleet.liveEvidence(showId, { at, base: wantBase, screens: wantScreens });
    project.liveConfirmation = {
      confirmed: evidence.confirmed,
      at,
      base: wantBase,
      evidence: evidence.evidence,
      missing: evidence.missing,
    };
    if (!evidence.confirmed) {
      this.event('show.live-confirm-rejected', { showId, at, missing: evidence.missing });
      throw new DomainError(CODE.LIVE_NOT_CONFIRMED,
        `多屏真实实显尚未齐备，不能确认实时：${evidence.missing.map((m) => `${m.screen}（${m.reason}）`).join('；')}`,
        { confirmation: project.liveConfirmation });
    }
    project.status = 'running';
    this.event('show.live-confirmed', { showId, at, screens: evidence.evidence.map((e) => e.screen), base: wantBase });
    return { confirmation: project.liveConfirmation };
  }

  /** 逻辑轨 id → 本场物理屏（left/right/center）。 */
  screenForTrack(showId, trackId, screens = null) {
    if (trackId === 'left' || trackId === 'right' || trackId === 'center') return trackId;
    const feeds = screens ?? {
      left: this.screenFeed(showId, 'left'),
      right: this.screenFeed(showId, 'right'),
    };
    for (const screen of ['left', 'right']) {
      const a = feeds[screen]?.assignment;
      if (a && (a.trackId === trackId || a.sideTrackId === trackId)) return screen;
    }
    if (/left$|-left|^left/i.test(trackId)) return 'left';
    if (/right$|-right|^right/i.test(trackId)) return 'right';
    return trackId;
  }

  /** 解析某屏当前喂给对照的帧集合。 */
  screenFeed(showId, screen, at = this.clock) {
    const key = `${showId}:${screen}`;
    const assignment = this.screens.get(key) ?? null;
    const showMounts = this.fleet.mountsForShow(showId);
    const reports = [...this.fleet.reports.values()]
      .filter((r) => r.kind === 'visible' && r.screen === screen && r.at <= at)
      .filter((r) => r.showId === showId || Boolean(this.fleet.mountForReport(r, showMounts)))
      .sort((x, y) => y.at - x.at || y.id.localeCompare(x.id));
    const report = reports[0] ?? null;
    let frames = [];
    if (assignment) {
      if (assignment.frameIds?.length) frames = this.store.byIds(assignment.frameIds);
      else if (assignment.clipId && this.clips.has(assignment.clipId)) {
        const clip = this.clips.get(assignment.clipId);
        const side = clip.sides.find((s) => s.trackId === (assignment.sideTrackId ?? assignment.trackId)) ?? clip.sides[0];
        if (side) frames = evaluateClipFrames(side, this);
      } else {
        const trackId = assignment.trackId ?? screen;
        const track = this.tracks.get(trackId);
        frames = track ? this.store.byIds(track.archiveFrameIds) : [];
        if (assignment.base) {
          const filtered = frames.filter((f) => !f.base || f.base === assignment.base);
          if (filtered.length) frames = filtered;
          else frames = this.store.all().filter((f) => f.base === assignment.base && (!assignment.source || f.source === assignment.source));
        }
      }
    }
    return { assignment: assignment ? structuredClone(assignment) : null, report: report ? structuredClone(report) : null, frames: structuredClone(frames) };
  }

  /**
   * 三屏态势：左/右各屏独立读数 + 中屏对照闸门 + 等待组 + 实况确认 + 完成阻塞。
   */
  situation(showId, at = this.clock) {
    const project = this.projects.get(showId);
    if (!project) throw new DomainError(CODE.NOT_FOUND, `场次 ${showId} 不存在`);
    const screens = {};
    for (const screen of ['left', 'right', 'center']) {
      if (screen === 'center') continue;
      screens[screen] = this.screenFeed(showId, screen, at);
      const iv = this.fleet.deriveIntervals(showId, { upTo: at })
        .filter((i) => i.screen === screen && i.start <= at)
        .sort((a, b) => b.start - a.start)[0] ?? null;
      screens[screen].activeInterval = iv;
      screens[screen].mountNow = this.fleet.mounts.filter((m) => m.showId === showId && m.screen === screen && at >= m.span[0] && at <= m.span[1]);
    }

    // 中屏：优先取本场声明的 combined 视图；轨 id 经 screenForTrack 映射到物理屏。
    const allViews = [...this.views.values()];
    const diffView = allViews.find((v) => v.combined && project.views.includes(v.id))
      ?? allViews.find((v) => v.combined)
      ?? this.views.get('diff')
      ?? null;
    const comparisonSides = (diffView?.tracks ?? ['left', 'right']).map((trackId) => {
      const screen = this.screenForTrack(showId, trackId, screens);
      const feed = screens[screen] ?? this.screenFeed(showId, screen, at);
      const assignment = feed.assignment;
      return {
        trackId,
        baseId: assignment?.base ?? feed.report?.base ?? null,
        frames: feed.frames,
        granularity: this.tracks.get(trackId) ? null : null,
        declaredMode: assignment?.mode ?? (feed.report?.source === 'live' ? 'live' : 'replay'),
      };
    });
    const window = comparisonWindow(comparisonSides);
    const decision = compareTracks({ sides: comparisonSides, window, references: this.references });
    const labelViolations = checkLabelConsistency(comparisonSides);
    const center = {
      viewId: diffView?.id ?? 'diff',
      mayDraw: decision.mayDraw && labelViolations.length === 0,
      canDrawChange: decision.canDrawChange && labelViolations.length === 0,
      status: labelViolations.length ? 'blocked' : decision.status,
      decision: { ...decision, reasons: [...decision.reasons, ...labelViolations] },
      sides: comparisonSides.map((s) => ({ trackId: s.trackId, baseId: s.baseId, frameCount: s.frames.length, declaredMode: s.declaredMode })),
      renderPairs: decision.pairs.map((p) => ({ ...p, left: { ...p.left }, right: { ...p.right } })),
      deniedReason: !decision.mayDraw || labelViolations.length
        ? [...decision.reasons, ...labelViolations].map((r) => r.message).join('；')
        : null,
    };

    // 非 combined 视图（如 single）：独立读数可继续展示。
    const independent = [];
    for (const view of this.views.values()) {
      if (view.combined || !project.views.includes(view.id)) continue;
      for (const trackId of view.tracks) {
        const screen = this.screenForTrack(showId, trackId, screens);
        const feed = screens[screen] ?? this.screenFeed(showId, screen, at);
        const side = { trackId, baseId: feed.assignment?.base ?? feed.report?.base ?? null, frames: feed.frames, declaredMode: feed.assignment?.mode };
        const ev = evaluateSingleForSituation(side, this.references);
        independent.push({ viewId: view.id, trackId, ...ev, label: feed.assignment?.label ?? null });
      }
    }

    // 编辑队列：哪一组共同画面还在等待所有轨达到同一可比条件。
    const awaitingGroups = [];
    if (!center.mayDraw) {
      awaitingGroups.push({
        group: `combined:${center.viewId}`,
        kind: 'combined-comparison',
        tracks: (diffView?.tracks ?? ['left', 'right']),
        status: center.status,
        waitingFor: center.decision.missing.length ? center.decision.missing : (center.decision.status === 'blocked' ? ['统一基准 / 统一来源口径'] : ['所有轨达到同一可比条件']),
        reasons: center.decision.reasons,
        actionHint: center.status === 'blocked' && center.decision.base?.includes?.('|')
          ? '将冲突片段改为统一回放（各轨同一 archive base 并清楚标注），或把各屏实际切到同一新基准实况'
          : '补齐缺轨 / 等待同基准采样交叠 / 登记参考有效期',
      });
    }
    for (const item of independent) {
      if (item.status !== 'ready') {
        awaitingGroups.push({
          group: `single:${item.viewId}:${item.trackId}`,
          kind: 'independent-reading',
          tracks: [item.trackId],
          status: item.status,
          waitingFor: item.missing,
          reasons: item.reasons,
          actionHint: '单轨可先按自身基准继续展示并标注来源；补齐配置后再纳入对照',
        });
      }
    }

    const live = this.fleet.liveEvidence(showId, {
      at, base: project.livePlan.base, screens: project.livePlan.screens ?? ['left', 'right'],
    });
    return {
      showId, at,
      project: structuredClone(project),
      screens,
      center,
      independent,
      awaitingGroups,
      liveEvidence: live,
      liveConfirmed: project.liveConfirmation?.confirmed === true,
      completionBlockers: completionBlockers(this, project, at),
      archive: this.archive.forShow(showId).map((p) => ({ id: p.id, status: p.status, disposition: p.disposition, handover: p.handover ? p.handover.receiptId : null, readyComparison: p.readyComparison, breakpoints: p.breakpoints.length })),
      clips: [...this.clips.values()].filter((c) => c.showId === showId).map((c) => ({ id: c.id, title: c.title, status: c.status, mode: c.mode, base: c.base, range: c.range, version: c.currentVersion, claims: c.claims.length, annotations: c.annotations.length })),
      savedViews: [...this.savedViews.values()].filter((v) => v.showId === showId),
    };
  }

  // ---------------------------------------------------------------- 本地终端拉取
  async pullFromLocalSite({ baseUrl, stream = 'frames', cursor = undefined, size = 50, maxPages = 100 }) {
    if (!baseUrl || typeof baseUrl !== 'string') throw new DomainError(CODE.BAD_REQUEST, '需要本地终端 baseUrl');
    const limit = Math.min(100, Math.max(1, Number(size) || 50));
    let cur = cursor ?? this.pullCursors.get(`${baseUrl}:${stream}`) ?? 0;
    let pages = 0, ingested = 0, duplicates = 0, warnings = 0;
    let lastNext = cur;
    let complete = false;
    while (pages < maxPages) {
      const url = new URL('/observations', baseUrl);
      url.searchParams.set('stream', stream);
      url.searchParams.set('cursor', String(cur));
      url.searchParams.set('size', String(limit));
      const res = await fetch(url, { headers: { connection: 'close' }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new DomainError(CODE.BAD_REQUEST, `本地终端返回 ${res.status}`, { url: url.toString() });
      const page = await res.json();
      if (!Array.isArray(page.records)) throw new DomainError(CODE.BAD_REQUEST, '本地终端响应缺少 records');
      for (const rec of page.records) {
        const r = this.store.ingest(rec, { arrivedAt: null });
        if (r.duplicate) duplicates++; else { ingested++; warnings += r.warnings.length; }
      }
      pages++;
      lastNext = page.next;
      cur = page.next;
      complete = page.complete === true;
      this.pullCursors.set(`${baseUrl}:${stream}`, cur);
      if (complete) break;
      if (page.records.length === 0) break;
    }
    this.event('feed.pulled', { baseUrl, stream, pages, ingested, duplicates, cursor: lastNext });
    return { pages, ingested, duplicates, warnings, cursor: lastNext, complete };
  }

  // ---------------------------------------------------------------- 快照 / 持久化
  snapshot() {
    const situations = {};
    for (const id of this.projects.keys()) {
      try { situations[id] = this.situation(id, this.clock); } catch { situations[id] = null; }
    }
    return {
      version: 1,
      clock: this.clock,
      references: [...this.references.values()].map((r) => r.toJSON()),
      boxConfigs: this.boxConfigs,
      tracks: [...this.tracks.values()],
      views: [...this.views.values()],
      projects: [...this.projects.values()],
      screens: [...this.screens.entries()].map(([key, value]) => ({ key, ...value })),
      savedViews: [...this.savedViews.values()],
      clips: [...this.clips.values()],
      tickets: [...this.tickets.values()],
      fleet: this.fleet.toJSON(),
      archive: this.archive.toJSON(),
      store: this.store.toJSON(),
      journal: this.journal,
      pullCursors: [...this.pullCursors.entries()],
      situations,
    };
  }

  toJSON() {
    return this.snapshot();
  }

  static fromJSON(json) {
    const engine = new Engine({ clock: json?.clock ?? 0 });
    for (const r of json?.references ?? []) engine.references.set(r.id, TimeReference.fromJSON(r));
    engine.boxConfigs = json?.boxConfigs ?? [];
    for (const t of json?.tracks ?? []) engine.tracks.set(t.id, t);
    for (const v of json?.views ?? []) engine.views.set(v.id, v);
    for (const p of json?.projects ?? []) engine.projects.set(p.id, p);
    for (const s of json?.screens ?? []) engine.screens.set(s.key, s);
    for (const v of json?.savedViews ?? []) engine.savedViews.set(v.id, v);
    for (const c of json?.clips ?? []) engine.clips.set(c.id, c);
    for (const t of json?.tickets ?? []) engine.tickets.set(t.id, t);
    engine.fleet = PlayerFleet.fromJSON(json?.fleet);
    engine.archive = ArchiveRegistry.fromJSON(json?.archive);
    engine.store = ObservationStore.fromJSON(json?.store);
    engine.journal = json?.journal ?? [];
    for (const [k, v] of json?.pullCursors ?? []) engine.pullCursors.set(k, v);
    return engine;
  }
}

function evaluateClipFrames(side, engine) {
  // 延迟导入避免循环依赖问题（clips 不依赖 engine，这里直接复用 resolveSideFrames 逻辑）
  const track = engine.tracks.get(side.trackId);
  if (Array.isArray(side.frameIds) && side.frameIds.length) return engine.store.byIds(side.frameIds);
  if (track?.archiveFrameIds?.length) return engine.store.byIds(track.archiveFrameIds);
  return [];
}

function comparisonWindow(sides) {
  const ats = sides.flatMap((s) => s.frames.map((f) => f.at));
  return ats.length ? [Math.min(...ats), Math.max(...ats)] : null;
}

// 与 timebase.evaluateSingleTrack 同口径的轻量包装。
function evaluateSingleForSituation(side, references) {
  return evaluateSingleTrack({ side, window: null, references });
}
