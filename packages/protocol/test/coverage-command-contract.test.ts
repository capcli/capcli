import { describe, expect, test } from "bun:test";
import {
  CLI_COMBO_RULES,
  CLI_SUBCOMMAND_RULES,
  acceptedFlagsForVerb,
  allowedSyncWireKeysCore,
  assertCliComboRules,
  assertHelpOnlyWireCore,
  bannedFlagsInText,
  mergeSyncArgsCore,
  resolveEmitPositionals,
  universalFlagAllowed,
  validateCliFlagValueCore,
  validateMcpArgsCore,
  validateSyncObjectCore,
  validateTransportArgs,
  validateUpTls,
  validateWireArgsCore,
  validatedSyncValueCore,
} from "../src/index.js";
import type { CapcliVerb, CliFlagSpec, JcsObject } from "../src/index.js";

const t = (verb: CapcliVerb, args: JcsObject, extra?: { sync?: unknown; headers?: JcsObject }) =>
  validateTransportArgs(verb, {
    args,
    ...(extra?.sync !== undefined ? { sync: extra.sync } : {}),
    ...(extra?.headers ? { headers: extra.headers } : {}),
  }).sync;

describe("flag value validation", () => {
  const numSpec = (extra: Partial<CliFlagSpec> = {}): CliFlagSpec => ({
    cli_flag: "--ratio",
    wire_key: "ratio",
    kind: "number",
    description: "ratio",
    verbs: ["emit"],
    ...extra,
  });
  test("unranged number parsing and bounds", () => {
    expect(validateCliFlagValueCore(numSpec(), 1.5)).toBe(1.5);
    expect(validateCliFlagValueCore(numSpec(), "2.5")).toBe(2.5);
    expect(validateCliFlagValueCore(numSpec(), " -3 ")).toBe(-3);
    expect(() => validateCliFlagValueCore(numSpec(), "abc")).toThrow("finite JCS number");
    expect(() => validateCliFlagValueCore(numSpec(), "1e5")).toThrow("finite JCS number");
    expect(() => validateCliFlagValueCore(numSpec({ integer: true }), 1.5)).toThrow("safe integer");
    expect(validateCliFlagValueCore(numSpec({ integer: true }), "7")).toBe(7);
    expect(() => validateCliFlagValueCore(numSpec({ min: 10 }), 5)).toThrow("must be >= 10");
    expect(() => validateCliFlagValueCore(numSpec({ max: 10 }), 50)).toThrow("must be <= 10");
    expect(validateCliFlagValueCore(numSpec({ min: 1 }), 5)).toBe(5);
  });
  test("value-rule custom messages and fields list", () => {
    expect(() => t("query", { view: "v1", since: "!bad token" })).toThrow("pass the token verbatim");
    expect(() => t("query", { view: "v1", have: "nocolon" })).toThrow("expected <attestation>:<cas>");
    expect(() => t("query", { view: "v1", after: "!bad" })).toThrow("next_cursor");
    expect(() => t("query", { view: "v1", fields: ["Bad-Name"] })).toThrow("invalid --fields item");
    expect(t("query", { view: "v1", fields: ["ok_name"] })).toEqual({ fields: ["ok_name"] });
  });
  test("string max length via intent", () => {
    expect(() => t("emit", { target: "cell1.msg", intent: "x".repeat(121) })).toThrow("at most 120 chars");
    expect(t("emit", { target: "cell1.msg", intent: "short" })).toEqual({});
  });
  test("universal flag applicability helpers", () => {
    expect(universalFlagAllowed("--scope-key", "query")).toBe(true);
    expect(universalFlagAllowed("--scope-key", "verify")).toBe(false);
    expect(universalFlagAllowed("--nonexistent", "query")).toBe(true);
    expect(universalFlagAllowed("--caps", "status")).toBe(true);
    expect(acceptedFlagsForVerb("status")).toContain("--caps");
    expect(acceptedFlagsForVerb("status")).not.toContain("--wait");
  });
});

