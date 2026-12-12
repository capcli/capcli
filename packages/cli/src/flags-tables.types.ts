import type { CapcliVerb, ScaffoldTargetKind } from "./surface.types";

export const VERBS: readonly CapcliVerb[] = [
  "init",
  "status",
  "inspect",
  "query",
  "emit",
  "verify",
  "apply",
  "permit",
  "data",
  "up",
  "down",
  "mcp",
];

export const AXIS_FLAGS: readonly string[] = ["--since", "--have", "--repair", "--fields", "--budget", "--after", "--format", "--if-state"];

export const HEADER_FLAGS: readonly string[] = [
  "--intent",
  "--corr",
  "--env",
  "--dry-run",
  "--confirm",
  "--pick",
  "--out",
  "--quiet",
  "--no-color",
];

export const SCAFFOLD_TO_FLAGS: Readonly<Record<string, ScaffoldTargetKind>> = {
  "--to-cell": "cell",
  "--to-scenario": "scenario",
  "--to-fixture": "fixture",
  "--to-mock": "mock",
};

export const BOOL_FLAGS: readonly string[] = [
  "--recovery",
  "--dry-run",
  "--confirm",
  "--quiet",
  "--no-color",
  "--help",
  "--seed",
  "--refresh-surface",
  "--fetch",
  "--attention",
  "--caps",
  "--drift",
  "--receipt",
  "--watch",
  "--fast",
  "--contracts-only",
  "--infer-rights",
  "--no-surface",
  "--stage",
  "--wait",
  "--drop-poison",
  "--to-cell",
  "--to-scenario",
  "--to-fixture",
  "--to-mock",
];

export const OPTION_FLAG_MAP: Readonly<Record<string, string>> = {
  "--env": "env",
  "--intent": "intent",
  "--corr": "corrId",
  "--pick": "pick",
  "--out": "out",
  "--dry-run": "dryRun",
  "--confirm": "confirm",
  "--quiet": "quiet",
  "--no-color": "noColor",
  "--help": "help",
  "--recovery": "recovery",
  "--webhook-addr": "webhookAddr",
  "--rpc-addr": "rpcAddr",
  "--slice": "sliceCell",
  "--seed": "seed",
  "--mirror": "mirror",
  "--refresh-surface": "refreshSurface",
  "--from-corr": "fromCorr",
  "--openapi": "openapi",
  "--fetch": "fetchRemote",
  "--attention": "attention",
  "--caps": "caps",
  "--drift": "drift",
  "--receipt": "receipt",
  "--watch": "watch",
  "--fast": "fast",
  "--contracts-only": "contractsOnly",
  "--infer-rights": "inferRights",
  "--no-surface": "noSurface",
  "--bundle-out": "bundleOut",
  "--stage": "stageOnly",
  "--approve": "approveId",
  "--reject": "rejectId",
  "--expected-epoch": "expectedEpoch",
  "--dedup-key": "dedupKey",
  "--wait": "wait",
  "--replay-dlq": "replayDlq",
  "--target": "target",
  "--principal": "principal",
  "--taint": "taint",
  "--budget": "turnBudget",
  "--webhook-resource": "webhookResource",
  "--note": "note",
  "--mime": "mime",
  "--drop-poison": "dropPoison",
  "--resolution": "resolution",
  "--payload-json": "payloadJson",
  "--ops": "ops",
  "--rights": "rights",
};

export const POSITIONAL_KEYS: Readonly<Record<CapcliVerb, readonly [string, string]>> = {
  init: ["target", "arg"],
  status: ["target", "arg"],
  inspect: ["target", "arg"],
  query: ["view", "params"],
  emit: ["target", "payload"],
  verify: ["target", "arg"],
  apply: ["target", "arg"],
  permit: ["sub", "arg"],
  data: ["sub", "arg"],
  up: ["target", "arg"],
  down: ["target", "arg"],
  mcp: ["target", "arg"],
};

export interface ShellAcc {
  readonly passthrough: readonly string[];
  readonly positional: readonly string[];
  readonly options: Readonly<Record<string, string | boolean | readonly string[] | number>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly permitToken: string | undefined;
}

export const EMPTY_ACC: ShellAcc = { passthrough: [], positional: [], options: {}, headers: {}, permitToken: undefined };
