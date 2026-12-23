export function buildSyncCacheDdlCore(): string {
  return [
    "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))",
    "CREATE TABLE IF NOT EXISTS scope_meta (scope TEXT PRIMARY KEY, meta_json TEXT NOT NULL)",
  ].join("; ");
}
export function buildMasterHmacInputCore(masterKey: string): string {
  return `capcli:dyffr_hmac:${masterKey}`;
}
export function buildHmacMessageCore(value: string, fieldPath?: string): string {
  return fieldPath !== undefined ? `${fieldPath}\0${value}` : value;
}
