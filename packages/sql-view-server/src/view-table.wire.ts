import type { JcsObject, ReadonlyViewRows, SqlScalar } from "@capcli/protocol";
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
  db.exec("SAVEPOINT capcli_view_read");
  try {
    const read_epoch = db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
    const items = db.all<Record<string, SqlScalar>>(positional.sql, [...positional.binds]).map(sanitizeViewRowCore);
    db.exec("RELEASE capcli_view_read");
    return { items, read_epoch, stale_snapshot: false };
  } catch (err) {
    try {
      db.exec("ROLLBACK TO capcli_view_read");
      db.exec("RELEASE capcli_view_read");
    } catch {
      void 0;
    }
    throw err;
  }
}
