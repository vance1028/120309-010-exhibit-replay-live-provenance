// 观测盒接入与来件账本。
//
// 协议差异（任务书 + inputs.json 口径）：
// - 旧观测盒：每次换缓存只发“更新时刻 at”与“编号 seq”。seq 只在 (box, boot)
//   缓存代际内有意义，跨盒子/跨 boot 的同号 seq（如 m1 与 m2 都是 seq 8）互不覆盖。
// - 新观测盒：额外发 capture（上一条边界）与 base（当时的位置配置）。
//
// 本层只负责来件存储与事实分类，绝不修改展台模式 / 屏分配 / 归档结论：
// 晚到的实时片段一律登记为 late-proof（历史校对），不能仅因 seq 更大就覆盖
// 有效回放、当前展台或同一时间参考。

import { CODE, DomainError } from './errors.mjs';
import { sortByAt } from './util.mjs';

export function bootKey(box, boot) {
  return `${box ?? '?'}::${boot ?? '?'}`;
}

export function detectProtocol(record) {
  // 新盒的判定特征是“上一条边界”capture；base 是随附的位置配置。
  return record && record.capture !== undefined && record.capture !== null ? 'modern' : 'legacy';
}

export class ObservationStore {
  constructor() {
    /** @type {Map<string, object>} 帧 id -> 规范化帧 */
    this.frames = new Map();
    /** @type {Map<string, {key:string,box:string,boot:string,protocol:string,seqSeen:Set<number>,ids:string[],chainLast:string|null,maxAt:number}>} */
    this.byBoot = new Map();
    /** 晚到实时片段（校对证据），按到达顺序 */
    this.lateProofs = [];
    /** 已封闭内容区间（剪辑已发 / 归档已收），用于判定晚到 */
    this.closedRanges = [];
    this.ingestEvents = [];
  }

  /** 登记一个已封闭区间 {base, from, to, refType, refId}。 */
  sealRange(range) {
    this.closedRanges.push({ ...range, sealedAt: range.sealedAt ?? null });
  }

  has(id) {
    return this.frames.has(id);
  }

  get(id) {
    return this.frames.get(id) ?? null;
  }

  all() {
    return [...this.frames.values()];
  }

  byIds(ids) {
    return (ids ?? []).map((id) => this.frames.get(id)).filter(Boolean);
  }

