// 领域错误：所有业务规则违反都带稳定 code，便于 CLI / HTTP / 测试断言。
export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export const CODE = Object.freeze({
  BAD_REQUEST: 'BAD_REQUEST',
  NOT_FOUND: 'NOT_FOUND',
  // 时间基准 / 对照
  BASE_MISMATCH: 'BASE_MISMATCH',
  BASE_UNRESOLVED: 'BASE_UNRESOLVED',
  REFERENCE_UNKNOWN: 'REFERENCE_UNKNOWN',
  OUTSIDE_VALIDITY: 'OUTSIDE_VALIDITY',
  INSUFFICIENT_OVERLAP: 'INSUFFICIENT_OVERLAP',
  ORIGIN_MISMATCH: 'ORIGIN_MISMATCH',
  LABEL_CONTRADICTION: 'LABEL_CONTRADICTION',
  // 剪辑 / 发布
  CLIP_NOT_READY: 'CLIP_NOT_READY',
  CLIP_NOT_SENT: 'CLIP_NOT_SENT',
  CLIP_ALREADY_CLAIMED_VERSION: 'CLIP_ALREADY_CLAIMED_VERSION',
  // 播放器 / 架位
  WHOLE_PACKAGE_ONLY: 'WHOLE_PACKAGE_ONLY',
  PACKAGE_NOT_LOADED: 'PACKAGE_NOT_LOADED',
  DEVICE_TAKEN_OVER: 'DEVICE_TAKEN_OVER',
  MOUNT_CONFLICT: 'MOUNT_CONFLICT',
  // 现场 / 归档 / 场次
  LIVE_NOT_CONFIRMED: 'LIVE_NOT_CONFIRMED',
  ARCHIVE_NOT_HANDED: 'ARCHIVE_NOT_HANDED',
  SHOW_ALREADY_COMPLETED: 'SHOW_ALREADY_COMPLETED',
  CARRYOVER_OPEN: 'CARRYOVER_OPEN',
  COMMAND_UNKNOWN: 'COMMAND_UNKNOWN',
});

export function fail(code, message, details) {
  throw new DomainError(code, message, details);
}

export function requireString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new DomainError(CODE.BAD_REQUEST, `缺少字符串参数 ${name}`);
  }
  return value;
}
