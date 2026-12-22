import { formatRawHttpResponse, hostHeaderOk, parseRawHttpRequest, strictBearerToken, timingSafeTokenEq } from "./http-request.core.js";
import { startRawHttpServerAdapter } from "./http-server.adapter.js";
import type {
  RawHttpErrorFormatter,
  RawHttpHandler,
  RawHttpRequest,
  RawHttpResponse,
  RawHttpServerHandle,
  RawHttpServerOptions,
  RawHttpTlsOptions,
} from "./http-server.types.js";

export type { RawHttpRequest, RawHttpResponse, RawHttpServerHandle, RawHttpTlsOptions };
export { hostHeaderOk, strictBearerToken, timingSafeTokenEq };
import { bindBearerToFrameCore } from "./rpc-frame.core.js";

export const bindBearerToFrame = (...args: Parameters<typeof bindBearerToFrameCore>): ReturnType<typeof bindBearerToFrameCore> =>
  bindBearerToFrameCore(...args);

export function startRawHttpServer(
  options: RawHttpServerOptions,
  handler: RawHttpHandler,
  formatError: RawHttpErrorFormatter,
): RawHttpServerHandle {
  return startRawHttpServerAdapter(options, handler, formatError, { parse: parseRawHttpRequest, format: formatRawHttpResponse });
}
