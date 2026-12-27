import { DiagCode } from "./diagnostics.core.js";
import type { IoReply } from "./resource.types.js";
import type { DiagnosticCode, JcsValue } from "./wire.types.js";

export function normalizeIoReplyCore(
  ok: boolean,
  data?: JcsValue,
  errorCode?: DiagnosticCode,
  httpStatus?: number,
  ioId?: string,
): IoReply {
  const meta = {
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    ...(ioId !== undefined ? { io_id: ioId } : {}),
  };
  return ok
    ? { ok: true, data: data === undefined ? null : data, ...meta }
    : { ok: false, error_code: errorCode ?? DiagCode.E_IO_UPSTREAM, ...meta };
}
