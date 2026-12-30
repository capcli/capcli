import {
  CAPCLI_VERSION,
  type CapcliVerb,
  EXIT_CODES,
  type ExitCode,
  type OutputFormat,
  type VerbResult,
  assertTokenCage,
  pageHelpTextCore,
  pickJsonField,
  renderHelpTextCore,
  utf8Bytes,
  wireStr,
} from "@capcli/protocol";
import { newTraceId, stringWidth, writeConfinedClientFile } from "@capcli/runtime";
import type { ShellInvocation } from "./cli-parse.core.js";
import { formatControlResult } from "./format.core.js";
import { mapSurfaceFailure } from "./rpc-corr.wire.js";
import { writePrimaryFrame, writeStderrError } from "./stdio.wire.js";

export const HELP_ENV_LINES: readonly string[] = [
  "Environment:",
  "  CAPCLI_STATE_DIR  state directory (same as --state-dir; flag wins)",
  "  CAPCLI_ENDPOINT   daemon endpoint host:port[/path], http(s)://host:port[/path], unix://<socket-path>, <dir>/<name>.sock, or <drive>:\\<dir>\\<name>.sock; ssh:// unsupported",
  "  CAPCLI_PERMIT     permit token (same as --permit; flag wins)",
  "  CAPCLI_SESSION    session audit label (same as --session; flag wins)",
  "  CAPCLI_MIRROR     s3:// mirror uri (same as --mirror; flag wins)",
  "  CAPCLI_MASTER_KEY master key for sync-cache HMAC derivation; never printed",
  "  CAPCLI_RPC_CA     CA PEM file for self-signed daemon RPC TLS (client)",
  "  CAPCLI_RPC_CERT   mTLS client certificate PEM file for daemon RPC (with CAPCLI_RPC_KEY)",
  "  CAPCLI_RPC_KEY    mTLS client key PEM file for daemon RPC (with CAPCLI_RPC_CERT)",
  "  CAPCLI_MCP_TLS_CERT  MCP HTTP TLS certificate PEM file (with CAPCLI_MCP_TLS_KEY)",
  "  CAPCLI_MCP_TLS_KEY   MCP HTTP TLS key PEM file (with CAPCLI_MCP_TLS_CERT)",
  "  CAPCLI_MCP_TLS_CA    MCP HTTP mTLS client CA PEM file",
  "  CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK  1 allows plaintext non-loopback MCP HTTP bind (bearer permit still required)",
  "  CAPCLI_METRICS_TOKEN  bearer token for /metrics; does not authorize a non-loopback webhook bind",
  "  CAPCLI_VAULT_BACKEND vault backend aes256gcm|plaintext; must match instance.json vault.backend when both are set",
  "  CAPCLI_VAULT_KEY  vault key, base64-encoded 32 bytes; empty is an error, never unset",
  "  CAPCLI_VAULT_KEY_PREVIOUS previous vault key (base64-encoded 32 bytes) for rotation; secret-reload re-encrypts under CAPCLI_VAULT_KEY",
  "  Vault key file: <state>/private/keys/vault.key, base64-encoded 32 bytes (44 base64 chars, optional trailing newline), mode 0600 or stricter, owner-checked; hex and raw bytes are rejected",
  "  CAPCLI_SECRET_V2_<hex of vault path> env secret value; takes precedence over the vault file and is reported as source=env on secret-reload",
  "  CAPCLI_BUNDLE_PUBKEY pinned bundle Ed25519 public key (base64 SPKI DER or PEM); empty is an error, never unset",
  "  CAPCLI_BUNDLE_SIGNING_KEY bundle signing key path (Ed25519 PKCS8 PEM, mode 0600 or stricter); empty is an error, never unset",
  "  CAPCLI_ALLOW_UNSIGNED_BUNDLE 1 accepts unsigned bundles outside prod and re-signs on apply; refused in prod; other values are an error",
];

export function emitVersion(format: OutputFormat | undefined): ExitCode {
  writePrimaryFrame(format === "json" ? JSON.stringify({ version: CAPCLI_VERSION }) : `capcli ${CAPCLI_VERSION}`);
  return EXIT_CODES.OK;
}

export function emitHelp(
  verb: CapcliVerb | undefined,
  format: OutputFormat | undefined,
  wireArgs: Readonly<Record<string, unknown>> = {},
  remote = false,
): ExitCode {
  const budget = typeof wireArgs["budget"] === "number" ? wireArgs["budget"] : undefined;
  const after = typeof wireArgs["after"] === "string" ? wireArgs["after"] : undefined;
  if (budget === undefined && after === undefined) {
    const text = renderHelpTextCore({ verb, remote, envLines: HELP_ENV_LINES });
    writePrimaryFrame(format === "json" ? JSON.stringify({ verb: verb ?? null, help: text }) : text.trimEnd());
    return EXIT_CODES.OK;
  }
  const page = pageHelpTextCore(renderHelpTextCore({ verb, remote, envLines: HELP_ENV_LINES }), after, budget);
  writePrimaryFrame(
    format === "json"
      ? JSON.stringify({
          verb: verb ?? null,
          help: page.text,
          help_offset: page.offset,
          help_next_offset: page.nextOffset,
          help_total_lines: page.totalLines,
        })
      : page.text,
  );
  return EXIT_CODES.OK;
}

export function handleShellFailure(error: Error | null, format: OutputFormat | undefined): ExitCode {
  const mapped = mapSurfaceFailure(error, newTraceId());
  if (format === "json" && mapped.frame !== undefined) {
    writePrimaryFrame(mapped.frame.json);
    return mapped.exitCode;
  }
  if (mapped.frame !== undefined && mapped.frame.text.length > 0) writePrimaryFrame(mapped.frame.text);
  if (mapped.error !== undefined) writeStderrError(mapped.error);
  return mapped.exitCode;
}

interface ControlEmitSpec {
  readonly shell: ShellInvocation;
  readonly workspaceDir: string;
  readonly effectiveTty: boolean;
  readonly suppress: boolean;
}

export function emitControlResult(result: VerbResult, spec: ControlEmitSpec): ExitCode {
  const pick = wireStr(spec.shell.wireArgs, "pick");
  const out = wireStr(spec.shell.wireArgs, "out");
  const quiet = spec.shell.wireArgs["quiet"] === true;
  const noColor = spec.shell.wireArgs["no_color"] === true;
  const picked = pick !== undefined ? { picked: pickJsonField(result.data, pick) } : result.data;
  const jsonText = JSON.stringify(picked);
  if (out !== undefined) writeConfinedClientFile(out, utf8Bytes(jsonText), spec.workspaceDir);
  if (!quiet && !spec.suppress) {
    const isJson = spec.shell.format === "json";
    if (out !== undefined) {
      writePrimaryFrame(isJson ? JSON.stringify({ out }) : `out=${JSON.stringify(out)}`);
    } else {
      if (isJson) assertTokenCage("json", utf8Bytes(jsonText).byteLength);
      writePrimaryFrame(
        isJson
          ? jsonText
          : formatControlResult({ ...result, data: picked }, spec.effectiveTty && spec.shell.format !== "compact" && !noColor, stringWidth),
      );
    }
  }
  return result.ok ? EXIT_CODES.OK : result.failure.exitCode;
}