describe("combos, emit positionals, up tls, subcommand rules", () => {
  test("assertCliComboRules declarative tables", () => {
    expect(() => assertCliComboRules(CLI_COMBO_RULES.emit ?? [], { wait: true })).not.toThrow();
    expect(() => assertCliComboRules(CLI_COMBO_RULES.emit ?? [], { wait: true, dry_run: true })).toThrow(
      "--wait is invalid with --dry-run",
    );
    expect(() => assertCliComboRules(CLI_COMBO_RULES.status ?? [], { drift: true, caps: true })).toThrow("--drift cannot combine");
    expect(() => assertCliComboRules(CLI_COMBO_RULES.apply ?? [], { approve: "p1" }, ["bundle"])).toThrow("take no positional");
    expect(CLI_SUBCOMMAND_RULES.permit.subs).toContain("grant");
    expect(CLI_SUBCOMMAND_RULES.data.context.length).toBeGreaterThan(0);
  });
  test("resolveEmitPositionals", () => {
    expect(resolveEmitPositionals(["cell1.msg"], {})).toEqual(["cell1.msg"]);
    expect(resolveEmitPositionals([], { target: "cell1.msg" })).toEqual([]);
    expect(resolveEmitPositionals(['{"a":1}'], { target: "cell1.msg" })).toEqual(['{"a":1}']);
    expect(resolveEmitPositionals(["@file.json"], { target: "cell1.msg" })).toEqual(["@file.json"]);
    expect(() => resolveEmitPositionals(["other.msg"], { target: "cell1.msg" })).toThrow("conflicting emit target");
  });
  test("validateUpTls combos", () => {
    expect(() => validateUpTls({})).not.toThrow();
    expect(() => validateUpTls({ rpc_tls_cert: "c.pem" })).toThrow("must be supplied together");
    expect(() => validateUpTls({ rpc_tls_key: "k.pem" })).toThrow("must be supplied together");
    expect(() => validateUpTls({ rpc_tls_ca: "ca.pem" })).toThrow("requires --rpc-tls-cert");
    expect(() => validateUpTls({ rpc_addr: "https://127.0.0.1:8443" })).toThrow("without --rpc-tls-cert");
    expect(() => validateUpTls({ rpc_tls_cert: "c", rpc_tls_key: "k" })).toThrow("require --rpc-addr");
    expect(() => validateUpTls({ rpc_tls_cert: "c", rpc_tls_key: "k", rpc_addr: "unix:///tmp/sock" })).toThrow("require --rpc-addr");
    expect(() =>
      validateUpTls({ rpc_tls_cert: "c", rpc_tls_key: "k", rpc_tls_ca: "ca", rpc_addr: "https://127.0.0.1:8443" }),
    ).not.toThrow();
  });
});

describe("transport headers", () => {
  test("header validation branches", () => {
    expect(t("status", {}, { headers: { "x-capcli-tty": "1", "x-capcli-explicit-format": "0" } })).toEqual({});
    expect(() => t("status", {}, { headers: { "x-capcli-tty": "yes" } })).toThrow('must be "0" or "1"');
    expect(() => t("status", {}, { headers: { "x-capcli-scope": null } })).toThrow("must not be null");
    expect(() => t("status", {}, { headers: { "x-capcli-scope": 5 } })).toThrow("must be a string");
    expect(() => t("status", {}, { headers: { "x-capcli-bogus": "v" } })).toThrow("unknown header");
    expect(() => t("status", {}, { headers: { "x-capcli-corr": "corr1" } })).toThrow("invalid for status");
    expect(t("emit", { target: "cell1.msg", scope_key: "tenant1" }, { headers: { "x-capcli-scope": "tenant1" } })).toEqual({});
    expect(() => t("emit", { target: "cell1.msg", scope_key: "tenant1" }, { headers: { "x-capcli-scope": "tenant2" } })).toThrow(
      "conflicting --scope-key",
    );
    expect(t("emit", { target: "cell1.msg" }, { headers: { "x-capcli-scope": "tenant9" } })).toEqual({});
    expect(validateTransportArgs("emit", { args: { target: "cell1.msg" }, headers: { "x-capcli-scope": "tenant9" } }).args).toEqual({
      scope_key: "tenant9",
      target: "cell1.msg",
    });
  });
});

