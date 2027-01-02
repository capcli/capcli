import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MirrorBinding, initRuntimeMeta, openEngineStore } from "@capcli/engine";
import { type SqliteSession, openSqliteDatabase } from "@capcli/runtime";
import { runApplyVerb } from "../src/bundle.wire.js";
import type { LocalSurfaceContext } from "../src/surface.types.js";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const CONFIG = JSON.stringify({
  env: "dev",
  mirror_sync: false,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "plaintext" },
  max_workers: 2,
  profile: "embedded",
  servers: [],
});

const makeStore = (): { readonly state_dir: string; readonly store: ReturnType<typeof openEngineStore> } => {
  const stateDir = mkdtempSync(join(tmpdir(), "capcli-apply-reject-mirror-"));
  roots.push(stateDir);
  mkdirSync(join(stateDir, "private"), { recursive: true });
  const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_apply_reject_mirror", CONFIG);
  inImmediateTxn(store, (db) =>
    db.run(
      "INSERT INTO pending_applies (id, root_id, bundle_sha256, base_bundle_sha, env, change_class, proposed_by, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ["pending_mirror_reject", "root", "8".repeat(64), null, "dev", "additive_surface", "test", 1, "pending"],
    ),
  );
  inImmediateTxn(store, (db) =>
    db.run("UPDATE runtime_meta SET instance_config_json = ? WHERE id = 1", [CONFIG.replace('"mirror_sync":false', '"mirror_sync":true')]),
  );
  return { state_dir: stateDir, store };
};

const ctxFor = (stateDir: string, mirror: MirrorBinding | undefined): LocalSurfaceContext => ({
  mode: "local",
  workspace_dir: stateDir,
  state_dir: stateDir,
  store_path: join(stateDir, "private", "capcli.db"),
  is_tty: false,
  pre_auth: {
    id: "permit_root",
    root_id: "root",
    principal: "human",
    taint: "clean",
    scope_key: "*",
    turn_budget: 100,
    rights: ["*"],
  },
  ...(mirror !== undefined ? { mirror } : {}),
});

const pendingStatus = (store: ReturnType<typeof openEngineStore>): string => {
  const db = openSqliteDatabase(store.db_path, { readonly: true });
  try {
    const row: unknown = db.session.get("SELECT status FROM pending_applies WHERE id = ?", ["pending_mirror_reject"]);
    if (typeof row !== "object" || row === null) throw new Error("pending row missing");
    const status: unknown = Reflect.get(row, "status");
    if (typeof status !== "string") throw new Error("pending status missing");
    return status;
  } finally {
    db.close();
  }
};

describe("apply reject mirror pass-through", () => {
  test("reject under mirror_sync without a mirror binding fences, pending row untouched", async () => {
    const { state_dir: stateDir, store } = makeStore();
    try {
      await expect(runApplyVerb(store, ctxFor(stateDir, undefined), { reject: "pending_mirror_reject" })).rejects.toThrow(
        /mirror_sync is on but no mirror binding/,
      );
      expect(pendingStatus(store)).toBe("pending");
    } finally {
      store.close();
    }
  });

  test("reject under mirror_sync reaches the ctx mirror binding instead of fencing unbound", async () => {
    const { state_dir: stateDir, store } = makeStore();
    const reached: string[] = [];
    const mirror: MirrorBinding = {
      config: { uri: "s3://mirror-bucket/prefix", sync: true },
      s3: {
        credentials: { access_key_id: "test-access", secret_access_key: "test-secret", region: "us-east-1" },
        now_ms: () => 1_700_000_000_000,
        transport: async (req) => {
          reached.push(req.url);
          throw new Error("mirror transport sentinel reached");
        },
      },
      lease: {
        head: { epoch: 1, holder_id: "holder_test", gen: 1, wal_bytes: 0, base_key: "base.db", heartbeat_ts: 1_700_000_000_000 },
        etag: "etag_test",
      },
    };
    try {
      await expect(runApplyVerb(store, ctxFor(stateDir, mirror), { reject: "pending_mirror_reject" })).rejects.toThrow(
        /mirror transport sentinel reached|mirror head/,
      );
      expect(reached.length).toBeGreaterThan(0);
      expect(pendingStatus(store)).toBe("pending");
    } finally {
      store.close();
    }
  });
});
