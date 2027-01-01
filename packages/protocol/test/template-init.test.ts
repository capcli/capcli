import { describe, expect, test } from "bun:test";
import { validateVerbArgs } from "../src/cli-verbs.core.js";
import { CLI_FLAG_SPECS, INIT_PROFILES, findCliFlagSpec, parseTemplateManifestCore, serverHealthOfRawCore } from "../src/index.js";

const SHA = "a".repeat(64);

const validManifest = (): Record<string, unknown> => ({
  version: 1,
  name: "knowledge-graph",
  description: "Graph extension template",
  view_providers: ["graph"],
  files: ["system.manifest", "cells/node.ts", "private/extensions/graph/entry.js", "private/extensions/graph/addon/graph.node"],
  files_sha256: { "cells/node.ts": SHA },
  servers: [
    {
      id: "graph",
      kind: "view",
      bin: "private/extensions/graph/entry.js",
      bin_sha256: SHA,
      read_after_write: true,
      max_restart_attempts: 5,
      max_mem_mb: 256,
      env: { GRAPH_MODE: "fast" },
    },
    {
      id: "audit",
      kind: "sink",
      bin: "private/extensions/audit/entry.js",
      read_after_write: false,
      max_restart_attempts: 0,
    },
  ],
});

describe("parseTemplateManifestCore", () => {
  test("parses a full valid manifest and freezes it", () => {
    const manifest = parseTemplateManifestCore(validManifest());
    expect(manifest.version).toBe(1);
    expect(manifest.name).toBe("knowledge-graph");
    expect(manifest.view_providers).toEqual(["graph"]);
    expect(manifest.files).toContain("private/extensions/graph/addon/graph.node");
    expect(manifest.files_sha256).toEqual({ "cells/node.ts": SHA });
    expect(manifest.servers?.[0]).toEqual({
      id: "graph",
      kind: "view",
      bin: "private/extensions/graph/entry.js",
      bin_sha256: SHA,
      read_after_write: true,
      max_restart_attempts: 5,
      max_mem_mb: 256,
      env: { GRAPH_MODE: "fast" },
    });
    expect(manifest.servers?.[1]?.kind).toBe("sink");
    expect(Object.isFrozen(manifest)).toBe(true);
    expect(Object.isFrozen(manifest.files)).toBe(true);
    expect(Object.isFrozen(manifest.servers)).toBe(true);
  });

  test("parses a minimal manifest without optional keys", () => {
    const manifest = parseTemplateManifestCore({ version: 1, name: "minimal", description: "base", files: [] });
    expect(manifest.files).toEqual([]);
    expect(manifest.servers).toBeUndefined();
    expect(manifest.view_providers).toBeUndefined();
    expect(manifest.files_sha256).toBeUndefined();
  });

  test("normalizes ./-prefixed file paths", () => {
    const manifest = parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: ["./cells/node.ts"] });
    expect(manifest.files).toEqual(["cells/node.ts"]);
  });

  test("rejects non-object, wrong version, bad name, empty description", () => {
    expect(() => parseTemplateManifestCore(null)).toThrow("must be a JSON object");
    expect(() => parseTemplateManifestCore("x")).toThrow("must be a JSON object");
    expect(() => parseTemplateManifestCore({ ...validManifest(), version: 2 })).toThrow("version must be 1");
    expect(() => parseTemplateManifestCore({ ...validManifest(), version: "1" })).toThrow("version must be 1");
    expect(() => parseTemplateManifestCore({ ...validManifest(), name: "../evil" })).toThrow("name must be an id");
    expect(() => parseTemplateManifestCore({ ...validManifest(), name: "" })).toThrow("non-empty string");
    expect(() => parseTemplateManifestCore({ ...validManifest(), description: "" })).toThrow("non-empty string");
  });

  test("rejects unknown closed keys at manifest and server level", () => {
    expect(() => parseTemplateManifestCore({ ...validManifest(), extensions: [] })).toThrow("unknown template manifest key");
    expect(() =>
      parseTemplateManifestCore({
        version: 1,
        name: "x",
        description: "d",
        files: [],
        servers: [
          {
            id: "graph",
            kind: "view",
            bin: "private/extensions/graph/entry.js",
            data_dir: "private/servers/graph",
            read_after_write: false,
            max_restart_attempts: 1,
          },
        ],
      }),
    ).toThrow("unknown template manifest servers[0] key");
  });

  test("rejects ../, absolute, backslash, drive, and duplicate file paths", () => {
    for (const bad of ["../escape.ts", "cells/../../escape.ts", "/etc/passwd", "cells\\node.ts", "C:/evil.ts", "cells//node.ts", ""]) {
      expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: [bad] })).toThrow();
    }
    expect(() =>
      parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: ["cells/node.ts", "./cells/node.ts"] }),
    ).toThrow("duplicate path");
    expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: ["Cells/Node.ts", "cells/node.ts"] })).toThrow(
      "duplicate path",
    );
    expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: "cells/node.ts" })).toThrow(
      "files must be an array",
    );
    expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: [42] })).toThrow("relative path");
  });

  test("rejects files_sha256 keys outside files and bad digests", () => {
    expect(() =>
      parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: ["a.ts"], files_sha256: { "b.ts": SHA } }),
    ).toThrow("not listed in files");
    expect(() =>
      parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: ["a.ts"], files_sha256: { "a.ts": "XYZ" } }),
    ).toThrow("64-char lowercase hex");
    expect(() =>
      parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: ["a.ts"], files_sha256: { "../a.ts": SHA } }),
    ).toThrow();
    expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: ["a.ts"], files_sha256: [] })).toThrow(
      "files_sha256 must be an object",
    );
  });

  test("rejects duplicate or invalid view_providers", () => {
    expect(() =>
      parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: [], view_providers: ["graph", "graph"] }),
    ).toThrow("must be unique");
    expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: [], view_providers: ["../graph"] })).toThrow(
      "view_providers entry",
    );
    expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: [], view_providers: "graph" })).toThrow(
      "view_providers must be an array",
    );
  });

  test("rejects bin outside private/extensions/<id>/, bare specifiers, and wrong-kind servers", () => {
    const withServer = (server: Record<string, unknown>): Record<string, unknown> => ({
      version: 1,
      name: "x",
      description: "d",
      files: [],
      servers: [server],
    });
    const base = { id: "graph", kind: "view", read_after_write: false, max_restart_attempts: 1 };
    for (const bin of [
      "private/extensions/other/entry.js",
      "private/extensions/graph",
      "private/extensions/graph/",
      "extensions/graph/entry.js",
      "@capcli/ext-graph",
      "/opt/graph/entry.js",
      "private/extensions/graph/../other/entry.js",
      "private/servers/graph/entry.js",
    ]) {
      expect(() => parseTemplateManifestCore(withServer({ ...base, bin }))).toThrow();
    }
    expect(() => parseTemplateManifestCore(withServer({ ...base, kind: "io", bin: "private/extensions/graph/entry.js" }))).toThrow(
      'kind must be "view" or "sink"',
    );
    expect(() => parseTemplateManifestCore(withServer({ ...base, kind: "gov", bin: "private/extensions/graph/entry.js" }))).toThrow(
      'kind must be "view" or "sink"',
    );
    expect(() => parseTemplateManifestCore(withServer({ ...base, id: "../graph", bin: "private/extensions/graph/entry.js" }))).toThrow(
      "must be a server id",
    );
  });

  test("rejects invalid server numeric, boolean, sha, and env fields", () => {
    const withServer = (patch: Record<string, unknown>): Record<string, unknown> => ({
      version: 1,
      name: "x",
      description: "d",
      files: [],
      servers: [
        {
          id: "graph",
          kind: "sink",
          bin: "private/extensions/graph/entry.js",
          read_after_write: false,
          max_restart_attempts: 1,
          ...patch,
        },
      ],
    });
    expect(() => parseTemplateManifestCore(withServer({ bin_sha256: "nope" }))).toThrow("64-char lowercase hex");
    expect(() => parseTemplateManifestCore(withServer({ read_after_write: "yes" }))).toThrow("must be a boolean");
    expect(() => parseTemplateManifestCore(withServer({ max_restart_attempts: -1 }))).toThrow("integer 0..100");
    expect(() => parseTemplateManifestCore(withServer({ max_restart_attempts: 101 }))).toThrow("integer 0..100");
    expect(() => parseTemplateManifestCore(withServer({ max_restart_attempts: 1.5 }))).toThrow("integer 0..100");
    expect(() => parseTemplateManifestCore(withServer({ max_mem_mb: 0 }))).toThrow("positive integer");
    expect(() => parseTemplateManifestCore(withServer({ max_mem_mb: -64 }))).toThrow("positive integer");
    expect(() => parseTemplateManifestCore(withServer({ max_mem_mb: 1.5 }))).toThrow("positive integer");
    expect(() => parseTemplateManifestCore(withServer({ env: { PATH: "/evil" } }))).toThrow("is banned");
    expect(() => parseTemplateManifestCore(withServer({ env: { LD_PRELOAD: "/evil.so" } }))).toThrow("is banned");
    expect(() => parseTemplateManifestCore(withServer({ env: { CAPCLI_TOKEN: "x" } }))).toThrow("is banned");
    expect(() => parseTemplateManifestCore(withServer({ env: { NODE_OPTIONS: "--require /evil" } }))).toThrow("is banned");
    expect(() => parseTemplateManifestCore(withServer({ env: { "BAD-KEY": "x" } }))).toThrow("invalid env name");
    expect(() => parseTemplateManifestCore(withServer({ env: { OK_KEY: 42 } }))).toThrow("must be a string");
    expect(() => parseTemplateManifestCore(withServer({ env: [] }))).toThrow("env must be an object");
  });

  test("rejects duplicate server ids and non-array servers", () => {
    const server = {
      id: "graph",
      kind: "view",
      bin: "private/extensions/graph/entry.js",
      read_after_write: false,
      max_restart_attempts: 1,
    };
    expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: [], servers: [server, server] })).toThrow(
      "duplicate ids",
    );
    expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: [], servers: {} })).toThrow(
      "servers must be an array",
    );
    expect(() => parseTemplateManifestCore({ version: 1, name: "x", description: "d", files: [], servers: ["graph"] })).toThrow(
      "must be an object",
    );
  });
});