  /**
   * 接入一条来件。幂等：相同 id 重复到达返回 duplicate，不产生新事件。
   * @param {object} record 原始来件
   * @param {object} [opts]
   * @param {number} [opts.arrivedAt] 平台接收刻（操作时间轴）
   * @param {boolean} [opts.bulk=false] 资料批量导入（不做晚到分类）
   */
  ingest(record, opts = {}) {
    if (!record || typeof record !== 'object') {
      throw new DomainError(CODE.BAD_REQUEST, '来件必须是对象');
    }
    if (typeof record.id !== 'string' || !record.id) {
      throw new DomainError(CODE.BAD_REQUEST, '来件缺少字符串 id');
    }
    if (!Number.isFinite(record.at)) {
      throw new DomainError(CODE.BAD_REQUEST, `来件 ${record.id} 缺少数值 at（更新时刻）`);
    }
    if (record.seq !== undefined && !Number.isInteger(record.seq)) {
      throw new DomainError(CODE.BAD_REQUEST, `来件 ${record.id} 的 seq 必须是整数编号`);
    }

    const existing = this.frames.get(record.id);
    if (existing) {
      return { frame: existing, duplicate: true, late: false, warnings: [] };
    }

    const protocol = detectProtocol(record);
    const frame = {
      id: record.id,
      box: record.box ?? null,
      boot: record.boot ?? null,
      seq: record.seq ?? null,
      source: record.source ?? 'unknown', // live | archive
      at: record.at,
      base: record.base ?? null,
      capture: record.capture ?? null,
      protocol,
      metric: record.metric ?? null,
      value: record.value ?? null,
      readings: record.readings ?? null,
      arrivedAt: opts.arrivedAt ?? null,
      raw: record,
    };

    const key = bootKey(frame.box, frame.boot);
    let boot = this.byBoot.get(key);
    if (!boot) {
      boot = {
        key, box: frame.box, boot: frame.boot, protocol,
        seqSeen: new Set(), ids: [], chainLast: null, maxAt: -Infinity,
      };
      this.byBoot.set(key, boot);
    }
    const warnings = [];
    if (frame.seq !== null) {
      if (boot.seqSeen.has(frame.seq)) {
        warnings.push({ code: 'SEQ_REUSE', message: `同一缓存代际 ${key} 重复编号 seq=${frame.seq}（不同 id ${frame.id}），按不同来件保留` });
      }
      boot.seqSeen.add(frame.seq);
    }
    boot.ids.push(frame.id);
    boot.maxAt = Math.max(boot.maxAt, frame.at);
    if (protocol === 'modern') {
      // 新盒边界链：capture 指向上一条边界；断链只告警不丢件。
      if (frame.capture && boot.chainLast && frame.capture !== boot.chainLast &&
          !this.frames.has(frame.capture) && !boot.ids.includes(frame.capture)) {
        warnings.push({ code: 'CHAIN_GAP', message: `新盒 ${key} 的 capture=${frame.capture} 未在本代际见到上一条边界（可能经缓存换出）` });
      }
      boot.chainLast = frame.id; // 本帧成为最新边界
    }

    // 晚到判定：内容时刻落在已封闭区间内（或早于该 boot 已见最大时刻）。
    let late = false;
    let linkedRange = null;
    if (!opts.bulk) {
      const hit = this.closedRanges.find((r) =>
        (!r.base || r.base === frame.base) && frame.at >= r.from && frame.at <= r.to);
      if (hit) {
        late = true;
        linkedRange = hit;
      } else if (frame.at < boot.maxAt && frame.source === 'live') {
        // 晚于同盒已见更新时刻才到达的实时片段
        late = true;
        linkedRange = { base: frame.base, from: frame.at, to: frame.at, refType: 'boot-watermark' };
      }
    }
    frame.late = late;
    frame.lateLinkedRange = linkedRange ? { ...linkedRange } : null;

    this.frames.set(frame.id, frame);
    this.ingestEvents.push({ type: 'frame.ingested', id: frame.id, protocol, late, at: opts.arrivedAt ?? null });
    if (late) {
      const proof = {
        frameId: frame.id,
        box: frame.box, boot: frame.boot, seq: frame.seq,
        source: frame.source, at: frame.at, base: frame.base,
        metric: frame.metric, value: frame.value,
        arrivedAt: opts.arrivedAt ?? null,
        linkedRange: frame.lateLinkedRange,
        role: 'historical-proofreading',
        note: '晚到实时片段仅作历史校对，不覆盖有效回放、当前展台或同一时间参考',
      };
      this.lateProofs.push(proof);
      return { frame, duplicate: false, late: true, linkedRange, warnings, proof };
    }
    return { frame, duplicate: false, late: false, warnings };
  }

  /** 某 boot 按缓存编号排序的来件（seq 作用域仅限本 boot）。 */
  framesForBoot(box, boot) {
    const b = this.byBoot.get(bootKey(box, boot));
    if (!b) return [];
    return sortByAt(b.ids.map((id) => this.frames.get(id)).filter(Boolean));
  }

  /** 供序列化使用的纯数据。 */
  toJSON() {
    return {
      frames: [...this.frames.values()].map((f) => ({ ...f, raw: undefined })),
      lateProofs: this.lateProofs,
      closedRanges: this.closedRanges,
    };
  }

  static fromJSON(json) {
    const store = new ObservationStore();
    for (const f of json?.frames ?? []) store.frames.set(f.id, { ...f });
    store.lateProofs = json?.lateProofs ?? [];
    store.closedRanges = json?.closedRanges ?? [];
    // 重建 boot 索引
    for (const f of store.frames.values()) {
      const key = bootKey(f.box, f.boot);
      let b = store.byBoot.get(key);
      if (!b) {
        b = { key, box: f.box, boot: f.boot, protocol: f.protocol, seqSeen: new Set(), ids: [], chainLast: null, maxAt: -Infinity };
        store.byBoot.set(key, b);
      }
      if (f.seq !== null && f.seq !== undefined) b.seqSeen.add(f.seq);
      b.ids.push(f.id);
      b.maxAt = Math.max(b.maxAt, f.at);
      if (f.protocol === 'modern') b.chainLast = f.id;
    }
    return store;
  }
}
