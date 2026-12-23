import { DiagCode, type EngineStoreHandle, createCapcliError } from "@capcli/protocol";
import { bumpWriteSeq, countRows, inImmediateTxn } from "./sqlite-pool.adapter.js";

export function recordDenialAndCount(store: EngineStoreHandle, permitId: string, target: string, errorCode: string, nowMs: number): number {
  return inImmediateTxn(store, (db) => {
    db.run("DELETE FROM denial_events WHERE created_at <= ?", [nowMs - 60_000]);
    db.run("INSERT INTO denial_events (permit_id, target, error_code, created_at) VALUES (?, ?, ?, ?)", [
      permitId,
      target,
      errorCode,
      nowMs,
    ]);
    bumpWriteSeq(db);
    return countRows(
      db,
      "SELECT COUNT(*) AS cnt FROM denial_events WHERE permit_id = ? AND target = ? AND error_code = ? AND created_at > ?",
      [permitId, target, errorCode, nowMs - 60_000],
    );
  });
}
export function penalizePermit(store: EngineStoreHandle, permitId: string, penaltyUnits: number, pausedUntil: number): void {
  inImmediateTxn(store, (db) => {
    const res = db.run(
      "UPDATE permits SET turn_budget = MAX(0, turn_budget - ?), paused_until = MAX(COALESCE(paused_until, 0), ?) WHERE id = ?",
      [penaltyUnits, pausedUntil, permitId],
    );
    if (res.changes === 0)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `permit not found ${permitId}`, culprit: "caller" });
    bumpWriteSeq(db);
  });
}