describe("permit and data subcommands via transport", () => {
  test("permit branches", () => {
    expect(() => t("permit", {})).toThrow("missing <subcommand>");
    expect(() => t("permit", { sub: "bogus" })).toThrow("unknown permit subcommand");
    expect(() => t("permit", { sub: "list", arg: "extra" })).toThrow("unexpected positional");
    expect(() => t("permit", { sub: "inspect" })).toThrow("missing <arg>");
    expect(() => t("permit", { sub: "revoke", arg: "p1" })).toThrow("requires --dry-run or --confirm");
    expect(t("permit", { sub: "revoke", arg: "p1", confirm: true })).toEqual({});
    expect(() => t("permit", { sub: "grant" })).toThrow("missing --rights");
    expect(t("permit", { sub: "grant", rights: ["emit:cell1.msg"] })).toEqual({});
    expect(() => t("permit", { sub: "list", rights: ["emit:x"] })).toThrow("invalid for permit list");
    expect(t("permit", { sub: "secret-reload" })).toEqual({});
  });
  test("data branches", () => {
    expect(() => t("data", { sub: "blob-get", arg: "abc" })).toThrow("missing --out");
    expect(t("data", { sub: "blob-get", arg: "abc", dry_run: true })).toEqual({});
    expect(() => t("data", { sub: "restore", arg: "snap1" })).toThrow("requires --dry-run or --confirm");
    expect(t("data", { sub: "restore", arg: "snap1", confirm: true })).toEqual({});
    expect(() => t("data", { sub: "repair", arg: "cell1" })).toThrow("requires --confirm");
    expect(() => t("data", { sub: "reconcile-io", arg: "io1" })).toThrow("requires --confirm");
    expect(() => t("data", { sub: "repair", arg: "bad target!", confirm: true })).toThrow("invalid data repair target");
    expect(t("data", { sub: "repair", arg: "cell1:key1", confirm: true })).toEqual({});
    expect(t("data", { sub: "backup" })).toEqual({});
  });
});

describe("init validation via transport", () => {
  test("tail modes", () => {
    expect(t("init", { refresh_surface: true })).toEqual({});
    expect(() => t("init", { refresh_surface: true, seed: true })).toThrow("invalid for init --refresh-surface");
    expect(() => t("init", { refresh_surface: true, to_cell: true })).toThrow("scaffold kind flags require init scaffold --from-corr");
    expect(t("init", { from_corr: "corr1" })).toEqual({});
    expect(() => t("init", { from_corr: "corr1", seed: true })).toThrow("invalid for init --from-corr");
    expect(() => t("init", { openapi: "spec.json" })).toThrow("invalid for init");
    expect(() => t("init", { to_cell: true })).toThrow("scaffold kind flags require --from-corr");
    expect(t("init", { seed: true })).toEqual({});
  });
  test("scaffold/resource/worktree/unknown/multi-kind", () => {
    expect(t("init", { target: "scaffold", arg: "cell", name: "orders" })).toEqual({});
    expect(() => t("init", { target: "scaffold", arg: "cell", name: "orders", from_corr: "corr1" })).toThrow("takes no kind/name");
    expect(() => t("init", { target: "scaffold", arg: "bogus", name: "orders" })).toThrow("unexpected positional");
    expect(() => t("init", { target: "scaffold", seed: true })).toThrow("invalid for init scaffold");
    expect(() => t("init", { target: "scaffold", to_cell: true })).toThrow("require --from-corr");
    expect(t("init", { target: "scaffold", from_corr: "corr1", to_cell: true })).toEqual({});
    expect(() => t("init", { target: "resource" })).toThrow("missing <id>");
    expect(() => t("init", { target: "resource", arg: "res1" })).toThrow("missing --openapi");
    expect(t("init", { target: "resource", arg: "res1", openapi: "spec.json" })).toEqual({});
    expect(() => t("init", { target: "resource", arg: "res1", openapi: "spec.json", seed: true })).toThrow("invalid for init resource");
    expect(() => t("init", { target: "resource", arg: "res1", openapi: "spec.json", to_mock: true })).toThrow("require --from-corr");
    expect(t("init", { target: "worktree" })).toEqual({});
    expect(() => t("init", { target: "worktree", seed: true })).toThrow("invalid for init worktree");
    expect(() => t("init", { target: "worktree", to_fixture: true })).toThrow("require --from-corr");
    expect(t("init", { slice: "orders" })).toEqual({});
    expect(() => t("init", { target: "bogus" })).toThrow("unknown init target");
    expect(() => t("init", { to_cell: true, to_mock: true })).toThrow("only one scaffold kind flag");
  });
});

