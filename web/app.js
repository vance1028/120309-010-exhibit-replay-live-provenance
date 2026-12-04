/* 展台三屏控制台（零依赖原生 JS）。数据全部来自 /api/state。 */
const $ = (sel) => document.querySelector(sel);
const METRICS = {
  windSpeed: { label: '风速', unit: 'm/s' },
  wind: { label: '风速', unit: 'm/s' },
  temperature: { label: '温度', unit: '°C' },
  temp: { label: '温度', unit: '°C' },
  pressure: { label: '气压', unit: 'hPa' },
  humidity: { label: '湿度', unit: '%' },
};
const metricInfo = (metric, side) => METRICS[metric] ?? { label: metric || (side === 'left' ? '左轨量' : '右轨量'), unit: '' };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (v) => (typeof v === 'number' && Number.isFinite(v) ? (Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, '')) : '—');

let STATE = null;
let selectedShow = localStorage.getItem('booth-show') || '';
let chartSig = '';

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function toast(message, isError = false) {
  let node = $('.toast');
  if (!node) { node = el('div', 'toast'); document.body.appendChild(node); }
  node.textContent = message;
  node.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { node.className = 'toast'; }, 3600);
}

async function api(path, options) {
  const res = await fetch(path, { signal: AbortSignal.timeout(10000), ...options });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function refresh() {
  try {
    const { body } = await api('/api/state');
    STATE = body;
    render();
  } catch (error) {
    $('#clock').textContent = '连接失败';
  }
}

function showIds() {
  return (STATE?.projects ?? []).map((p) => p.id);
}

function pickDefaultShow() {
  const ids = showIds();
  if (!ids.length) return '';
  if (selectedShow && ids.includes(selectedShow)) return selectedShow;
  const rich = ids.find((id) => STATE.situations?.[id]?.center?.canDrawChange);
  return rich ?? ids[0];
}

function render() {
  if (!STATE) return;
  $('#clock').textContent = `引擎时钟 t=${STATE.clock}`;
  const select = $('#showSelect');
  const ids = showIds();
  if (!ids.includes(selectedShow)) selectedShow = pickDefaultShow();
  if (select.options.length !== ids.length || ![...select.options].some((o) => o.value === selectedShow)) {
    select.innerHTML = '';
    for (const id of ids) {
      const p = STATE.projects.find((x) => x.id === id);
      const opt = el('option', null, `${id} · ${p?.name ?? ''}（${p?.status ?? '?'}）`);
      opt.value = id;
      select.appendChild(opt);
    }
    select.value = selectedShow;
  }
  const sit = STATE.situations?.[selectedShow];
  if (!sit) return;
  renderBanner(sit);
  renderSide('left', sit);
  renderSide('right', sit);
  renderCenter(sit);
  renderQueue(sit);
  renderLedger(sit);
}

function badgeFor(mode, label) {
  const map = { live: ['live', '实况'], replay: ['replay', '演示回放'], independent: ['independent', '独立历史'] };
  const [cls, text] = map[mode] ?? ['muted', mode || '未知'];
  const b = el('span', `badge ${cls}`, label && label.length <= 22 ? label : text);
  b.title = label ?? '';
  return b;
}

function latestFrame(feed) {
  const frames = [...(feed?.frames ?? [])].sort((a, b) => a.at - b.at);
  const numeric = frames.filter((f) => typeof f.value === 'number');
  return numeric.at(-1) ?? frames.at(-1) ?? null;
}

function renderSide(screen, sit) {
  const feed = sit.screens?.[screen] ?? {};
  const assignment = feed.assignment;
  const report = feed.report;
  const frame = latestFrame(feed);
  const info = metricInfo(frame?.metric, screen);
  const badgeSlot = $(`#badge-${screen}`);
  badgeSlot.replaceWith(badgeFor(assignment?.mode ?? (report?.source === 'live' ? 'live' : 'replay'), assignment?.label));
  const badge = document.querySelector(`#card-${screen} header .badge`);
  if (badge) badge.id = `badge-${screen}`;

  const reading = $(`#reading-${screen}`);
  reading.innerHTML = '';
  if (frame && (typeof frame.value === 'number' || frame.value != null)) {
    reading.append(el('span', 'value', fmt(frame.value)));
    if (info.unit) reading.append(el('span', 'unit', info.unit));
    reading.append(el('span', 'metric', `${info.label} · 内容时刻 t=${frame.at}`));
  } else {
    reading.append(el('span', 'value', '—'));
    reading.append(el('span', 'metric', '当前屏馈送暂无带值采样（结构事实仍在账本）'));
  }

  const meta = $(`#meta-${screen}`);
  meta.innerHTML = '';
  const rows = [
    ['时间基准', assignment?.base ?? report?.base ?? '—'],
    ['来源口径', report?.source ?? assignment?.source ?? '—'],
    ['播放机/资产', report ? `${report.id}${report.assetId ? ` / ${report.assetId}` : ''}${report.portable ? '（可分轨）' : '（整包）'}` : '—'],
    ['播报时刻', report ? `t=${report.at}（${report.kind}）` : '—'],
    ['当前架位', feed.mountNow?.[0] ? `${feed.mountNow[0].rack}（${feed.mountNow[0].span.join('~')}）` : '无在架挂载'],
    ['实际显示时段', feed.activeInterval ? `t=${feed.activeInterval.start}~${feed.activeInterval.end}${feed.activeInterval.archiveUsable ? '' : '（旧回显失效）'}` : '—'],
    ['证据帧', (feed.frames ?? []).map((f) => f.id).join(', ') || '—'],
  ];
  for (const [k, v] of rows) {
    meta.append(el('dt', null, k), el('dd', null, String(v)));
  }
}

function renderBanner(sit) {
  const slot = $('#bannerSlot');
  const c = sit.center;
  const status = c.status;
  const icon = status === 'ready' ? '✅' : status === 'waiting' ? '⏳' : '⛔';
  const title = status === 'ready'
    ? (c.canDrawChange ? '可比条件达成：中屏可绘制双轨变化' : '可比条件达成：可出示同刻对照点')
    : status === 'waiting' ? '共同画面尚未满足同一可比条件（等待中）' : '对比屏已阻断：禁止绘制不可信变化';
  const text = c.mayDraw ? (c.deniedReason ?? '各轨共用基准、参考有效期覆盖、交叠配对充分。')
    : (c.deniedReason || '等待各轨达到同一基准 / 采样交叠 / 设备实显条件。');
  const banner = el('div', `gate-banner ${status}`);
  banner.append(el('div', 'icon', icon));
  const body = el('div');
  body.append(el('h3', null, title));
  body.append(el('p', null, text));
  if (c.decision?.reasons?.length) {
    const chips = el('div', 'codes');
    for (const r of c.decision.reasons) chips.append(el('span', 'code-chip', r.code ?? 'reason'));
    body.append(chips);
  }
  banner.append(body);
  slot.replaceChildren(banner);
}

function renderCenter(sit) {
  const host = $('#centerBody');
  const c = sit.center;
  const badgeSlot = $('#badge-center');
  const badge = el('span', `badge ${c.mayDraw ? 'independent' : c.status === 'blocked' ? 'replay' : 'muted'}`,
    c.mayDraw ? `可比 · ${c.pairedCount ?? c.decision?.pairedCount ?? 0} 对` : c.status === 'waiting' ? '等待可比' : '禁止绘制');
  badge.id = 'badge-center';
  badgeSlot.replaceWith(badge);

  host.innerHTML = '';
  const pairs = c.renderPairs ?? [];
  if (!c.mayDraw || pairs.length === 0) {
    const empty = el('div', 'empty-gate');
    empty.append(el('span', 'big', c.status === 'blocked' ? '⛔' : '⏳'));
    empty.append(el('div', null, c.deniedReason || '尚无同基准、有效期内且交叠充分的配对画面。'));
    const hint = sit.awaitingGroups?.[0]?.actionHint;
    if (hint) empty.append(el('p', 'chart-note', `编辑提示：${hint}`));
    host.append(empty);
    return;
  }

  const sig = JSON.stringify(pairs.map((p) => [p.t, p.left?.value, p.right?.value, p.left?.frameId, p.right?.frameId]));
  const legend = el('div', 'chart-legend');
  const infoL = metricInfo(pairs[0].left?.metric, 'left');
  const infoR = metricInfo(pairs[0].right?.metric, 'right');
  legend.append(
    legendItem('var(--series-1)', `${infoL.label}（左屏取量${infoL.unit ? ' · ' + infoL.unit : ''}）`),
    legendItem('var(--series-2)', `${infoR.label}（右屏取量${infoR.unit ? ' · ' + infoR.unit : ''}）`),
    el('span', 'hint', `共用基准 ${c.decision?.base ?? c.base ?? ''} · 内容时间轴 t`),
  );
  host.append(legend);

  const wrap = el('div', 'chart-wrap');
  const svg = buildPairChart(pairs);
  const tooltip = el('div', 'chart-tooltip');
  wrap.append(svg, tooltip);
  attachChartHover(wrap, svg, tooltip, pairs, infoL, infoR);
  host.append(wrap);

  // 表格视图（无障碍 / 数值核对）
  const tableWrap = el('div', 'pair-table-wrap');
  const table = document.createElement('table');
  table.className = 'pair-table';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const h of ['内容时刻 t', `${infoL.label} ${infoL.unit}`, '左帧', `${infoR.label} ${infoR.unit}`, '右帧']) hr.append(el('th', null, h));
  thead.append(hr);
  table.append(thead);
  const tbody = document.createElement('tbody');
  for (const p of pairs) {
    const tr = document.createElement('tr');
    tr.append(
      el('td', null, fmt(p.t)),
      el('td', null, fmt(p.left?.value)),
      el('td', null, p.left?.frameId ?? '—'),
      el('td', null, fmt(p.right?.value)),
      el('td', null, p.right?.frameId ?? '—'),
    );
    tbody.append(tr);
  }
  table.append(tbody);
  tableWrap.append(table);
  host.append(tableWrap);
  host.append(el('p', 'chart-note', '分面小多图共享同一内容时间轴、各自量纲（不做双轴）；所有读数来自合成片段，回放帧不得作为现场实时证据。'));
  chartSig = sig;
}

