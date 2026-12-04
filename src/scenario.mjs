// 端到端实办叙事（与 tools/demo.mjs 共用的唯一剧本）。
// 入参 engine 必须是已构造的 Engine；inputs/dynamic 为资料 JSON；
// siteBase 存在时从本地数据终端分页接入，否则直接批量灌入合成帧。
// check(name, cond, detail) 为断言钩子：默认失败即抛错；CLI 用它收集 77 项结果。

import { loadMaterial } from './material.mjs';

function defaultCheck(name, cond, detail) {
  if (!cond) {
    const error = new Error(`断言失败：${name}${detail ? ` :: ${JSON.stringify(detail)}` : ''}`);
    error.checkName = name;
    throw error;
  }
}

export async function runScenario(engine, opts = {}) {
  const {
    inputs, dynamic, siteBase = null,
    check = defaultCheck,
    section = () => {},
  } = opts;
  const passed = [];
  const assertCheck = (name, cond, detail) => {
    check(name, cond, detail);
    if (cond) passed.push(name);
  };
  const cmd = (name, args) => engine.command(name, args ?? {});
  const expectDomain = async (code, fn, label) => {
    try {
      await fn();
    } catch (error) {
      assertCheck(`${label}（拒绝码 ${code}）`, error.code === code, { got: error.code, message: error.message });
      return error;
    }
    throw new Error(`期望命令被拒绝（${code}）：${label}`);
  };

  // ── 0. 数据接入 ─────────────────────────────────────────────
  section('0. 本地数据终端接入与协议分辨');
  if (siteBase) {
    const pulled = await cmd('feed.pullLocalSite', { baseUrl: siteBase, stream: 'frames', size: 2 });
    assertCheck('分页拉取合成观测盒 5 条来件且 complete', pulled.ingested === 5 && pulled.complete === true, pulled);
    const repull = await cmd('feed.pullLocalSite', { baseUrl: siteBase, stream: 'frames' });
    assertCheck('到达末尾后按游标重拉不重复接入、不推进设备动作', repull.ingested === 0 && repull.duplicates === 0, repull);
    const reread = await cmd('feed.pullLocalSite', { baseUrl: siteBase, stream: 'frames', cursor: 0, size: 100 });
    assertCheck('从旧游标重读：帧 id 幂等去重，不产生新事实', reread.duplicates === 5 && reread.ingested === 0, reread);
  } else {
    for (const f of inputs.frames ?? []) engine.store.ingest(f, { bulk: true });
  }

  const lmInputs = loadMaterial(engine, inputs, { includeFrames: false, source: 'inputs.json' });
  assertCheck('现场资料（points/views/players/mounts/tickets/references）装载零告警', lmInputs.warnings.length === 0, lmInputs.warnings);
  assertCheck('旧盒 m1 协议只带时刻/编号（无 capture/base 字段）', engine.store.get('m1').protocol === 'legacy' && engine.store.get('m1').base === null);
  assertCheck('新盒 m3 另发 capture 边界 c2 与位置配置 base b2',
    engine.store.get('m3').protocol === 'modern' && engine.store.get('m3').capture === 'c2' && engine.store.get('m3').base === 'b2');
  assertCheck('旧盒 m1 的位置配置由 points(box L/boot a, b1, [1,10]) 补出',
    engine.resolveBaseForFrame(engine.store.get('m1')) === 'b1');
  assertCheck('无配置的旧盒 H 帧 m2 不能臆造基准（需片源包/轨道绑定补 base）',
    engine.resolveBaseForFrame(engine.store.get('m2')) === null);
  assertCheck('跨盒同号 seq（m1/m2 都是 8）按 boot 隔离，不互相覆盖',
    engine.store.framesForBoot('L', 'a').some((f) => f.id === 'm1') &&
    engine.store.framesForBoot('H', 'x').some((f) => f.id === 'm2'));

  // ── 1. 初始冲突态势 ─────────────────────────────────────────
  section('1. t=12 冲突态势：左屏回放 b1，右屏实况 b2');
  await cmd('screen.adoptReports', { showId: 's', at: 12 });
  const sit12 = engine.situation('s', 12);
  assertCheck('左屏实际显示 = p4：archive/b1 回放',
    sit12.screens.left.report?.id === 'p4' && sit12.screens.left.assignment.base === 'b1' &&
    sit12.screens.left.assignment.mode === 'replay');
  assertCheck('右屏实际显示 = p3：live/b2 新基准',
    sit12.screens.right.report?.id === 'p3' && sit12.screens.right.assignment.base === 'b2' &&
    sit12.screens.right.assignment.mode === 'live');
  assertCheck('中屏对比闸门 blocked：禁止用 b2 坐标画 b1 旧帧、禁止把旧帧标实时',
    sit12.center.mayDraw === false && sit12.center.status === 'blocked' && /基准不一致（b1、b2）/.test(sit12.center.deniedReason),
    sit12.center.deniedReason);
  assertCheck('编辑队列列出 diff 共同画面等待同一可比条件',
    sit12.awaitingGroups.some((g) => g.group === 'combined:diff' && g.status === 'blocked'));
  assertCheck('可独立解释的 single 读数（凭证 t）继续展示且 ready',
    sit12.independent.some((i) => i.viewId === 'single' && i.status === 'ready' && i.pairedCount === 1));
  const tOpen = await cmd('ticket.open', { ticketId: 't' });
  assertCheck('资料中已实领凭证 t 可打开当时范围 {9,9} 与 v1 版本',
    tOpen.snapshot.version === 1 && tOpen.snapshot.range.from === 9 && tOpen.snapshot.range.to === 9 &&
    tOpen.snapshot.versionSnapshot.digest);

  // ── 2. 路径 B：混基剪辑延迟 ─────────────────────────────────
  section('2. 处置选择 B：混基对照剪辑查明缺轨/混基后延迟发布');
  await cmd('clip.create', {
    id: 'clip-s-conflict-mixed', showId: 's', viewId: 'diff',
    title: '冲突窗口：左 b1 旧帧 + 右 b2 新基准（不得绘制）', mode: 'live', base: null,
    range: { from: 8, to: 10 },
    sides: [
      { trackId: 'left', baseId: 'b1', frameIds: ['m4'], declaredMode: 'replay' },
      { trackId: 'right', baseId: 'b2', frameIds: ['m3'], declaredMode: 'live' },
    ], at: 12,
  });
  await expectDomain('CLIP_NOT_READY', () => cmd('clip.publish', { clipId: 'clip-s-conflict-mixed', at: 12 }),
    '混基剪辑发布被闸门拒绝');
  const mixed = engine.clips.get('clip-s-conflict-mixed');
  assertCheck('未真正发出的剪辑转为 delayed 且无 sentAt',
    mixed.status === 'delayed' && mixed.sentAt === null && mixed.currentVersion === 0,
    { status: mixed.status, sentAt: mixed.sentAt });
  assertCheck('延迟原因明确指向基准不一致', /基准不一致/.test(mixed.delayReason));

  // ── 3. 路径 A：统一回放 ─────────────────────────────────────
  section('3. 处置选择 A：冲突片段改为统一回放（同 b1、清楚标注）');
  await cmd('player.loadPackage', {
    assetId: 'PL', at: 12, screen: 'left',
    package: { id: 'pkg-s-replay-b1', source: 'archive', base: 'b1', tracks: ['left', 'right'] },
  });
  const swPL = await cmd('player.switchPackage', { assetId: 'PL', packageId: 'pkg-s-replay-b1', at: 12, showId: 's' });
  assertCheck('旧播放机 PL（不可分轨）收到整包并实际整包切换到 b1 回放',
    swPL.report.kind === 'visible' && swPL.report.base === 'b1' && swPL.mount?.rack?.includes('left'));
  await cmd('player.loadPackage', {
    assetId: 'PR', at: 13, screen: 'right',
    package: { id: 'pkg-s-replay-b1', source: 'archive', base: 'b1', tracks: ['left', 'right'] },
  });
  const swPR = await cmd('player.switchPackage', { assetId: 'PR', packageId: 'pkg-s-replay-b1', at: 13, showId: 's' });
  assertCheck('新屏 PR 整包切换到统一 b1 回放（与资料 p5@13 同口径）', swPR.report.base === 'b1');
  await cmd('screen.adoptReports', { showId: 's', at: 13 });
  const sit13 = engine.situation('s', 13);
  assertCheck('t=13 两屏同一 b1 可比条件达成，中屏允许绘制变化',
    sit13.center.mayDraw === true && sit13.center.status === 'ready', sit13.center.decision.reasons);
  assertCheck('配对为 m4/m5 同刻 t=9（b1 有效期 [3,10] 内）',
    sit13.center.renderPairs.length === 1 && sit13.center.renderPairs[0].t === 9 &&
    sit13.center.renderPairs[0].left.frameId === 'm4' && sit13.center.renderPairs[0].right.frameId === 'm5');

  await cmd('clip.create', {
    id: 'clip-s-unified-b1', showId: 's', viewId: 'diff',
    title: 's 场冲突段统一回放完整对照（b1）', mode: 'replay',
    label: '演示回放（合成资料，数值即使相同也不是现场实时证据）',
    base: 'b1', range: { from: 8, to: 9 },
    sides: [
      { trackId: 'left', baseId: 'b1', frameIds: ['m4'] },
      { trackId: 'right', baseId: 'b1', frameIds: ['m5'] },
    ], at: 13,
  });
  const evU = await cmd('clip.evaluate', { clipId: 'clip-s-unified-b1', at: 13 });
  assertCheck('统一回放剪辑评估 ready', evU.evaluation.status === 'ready' && evU.evaluation.pairedCount === 1);
  const pubU = await cmd('clip.publish', { clipId: 'clip-s-unified-b1', at: 13, sentTo: ['hall-audience'] });
  assertCheck('统一回放剪辑发出不可变 v1', pubU.version.version === 1 && engine.clips.get('clip-s-unified-b1').status === 'sent');
  const claimU = await cmd('audience.claim', {
    clipId: 'clip-s-unified-b1', ticketId: 'tk-s-replay-1', audienceId: 'aud-s-01', at: 13,
  });
  assertCheck('观众端实际扫描领取（非 /receipt 字节收讫）', claimU.ticket.kind === 'collected' && claimU.snapshot.version === 1);
  const openU = await cmd('ticket.open', { ticketId: 'tk-s-replay-1' });
  assertCheck('已领取剪辑可打开当时时间范围 [8,9] 与版本快照 digest',
    openU.snapshot.range.from === 8 && openU.snapshot.range.to === 9 && Boolean(openU.snapshot.versionSnapshot.digest));

  // ── 4. 借出/接管 ───────────────────────────────────────────
  section('4. t=14 同一批 PR 被流动场 z 实际拿走');
  const take = await cmd('device.takeOver', {
    assetId: 'PR', at: 14, byShowId: 'z', fromShowId: 's',
    rack: '流动展位 z·右架（合成 RACK-Z-R）', source: 'z-pack-pr',
  });
  assertCheck('接管登记包含真实架位与所用片源', take.takeover.byShowId === 'z' && /RACK-Z-R/.test(take.takeover.rack) && take.takeover.source === 'z-pack-pr');
  const sit15 = engine.situation('s', 15);
  assertCheck('接管后 s 右屏在 t=15 无在架设备（挂载段已于 14 结束）', sit15.screens.right.mountNow.length === 0);
  assertCheck('左屏 PL 挂载到 17：不依赖 PR 的独立读数继续展示',
    sit15.screens.left.mountNow.length === 1 && sit15.independent.some((i) => i.viewId === 'single' && i.status === 'ready'));
  assertCheck('s 的多屏真实实显仍不成立（右屏缺失，loaded 包不算实显）',
    sit15.liveEvidence.confirmed === false && sit15.liveEvidence.missing.some((m) => m.screen === 'right'));
  const ivs = engine.fleet.deriveIntervals('s', { upTo: 16 });
  const prIvs = ivs.filter((i) => i.assetId === 'PR');
  assertCheck('PR 旧已载包/回显全部标记为不能确认 s 归档片段',
    prIvs.length >= 2 && prIvs.every((i) => i.archiveUsable === false),
    prIvs.map((i) => [i.reportId, i.start, i.end, i.archiveUsable]));
  assertCheck('PL 时段仍为可用归档证据（设备未被另一端拿走）', ivs.filter((i) => i.assetId === 'PL').some((i) => i.archiveUsable));
  await cmd('player.loadPackage', { assetId: 'PR', at: 15, screen: 'right', package: { id: 'pkg-z-show', source: 'archive', base: 'b1' } });
  await cmd('player.switchPackage', { assetId: 'PR', packageId: 'pkg-z-show', at: 15, showId: 'z' });
  const sitZ = engine.situation('z', 15);
  assertCheck('流动场 z 在真实架位用同一批播放机 PR 与片源继续播出',
    sitZ.screens.right.report?.showId === 'z' && sitZ.screens.right.report.packageId === 'pkg-z-show');

  // ── 5. 下一场准备闸门 + 动态资料 ───────────────────────────
  section('5. t=15 在上一场未获多屏实显时开启下一场 m2 准备');
  const nextPrep = await cmd('show.prepareNext', {
    currentShowId: 's',
    next: { id: 'm2', name: '动态流动展位·合成新场', kind: 'mobile', views: ['m2-single-left', 'm2-diff'], liveScreens: ['left', 'right'], liveBase: 'd2' },
    at: 15,
  });
  assertCheck('下一场 m2 以 preparing 建立并携带前一场未决阻塞',
    nextPrep.next.status === 'preparing' && nextPrep.next.preparationContext.openBlockers.length >= 1,
    nextPrep.next.preparationContext.openBlockers.map((b) => b.code));
  const sAfterPrep = engine.projects.get('s');
  assertCheck('开启下一场准备没有代填 s 的结束时间或完成状态',
    sAfterPrep.endAt === null && sAfterPrep.status !== 'completed' && sAfterPrep.completedAt === null);
  await expectDomain('CARRYOVER_OPEN', () => cmd('show.complete', { showId: 's', at: 15 }),
    '证据不足时提前完成 s 被拒绝（归档未交接）');
  const lmDyn = loadMaterial(engine, dynamic, { source: 'materials/dynamic-booth.json' });
  assertCheck('动态新展位合成资料装载零告警（18 帧 / 3 挂载 / 3 播报）',
    lmDyn.warnings.length === 0 && lmDyn.counts.frames === 18 && lmDyn.counts.mounts === 3, lmDyn.warnings);

  // ── 6. 晚到校对 + 补注 ─────────────────────────────────────
  section('6. t=16 晚到实时片段（seq=99）不得覆盖现状，只作校对与补注');
  const late = await cmd('frame.ingest', {
    at: 16,
    record: { id: 's-late-live-L1', box: 'L', boot: 'a', seq: 99, source: 'live', at: 9, base: 'b1', metric: 'windSpeed', value: 3.9 },
  });
  assertCheck('大序号晚到帧被分类为 late-proof 并关联已封闭 b1 区间',
    late.late === true && late.frame.late === true && late.linkedRange?.refId === 'clip-s-unified-b1', late);
  assertCheck('晚到帧不改变左屏当前分配（仍是统一回放 b1 剪辑）',
    engine.screens.get('s:left')?.base === 'b1' && engine.screens.get('s:left')?.mode === 'replay');
  const corr = await cmd('clip.correct', {
    clipId: 'clip-s-unified-b1', at: 16, by: 'field-editor',
    text: '晚到实况片段 s-late-live-L1（L/a，seq=99，内容时刻 t=9，b1）校对：左轨该刻风速读数补正为 3.9 m/s；仅作历史校对说明，不改变已发布回放版本',
    evidenceFrameIds: ['s-late-live-L1'],
  });
  assertCheck('已发剪辑实办更正补注（correction 留痕，版本仍为 v1）',
    corr.note.kind === 'correction' && engine.clips.get('clip-s-unified-b1').currentVersion === 1);
  const openU2 = await cmd('ticket.open', { ticketId: 'tk-s-replay-1' });
  assertCheck('观众已领的 v1 快照不被更正改写，补注可随凭证查看',
    openU2.snapshot.version === 1 && openU2.snapshot.allAnnotations.length === 1 &&
    openU2.snapshot.allAnnotations[0].evidenceFrameIds.includes('s-late-live-L1'));

  // ── 7. 归档处置 ────────────────────────────────────────────
  section('7. 归档端：接受统一回放完整对照；冲突实况段延后并保留断点');
  const archOk = await cmd('archive.build', {
    id: 'arch-s-unified', showId: 's', at: 16,
    title: 's 场 b1 统一回放完整对照（事实清楚）',
    promise: { content: { base: 'b1', from: 8, to: 9 }, airWindow: [12, 14], views: ['diff', 'single'] },
    clipIds: ['clip-s-unified-b1', 'clip-from-ticket-t'],
    breakpoints: [
      { at: 10, type: 'reference-boundary', detail: 'b1 参考有效期止于 10，b2 自 10 起；历史原点改变不可拼' },
      { at: 11, type: 'baseline-switch', detail: '右屏 PR 已显示 live/b2（p3），左屏 PL 仍为 b1 回放（p1/p4）' },
      { at: 12, type: 'mixed-base-block', detail: '对比屏拒绝 b1/b2 混基绘制；混基剪辑延迟未发' },
    ],
  });
  assertCheck('归档段识别出可认证完整对照', archOk.package.readyComparison === true);
  assertCheck('对账解释：承诺内容 [8,9]/b1 由统一回放剪辑完整覆盖；两份证据剪辑均有观众实领',
    archOk.package.coverage.contentCovered.some((c) => c.clipId === 'clip-s-unified-b1' && c.claimed) &&
    archOk.package.clipEvidence.every((c) => c.claims.length >= 1),
    { covered: archOk.package.coverage.contentCovered, evidence: archOk.package.clipEvidence.map((c) => [c.clipId, c.claims.length]) });
  assertCheck('断点保留了换基/混基/切换/接管全过程', archOk.package.breakpoints.length >= 5,
    archOk.package.breakpoints.map((b) => `${b.at}:${b.type}`));
  const acc = await cmd('archive.accept', { packageId: 'arch-s-unified', at: 16, by: 'archive-desk' });
  assertCheck('归档方接受该完整对照段', acc.package.status === 'accepted' && acc.package.disposition === 'accepted-complete-comparison');
  const lateAdd = await cmd('archive.lateAddition', {
    packageId: 'arch-s-unified', frameId: 's-late-live-L1', clipId: 'clip-s-unified-b1', annotationId: corr.note.id, at: 16,
    added: '晚到实况补出 t=9 左轨风速 3.9 m/s 的校对读数；指明 clip-s-unified-b1 已补更正注记',
  });
  assertCheck('晚来实显的增量与需补注剪辑被归档段记录', lateAdd.addition.clipId === 'clip-s-unified-b1' && lateAdd.addition.annotationId === corr.note.id);
  const handOk = await cmd('archive.handover', { packageId: 'arch-s-unified', at: 16, by: 'archive-desk' });
  assertCheck('完整对照段完成归档端交接并取得回执', Boolean(handOk.receipt.receiptId) && handOk.receipt.digest);

  const archDefer = await cmd('archive.build', {
    id: 'arch-s-live-b2-attempt', showId: 's', at: 16,
    title: 's 场 b2 多屏实况对照尝试（条件未齐）',
    promise: { content: { base: 'b2', from: 10, to: 14 }, airWindow: [11, 14], views: ['diff'] },
    clipIds: ['clip-s-conflict-mixed'],
  });
  assertCheck('b2 实况尝试段无可认证完整对照', archDefer.package.readyComparison === false);
  const defer = await cmd('archive.defer', {
    packageId: 'arch-s-live-b2-attempt', at: 16,
    reason: 'b2 同基多屏实况未达成：左屏 PL 的 b2 整包仅 loaded（p2）从未实际切换；右屏 PR 在 t=14 被 z 场拿走，旧回显失效；混基剪辑已延迟未发。保留实际断点，不把同序号/大序号来件当作覆盖。',
    extraBreakpoints: [
      { at: 10, type: 'reference-boundary', detail: 'b1 参考有效期止于 10，b2 自 10 起；历史原点改变后同数值不可拼' },
      { at: 11, type: 'baseline-switch', screen: 'right', detail: '右屏 PR 已显示 live/b2（p3），左屏 PL 仍为 b1 回放' },
      { at: 12, type: 'mixed-base-block', detail: '对比屏拒绝混基绘制；clip-s-conflict-mixed 查明缺轨后延迟未发' },
      { at: 14, type: 'device-takeover', assetId: 'PR', detail: 'PR 被 z 流动场实际拿走，b2 多屏实况彻底失去右屏设备' },
    ],
  });
  assertCheck('冲突段被延后且保留全部实际断点（≥5）',
    defer.package.status === 'deferred' && defer.package.breakpoints.length >= 5,
    { status: defer.package.status, count: defer.package.breakpoints.length });
  const handDefer = await cmd('archive.handover', { packageId: 'arch-s-live-b2-attempt', at: 16 });
  assertCheck('延后段也完成归档交接（处置=deferred-with-breakpoints）', handDefer.receipt.disposition === 'deferred-with-breakpoints');

  const doneS = await cmd('show.complete', {
    showId: 's', at: 17,
    attestation: { kind: 'replay-final', note: '网络断开口径下以清楚标注的统一演示回放完成事实清楚对照并归档；PR 14 借出后仅余 PL 左屏独立内容，未声称多屏实时。' },
  });
  assertCheck('s 在归档交接齐备 + 显式回放收场声明后完成，endAt=17',
    doneS.project.status === 'completed' && doneS.project.endAt === 17);

  // ── 8. m2 动态新展位四操作 + 双验证 ────────────────────────
  section('8. t=30..42 动态新展位 m2：交换参考 / 换机 / 换轨 / 保存独立历史');
  await cmd('show.start', { showId: 'm2', at: 30 });
  const exRef = await cmd('reference.exchange', {
    showId: 'm2', at: 31, fromBase: 'd1', toBase: 'd2', liveBase: 'd2',
    reference: { id: 'd2', interval: [10, 30], granularity: 2, origin: 'synthetic-origin-d2', note: '编辑确认交换后的新参考' },
  });
  assertCheck('输入端交换参考 d1→d2 并登记有效期/粒度', exRef.exchanged && engine.references.get('d2').granularity === 2);

  const hv = await cmd('view.saveHistory', {
    showId: 'm2', viewId: 'm2-single-left', at: 32,
    name: '流动场旧原点 d1·左轨风速独立历史', base: 'd1',
    range: { from: 0, to: 8 }, trackIds: ['d-left'],
  });
  assertCheck('独立历史视图保存且严格限定 d1 原点（5 个采样）',
    hv.view.tracks[0].frameIds.length === 5 && hv.view.base === 'd1');
  const histClip = await cmd('clip.create', {
    showId: 'm2', viewId: 'm2-single-left', at: 32,
    title: 'm2 独立历史·d1 左轨风速（不暗示与 d2 右轨同刻）', mode: 'independent',
    base: 'd1', range: { from: 0, to: 8 },
    sides: [{ trackId: 'd-left', baseId: 'd1' }],
  });
  const evHist = await cmd('clip.evaluate', { clipId: histClip.clip.id, at: 32 });
  assertCheck('单轨独立历史评估 ready（自身基准/有效期/采样齐备）', evHist.evaluation.status === 'ready' && evHist.evaluation.pairedCount === 5);
  await cmd('clip.publish', { clipId: histClip.clip.id, at: 32 });
  const claimHist = await cmd('audience.claim', {
    clipId: histClip.clip.id, ticketId: 'tk-m2-hist', audienceId: 'aud-m2-hist', at: 33,
  });
  assertCheck('独立历史剪辑经观众实领，可打开 d1 当时范围 [0,8] 与 v1',
    claimHist.snapshot.range.from === 0 && claimHist.snapshot.range.to === 8 && claimHist.snapshot.version === 1);

  const swPlM2 = await cmd('player.switchPackage', { assetId: 'PL', packageId: 'pack-m2-d2-whole-v1', at: 34, showId: 'm2' });
  assertCheck('同批旧播放机 PL 在 m2 左架整包切换 d2（大型场→流动场先后复用）',
    swPlM2.report.kind === 'visible' && swPlM2.report.base === 'd2');

  const repl = await cmd('display.replace', {
    showId: 'm2', screen: 'left', oldAssetId: 'PL', newAssetId: 'PL2', at: 35,
    rack: '流动展位·A1 左架（合成架位 RACK-M-A1）', source: 'pack-m2-d2-whole-v2', until: 42,
  });
  assertCheck('更换显示机挂在真实架位并记录所用片源',
    repl.replacement.newAssetId === 'PL2' && /RACK-M-A1/.test(repl.replacement.rack) && repl.replacement.source === 'pack-m2-d2-whole-v2');
  await cmd('player.loadPackage', { assetId: 'PL2', at: 35, screen: 'left', package: { id: 'pack-m2-d2-whole-v2', source: 'live', base: 'd2' } });
  const swPl2 = await cmd('player.switchPackage', { assetId: 'PL2', packageId: 'pack-m2-d2-whole-v2', at: 36, showId: 'm2' });
  assertCheck('新机 PL2 整包实际显示 d2 实况', swPl2.report.assetId === 'PL2' && swPl2.report.base === 'd2');

  const swTrack = await cmd('player.switchTrack', {
    assetId: 'PR', trackId: 'd-right', at: 36, temporary: true, version: 'track-d-right-v1', showId: 'm2', base: 'd2',
  });
  assertCheck('新屏 PR 支持临时单轨切换到 d-right', swTrack.report.trackId === 'd-right' && swTrack.report.temporary === true);
  await expectDomain('WHOLE_PACKAGE_ONLY', () => cmd('player.switchTrack', {
    assetId: 'PL2', trackId: 'd-left', at: 36, showId: 'm2',
  }), '旧播放机 PL2 请求单轨切换被拒绝并提示只能整包');

  await cmd('screen.set', {
    showId: 'm2', screen: 'left', mode: 'live', base: 'd2', trackId: 'd-left', at: 36,
    frameIds: ['dl2-1', 'dl2-2', 'dl2-3', 'dl2-4'],
  });
  await cmd('screen.set', {
    showId: 'm2', screen: 'right', mode: 'live', base: 'd2', trackId: 'd-right', at: 36,
    frameIds: ['dr2-1', 'dr2-2', 'dr2-3', 'dr2-4'],
  });
  const sitM2 = engine.situation('m2', 39);
  assertCheck('m2 中屏 d2 同基准对照 ready，4 对配对且带数值，可绘制变化曲线',
    sitM2.center.mayDraw === true && sitM2.center.canDrawChange === true && sitM2.center.renderPairs.length === 4 &&
    sitM2.center.renderPairs[0].left.value === 3.0 && sitM2.center.renderPairs[0].right.value === 19.4,
    sitM2.center.decision.reasons);

  const diffClip = await cmd('clip.create', {
    showId: 'm2', viewId: 'm2-diff', at: 37,
    title: 'm2 动态新场·d2 风速↔温度变化对照（合成实况）', mode: 'live',
    label: '实况（合成观测盒；资料全部为合成数据）', base: 'd2', range: { from: 10, to: 16 },
    sides: [
      { trackId: 'd-left', baseId: 'd2', frameIds: ['dl2-1', 'dl2-2', 'dl2-3', 'dl2-4'] },
      { trackId: 'd-right', baseId: 'd2', frameIds: ['dr2-1', 'dr2-2', 'dr2-3', 'dr2-4'] },
    ],
  });
  await cmd('clip.publish', { clipId: diffClip.clip.id, at: 37, sentTo: ['aud-m2-hall'] });
  const claimDiff = await cmd('audience.claim', {
    clipId: diffClip.clip.id, ticketId: 'tk-m2-diff', audienceId: 'aud-m2-live', at: 38,
  });
  assertCheck('m2 d2 对照剪辑已被观众实领，凭票可打开 10..16 / v1 / 4 对数值',
    claimDiff.snapshot.range.from === 10 && claimDiff.snapshot.range.to === 16 &&
    claimDiff.snapshot.versionSnapshot.sides.length === 2);

  await expectDomain('LIVE_NOT_CONFIRMED',
    () => cmd('show.confirmLive', { showId: 'm2', at: 30, base: 'd2' }),
    't=30 仅 PR 可见、PL 仅 loaded，不能确认多屏实况');
  // expectDomain 已断言拒绝码；再核验缺口内容（通过一次带捕获的调用）
  let earlyErr = null;
  try { await cmd('show.confirmLive', { showId: 'm2', at: 30, base: 'd2' }); } catch (e) { earlyErr = e; }
  assertCheck('早期确认被拒且缺口点名 left（只有 loaded）',
    earlyErr?.code === 'LIVE_NOT_CONFIRMED' && earlyErr.details.confirmation.missing.some((m) => m.screen === 'left'));
  const confirmed = await cmd('show.confirmLive', { showId: 'm2', at: 39, base: 'd2' });
  assertCheck('t=39 左右两屏真实 visible 实显齐备，确认实时',
    confirmed.confirmation.confirmed === true && confirmed.confirmation.evidence.length === 2,
    confirmed.confirmation.evidence);

  const archM2 = await cmd('archive.build', {
    id: 'arch-m2-d2-live', showId: 'm2', at: 40,
    title: 'm2 动态新展位 d2 完整对照归档',
    promise: { content: { base: 'd2', from: 10, to: 16 }, airWindow: [30, 39], views: ['m2-diff', 'm2-single-left'] },
    clipIds: [diffClip.clip.id, histClip.clip.id],
  });
  assertCheck('m2 归档段 readyComparison 且覆盖两份已领剪辑',
    archM2.package.readyComparison === true && archM2.package.coverage.claimedClipCount >= 2);
  await cmd('archive.accept', { packageId: 'arch-m2-d2-live', at: 41, by: 'archive-desk' });
  const handM2 = await cmd('archive.handover', { packageId: 'arch-m2-d2-live', at: 41 });
  assertCheck('m2 归档交接回执完成（展示与归档可继续的条件被双重验证）', Boolean(handM2.receipt.receiptId));
  const doneM2 = await cmd('show.complete', { showId: 'm2', at: 42 });
  assertCheck('m2 以 live-confirmed 正常完成 endAt=42',
    doneM2.project.status === 'completed' && doneM2.project.endAt === 42 &&
    doneM2.project.attestation === null);

  // ── 9. 汇总不变量 ─────────────────────────────────────────
  section('9. 全量账本核对');
  const snap = engine.snapshot();
  assertCheck('事件日志完整记录全部办理动作（≥40 条）', snap.journal.length >= 40, { journal: snap.journal.length });
  assertCheck('剪辑账本：2 份已领 + 1 份延迟 + 2 份 m2（历史/对照）共 5 份',
    engine.clips.size === 5, [...engine.clips.values()].map((c) => `${c.id}:${c.status}`));
  assertCheck('观众凭证 4 张（资料 t + s 回放 + m2 历史 + m2 对照）', engine.tickets.size === 4, [...engine.tickets.keys()]);
  assertCheck('归档段 3 个且全部交接', engine.archive.packages.size === 3 &&
    [...engine.archive.packages.values()].every((p) => p.handover));
  assertCheck('晚到校对证据 1 条且未覆盖任何场次状态', engine.store.lateProofs.length === 1 &&
    engine.projects.get('s').endAt === 17 && engine.projects.get('m2').endAt === 42);
  const mountRows = engine.fleet.mounts.map((m) => `${m.showId}/${m.screen}/${m.assetId}@${m.span.join('-')}`);
  assertCheck('同一批 PL/PR 先后服务大型场 s 与流动场 m2/z，挂载均挂真实架位',
    ['s', 'z', 'm2'].every((id) => engine.fleet.mounts.some((m) => m.showId === id)) &&
    engine.fleet.mounts.every((m) => Boolean(m.rack)) &&
    engine.fleet.mounts.some((m) => m.assetId === 'PL' && m.showId === 's') &&
    engine.fleet.mounts.some((m) => m.assetId === 'PL' && m.showId === 'm2') &&
    engine.fleet.mounts.some((m) => m.assetId === 'PR' && m.showId === 's') &&
    engine.fleet.mounts.some((m) => m.assetId === 'PR' && m.showId === 'z') &&
    engine.fleet.mounts.some((m) => m.assetId === 'PR' && m.showId === 'm2'),
    mountRows);
  assertCheck('借出接管与更换显示机均带架位/片源留痕',
    engine.fleet.takeovers.length === 1 && engine.fleet.takeovers[0].source === 'z-pack-pr' &&
    engine.fleet.replacements.length === 1 && engine.fleet.replacements[0].source === 'pack-m2-d2-whole-v2');

  return { checkCount: passed.length, passed };
}
