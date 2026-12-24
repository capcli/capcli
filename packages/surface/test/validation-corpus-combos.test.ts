import { describe, expect, test } from "bun:test";
import { parseShellInvocation as extractCapcliShellArgs } from "@capcli/protocol";
import { CapcliDomainError, type CapcliVerb, DiagCode, type DiagnosticCode, TRANSPORT_HEADERS } from "@capcli/protocol";
import type { JsonObject } from "@dyffr/contracts";
import { assertTransportArgShapeCore, buildParsedCommandFromTransport } from "../src/dyffr-options.core.js";

type TransportCase = readonly [CapcliVerb, JsonObject] | readonly [CapcliVerb, JsonObject, Readonly<Record<string, string>>];
type CorpusCase = readonly [string, readonly string[] | null, TransportCase | null, DiagnosticCode | null, string | null];

const CONTRACT: DiagnosticCode = DiagCode.E_CONTRACT_VIOLATION;
const NEEDS: DiagnosticCode = DiagCode.E_NEEDS_INPUT;

const CASES: readonly CorpusCase[] = [
  [
    "flip transport env enum",
    ["status", "--env", "staging"],
    ["status", { env: "staging" }],
    CONTRACT,
    'invalid --env value "staging"; valid values: dev|sim|prod',
  ],
  [
    "flip transport format enum in args",
    ["status", "--format", "yaml"],
    ["status", { format: "yaml" }],
    CONTRACT,
    'invalid --format value "yaml"; valid values: compact|json|human',
  ],
  [
    "flip transport outcome enum",
    ["inspect", "cell", "--turns", "--outcome", "bogus"],
    ["inspect", { target: "cell", turns: true, outcome: "bogus" }],
    CONTRACT,
    'invalid --outcome value "bogus"; valid values: committed|denied|cell_fault|engine_fault|cancelled|cancelled_revoked|dlq|expired|ambiguous',
  ],
  [
    "flip transport bool value",
    ["emit", "cell.msg", "--dry-run=yes"],
    ["emit", { target: "cell.msg", dry_run: "yes" }],
    CONTRACT,
    'invalid --dry-run value "yes"; valid values: true|false',
  ],
  [
    "flip transport empty string value",
    ["emit", "cell.msg", "--intent="],
    ["emit", { target: "cell.msg", intent: "" }],
    CONTRACT,
    "flag --intent requires a non-empty value",
  ],
  ["flip transport intent on status", null, ["status", { intent: "x" }], CONTRACT, "flag --intent is invalid for status"],
  [
    "flip transport intent header on status",
    null,
    ["status", {}, { [TRANSPORT_HEADERS.INTENT]: "x" }],
    CONTRACT,
    "flag --intent is invalid for status",
  ],
  ["flip transport corr on query", null, ["query", { view: "ledger", corr: "c1" }], CONTRACT, "flag --corr is invalid for query"],
  ["flip transport scope on verify", null, ["verify", { scope_key: "tenant_a" }], CONTRACT, "flag --scope-key is invalid for verify"],
  ["flip transport dry-run on status", null, ["status", { dry_run: true }], CONTRACT, "flag --dry-run is invalid for status"],
  ["flip transport confirm on query", null, ["query", { view: "ledger", confirm: true }], CONTRACT, "flag --confirm is invalid for query"],
  [
    "shell intent on status message",
    ["status", "--intent", "x"],
    null,
    CONTRACT,
    "flag --intent is invalid for status; valid on: emit, apply",
  ],
  [
    "flip transport dry-run plus confirm",
    ["emit", "cell.msg", "--dry-run", "--confirm"],
    ["emit", { target: "cell.msg", dry_run: true, confirm: true }],
    CONTRACT,
    "cannot supply both --dry-run and --confirm",
  ],
  [
    "flip transport status projection combo",
    ["status", "--caps", "--drift"],
    ["status", { caps: true, drift: true }],
    CONTRACT,
    "--drift cannot combine with --caps/--attention/--receipt/--watch",
  ],
  [
    "flip transport bare status sync arg",
    ["status", "--since", "tok"],
    ["status", { since: "tok" }],
    CONTRACT,
    "flag --since is invalid for bare status; sync flags require --caps or --attention",
  ],
  [
    "flip transport inspect within without turns",
    ["inspect", "cell", "--within", "30m"],
    ["inspect", { target: "cell", within: "30m" }],
    CONTRACT,
    "flag --within is invalid for inspect without --turns; usage: capcli inspect <target>",
  ],
  [
    "flip transport inspect for with turns",
    ["inspect", "cell", "--turns", "--for", "permit-1"],
    ["inspect", { target: "cell", turns: true, for: "permit-1" }],
    CONTRACT,
    "--for is invalid with --turns; --for applies to inspect <cell>",
  ],
  [
    "flip transport data mime context",
    ["data", "backup", "--mime", "text/plain"],
    ["data", { sub: "backup", mime: "text/plain" }],
    CONTRACT,
    "flag --mime is invalid for data backup; usage: capcli data <subcommand> [arg]",
  ],
  [
    "flip transport permit principal context",
    ["permit", "list", "--principal", "agent"],
    ["permit", { sub: "list", principal: "agent" }],
    CONTRACT,
    "flag --principal is invalid for permit list; usage: capcli permit <subcommand> [arg]",
  ],
  [
    "flip transport emit wait dry-run",
    ["emit", "cell.msg", "--wait", "--dry-run"],
    ["emit", { target: "cell.msg", wait: true, dry_run: true }],
    CONTRACT,
    "--wait is invalid with --dry-run",
  ],
  [
    "flip transport emit state without dry-run",
    ["emit", "cell.msg", "--state", "{}"],
    ["emit", { target: "cell.msg", state: "{}" }],
    CONTRACT,
    "--state requires --dry-run",
  ],
  [
    "flip transport apply approve reject",
    ["apply", "--approve", "a1", "--reject", "r1"],
    ["apply", { approve: "a1", reject: "r1" }],
    CONTRACT,
    "cannot supply both --approve and --reject",
  ],
  [
    "flip transport apply approve positional",
    null,
    ["apply", { target: "bundle1", approve: "a1" }],
    CONTRACT,
    "--approve/--reject take no positional bundle argument",
  ],
  [
    "flip transport verify slice conflict",
    ["verify", "cell_a", "--slice", "cell_b"],
    ["verify", { target: "cell_a", slice: "cell_b" }],
    CONTRACT,
    'positional slice "cell_a" conflicts with --slice "cell_b"',
  ],
  [
    "flip transport query missing view",
    ["query"],
    ["query", {}],
    NEEDS,
    "missing <view> for query; usage: capcli query <view> [params-json]",
  ],
  [
    "flip transport query params without view",
    null,
    ["query", { params: "{}" }],
    NEEDS,
    "missing <view> for query; usage: capcli query <view> [params-json]",
  ],
  [
    "flip transport inspect missing target",
    ["inspect"],
    ["inspect", {}],
    NEEDS,
    "missing <target> for inspect; usage: capcli inspect <target>",
  ],
  ["flip transport permit missing sub", ["permit"], ["permit", {}], NEEDS, "missing <subcommand>; usage: capcli permit <subcommand> [arg]"],
  [
    "flip transport permit arg without sub",
    null,
    ["permit", { arg: "permit-1" }],
    NEEDS,
    "missing <subcommand>; usage: capcli permit <subcommand> [arg]",
  ],
  [
    "flip transport permit grant missing rights",
    ["permit", "grant"],
    ["permit", { sub: "grant" }],
    NEEDS,
    "missing --rights for permit grant (defaults: --principal agent, --taint grantor taint, --scope-key grantor scope, --turn-budget 100); usage: capcli permit grant --rights <a,b>",
  ],
  [
    "flip transport data blob-get missing out",
    ["data", "blob-get", "abc123"],
    ["data", { sub: "blob-get", arg: "abc123" }],
    NEEDS,
    "missing --out <file> for data blob-get; usage: capcli data blob-get <sha256> --out <file>",
  ],
  ["flip transport emit missing target", ["emit"], ["emit", {}], NEEDS, "missing <target>; usage: capcli emit <target> [payload-json]"],
  [
    "flip transport emit payload without target",
    null,
    ["emit", { payload: "{}" }],
    NEEDS,
    "missing <target>; usage: capcli emit <target> [payload-json]",
  ],
  [
    "flip transport permit inspect missing arg",
    ["permit", "inspect"],
    ["permit", { sub: "inspect" }],
    NEEDS,
    "missing <arg> for permit inspect; usage: capcli permit inspect <arg>",
  ],
  [
    "flip transport unknown subcommand",
    ["permit", "lst"],
    ["permit", { sub: "lst" }],
    CONTRACT,
    'unknown permit subcommand "lst"; did you mean list?; valid subcommands: list, inspect, grant, revoke, secret-set, secret-reload, approve',
  ],
  [
    "flip transport extra positional inspect arg key",
    null,
    ["inspect", { target: "cell", arg: "extra" }],
    CONTRACT,
    'unknown inspect argument "arg"',
  ],
  ["flip transport unknown argument", null, ["status", { bogus: true }], CONTRACT, 'unknown status argument "bogus"'],
  [
    "shell init fetch context",
    ["init", "--fetch"],
    null,
    CONTRACT,
    "flag --fetch is invalid for init; usage: capcli init [scaffold|resource|worktree] [args]",
  ],
  [
    "shell up tls unpaired",
    ["up", "--rpc-addr", "http://127.0.0.1:9443", "--rpc-tls-cert", "cert.pem"],
    null,
    CONTRACT,
    "--rpc-tls-cert and --rpc-tls-key must be supplied together",
  ],
  ["shell unknown flag suggestion", ["status", "--cap"], null, CONTRACT, "unknown flag --cap; did you mean --caps?"],
];

function diagnosticOf(run: () => void): CapcliDomainError["diagnostic"] {
  try {
    run();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic;
    throw err;
  }
  throw new Error("expected validation to throw");
}

function runTransport(transport: TransportCase): void {
  const [verb, args, headers] = transport;
  const input = { command: verb, args, headers: headers ?? {}, traceId: "corpus", sync: {} };
  const parsed = buildParsedCommandFromTransport(verb, input);
  assertTransportArgShapeCore(verb, input, parsed);
}

describe("flag and verb-arg validation corpus", () => {
  for (const [name, shell, transport, code, remedy] of CASES) {
    test(name, () => {
      if (code === null) {
        if (shell !== null) expect(() => extractCapcliShellArgs(shell)).not.toThrow();
        if (transport !== null) expect(() => runTransport(transport)).not.toThrow();
        return;
      }
      if (shell !== null) {
        const diag = diagnosticOf(() => extractCapcliShellArgs(shell));
        expect(diag.code).toBe(code);
        expect(diag.remedy).toBe(remedy ?? "");
      }
      if (transport !== null) {
        const diag = diagnosticOf(() => runTransport(transport));
        expect(diag.code).toBe(code);
        expect(diag.remedy).toBe(remedy ?? "");
      }
    });
  }
});