describe("status/inspect/apply/verify/emit/help via transport", () => {
  test("status combos", () => {
    expect(() => t("status", { since: "tok1" })).toThrow("invalid for bare status");
    expect(t("status", { caps: true, since: "tok1" })).toEqual({ since: "tok1" });
    expect(() => t("status", { drift: true, caps: true })).toThrow("--drift cannot combine");
    expect(() => t("status", { watch: true, attention: true })).toThrow("--watch cannot combine");
    expect(() => t("status", { receipt: true, caps: true })).toThrow("--receipt cannot combine");
    expect(() => t("status", { slice: "orders", drift: true })).toThrow("--slice is invalid");
    expect(() => t("status", { target: "x" })).toThrow();
  });
  test("inspect combos", () => {
    expect(() => t("inspect", { target: "cell1", within: "30m" })).toThrow("invalid for inspect without --turns");
    expect(() => t("inspect", { target: "cell1", for: "permit1", turns: true })).toThrow("--for is invalid with --turns");
    expect(() => t("inspect", { target: "cell1", since: "tok1" })).toThrow("sync flags require a view-backed target");
    expect(t("inspect", { target: "inbox", since: "tok1" })).toEqual({ since: "tok1" });
    expect(t("inspect", { target: "cell1:key1", since: "tok1" })).toEqual({ since: "tok1" });
    expect(t("inspect", { target: "cell1", turns: true, within: "30m", limit: 5 })).toEqual({});
  });
  test("apply and verify combos", () => {
    expect(() => t("apply", { approve: "pend1", reject: "pend1" })).toThrow("both --approve and --reject");
    expect(() => t("apply", { target: "bundle1", approve: "pend1" })).toThrow("take no positional");
    expect(() => t("apply", { approve: "pend1", stage: true })).toThrow("cannot combine with --stage");
    expect(t("apply", { approve: "pend1" })).toEqual({});
    expect(() => t("verify", { target: "orders", slice: "billing" })).toThrow("conflicts with --slice");
    expect(t("verify", { target: "orders", slice: "orders" })).toEqual({});
  });
  test("emit combos", () => {
    expect(() => t("emit", { target: "cell1.msg", wait: true, dry_run: true })).toThrow("--wait is invalid with --dry-run");
    expect(() => t("emit", { replay_dlq: "sig1", wait: true })).toThrow("--replay-dlq cannot combine");
    expect(() => t("emit", { target: "cell1.msg", payload: "{}", fixture: "fx1" })).toThrow("explicit payload and --fixture");
    expect(() => t("emit", { target: "cell1.msg", state: "{}" })).toThrow("--state requires --dry-run");
    expect(() => t("emit", {})).toThrow("missing <target>");
    expect(t("emit", { fixture: "fx1" })).toEqual({});
    expect(t("emit", { target: "cell1.msg", payload: "{}" })).toEqual({});
  });
  test("help-only and dry-run/confirm and bare verbs", () => {
    expect(t("status", { help: true, format: "json" })).toEqual({ format: "json" });
    expect(() => t("status", { help: true, caps: true }, { sync: { budget: 10 } })).toThrow("--help must be the only");
    expect(() => t("emit", { target: "cell1.msg", dry_run: true, confirm: true })).toThrow("both --dry-run and --confirm");
    expect(t("down", {})).toEqual({});
    expect(t("up", {})).toEqual({});
    expect(() => t("query", { view: "bad view!" })).toThrow("invalid query target");
    expect(t("query", { view: "provider.view1" })).toEqual({});
  });
});