describe("init --profile/--template command contract", () => {
  test("INIT_PROFILES is the frozen profile set", () => {
    expect([...INIT_PROFILES]).toEqual(["minimal", "knowledge-graph", "observability"]);
  });

  test("--profile and --template are init-only string flags, never universal", () => {
    for (const flag of ["--profile", "--template"]) {
      const spec = CLI_FLAG_SPECS.find((candidate) => candidate.cli_flag === flag);
      expect(spec?.kind).toBe("string");
      expect(spec?.verbs).toEqual(["init"]);
      expect(findCliFlagSpec("init", flag)?.cli_flag).toBe(flag);
      expect(findCliFlagSpec("status", flag)).toBeUndefined();
      expect(findCliFlagSpec("up", flag)).toBeUndefined();
    }
    expect(CLI_FLAG_SPECS.find((candidate) => candidate.cli_flag === "--profile")?.wire_key).toBe("profile");
    expect(CLI_FLAG_SPECS.find((candidate) => candidate.cli_flag === "--template")?.wire_key).toBe("template");
  });

  test("accepts each built-in profile and a template dir on bare init", () => {
    for (const profile of INIT_PROFILES) {
      expect(() => validateVerbArgs("init", [], { profile })).not.toThrow();
      expect(() => validateVerbArgs("init", [], { profile, dry_run: true })).not.toThrow();
    }
    expect(() => validateVerbArgs("init", [], { template: "./my-template" })).not.toThrow();
    expect(() => validateVerbArgs("init", [], { template: "/abs/template", dry_run: true })).not.toThrow();
  });

  test("rejects --profile combined with --template", () => {
    expect(() => validateVerbArgs("init", [], { profile: "minimal", template: "./t" })).toThrow(
      "cannot supply both --profile and --template",
    );
  });

  test("rejects unknown profile with suggestion suffix", () => {
    expect(() => validateVerbArgs("init", [], { profile: "minmal" })).toThrow("did you mean minimal?");
    expect(() => validateVerbArgs("init", [], { profile: "knowledge-grap" })).toThrow("did you mean knowledge-graph?");
    expect(() => validateVerbArgs("init", [], { profile: "bogus" })).toThrow("valid values: minimal|knowledge-graph|observability");
    expect(() => validateVerbArgs("init", [], { profile: "" })).toThrow("requires a non-empty value");
    expect(() => validateVerbArgs("init", [], { template: "" })).toThrow("requires a non-empty value");
  });

  test("rejects profile/template with worktree, resource, scaffold cell/view/scenario positionals", () => {
    for (const wire of [{ profile: "minimal" }, { template: "./t" }]) {
      expect(() => validateVerbArgs("init", ["worktree"], wire)).toThrow("is invalid with init worktree");
      expect(() => validateVerbArgs("init", ["resource", "res1"], { ...wire, openapi: "spec.json" })).toThrow(
        "is invalid with init resource",
      );
      expect(() => validateVerbArgs("init", ["scaffold", "cell", "note"], wire)).toThrow("is invalid with init scaffold");
      expect(() => validateVerbArgs("init", ["scaffold", "view", "search"], wire)).toThrow("is invalid with init scaffold");
      expect(() => validateVerbArgs("init", ["scaffold", "scenario", "flow"], wire)).toThrow("is invalid with init scaffold");
      expect(() => validateVerbArgs("init", ["cell"], wire)).toThrow("is invalid with init cell");
    }
  });

  test("rejects profile/template with --from-corr, --refresh-surface, --slice, scaffold kind flags", () => {
    for (const wire of [{ profile: "minimal" }, { template: "./t" }]) {
      expect(() => validateVerbArgs("init", [], { ...wire, from_corr: "corr_1" })).toThrow("flag --from-corr is invalid");
      expect(() => validateVerbArgs("init", [], { ...wire, refresh_surface: true })).toThrow("flag --refresh-surface is invalid");
      expect(() => validateVerbArgs("init", [], { ...wire, slice: "note" })).toThrow("flag --slice is invalid");
      expect(() => validateVerbArgs("init", [], { ...wire, to_cell: true })).toThrow("scaffold kind flags are invalid");
      expect(() => validateVerbArgs("init", [], { ...wire, openapi: "spec.json" })).toThrow("flag --openapi is invalid");
    }
  });

  test("bare init without profile/template still validates as before", () => {
    expect(() => validateVerbArgs("init", [], {})).not.toThrow();
    expect(() => validateVerbArgs("init", ["worktree"], {})).not.toThrow();
    expect(() => validateVerbArgs("init", [], { refresh_surface: true })).not.toThrow();
  });
});

