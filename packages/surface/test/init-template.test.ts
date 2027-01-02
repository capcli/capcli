import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ARCHIVE_LIMITS, parseTemplateManifestCore } from "@capcli/protocol";
import {
  assertLocalTemplateDirCore,
  classifyTemplateFileCore,
  mergeSystemManifestCore,
  planInitTemplateCore,
  resolveInitTemplatePlan,
  templateDryRunResult,
} from "../src/init-template.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import { projectServersCore } from "../src/projection.core.js";
import type { LocalSurfaceContext, RemoteControlRpc } from "../src/surface.types.js";

const noRpc: RemoteControlRpc = {
  invoke_control_verb: async () => {
    throw new Error("rpc unavailable in test");
  },
};

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const tempRoot = (label: string): string => {
  const root = mkdtempSync(join(tmpdir(), `capcli-init-template-${label}-`));
  roots.push(root);
  return root;
};

const ctxFor = (workspaceDir: string): LocalSurfaceContext => ({
  mode: "local",
  workspace_dir: workspaceDir,
  state_dir: join(workspaceDir, ".capcli"),
  store_path: join(workspaceDir, ".capcli", "private", "capcli.db"),
  is_tty: false,
});

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function writeTemplate(dir: string, manifest: Record<string, unknown>, files: Readonly<Record<string, string>>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "capcli-template.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

const sinkTemplate = (entryText: string): { manifest: Record<string, unknown>; files: Record<string, string> } => ({
  manifest: {
    version: 1,
    name: "probe-sink",
    description: "probe sink template",
    files: ["extensions/probe.ext.ts", "private/extensions/probe/entry.js"],
    files_sha256: { "private/extensions/probe/entry.js": sha256(entryText) },
    servers: [{ id: "probe", kind: "sink", bin: "private/extensions/probe/entry.js", read_after_write: false, max_restart_attempts: 3 }],
  },
  files: { "extensions/probe.ext.ts": "export default 1;\n", "private/extensions/probe/entry.js": entryText },
});

describe("init-template core", () => {
  test("classifies workspace and state payload paths, rejects init-owned paths", () => {
    expect(classifyTemplateFileCore("cells/node.ts")).toBe("workspace");
    expect(classifyTemplateFileCore("private/extensions/graph/entry.js")).toBe("state");
    for (const bad of [
      "capcli-template.json",
      "private/keys/root.key",
      "private/extensions/graph",
      ".capcli/private/instance.json",
      ".capcli-root",
      "tsconfig.json",
      "instance.json",
    ])
      expect(() => classifyTemplateFileCore(bad)).toThrow();
  });

  test("rejects template URLs, accepts local paths", () => {
    for (const bad of ["https://example.com/tpl", "git@github.com:x/y", "s3://bucket/tpl", "//host/tpl", ""])
      expect(() => assertLocalTemplateDirCore(bad)).toThrow();
    expect(assertLocalTemplateDirCore("./tpl")).toBe("./tpl");
    expect(assertLocalTemplateDirCore("/tmp/tpl")).toBe("/tmp/tpl");
  });

  test("plans servers with computed bin_sha256 and data_dir, verifies declared digests", () => {
    const entry = "export default 2;\n";
    const { manifest } = sinkTemplate(entry);
    const parsed = parseTemplateManifestCore(manifest);
    const digests = new Map([
      ["extensions/probe.ext.ts", { sha256: sha256("export default 1;\n"), bytes: 18 }],
      ["private/extensions/probe/entry.js", { sha256: sha256(entry), bytes: entry.length }],
    ]);
    const plan = planInitTemplateCore(parsed, digests);
    expect(plan.servers).toEqual([
      {
        id: "probe",
        kind: "sink",
        bin: "private/extensions/probe/entry.js",
        bin_sha256: sha256(entry),
        data_dir: "private/servers/probe",
        read_after_write: false,
        max_restart_attempts: 3,
      },
    ]);
    expect(plan.files.map((f) => f.dest)).toEqual(["workspace", "state"]);
    const wrong = new Map(digests);
    wrong.set("private/extensions/probe/entry.js", { sha256: sha256("other"), bytes: 5 });
    expect(() => planInitTemplateCore(parsed, wrong)).toThrow(/files_sha256 mismatch/);
    const missing = new Map(digests);
    missing.delete("private/extensions/probe/entry.js");
    expect(() => planInitTemplateCore(parsed, missing)).toThrow(/missing/);
  });

  test("rejects undeclared server bin and oversize payloads", () => {
    const parsed = parseTemplateManifestCore({
      version: 1,
      name: "probe",
      description: "probe",
      files: ["extensions/probe.ext.ts"],
      servers: [{ id: "probe", kind: "view", bin: "private/extensions/probe/entry.js", read_after_write: true, max_restart_attempts: 1 }],
    });
    expect(() => planInitTemplateCore(parsed, new Map([["extensions/probe.ext.ts", { sha256: sha256("x"), bytes: 1 }]]))).toThrow(
      /not declared in files/,
    );
    const big = parseTemplateManifestCore({ version: 1, name: "probe", description: "probe", files: ["cells/big.ts"] });
    expect(() =>
      planInitTemplateCore(big, new Map([["cells/big.ts", { sha256: sha256("x"), bytes: ARCHIVE_LIMITS.MAX_BYTES + 1 }]])),
    ).toThrow(/ceiling/);
  });

  test("merges view_providers into system.manifest", () => {
    const merged = JSON.parse(mergeSystemManifestCore(null, ["graph"]));
    expect(merged.view_providers).toEqual(["graph"]);
    expect(merged.capcli_version).toBe("1.0.0");
    const base = mergeSystemManifestCore(null, ["graph"]);
    expect(JSON.parse(mergeSystemManifestCore(base, ["graph", "audit"])).view_providers).toEqual(["audit", "graph"]);
    expect(JSON.parse(mergeSystemManifestCore(base, [])).view_providers).toEqual(["graph"]);
    expect(() => mergeSystemManifestCore("{bad json", [])).toThrow();
  });
});

describe("init --template wire", () => {
  test("dry-run plans files and bin_sha256 with zero writes", () => {
    const root = tempRoot("dry");
    const workspace = join(root, "ws");
    mkdirSync(workspace, { recursive: true });
    const entry = "export default 3;\n";
    const { manifest, files } = sinkTemplate(entry);
    writeTemplate(join(root, "tpl"), manifest, files);
    const result = templateDryRunResult(ctxFor(workspace), { template: join(root, "tpl"), dry_run: true });
    expect(result.state_modified).toBe(false);
    expect(result.data["dry_run"]).toBe(true);
    const servers = result.data["servers"];
    expect(Array.isArray(servers) && servers[0]?.["bin_sha256"]).toBe(sha256(entry));
    expect(existsSync(join(workspace, ".capcli-root"))).toBe(false);
    expect(existsSync(join(workspace, "extensions"))).toBe(false);
  });

  test("full init copies workspace files, installs extension payload, writes instance servers", async () => {
    const root = tempRoot("full");
    const workspace = join(root, "ws");
    mkdirSync(workspace, { recursive: true });
    const entry = "export default 4;\n";
    const { manifest, files } = sinkTemplate(entry);
    writeTemplate(join(root, "tpl"), manifest, files);
    const result = await runInitVerb(ctxFor(workspace), { template: join(root, "tpl") }, [], noRpc);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(workspace, "extensions", "probe.ext.ts"), "utf8")).toBe("export default 1;\n");
    expect(readFileSync(join(workspace, ".capcli", "private", "extensions", "probe", "entry.js"), "utf8")).toBe(entry);
    const instance = JSON.parse(readFileSync(join(workspace, ".capcli", "private", "instance.json"), "utf8"));
    expect(instance.servers).toEqual([
      {
        id: "probe",
        kind: "sink",
        bin: "private/extensions/probe/entry.js",
        bin_sha256: sha256(entry),
        data_dir: "private/servers/probe",
        read_after_write: false,
        max_restart_attempts: 3,
      },
    ]);
    await expect(runInitVerb(ctxFor(workspace), { template: join(root, "tpl") }, [], noRpc)).rejects.toThrow(/already initialized/);
  });

  test("rejects symlink payloads, URL templates, missing manifests, and profile+template", () => {
    const root = tempRoot("bad");
    const workspace = join(root, "ws");
    mkdirSync(workspace, { recursive: true });
    const entry = "export default 5;\n";
    const { manifest, files } = sinkTemplate(entry);
    const tpl = join(root, "tpl");
    writeTemplate(tpl, manifest, files);
    rmSync(join(tpl, "private", "extensions", "probe", "entry.js"));
    writeFileSync(join(root, "outside.js"), entry);
    try {
      symlinkSync(join(root, "outside.js"), join(tpl, "private", "extensions", "probe", "entry.js"));
    } catch (err) {
      if (process.platform !== "win32") throw err;
      symlinkSync(root, join(tpl, "private", "extensions", "probe", "entry.js"), "junction");
    }
    expect(() => resolveInitTemplatePlan(ctxFor(workspace), { template: tpl })).toThrow(/symlink/);
    expect(() => resolveInitTemplatePlan(ctxFor(workspace), { template: "https://example.com/tpl" })).toThrow(/local directory only/);
    expect(() => resolveInitTemplatePlan(ctxFor(workspace), { template: join(root, "missing") })).toThrow(/not found/);
    mkdirSync(join(root, "empty"), { recursive: true });
    expect(() => resolveInitTemplatePlan(ctxFor(workspace), { template: join(root, "empty") })).toThrow(/missing/);
    expect(() => resolveInitTemplatePlan(ctxFor(workspace), { profile: "minimal", template: tpl })).toThrow(/both/);
    expect(() => resolveInitTemplatePlan(ctxFor(workspace), { profile: "nope" })).toThrow(/invalid --profile/);
  });

  test("built-in profiles resolve with canonical servers and view providers", () => {
    for (const profile of ["minimal", "knowledge-graph", "observability"]) {
      const root = tempRoot(profile);
      const workspace = join(root, "ws");
      mkdirSync(workspace, { recursive: true });
      const plan = resolveInitTemplatePlan(ctxFor(workspace), { profile });
      expect(plan.manifest.name).toBe(profile);
      if (profile === "minimal") {
        expect(plan.files).toEqual([]);
        expect(plan.servers).toEqual([]);
      }
      if (profile === "knowledge-graph") {
        expect(plan.viewProviders).toEqual(["graph"]);
        expect(plan.servers[0]?.kind).toBe("view");
        expect(plan.servers[0]?.data_dir).toBe("private/servers/graph");
        expect(plan.servers[0]?.bin_sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(JSON.parse(plan.systemManifestText).view_providers).toEqual(["graph"]);
        expect(plan.files.map((f) => f.source)).toContain("extensions/graph.ext.ts");
        expect(plan.files.map((f) => f.source)).toContain("cells/node.ts");
      }
      if (profile === "observability") {
        expect(plan.servers[0]?.kind).toBe("sink");
        expect(plan.servers[0]?.data_dir).toBe("private/servers/audit_sink");
        expect(plan.files.map((f) => f.source)).toContain("extensions/audit_sink.ext.ts");
      }
    }
  });
});

describe("caps server projection", () => {
  test("renders last_exit_code and last_crash_at only when down", () => {
    const servers = projectServersCore(
      [
        { id: "graph", status: "down", ok: false, high_water_commit_seq: 3, last_exit_code: 137, last_crash_at: 42 },
        {
          id: "audit_sink",
          status: "up",
          ok: true,
          high_water_commit_seq: 5,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false,
          rebuilding: false,
        },
      ],
      5,
    );
    expect(servers[0]).toMatchObject({ id: "graph", status: "down", last_exit_code: 137, last_crash_at: 42 });
    expect(servers[1]?.status).toBe("up");
    expect(servers[1]?.last_exit_code).toBeUndefined();
  });
});