describe("sync object and merge", () => {
  test("allowed keys and validated values", () => {
    expect(allowedSyncWireKeysCore("query", "query")).toContain("since");
    expect(allowedSyncWireKeysCore("emit", "mutate")).toContain("if_state");
    expect(allowedSyncWireKeysCore("status", "query")).not.toContain("if_state");
    expect(validatedSyncValueCore("budget", 100, "sync")).toBe(100);
    expect(() => validatedSyncValueCore("bogus", 1, "sync")).toThrow("unknown sync key");
  });
  test("validateSyncObjectCore modes", () => {
    expect(validateSyncObjectCore({ verb: "query", kind: "query", mode: "mcp" }, undefined)).toEqual({});
    expect(() => validateSyncObjectCore({ verb: "query", kind: "query", mode: "mcp" }, null)).toThrow("must not be null");
    expect(() => validateSyncObjectCore({ verb: "query", kind: "query", mode: "mcp" }, { plan: true })).toThrow("unsupported _sync key");
    expect(() => validateSyncObjectCore({ verb: "status", kind: "query", mode: "transport" }, { plan: true })).toThrow(
      "unsupported sync key",
    );
    expect(() => validateSyncObjectCore({ verb: "status", kind: "query", mode: "transport" }, { bogus: 1 })).toThrow("unknown sync key");
    expect(() => validateSyncObjectCore({ verb: "status", kind: "mutate", mode: "mcp" }, { since: "tok" })).toThrow("unknown _sync key");
    expect(() => validateSyncObjectCore({ verb: "query", kind: "query", mode: "mcp" }, { budget: null })).toThrow("must not be null");
    expect(validateSyncObjectCore({ verb: "query", kind: "query", mode: "transport" }, { budget: undefined })).toEqual({});
    expect(validateSyncObjectCore({ verb: "emit", kind: "mutate", mode: "mcp" }, { if_state: "tok1" })).toEqual({ if_state: "tok1" });
  });
  test("mergeSyncArgsCore mcp and transport", () => {
    const mcp = mergeSyncArgsCore({ budget: 100 }, { view: "v1", budget: 100 }, "mcp");
    expect(mcp.args).toEqual({ view: "v1" });
    expect(mcp.sync["budget"]).toBe(100);
    expect(() => mergeSyncArgsCore({ budget: 100 }, { budget: 200 }, "mcp")).toThrow("conflicting budget");
    const transport = mergeSyncArgsCore({}, { view: "v1", budget: 50 }, "transport");
    expect(transport.sync["budget"]).toBe(50);
    expect(() => mergeSyncArgsCore({ budget: 100 }, { budget: 200 }, "transport")).toThrow("conflicting budget");
  });
  test("validateWireArgsCore unknown keys and positional types", () => {
    const spec = { allowed_keys: new Set(["view"]), skip_keys: [], known_first: false };
    expect(validateWireArgsCore("query", { view: "v1" }, spec)).toEqual({ view: "v1" });
    expect(() => validateWireArgsCore("query", { caps: true }, spec)).toThrow("invalid for query");
    expect(() => validateWireArgsCore("query", { bogus_key: "x" }, spec)).toThrow("unknown query argument");
    expect(() => validateWireArgsCore("query", { view: 5 }, spec)).toThrow("non-empty string");
    expect(() => validateWireArgsCore("query", { view: "" }, spec)).toThrow("non-empty string");
  });
  test("assertHelpOnlyWireCore offenders", () => {
    expect(() =>
      assertHelpOnlyWireCore("status", {
        mode: "transport",
        args: { help: true, format: "json" },
        sync_keys: ["budget"],
        header_keys: ["x-capcli-tty"],
      }),
    ).not.toThrow();
    expect(() =>
      assertHelpOnlyWireCore("status", { mode: "mcp", args: { help: true, caps: true }, sync_keys: [], header_keys: [] }),
    ).toThrow("remove caps");
    expect(() =>
      assertHelpOnlyWireCore("status", { mode: "transport", args: { help: true }, sync_keys: [], header_keys: ["x-capcli-scope"] }),
    ).toThrow("remove x-capcli-scope");
    expect(() =>
      assertHelpOnlyWireCore("status", { mode: "mcp", args: { help: true, _sync: {} }, sync_keys: ["since"], header_keys: [] }),
    ).toThrow("remove _sync.since");
    expect(() =>
      assertHelpOnlyWireCore("status", { mode: "transport", args: { help: true }, sync_keys: ["since"], header_keys: [] }),
    ).toThrow("remove sync.since");
  });
  test("transport positional gap and mcp args", () => {
    expect(() => t("inspect", { arg: "x" })).toThrow();
    expect(validateMcpArgsCore("query", ["view"], "query", { view: "v1", _sync: { budget: 10 } }).sync["budget"]).toBe(10);
    expect(validateMcpArgsCore("status", ["help", "format"], "query", { help: true, format: "json" }).args["help"]).toBe(true);
    expect(() => validateMcpArgsCore("status", ["help", "caps"], "query", { help: true, caps: true })).toThrow("--help must be the only");
  });
  test("bannedFlagsInText boundaries", () => {
    expect(bannedFlagsInText("run with --force now")).toEqual(["--force"]);
    expect(bannedFlagsInText("--verbose=true")).toEqual(["--verbose"]);
    expect(bannedFlagsInText("x--force")).toEqual([]);
    expect(bannedFlagsInText("--forced")).toEqual([]);
    expect(bannedFlagsInText("no flags here")).toEqual([]);
    expect(bannedFlagsInText("`--force-prod` and --override-budget,")).toEqual(["--override-budget", "--force-prod"]);
  });
});
