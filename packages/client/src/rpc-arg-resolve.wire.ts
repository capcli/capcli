import {
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  buildWireEnvelopeCore,
  canonicalizeJcs,
  resolveSessionId,
  stripUndefined,
} from "@capcli/protocol";
import {
  collectWorktreeArchive,
  encodeTransportArchive,
  readEnvMap,
  readWorktreeBlobBytes,
  relativizeWorkspacePath,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
} from "@capcli/runtime";
import { isDryRunInput } from "./output-delivery.wire.js";
import { mimeFromPath } from "./rpc-blob.wire.js";
import { uploadBlob } from "./rpc-client.wire.js";
import type { TransportInvocationInput } from "./transport.types.js";

/**
 * Client-side argument resolution before the wire: workspace-relative
 * paths, inline payload/state JSON with blob-ref uploads, verify archive,
 * session header, and the protocol wire envelope (single codec).
 */

async function resolveClientJsonArg(
  rawArg: string,
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  scopeKey: string | undefined,
): Promise<string> {
  const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
  const resolved = await resolveBlobRefsAsync(parsed, (blobPath: string) =>
    uploadBlob(endpoint, permitToken, scopeKey, readWorktreeBlobBytes(blobPath, workspaceDir), mimeFromPath(blobPath)),
  );
  return canonicalizeJcs(resolved);
}

async function resolveTransportArgs(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<Record<string, JcsValue>> {
  const next: Record<string, JcsValue> = { ...stripUndefined(input.args) };
  for (const key of ["bundle_out", "out", "arg"]) {
    if (next[key] !== undefined)
      next[key] = typeof next[key] === "string" ? relativizeWorkspacePath(workspaceDir, next[key], { realpathBase: true }) : next[key];
  }
  if (input.command !== "emit") return next;
  if (isDryRunInput(input)) return next;
  const scopeKey =
    input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
  if (typeof next["payload"] === "string")
    next["payload"] = await resolveClientJsonArg(next["payload"], endpoint, permitToken, workspaceDir, scopeKey);
  if (typeof next["state"] === "string")
    next["state"] = await resolveClientJsonArg(next["state"], endpoint, permitToken, workspaceDir, scopeKey);
  return next;
}

export async function buildTransportRpcLine(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<string> {
  const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
  const archive = input.command === "verify" ? collectWorktreeArchive(workspaceDir, sliceVal) : undefined;
  const wireArchive: JcsObject = archive !== undefined ? { archive: encodeTransportArchive(archive) } : {};
  const args = await resolveTransportArgs(endpoint, permitToken, workspaceDir, input);
  const hdrSession = input.headers?.[TRANSPORT_HEADERS.SESSION];
  const session = hdrSession !== undefined ? hdrSession : resolveSessionId(undefined, readEnvMap());
  const hdrOut = input.headers?.[TRANSPORT_HEADERS.OUT];
  const headers: Record<string, string> = {
    ...input.headers,
    ...(hdrOut !== undefined ? { [TRANSPORT_HEADERS.OUT]: relativizeWorkspacePath(workspaceDir, hdrOut, { realpathBase: true }) } : {}),
    ...(session !== undefined && input.headers?.[TRANSPORT_HEADERS.SESSION] === undefined ? { [TRANSPORT_HEADERS.SESSION]: session } : {}),
  };
  const sync: Record<string, JcsValue> = stripUndefined({
    format: input.sync.format,
    fields: input.sync.fields !== undefined ? [...input.sync.fields] : undefined,
    since: input.sync.since,
    have: input.sync.have,
    repair: input.sync.repair,
    budget: input.sync.budget,
    after: input.sync.after,
    ifState: input.sync.ifState,
  });
  return canonicalizeJcs(
    buildWireEnvelopeCore("transport", wireArchive, {
      command: input.command,
      args,
      headers,
      sync,
      traceId: input.traceId,
      authHeader: input.authHeader ?? permitToken ?? null,
    }),
  );
}
