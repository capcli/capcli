import type { JcsObject, ReadonlyViewRows, SqlScalar } from "@capcli/protocol";
import { encodeBase64Pure } from "@capcli/protocol";
import type { SqliteSession } from "@capcli/runtime";
import { positionalizeViewSqlCore, sanitizeViewRowCore } from "./view.core.js";

export function executeReadonlyViewQuery(input: {
  readonly db: SqliteSession;
  readonly sql: string;
  readonly params: JcsObject;
  readonly limit: number;
  readonly after_key?: string | undefined;
  readonly cut_key?: string | undefined;
}): ReadonlyViewRows {
  const { db, sql, params, limit, after_key, cut_key } = input;
  const positional = positionalizeViewSqlCore(sql, params, limit, after_key, cut_key);
  const priorQueryOnly = db.get<{ query_only: number }>("PRAGMA query_only")?.query_only ?? 0;
  db.exec("PRAGMA query_only = ON");
  let inTxn = false;
  try {
    db.exec("BEGIN");
    inTxn = true;
    const read_epoch = db.get<{ commit_seq: number }>("SELECT commit_seq FROM runtime_meta WHERE id = 1")?.commit_seq ?? 0;
    const items = db
      .all<Record<string, SqlScalar>>(positional.sql, [...positional.binds])
      .map((row) => sanitizeViewRowCore(row, encodeBase64Pure));
    db.exec("ROLLBACK");
    inTxn = false;
    return { items, read_epoch, stale_snapshot: false };
  } catch (err) {
    if (inTxn) {
      try {
        db.exec("ROLLBACK");
      } catch {
        void 0;
      }
    }
    throw err;
  } finally {
    db.exec(priorQueryOnly === 1 ? "PRAGMA query_only = ON" : "PRAGMA query_only = OFF");
  }
}
