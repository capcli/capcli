import {
  DiagCode,
  type JcsValue,
  type SourceArchive,
  TRANSPORT_HEADERS,
  type TransportInvocationResult,
  archivePathModule,
  assertBlobMimeMatches,
  buildWireEnvelopeCore,
  canonicalizeJcs,
  createCapcliError,
  decodeTransportResult,
  errorMessageOfCore,
  filterArchiveEntries,
  hasRequestedOutFileCore,
  normalizeArchiveEntries,
  parseJcs,
  receiptOutFrame,
  stripUndefined,
  utf8Bytes,
} from "@capcli/protocol";
import {
  collectArchiveEntries,
  encodeTransportArchive,
  readConfinedBlobBytes,
  readEnvMap,
  readFdText,
  relativizePath,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  sha256Bytes,
  stdinIsTty,
  stringWidth,
  writeConfinedFile,
} from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { invocationWithWireArg, resolveSessionId } from "./cli-parse.core.js";
import type { BlobPutResult, ClientInvocation } from "./client.types.js";
import { formatControlResult } from "./format.core.js";
import { isDryRunInput, uploadBlob } from "./rpc.wire.js";

export function readStdinText(): string | null {
  if (stdinIsTty()) return null;
  const text = readFdText(0).trim();
  return text.length > 0 ? text : null;
}

export const writeClientFile = (workspace_dir: string, rel_path: string, bytes: Uint8Array): void =>
  writeConfinedFile(workspace_dir, rel_path, bytes, { mode: 0o644, dirMode: 0o755 });

export { filterArchiveEntries };

export function collectVerifyArchive(workspace_dir: string, slice?: string): SourceArchive {
  const entries = collectArchiveEntries(workspace_dir, { hardlinkOwner: (path) => archivePathModule(path) ?? "" });
  return normalizeArchiveEntries(filterArchiveEntries(entries, slice), slice);
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  txt: "text/plain",
  csv: "text/csv",
};

export const mimeFromPath = (file_path: string): string | undefined => MIME_BY_EXT[file_path.split(".").pop()?.toLowerCase() ?? ""];

const scopeKeyOf = (input: TransportInvocationInput): string | undefined =>
  input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);

function readBlobBytes(rel_path: string, workspace_dir: string): Uint8Array {
  try {
    return readConfinedBlobBytes(rel_path, workspace_dir, { excludePrefixes: [".capcli"] });
  } catch (err) {
    if (errorMessageOfCore(err).includes("relative path"))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `blob source ${JSON.stringify(rel_path)} must be a regular file inside the workspace; absolute paths outside the workspace and ../ paths are rejected`,
        culprit: "caller",
      });
    throw err;
  }
}

export async function handleRemoteBlobPut(
  upload: (scope_key: string | undefined, bytes: Uint8Array, mime: string | undefined) => Promise<string>,
  workspace_dir: string,
  input: TransportInvocationInput,
  file_path: string,
): Promise<BlobPutResult> {
  const scope_key = scopeKeyOf(input);
  const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : mimeFromPath(file_path);
  const bytes = readBlobBytes(relativizePath(workspace_dir, file_path, { realpathBase: true }), workspace_dir);
  assertBlobMimeMatches(bytes, mime ?? "application/octet-stream");
  const dry_run = isDryRunInput(input);
  const sha = dry_run ? sha256Bytes(bytes) : await upload(scope_key, bytes, mime);
  return {
    data: dry_run ? { dry_run: true, sha256: sha, bytes: bytes.byteLength } : { sha256: sha },
    state_modified: !dry_run,
    next_command: dry_run ? "capcli data blob-put <file>" : "capcli status",
  };
}

const INLINE_JSON_KEYS: Readonly<Record<string, string | undefined>> = { query: "params", emit: "payload" };

async function resolvePayloadArg(raw_arg: string, workspace_dir: string, upload?: (blob_path: string) => Promise<string>): Promise<string> {
  const parsed = resolveClientPayloadInput(raw_arg, workspace_dir, undefined, { excludePrefixes: [".capcli"] });
  return canonicalizeJcs(upload === undefined ? parsed : await resolveBlobRefsAsync(parsed, upload));
}

export async function resolveInlineJsonArg(invocation: ClientInvocation, workspace_dir: string): Promise<ClientInvocation> {
  let current = invocation;
  const is_secret_set = current.positional[0] === "secret-set" || (current.positional[0] === "secret" && current.positional[1] === "set");
  if (current.verb === "permit" && is_secret_set && current.wire_args["secret_value"] === undefined && !stdinIsTty()) {
    const secret = readFdText(0).trimEnd();
    if (secret.length > 0) current = invocationWithWireArg(current, "secret_value", secret);
  }
  if (current.verb === "permit") return current;
  const key = INLINE_JSON_KEYS[current.verb];
  if (key === undefined) return current;
  const raw = current.wire_args[key];
  if (typeof raw === "string" && (raw.startsWith("{") || raw.startsWith("["))) {
    try {
      parseJcs(raw);
    } catch {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `invalid ${key} JSON for ${current.verb}: not valid JSON`,
        culprit: "caller",
      });
    }
  }
  if (typeof raw !== "string" || (raw !== "-" && !(key === "params" && raw.startsWith("@")))) return current;
  const resolved = raw === "-" ? readStdinText() : await resolvePayloadArg(raw, workspace_dir);
  if (resolved === null)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `pipe JSON via stdin for ${current.verb} ${key} -`,
      culprit: "caller",
    });
  return invocationWithWireArg(current, key, resolved);
}

