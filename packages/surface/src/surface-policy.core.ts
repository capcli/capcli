import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  type CapcliVerb,
  type CliFlagSpec,
  FROZEN_LIMITS,
  type Principal,
  TOKEN_CAGE,
  createCapcliError,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { readEnvVarAdapter } from "./runtime.adapter";
import {
  type AxisFlags,
  type JsonObject,
  type JsonSchemaObject,
  type JsonSchemaProperty,
  type TransportCommandSpec,
} from "@dyffr/contracts";
import type { InspectTargetResolution } from "./projection.types";
import type { VerbCommandOptions } from "./surface.types";

const KIND_TYPE_MAP: Readonly<Record<CliFlagSpec["kind"], string>> = {
  string: "string",
  boolean: "boolean",
  number: "number",
  string_list: "array",
};

const toPropSchema = (spec: CliFlagSpec): JsonSchemaProperty => ({
  type: KIND_TYPE_MAP[spec.kind],
  description: spec.description,
  ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
  ...(spec.enumValues !== undefined ? { enum: spec.enumValues } : {}),
});

export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
  const universalProps = Object.fromEntries(CLI_FLAG_SPECS.filter((s) => s.verbs === "universal").map((s) => [s.wireKey, toPropSchema(s)]));
  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
    const props: Record<string, JsonSchemaProperty> = { ...universalProps };
    for (const k of cmd.positionalKeys) props[k] = { type: "string", description: `${cmd.verb} ${k}` };
    for (const f of CLI_FLAG_SPECS) {
      if (f.verbs !== "universal" && f.verbs.includes(cmd.verb)) props[f.wireKey] = toPropSchema(f);
    }
    const inputSchema: JsonSchemaObject = {
      type: "object",
      properties: props,
      required: cmd.requiredWireKeys,
      additionalProperties: false,
    };
    return {
      name: cmd.verb,
      kind: cmd.kind === "mutate" ? "mutate" : "query",
      description: cmd.description,
      inputSchema,
      requireOpId: false,
      argKeys: Object.keys(props),
    };
  });
}

function isAgentHarnessVar(key: string, val: string | undefined): boolean {
  return val !== undefined && val !== "" && (key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEX_") || key === "CURSOR_AGENT");
}

export function isAgentHarnessEnvCore(envVars: Readonly<Record<string, string | undefined>>): boolean {
  return Object.keys(envVars).some((key) => isAgentHarnessVar(key, envVars[key]));
}

export function resolveEffectiveTtyCore(
  isTty: boolean,
  principal: Principal,
  envVars: Readonly<Record<string, string | undefined>>,
): boolean {
  if (principal !== "human" || (envVars["CI"] !== undefined && envVars["CI"] !== "")) return false;
  const noColor = envVars["NO_COLOR"] !== undefined && envVars["NO_COLOR"] !== "";
  const dumbTerm = envVars["TERM"] === "dumb";
  return isTty && !noColor && !dumbTerm && !isAgentHarnessEnvCore(envVars);
}

const SESSION_ID_RE = /^[A-Za-z0-9._:@/-]+$/;

export function resolveSessionIdCore(
  explicitSession: string | undefined,
  envVars: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const candidate = explicitSession !== undefined && explicitSession.length > 0 ? explicitSession : envVars["CAPCLI_SESSION"];
  if (candidate === undefined || candidate.length === 0) return undefined;
  if (candidate.length > FROZEN_LIMITS.MAX_SESSION_ID_CHARS) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `session id exceeds ${FROZEN_LIMITS.MAX_SESSION_ID_CHARS} chars`,
      "caller",
      candidate.length,
      FROZEN_LIMITS.MAX_SESSION_ID_CHARS,
    );
  }
  if (!SESSION_ID_RE.test(candidate)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "session id contains disallowed characters", "caller");
  }
  return candidate;
}

const DURATION_UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseWithinDurationMsCore(raw: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(raw);
  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)`);
  const unitMs = DURATION_UNIT_MS[match[2] ?? ""] ?? 0;
  const value = Number(match[1]) * unitMs;
  if (!Number.isFinite(value) || value <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid --within duration ${raw}`);
  return value;
}

