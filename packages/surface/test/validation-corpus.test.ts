import { describe, expect, test } from "bun:test";
import { parseShellInvocation as extractCapcliShellArgs } from "@capcli/protocol";
import { CapcliDomainError, type CapcliVerb, DiagCode, type DiagnosticCode } from "@capcli/protocol";
import type { JsonObject } from "@dyffr/contracts";
import { assertTransportArgShapeCore, buildParsedCommandFromTransport } from "../src/dyffr-options.core.js";

type TransportCase = readonly [CapcliVerb, JsonObject] | readonly [CapcliVerb, JsonObject, Readonly<Record<string, string>>];
type CorpusCase = readonly [string, readonly string[] | null, TransportCase | null, DiagnosticCode | null, string | null];

const CONTRACT: DiagnosticCode = DiagCode.E_CONTRACT_VIOLATION;

const CASES: readonly CorpusCase[] = [
  [
    "valid status sync shell+transport",
    ["status", "--caps", "--fields", "id,kind", "--budget", "500"],
    ["status", { caps: true, fields: ["id", "kind"], budget: 500 }],
    null,
    null,
  ],
  [
    "valid emit universal shell+transport",
    ["emit", "cell.msg", "--intent", "ship it", "--corr", "corr-1", "--dedup-key", "ck_1"],
    ["emit", { target: "cell.msg", intent: "ship it", corr: "corr-1", dedup_key: "ck_1" }],
    null,
    null,
  ],
  [
    "valid permit grant shell+transport",
    ["permit", "grant", "--rights", "verify,apply", "--turn-budget", "1000000"],
    ["permit", { sub: "grant", rights: ["verify", "apply"], turn_budget: 1000000 }],
    null,
    null,
  ],
  [
    "valid query sync shell+transport",
    ["query", "ledger", "--since", "tok:1", "--have", "att:2", "--after", "-abc"],
    ["query", { view: "ledger", since: "tok:1", have: "att:2", after: "-abc" }],
    null,
    null,
  ],
  [
    "valid inspect turns shell+transport",
    ["inspect", "cell", "--turns", "--within", "30m", "--limit", "200", "--outcome", "committed"],
    ["inspect", { target: "cell", turns: true, within: "30m", limit: 200, outcome: "committed" }],
    null,
    null,
  ],
  [
    "valid data blob-get shell+transport",
    ["data", "blob-get", "abc123", "--out", "blob.bin"],
    ["data", { sub: "blob-get", arg: "abc123", out: "blob.bin" }],
    null,
    null,
  ],
  ["valid apply approve shell+transport", ["apply", "--approve", "pend-1"], ["apply", { approve: "pend-1" }], null, null],
  ["valid verify slice shell+transport", ["verify", "--slice", "escrow_order"], ["verify", { slice: "escrow_order" }], null, null],
  [
    "valid up tls shell",
    [
      "up",
      "--rpc-addr",
      "https://127.0.0.1:9443",
      "--rpc-tls-cert",
      "cert.pem",
      "--rpc-tls-key",
      "key.pem",
      "--rpc-tls-ca",
      "ca.pem",
      "--rpc-allow-plaintext-nonloopback",
    ],
    null,
    null,
    null,
  ],
  ["valid remote rpc-addr shell", ["status", "--rpc-addr", "https://127.0.0.1:9443"], null, null, null],
  ["valid init mirror slice shell", ["init", "--mirror", "s3://bucket/prefix"], null, null, null],
  ["valid transport query help without view", null, ["query", { help: true }], null, null],
  ["valid transport permit help without sub", null, ["permit", { help: true }], null, null],
  [
    "flip transport scope regex",
    ["emit", "cell.msg", "--scope-key", "bad key!"],
    ["emit", { target: "cell.msg", scope_key: "bad key!" }],
    CONTRACT,
    'invalid --scope-key value "bad key!"; expected * or a scope key like tenant_acme',
  ],
  [
    "flip transport corr regex",
    ["emit", "cell.msg", "--corr", "bad corr!"],
    ["emit", { target: "cell.msg", corr: "bad corr!" }],
    CONTRACT,
    'invalid --corr value "bad corr!"; expected a correlation id',
  ],
  [
    "flip transport pick regex",
    ["query", "ledger", "--pick", "items..id"],
    ["query", { view: "ledger", pick: "items..id" }],
    CONTRACT,
    'invalid --pick value "items..id"; expected a JSON field path like items.0.id',
  ],
  [
    "flip transport session regex",
    ["status", "--session", "bad session!"],
    ["status", { session: "bad session!" }],
    CONTRACT,
    'invalid --session value "bad session!"; expected 1..64 chars of [A-Za-z0-9._:@/-]',
  ],
  [
    "flip transport slice regex",
    ["verify", "--slice", "Bogus!"],
    ["verify", { slice: "Bogus!" }],
    CONTRACT,
    'invalid --slice value "Bogus!"; expected a cell id like escrow_order',
  ],
  [
    "flip transport mime regex",
    ["data", "blob-put", "f.bin", "--mime", "notmime"],
    ["data", { sub: "blob-put", arg: "f.bin", mime: "notmime" }],
    CONTRACT,
    'invalid --mime value "notmime"; expected a mime type like application/pdf',
  ],
  [
    "flip transport within leading zero",
    ["inspect", "cell", "--turns", "--within", "01m"],
    ["inspect", { target: "cell", turns: true, within: "01m" }],
    CONTRACT,
    'invalid --within value "01m"; expected <N>(ms|s|m|h|d) like 30m or 1h',
  ],
  [
    "flip transport intent max 120",
    ["emit", "cell.msg", "--intent", "x".repeat(121)],
    ["emit", { target: "cell.msg", intent: "x".repeat(121) }],
    CONTRACT,
    "--intent must be at most 120 chars",
  ],
  [
    "shell mirror regex",
    ["init", "--mirror", "ftp://x"],
    null,
    CONTRACT,
    'invalid --mirror value "ftp://x"; expected s3://<bucket>[/<prefix>] or none',
  ],
  [
    "flip transport dedup regex",
    ["emit", "cell.msg", "--dedup-key", "bad key!"],
    ["emit", { target: "cell.msg", dedup_key: "bad key!" }],
    CONTRACT,
    'invalid --dedup-key value "bad key!"; expected an idempotency key',
  ],
  [
    "flip transport fixture regex",
    ["emit", "--fixture", "bad fixture!"],
    ["emit", { fixture: "bad fixture!" }],
    CONTRACT,
    'invalid --fixture value "bad fixture!"; expected a fixture name',
  ],
  [
    "flip transport for regex",
    ["inspect", "cell", "--for", "bad permit!"],
    ["inspect", { target: "cell", for: "bad permit!" }],
    CONTRACT,
    'invalid --for value "bad permit!"; expected a permit id',
  ],
  [
    "flip transport webhook regex",
    ["permit", "grant", "--rights", "verify", "--webhook", "Bad-Hook"],
    ["permit", { sub: "grant", rights: ["verify"], webhook: "Bad-Hook" }],
    CONTRACT,
    'invalid --webhook value "Bad-Hook"; expected a resource id',
  ],
  [
    "flip transport approve id regex",
    ["apply", "--approve", "bad id!"],
    ["apply", { approve: "bad id!" }],
    CONTRACT,
    'invalid --approve value "bad id!"; expected a pending apply id',
  ],
  [
    "flip transport since token",
    ["query", "ledger", "--since", "bad token!"],
    ["query", { view: "ledger", since: "bad token!" }],
    CONTRACT,
    'invalid --since token "bad token!"; pass the token verbatim from a prior frame',
  ],
  [
    "flip transport have token",
    ["query", "ledger", "--have", "nope"],
    ["query", { view: "ledger", have: "nope" }],
    CONTRACT,
    'invalid --have "nope"; expected <attestation>:<cas>',
  ],
  [
    "flip transport after cursor",
    ["query", "ledger", "--after", "bogus!!"],
    ["query", { view: "ledger", after: "bogus!!" }],
    CONTRACT,
    'invalid --after cursor "bogus!!"; expected the next_cursor value from a prior page',
  ],
  [
    "flip transport if-state token",
    ["emit", "cell.msg", "--if-state", "bad token!"],
    ["emit", { target: "cell.msg", if_state: "bad token!" }],
    CONTRACT,
    'invalid --if-state token "bad token!"; pass the token verbatim from a prior frame',
  ],
  [
    "flip transport fields item",
    ["query", "ledger", "--fields", "Id"],
    ["query", { view: "ledger", fields: ["Id"] }],
    CONTRACT,
    'invalid --fields item "Id"; expected column names',
  ],
  [
    "flip transport fields duplicate",
    ["query", "ledger", "--fields", "id,id"],
    ["query", { view: "ledger", fields: ["id", "id"] }],
    CONTRACT,
    "flag --fields has duplicate items",
  ],
  [
    "flip transport fields empty item",
    ["query", "ledger", "--fields", "id,,kind"],
    ["query", { view: "ledger", fields: ["id", "", "kind"] }],
    CONTRACT,
    "flag --fields requires a non-empty comma-separated list without empty items",
  ],
  [
    "flip transport rights duplicate",
    ["permit", "grant", "--rights", "verify,verify"],
    ["permit", { sub: "grant", rights: ["verify", "verify"] }],
    CONTRACT,
    "flag --rights has duplicate items",
  ],
  [
    "flip transport rights empty list",
    ["permit", "grant", "--rights", ""],
    ["permit", { sub: "grant", rights: [] }],
    CONTRACT,
    "flag --rights requires a non-empty comma-separated list without empty items",
  ],
  [
    "flip transport limit max",
    ["inspect", "cell", "--turns", "--limit", "201"],
    ["inspect", { target: "cell", turns: true, limit: 201 }],
    CONTRACT,
    "--limit must be an integer 1..200",
  ],
  [
    "flip transport budget max",
    ["query", "ledger", "--budget", "501"],
    ["query", { view: "ledger", budget: 501 }],
    CONTRACT,
    "--budget must be an integer 1..500",
  ],
  [
    "flip transport turn-budget max",
    ["permit", "grant", "--rights", "verify", "--turn-budget", "1000001"],
    ["permit", { sub: "grant", rights: ["verify"], turn_budget: 1000001 }],
    CONTRACT,
    "--turn-budget must be an integer 1..1000000",
  ],
  [
    "flip transport expected-epoch min",
    ["emit", "cell.msg", "--expected-epoch", "-1"],
    ["emit", { target: "cell.msg", expected_epoch: -1 }],
    CONTRACT,
    "--expected-epoch must be an integer 0..9007199254740991",
  ],
  [
    "flip transport limit non-integer",
    ["inspect", "cell", "--turns", "--limit", "1.5"],
    ["inspect", { target: "cell", turns: true, limit: 1.5 }],
    CONTRACT,
    "--limit must be an integer 1..200",
  ],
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
