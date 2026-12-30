import {
  DiagCode,
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  buildWireEnvelopeCore,
  canonicalizeJcs,
  createCapcliError,
  parseJcs,
  parsedCommandOfWireCore,
  resolveSessionId,
  stripUndefined,
} from "@capcli/protocol";
import {
  collectWorktreeArchive,
  encodeTransportArchive,
  readEnvMap,
  readFdText,
  readWorktreeBlobBytes,
  relativizeWorkspacePath,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  stdinIsTty,
} from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import type { ShellInvocation } from "./cli-parse.core.js";
import { isDryRunInput } from "./output-delivery.wire.js";
import { mimeFromPath } from "./rpc-blob.wire.js";
import { uploadBlob } from "./rpc-client.wire.js";
import { readStdinText } from "./stdio.wire.js";

const withWireArg = (shell: ShellInvocation, key: string, value: JcsValue): ShellInvocation => {
  const wireArgs = { ...shell.wireArgs, [key]: value };
  return { ...shell, wireArgs, command: parsedCommandOfWireCore(shell.verb, shell.positional, wireArgs) };
};

type BlobUploader = (blobPath: string) => Promise<string>;

const INLINE_JSON_KEYS: Readonly<Record<string, string | undefined>> = { query: "params", emit: "payload" };

async function resolvePayloadArg(rawArg: string, workspaceDir: string, upload?: BlobUploader): Promise<string> {
  const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
  const resolved = upload === undefined ? parsed : await resolveBlobRefsAsync(parsed, upload);
  return canonicalizeJcs(resolved);
}

function withSecretFromStdin(shell: ShellInvocation): ShellInvocation {
  const isSecretSet = shell.positional[0] === "secret-set" || (shell.positional[0] === "secret" && shell.positional[1] === "set");
  if (shell.verb !== "permit" || !isSecretSet || shell.wireArgs["secret_value"] !== undefined || stdinIsTty()) return shell;
  const secret = readFdText(0).trimEnd();
  if (secret.length === 0) return shell;
  return withWireArg(shell, "secret_value", secret);
}

export async function resolveInlineJsonArg(input: ShellInvocation, workspaceDir: string): Promise<ShellInvocation> {
  const shell = withSecretFromStdin(input);
  if (shell.verb === "permit") return shell;
  const key = INLINE_JSON_KEYS[shell.verb];
  if (key === undefined) return shell;
  const raw = shell.wireArgs[key];
  if (typeof raw === "string" && (raw.startsWith("{") || raw.startsWith("["))) {
    try {
      parseJcs(raw);
    } catch {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `invalid ${key} JSON for ${shell.verb}: not valid JSON`,
        culprit: "caller",
      });
    }
  }
  if (typeof raw !== "string" || (raw !== "-" && !(key === "params" && raw.startsWith("@")))) return shell;
  const resolved = raw === "-" ? readStdinText() : await resolvePayloadArg(raw, workspaceDir);
  if (resolved === null)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `pipe JSON via stdin for ${shell.verb} ${key} -`, culprit: "caller" });
  return withWireArg(shell, key, resolved);
}

async function resolveTransportArgs(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<Record<string, JcsValue>> {
  const next: Record<string, JcsValue> = { ...stripUndefined(input.args) };
  for (const key of ["bundle_out", "out", "arg"]) {
    if (typeof next[key] === "string") next[key] = relativizeWorkspacePath(workspaceDir, next[key], { realpathBase: true });
  }
  if (input.command !== "emit" || isDryRunInput(input)) return next;
  const scopeKey =
    input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
  const upload: BlobUploader = (blobPath) =>
    uploadBlob(endpoint, permitToken, scopeKey, readWorktreeBlobBytes(blobPath, workspaceDir), mimeFromPath(blobPath));
  for (const key of ["payload", "state"]) {
    if (typeof next[key] === "string") next[key] = await resolvePayloadArg(next[key], workspaceDir, upload);
  }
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
  const session = input.headers?.[TRANSPORT_HEADERS.SESSION] ?? resolveSessionId(undefined, readEnvMap());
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