export function normalizeTurnsLimitCore(raw: number | undefined): number {
  if (raw === undefined) return FROZEN_LIMITS.DEFAULT_INSPECT_TURNS_LIMIT;
  if (!Number.isInteger(raw) || raw <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", "--limit must be a positive integer");
  return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
}

const NON_TURN_INSPECT_KINDS: readonly InspectTargetResolution["kind"][] = [
  "turn",
  "corr",
  "session",
  "view",
  "resource_meta",
  "view_meta",
];

export function assertSyncFlagsAllowedCore(
  verb: CapcliVerb,
  wireArgs: JsonObject,
  sync: AxisFlags,
  inspectKind?: InspectTargetResolution["kind"],
): void {
  if (sync.ifState !== undefined && verb !== "emit") throw createCapcliError("E_BANNED_FLAG", `--if-state is invalid for ${verb}`);
  const hasViewSync = [sync.since, sync.have, sync.repair, sync.fields, sync.budget, sync.after].some((v) => v !== undefined);
  if (!hasViewSync) return;
  if (verb === "query") return;
  if (verb === "status" && (wireArgs["caps"] === true || wireArgs["attention"] === true)) return;
  if (verb === "inspect" && (inspectKind === undefined || inspectKind === "view" || wireArgs["turns"] === true)) return;
  throw createCapcliError("E_BANNED_FLAG", `sync flags are invalid for ${verb}`);
}

export function assertInspectFlagApplicabilityCore(
  kind: InspectTargetResolution["kind"],
  opts: VerbCommandOptions,
  sync?: AxisFlags,
): void {
  if (opts.forPermit !== undefined && kind !== "cell") throw createCapcliError("E_BANNED_FLAG", "--for is only valid on inspect <cell>");
  if (opts.turns && NON_TURN_INSPECT_KINDS.includes(kind)) {
    throw createCapcliError("E_BANNED_FLAG", `--turns is invalid for inspect ${kind} target`);
  }
  if (!opts.turns && (opts.within !== undefined || opts.outcome !== undefined || opts.limit !== undefined)) {
    throw createCapcliError("E_BANNED_FLAG", "--within, --outcome, and --limit require --turns");
  }
  if (sync !== undefined) assertSyncFlagsAllowedCore("inspect", { turns: Boolean(opts.turns) }, sync, kind);
}

export { pickJsonFieldCore } from "./jcs-payload.core";

export function resolveWorkspaceMirrorCore(workspaceDir: string, explicitMirror?: string): string | undefined {
  return resolveMirrorUriCore(
    explicitMirror,
    readEnvVarAdapter("CAPCLI_MIRROR"),
    readOptionalRootConfigAdapter(workspaceDir),
  );
}

function readOptionalRootConfigAdapter(workspaceDir: string): string | null {
  return readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
}

function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
  if (tokens > tokenCeil)
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `${kind} payload ${tokens} tokens exceeds ${tokenCeil}; re-read with --fields or --out`,
      "caller",
      tokens,
      tokenCeil,
    );
  if (bytes > byteCeil)
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `${kind} payload ${bytes} bytes exceeds ${byteCeil}; re-read with --fields or --out`,
      "caller",
      bytes,
      byteCeil,
    );
}

const CAGE_BOUNDS: Readonly<Record<"status" | "caps" | "leaf", readonly [number, number]>> = {
  status: [TOKEN_CAGE.L1_STATUS_TOKENS, TOKEN_CAGE.L1_STATUS_BYTES],
  caps: [TOKEN_CAGE.L2_CAPS_TOKENS, TOKEN_CAGE.L2_CAPS_BYTES],
  leaf: [TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_BYTES],
};

export function assertTokenCageCore(kind: "status" | "caps" | "leaf" | "json", utf8Bytes: number): void {
  if (kind === "json") {
    if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES) {
      throw createCapcliError(
        "E_NEEDS_INPUT",
        `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}; re-read with --fields or --out`,
        "caller",
        utf8Bytes,
        TOKEN_CAGE.ENVELOPE_MAX_BYTES,
      );
    }
    return;
  }
  const [tokCeil, byteCeil] = CAGE_BOUNDS[kind];
  enforceCage(Math.ceil(utf8Bytes / 4), tokCeil, utf8Bytes, byteCeil, kind);
}

export function resolveMirrorUriCore(
  explicitMirror: string | undefined,
  envMirror: string | undefined,
  rootConfigJson: string | null,
): string | undefined {
  const fromFlag = explicitMirror !== undefined && explicitMirror.length > 0 ? explicitMirror : undefined;
  const fromEnv = envMirror !== undefined && envMirror.length > 0 ? envMirror : undefined;
  let fromRoot: string | undefined;
  if (rootConfigJson !== null) {
    const parsed = parseJcs(rootConfigJson);
    if (isJcsObject(parsed) && typeof parsed["mirror"] === "string" && parsed["mirror"].length > 0) fromRoot = parsed["mirror"];
  }
  const chosen = fromFlag ?? fromEnv ?? fromRoot;
  return chosen === "none" ? undefined : chosen;
}
