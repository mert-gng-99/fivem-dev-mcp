import type { BridgeErrorCode, DevconErrorCode, RconErrorCode } from './types.js';

/** Base error: tools turn `code` + `message` into an isError tool result. */
export class FivemMcpError<C extends string = string> extends Error {
  readonly code: C;
  readonly details?: unknown;
  constructor(code: C, message: string, details?: unknown) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

export class ConfigError extends FivemMcpError<'CONFIG'> {
  constructor(message: string, details?: unknown) {
    super('CONFIG', message, details);
  }
}

export class RconError extends FivemMcpError<RconErrorCode> {}
export class DevconError extends FivemMcpError<DevconErrorCode> {}

export class BridgeError extends FivemMcpError<BridgeErrorCode> {
  /** Set when code === 'REMOTE'. */
  readonly remoteCode?: string;
  readonly httpStatus?: number;
  constructor(code: BridgeErrorCode, message: string, opts: { remoteCode?: string; httpStatus?: number; details?: unknown } = {}) {
    super(code, message, opts.details);
    this.remoteCode = opts.remoteCode;
    this.httpStatus = opts.httpStatus;
  }
}