function legendItem(colorVar, text) {
  const item = el('span', 'legend-item');
  const sw = el('span', 'swatch');
  sw.style.background = colorVar;
  item.append(sw, document.createTextNode(text));
  return item;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgNode(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function buildPairChart(pairs) {
  const W = 760, H = 286;
  const M = { left: 52, right: 18, top: 26, panelH: 92, gap: 30, bottom: 30 };
  const plotW = W - M.left - M.right;
  const tMin = Math.min(...pairs.map((p) => p.t));
  const tMax = Math.max(...pairs.map((p) => p.t));
  const x = (t) => M.left + (tMax === tMin ? plotW / 2 : ((t - tMin) / (tMax - tMin)) * plotW);
  const colors = { s1: cssVar('--series-1'), s2: cssVar('--series-2'), grid: cssVar('--grid-hairline'), axis: cssVar('--axis'), muted: cssVar('--text-muted'), ink: cssVar('--text-primary'), surface: cssVar('--surface-1') };

  const svg = svgNode('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '左右两轨配对变化分面折线图' });
  const panels = [
    { key: 'left', color: colors.s1, metric: pairs[0].left?.metric, top: M.top },
    { key: 'right', color: colors.s2, metric: pairs[0].right?.metric, top: M.top + M.panelH + M.gap },
  ];

  for (const panel of panels) {
    const vals = pairs.map((p) => p[panel.key]?.value).filter((v) => typeof v === 'number');
    let yMin, yMax;
    if (vals.length) {
      yMin = Math.min(...vals); yMax = Math.max(...vals);
      if (yMin === yMax) { yMin -= 1; yMax += 1; }
      const pad = (yMax - yMin) * 0.18; yMin -= pad; yMax += pad;
    } else { yMin = 0; yMax = 1; }
    const y = (v) => panel.top + M.panelH - ((v - yMin) / (yMax - yMin)) * M.panelH;

    // 网格与 y 刻度
    for (let i = 0; i <= 3; i++) {
      const yy = panel.top + (M.panelH * i) / 3;
      svg.append(svgNode('line', { x1: M.left, x2: W - M.right, y1: yy, y2: yy, stroke: colors.grid, 'stroke-width': 1 }));
      const tickVal = yMax - ((yMax - yMin) * i) / 3;
      const t = svgNode('text', { x: M.left - 8, y: yy + 4, 'text-anchor': 'end', 'font-size': 11, fill: colors.muted, style: 'font-variant-numeric:tabular-nums' });
      t.textContent = fmt(tickVal);
      svg.append(t);
    }
    // 面板标题
    const info = metricInfo(panel.metric, panel.key);
    const title = svgNode('text', { x: M.left, y: panel.top - 9, 'font-size': 12.5, 'font-weight': 700, fill: colors.ink });
    title.textContent = `${info.label}${info.unit ? '（' + info.unit + '）' : ''}`;
    svg.append(title);

    // 折线（空值断开）
    let pathD = '';
    let pen = false;
    pairs.forEach((p) => {
      const v = p[panel.key]?.value;
      if (typeof v !== 'number') { pen = false; return; }
      const px = x(p.t), py = y(v);
      pathD += `${pen ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)} `;
      pen = true;
    });
    if (pathD) svg.append(svgNode('path', { d: pathD, fill: 'none', stroke: panel.color, 'stroke-width': 2.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));

    // 数据点（带 surface 环）
    for (const p of pairs) {
      const v = p[panel.key]?.value;
      if (typeof v !== 'number') continue;
      const px = x(p.t), py = y(v);
      svg.append(svgNode('circle', { cx: px, cy: py, r: 5.5, fill: colors.surface }));
      svg.append(svgNode('circle', { cx: px, cy: py, r: 4, fill: panel.color }));
    }
    // 末点直接标注
    const lastNumeric = [...pairs].reverse().find((p) => typeof p[panel.key]?.value === 'number');
    if (lastNumeric) {
      const v = lastNumeric[panel.key].value;
      const lbl = svgNode('text', { x: x(lastNumeric.t) + 8, y: y(v) - 8, 'font-size': 12, 'font-weight': 700, fill: colors.ink, style: 'font-variant-numeric:tabular-nums' });
      lbl.textContent = fmt(v);
      svg.append(lbl);
    }
  }

  // 共享 x 轴
  const axisY = M.top + 2 * M.panelH + M.gap;
  svg.append(svgNode('line', { x1: M.left, x2: W - M.right, y1: axisY, y2: axisY, stroke: colors.axis, 'stroke-width': 1.2 }));
  for (const p of pairs) {
    const px = x(p.t);
    svg.append(svgNode('line', { x1: px, x2: px, y1: axisY, y2: axisY + 5, stroke: colors.axis }));
    const t = svgNode('text', { x: px, y: axisY + 18, 'text-anchor': 'middle', 'font-size': 11, fill: colors.muted, style: 'font-variant-numeric:tabular-nums' });
    t.textContent = `t=${p.t}`;
    svg.append(t);
  }

  // 悬停层与十字线
  const cross = svgNode('g', { id: 'crosshair', visibility: 'hidden' });
  const line = svgNode('line', { y1: M.top - 14, y2: axisY + 2, stroke: colors.muted, 'stroke-width': 1, 'stroke-dasharray': '3 3' });
  const c1 = svgNode('circle', { r: 5, fill: colors.s1, stroke: colors.surface, 'stroke-width': 2 });
  const c2 = svgNode('circle', { r: 5, fill: colors.s2, stroke: colors.surface, 'stroke-width': 2 });
  cross.append(line, c1, c2);
  svg.append(cross);
  svg.appendChild(svgNode('rect', { class: 'hover-capture', x: M.left, y: M.top - 16, width: plotW, height: axisY - M.top + 20, fill: 'transparent' }));
  svg._layout = { x, yPanels: panels.map((p) => ({ top: p.top, color: p.color })), cross, line, c1, c2, M, pairs };
  return svg;
}

function attachChartHover(wrap, svg, tooltip, pairs, infoL, infoR) {
  const layout = svg._layout;
  const capture = svg.querySelector('.hover-capture');
  const hide = () => { layout.cross.setAttribute('visibility', 'hidden'); tooltip.style.display = 'none'; };
  capture.addEventListener('mousemove', (event) => {
    const rect = svg.getBoundingClientRect();
    const scaleX = 760 / rect.width;
    const mx = (event.clientX - rect.left) * scaleX;
    let best = 0, bestD = Infinity;
    pairs.forEach((p, i) => {
      const px = layout.x(p.t);
      const d = Math.abs(px - mx);
      if (d < bestD) { bestD = d; best = i; }
    });
    const p = pairs[best];
    const px = layout.x(p.t);
    layout.line.setAttribute('x1', px); layout.line.setAttribute('x2', px);
    const yOf = (panelTop, v) => {
      // 与 buildPairChart 同域近似：直接用点的 cy（从 DOM 取最稳妥）
      return null;
    };
    void yOf;
    const circles = svg.querySelectorAll('circle');
    // 找到该配对对应的两个数据点（每面板点顺序与 pairs 一致，跳过空值后索引可能不同；用 t 坐标匹配）
    const pointCircles = [...circles].filter((c) => c.getAttribute('r') === '4');
    const leftC = pointCircles.filter((c) => Math.abs(Number(c.getAttribute('cx')) - px) < 0.6)[0];
    const rightC = pointCircles.filter((c) => Math.abs(Number(c.getAttribute('cx')) - px) < 0.6)[1];
    if (leftC) { layout.c1.setAttribute('cx', px); layout.c1.setAttribute('cy', leftC.getAttribute('cy')); }
    if (rightC) { layout.c2.setAttribute('cx', px); layout.c2.setAttribute('cy', rightC.getAttribute('cy')); }
    layout.cross.setAttribute('visibility', 'visible');

    const wrapRect = wrap.getBoundingClientRect();
    tooltip.style.display = 'block';
    tooltip.style.left = `${Math.min(wrapRect.width - 190, event.clientX - wrapRect.left + 14)}px`;
    tooltip.style.top = `${event.clientY - wrapRect.top + 10}px`;
    tooltip.innerHTML = '';
    tooltip.append(el('div', 'tt-t', `内容时刻 t=${p.t}（Δ ${p.delta ?? 0}）`));
    const row = (label, info, point, color) => {
      const r = el('div', 'tt-row');
      const left = el('span');
      const sw = el('span', 'swatch dot'); sw.style.background = color; sw.style.marginRight = '6px';
      left.append(sw, document.createTextNode(label));
      const b = el('b', null, `${fmt(point?.value)}${info.unit ? ' ' + info.unit : ''}  ${point?.frameId ?? ''}`);
      r.append(left, b); tooltip.append(r);
    };
    row(infoL.label, infoL, p.left, cssVar('--series-1'));
    row(infoR.label, infoR, p.right, cssVar('--series-2'));
  });
  capture.addEventListener('mouseleave', hide);
}

function renderQueue(sit) {
  const host = $('#queueBody');
  host.innerHTML = '';
  const p = sit.project;
  const live = sit.liveEvidence;

  const proj = el('div', 'group-item');
  const head = el('div', 'group-head');
  head.append(el('span', 'status-pill ' + (p.status === 'completed' ? 'accepted' : p.status === 'preparing' ? 'preparing' : 'ready'),
    p.status === 'completed' ? '✓ 已完成' : p.status === 'preparing' ? '⏳ 准备中' : '● 进行中'));
  head.append(el('span', null, `${p.name}（${p.kind === 'mobile' ? '流动展位' : p.kind === 'dynamic' ? '动态新展位' : '大型展位'}）`));
  proj.append(head);
  proj.append(el('div', 'kvline', `结束时刻：<b>${p.endAt ?? '未结束（不得预填）'}</b>；收尾口径：<b>${p.attestation?.kind ?? '未声明'}</b>`));
  proj.append(el('div', 'kvline', `多屏真实实显：<b>${sit.liveConfirmed ? '已确认' : '未确认'}</b>（要求屏：${(p.livePlan?.screens ?? []).join('、') || 'left/right'}${p.livePlan?.base ? '，基准 ' + p.livePlan.base : ''}）`));
  if (!live.confirmed && live.missing?.length) {
    const ul = el('ul', 'group-reasons');
    for (const m of live.missing) ul.append(el('li', null, `${m.screen}：${m.reason}`));
    proj.append(ul);
  }
  host.append(proj);

  for (const g of sit.awaitingGroups ?? []) {
    const item = el('div', 'group-item');
    const h = el('div', 'group-head');
    h.append(el('span', 'status-pill ' + g.status, g.status === 'blocked' ? '⛔ blocked' : '⏳ waiting'));
    h.append(el('span', null, g.group));
    item.append(h);
    const ul = el('ul', 'group-reasons');
    for (const r of g.reasons ?? []) ul.append(el('li', null, r.message ?? r.code));
    item.append(ul);
    if (g.actionHint) item.append(el('p', 'group-hint', `→ ${g.actionHint}`));
    host.append(item);
  }

  const blockers = sit.completionBlockers ?? [];
  if (blockers.length) {
    const item = el('div', 'group-item');
    item.append(el('div', 'group-head', null, '完成前阻塞'));
    const ul = el('ul', 'group-reasons');
    for (const b of blockers) ul.append(el('li', null, `[${b.code}] ${b.message}`));
    item.append(ul);
    host.append(item);
  }
  if (!(sit.awaitingGroups?.length) && !blockers.length) {
    host.append(el('p', 'chart-note', '所有可比条件与归档交接均已满足。'));
  }
}

function renderLedger(sit) {
  const host = $('#ledgerBody');
  host.innerHTML = '';
  const showId = selectedShow;

  // 剪辑
  const clipBlock = el('div', 'ledger-block');
  clipBlock.append(el('h3', null, `剪辑与观众实领（${sit.clips?.length ?? 0}）`));
  const ticketsByClip = new Map();
  for (const t of STATE.tickets ?? []) {
    if (!ticketsByClip.has(t.clipId)) ticketsByClip.set(t.clipId, []);
    ticketsByClip.get(t.clipId).push(t);
  }
  for (const c of sit.clips ?? []) {
    const row = el('div', 'clip-row');
    const r1 = el('div', 'row1');
    r1.append(el('span', `status-pill ${c.status}`, c.status));
    r1.append(el('span', 'clip-title', c.title));
    r1.append(el('span', 'clip-id', c.id));
    row.append(r1);
    const detail = el('div', 'clip-detail');
    detail.append(el('span', null, `模式 ${c.mode} · 基准 ${c.base ?? '—'} · 版本 v${c.version}`));
    detail.append(el('span', null, c.range ? `内容范围 ${c.range.from}~${c.range.to}` : '无范围'));
    detail.append(el('span', null, `领取 ${c.claims} · 补注 ${c.annotations}`));
    row.append(detail);
    const tickets = ticketsByClip.get(c.id) ?? [];
    for (const t of tickets) {
      const tr = el('div', 'clip-detail');
      tr.append(el('span', 'code-chip', `🎫 ${t.id} → v${t.version} @t=${t.at}（观众实领）`));
      row.append(tr);
    }
    clipBlock.append(row);
  }
  host.append(clipBlock);

  // 归档段
  const archBlock = el('div', 'ledger-block');
  const pkgs = (STATE.archive?.packages ?? []).filter((p) => p.showId === showId);
  archBlock.append(el('h3', null, `归档交接（${pkgs.length}）`));
  if (!pkgs.length) archBlock.append(el('p', 'chart-note', '本场尚无归档段。'));
  for (const p of pkgs) {
    const row = el('div', 'arch-row');
    const r1 = el('div', 'row1');
    r1.append(el('span', `status-pill ${p.status}`, p.status === 'handed-over' ? `交接完成 · ${p.disposition?.includes('deferred') ? '延后保留断点' : '接受完整对照'}` : p.status));
    r1.append(el('span', 'clip-title', p.title));
    r1.append(el('span', 'clip-id', p.id));
    row.append(r1);
    const detail = el('div', 'clip-detail');
    detail.append(el('span', null, `承诺内容 ${p.promise?.content ? `${p.promise.content.base} ${p.promise.content.from}~${p.promise.content.to}` : '—'}`));
    detail.append(el('span', null, `断点 ${p.breakpoints?.length ?? 0} · 晚到增量 ${p.lateAdditions?.length ?? 0}`));
    if (p.handover) detail.append(el('span', 'code-chip', `回执 ${p.handover.receiptId}`));
    row.append(detail);
    if (p.deferReason) row.append(el('p', 'chart-note', `延后原因：${p.deferReason}`));
    if (p.coverage?.explanation) row.append(el('p', 'chart-note', p.coverage.explanation));
    if (p.breakpoints?.length) {
      const ul = el('ul', 'breakpoints');
      for (const b of p.breakpoints.slice(0, 8)) ul.append(el('li', null, `t=${b.at} [${b.type}] ${b.detail ?? ''}`));
      row.append(ul);
    }
    archBlock.append(row);
  }
  host.append(archBlock);
}

// ── 控件 ─────────────────────────────────────────────────────
$('#showSelect').addEventListener('change', (e) => {
  selectedShow = e.target.value;
  localStorage.setItem('booth-show', selectedShow);
  render();
});

$('#themeBtn').addEventListener('click', () => {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : mq.matches;
  document.documentElement.dataset.theme = dark ? 'light' : 'dark';
  refresh();
});

$('#runDemoBtn').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '运行中…（77 项断言）';
  try {
    const { status, body } = await api('/api/demo/run', { method: 'POST' });
    if (status === 200 && body.ok) {
      toast(body.result.reused ? '完整演示叙事已在本服务引擎中（复用当前账本）' : `完整演示叙事已在本服务引擎办理完成（${body.result.checks} 项断言）`);
    } else {
      toast(`演示叙事失败：${body?.error?.message ?? status}`, true);
    }
    await refresh();
  } catch (error) {
    toast(`请求失败：${error.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
});

$('#runCmdBtn').addEventListener('click', async () => {
  const name = $('#cmdName').value.trim();
  let args = {};
  try { args = JSON.parse($('#cmdArgs').value || '{}'); } catch (e) {
    $('#cmdResult').textContent = `args 不是合法 JSON：${e.message}`;
    return;
  }
  const pre = $('#cmdResult');
  pre.textContent = '执行中…';
  const { status, body } = await api('/api/commands', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: name, args }),
  });
  pre.textContent = `HTTP ${status}\n` + JSON.stringify(body, null, 2);
  if (status === 200) refresh();
});

refresh();
setInterval(refresh, 2000);