describe("serverHealthOfRawCore closed union", () => {
  const down = {
    status: "down",
    ok: false,
    high_water_commit_seq: 7,
    quarantined_count: 2,
    degraded: true,
    last_exit_code: 137,
    last_crash_at: 1_700_000_000_000,
  } as const;
  const up = {
    status: "up",
    ok: true,
    high_water_commit_seq: 0,
    lag_commit_seq: 0,
    quarantined_count: 0,
    degraded: false,
    rebuilding: false,
  } as const;
  test("decodes down crash fields and live states", () => {
    expect(serverHealthOfRawCore("graph", { ...down })).toEqual({ id: "graph", ...down });
    expect(serverHealthOfRawCore("graph", { ...up })).toEqual({ id: "graph", ...up });
    expect(serverHealthOfRawCore("graph", { ...up, status: "degraded", degraded: true }).status).toBe("degraded");
    expect(serverHealthOfRawCore("graph", { ...up, status: "rebuilding", rebuilding: true }).status).toBe("rebuilding");
    expect(serverHealthOfRawCore("graph", { status: "down", ok: false, high_water_commit_seq: 0, last_exit_code: -9 })).toEqual(
      expect.objectContaining({ last_exit_code: -9 }),
    );
    expect(
      serverHealthOfRawCore("graph", { status: "down", ok: false, high_water_commit_seq: 0, last_exit_code: 0, last_crash_at: 0 }),
    ).toEqual(expect.objectContaining({ last_exit_code: 0 }));
  });
  test("rejects optional-field soup and incoherent states", () => {
    expect(() => serverHealthOfRawCore("graph", { ok: true, high_water_commit_seq: 0 })).toThrow("status");
    expect(() => serverHealthOfRawCore("graph", {})).toThrow("status");
    expect(() => serverHealthOfRawCore("graph", { status: "up", ok: true, high_water_commit_seq: 0 })).toThrow("lag_commit_seq");
    expect(() => serverHealthOfRawCore("graph", { ...up, degraded: "yes" })).toThrow("degraded must be a boolean");
    expect(() => serverHealthOfRawCore("graph", { ...up, degraded: true })).toThrow("status up requires");
    expect(() => serverHealthOfRawCore("graph", { ...up, status: "degraded" })).toThrow("status degraded requires");
    expect(() => serverHealthOfRawCore("graph", { ...up, status: "rebuilding" })).toThrow("status rebuilding requires");
    expect(() => serverHealthOfRawCore("graph", { ...down, ok: true })).toThrow("status down requires ok:false");
    expect(() => serverHealthOfRawCore("graph", { ...up, last_exit_code: 1 })).toThrow("only valid on status down");
    expect(() => serverHealthOfRawCore("graph", { ...up, bogus: 1 })).toThrow("unknown server health key");
    expect(() => serverHealthOfRawCore("other", { id: "graph", ...up })).toThrow("does not match");
  });
  test("fails closed on malformed crash fields", () => {
    expect(() => serverHealthOfRawCore("graph", { ...down, last_exit_code: "137" })).toThrow("last_exit_code must be an integer");
    expect(() => serverHealthOfRawCore("graph", { ...down, last_exit_code: 1.5 })).toThrow("last_exit_code must be an integer");
    expect(() => serverHealthOfRawCore("graph", { ...down, last_exit_code: null })).toThrow("last_exit_code must be an integer");
    expect(() => serverHealthOfRawCore("graph", { ...down, last_exit_code: true })).toThrow("last_exit_code must be an integer");
    expect(() => serverHealthOfRawCore("graph", { ...down, last_crash_at: -1 })).toThrow("last_crash_at must be an integer >= 0");
    expect(() => serverHealthOfRawCore("graph", { ...down, last_crash_at: "now" })).toThrow("last_crash_at must be an integer");
    expect(() => serverHealthOfRawCore("graph", { ...down, last_crash_at: null })).toThrow("last_crash_at must be an integer");
  });
});