export async function buildTransportRpcLine(
  endpoint: string,
  permit_token: string | undefined,
  workspace_dir: string,
  input: TransportInvocationInput,
): Promise<string> {
  const slice = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
  const archive = input.command === "verify" ? collectVerifyArchive(workspace_dir, slice) : undefined;
  const args: Record<string, JcsValue> = { ...stripUndefined(input.args) };
  for (const key of ["bundle_out", "out", "arg"]) {
    if (typeof args[key] === "string") args[key] = relativizePath(workspace_dir, args[key], { realpathBase: true });
  }
  if (input.command === "emit" && !isDryRunInput(input)) {
    const scope_key = scopeKeyOf(input);
    const upload = (blob_path: string): Promise<string> =>
      uploadBlob(endpoint, permit_token, scope_key, readBlobBytes(blob_path, workspace_dir), mimeFromPath(blob_path));
    for (const key of ["payload", "state"]) {
      if (typeof args[key] === "string") args[key] = await resolvePayloadArg(args[key], workspace_dir, upload);
    }
  }
  const session = input.headers?.[TRANSPORT_HEADERS.SESSION] ?? resolveSessionId(undefined, readEnvMap());
  const hdr_out = input.headers?.[TRANSPORT_HEADERS.OUT];
  const headers: Record<string, string> = {
    ...input.headers,
    ...(hdr_out !== undefined ? { [TRANSPORT_HEADERS.OUT]: relativizePath(workspace_dir, hdr_out, { realpathBase: true }) } : {}),
    ...(session !== undefined && input.headers?.[TRANSPORT_HEADERS.SESSION] === undefined ? { [TRANSPORT_HEADERS.SESSION]: session } : {}),
  };
  const sync = stripUndefined({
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
    buildWireEnvelopeCore("transport", archive !== undefined ? { archive: encodeTransportArchive(archive) } : {}, {
      command: input.command,
      args,
      headers,
      sync,
      trace_id: input.traceId,
      auth_header: input.authHeader ?? permit_token ?? null,
    }),
  );
}

export function requestedOutFile(input: TransportInvocationInput, workspace_dir: string): string | undefined {
  if (!hasRequestedOutFileCore(input)) return undefined;
  const raw_out =
    typeof input.args["out"] === "string" && input.args["out"].length > 0 ? input.args["out"] : input.headers?.[TRANSPORT_HEADERS.OUT];
  return raw_out !== undefined && raw_out.length > 0 ? relativizePath(workspace_dir, raw_out, { realpathBase: true }) : undefined;
}

export function writeRequestedOutFile(
  input: TransportInvocationInput,
  json_text: string,
  workspace_dir: string,
  skip_paths?: Readonly<Record<string, string>>,
): void {
  const out_file = requestedOutFile(input, workspace_dir);
  if (out_file === undefined || (skip_paths !== undefined && Object.hasOwn(skip_paths, out_file))) return;
  writeClientFile(workspace_dir, out_file, utf8Bytes(json_text));
}

export async function deliverRemoteResult(
  input: TransportInvocationInput,
  raw: string,
  workspace_dir: string,
  read_only: boolean,
  on_ok: (res: TransportInvocationResult, client_files: Readonly<Record<string, string>>) => Promise<void>,
): Promise<TransportInvocationResult> {
  let decoded: ReturnType<typeof decodeTransportResult>;
  try {
    decoded = decodeTransportResult(raw);
  } catch (decode_err) {
    if (read_only) throw decode_err;
    throw createCapcliError({
      code: DiagCode.E_IO_AMBIGUOUS,
      remedy: "rpc response was unreadable after request was sent; outcome unknown",
      culprit: "engine",
    });
  }
  const { result: res, client_files } = decoded;
  if (res.outcome === "OK") await on_ok(res, client_files);
  const out_file = res.outcome === "OK" ? requestedOutFile(input, workspace_dir) : undefined;
  return out_file === undefined ? res : { ...res, frame: receiptOutFrame(out_file, res.frame?.token ?? null), render_entities: undefined };
}

export function deliverBlobPutResult(
  input: TransportInvocationInput,
  blob: BlobPutResult,
  workspace_dir: string,
): TransportInvocationResult {
  const json = JSON.stringify(blob.data);
  writeRequestedOutFile(input, json, workspace_dir);
  const text = formatControlResult(
    { ok: true, verb: "data", state_modified: blob.state_modified, data: blob.data, next_command: blob.next_command },
    false,
    stringWidth,
  );
  const result: TransportInvocationResult = { outcome: "OK", exit_code: 0, frame: { kind: "snapshot", token: null, text, json } };
  const out_file = requestedOutFile(input, workspace_dir);
  return out_file === undefined
    ? result
    : { ...result, frame: receiptOutFrame(out_file, result.frame?.token ?? null), render_entities: undefined };
}
