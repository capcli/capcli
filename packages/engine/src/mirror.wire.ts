import {
  CapcliDomainError,
  DiagCode,
  type MirrorConfig,
  type MirrorHead,
  type MirrorLease,
  assertSafeEgressUrl,
  decodeUtf8,
  failCore,
  mirrorChunkMissingError,
} from "@capcli/protocol";
import {
  type PinnedHttpResponse,
  ensureDir,
  fileExists,
  hmacSha256Bytes,
  newTraceId,
  openSqliteDatabase,
  overwriteFileBytes,
  parentDir,
  pinnedHttpRequest,
  readEnvVar,
  readFileBytes,
  readFileRange,
  renameWithRetry,
  sha256Bytes,
  sha256Hex,
  stat,
  unlinkFile,
  vacuumSqliteInto,
  writeAtomicBytes,
  zstdCompressBytes,
  zstdDecompressBytesCapped,
} from "@capcli/runtime";
import type { EngineStore, MirrorBinding, S3Credentials, S3Deps, S3GetObjectResult, S3TransportFn } from "./engine.types.js";
import { acquireDbReplacementLocks, readDbInstanceId, unlinkStaleWalSidecars, verifyDbFile } from "./instance.wire.js";
import { openEngineStore } from "./instance.wire.js";
import {
  type MirrorHeadExtCore,
  assertMirrorHeadBaseKeyCore,
  assertMirrorIdentityCore,
  assertMirrorWalAssemblyCore,
  buildMirrorBaseKeyCore,
  buildMirrorHeadKeyCore,
  buildMirrorIfMatchHeadersCore,
  buildMirrorIfNoneMatchHeadersCore,
  buildMirrorWalChunkKeyCore,
  buildMirrorWalPrefixCore,
  decodeMirrorHeadExtCore,
  encodeMirrorHeadCore,
  freshMirrorHeadCore,
  normalizeMirrorHeadCore,
  parseWalHeaderCore,
  planMirrorWalClaimCore,
  scanWalCore,
} from "./mirror.core.js";
import {
  type S3SigningCreds,
  S3_GET_RESPONSE_BYTES,
  S3_LIST_RESPONSE_BYTES,
  S3_MAX_LIST_PAGES,
  S3_SMALL_RESPONSE_BYTES,
  S3_TIMEOUT_MS,
  assertS3StatusOkCore,
  formatAmzDateCore,
  parseS3ListXmlCore,
  resolveS3UrlCore,
  signS3RequestCore,
} from "./s3.core.js";
import {
  armMirrorWriteLease,
  disarmMirrorWriteLease,
  latchMirrorFenceOnError,
  markMirrorFenced,
  mirrorSyncEnabledForStore,
} from "./store.wire.js";

const MAX_DB_SNAPSHOT_BYTES = 2 ** 31;
const isFenced = (err: Error | null): boolean => err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_MIRROR_FENCED;
function vacuumSnapshotBytes(db: string): Uint8Array {
  const tmp = `${db}.vacuum-${newTraceId()}.tmp`;
  unlinkFile(tmp);
  unlinkStaleWalSidecars(tmp);
  try {
    vacuumDbFileInto(db, tmp);
    return readFileBytes(tmp, { maxBytes: MAX_DB_SNAPSHOT_BYTES });
  } finally {
    unlinkFile(tmp);
    unlinkStaleWalSidecars(tmp);
  }
}
async function putImmutableObject(url: string, rawBytes: Uint8Array, s3: S3Deps): Promise<boolean> {
  const compressed = zstdCompressBytes(rawBytes);
  try {
    const etag = await s3PutObject(url, buildMirrorIfNoneMatchHeadersCore(), compressed, s3);
    if (etag === null || etag.length === 0) failCore(DiagCode.E_MIRROR_IO, `mirror PUT missing etag ${url}`, "engine");
    return true;
  } catch (err) {
    if (!isFenced(err instanceof Error ? err : null)) throw err;
    const existing = await s3GetObject(url, {}, s3);
    if (existing === null) failCore(DiagCode.E_MIRROR_FENCED, `mirror object vanished after 412 ${url}`, "engine");
    if (sha256Bytes(zstdDecompressBytesCapped(existing.bytes, 2_147_483_647)) !== sha256Bytes(rawBytes)) {
      failCore(DiagCode.E_MIRROR_FENCED, `divergent mirror object already exists ${url}`, "engine");
    }
    return false;
  }
}
export async function refreshMirrorHeartbeat(cfg: MirrorConfig, lease: MirrorLease, now: number, s3: S3Deps): Promise<MirrorLease> {
  if (lease.etag.length === 0) failCore(DiagCode.E_MIRROR_FENCED, "mirror lease missing etag", "engine");
  const nextHead: MirrorHeadExtCore = { ...normalizeMirrorHeadCore(lease.head), heartbeat_ts: now };
  const nextEtag = await s3PutObject(
    buildMirrorHeadKeyCore(cfg.uri),
    buildMirrorIfMatchHeadersCore(lease.etag),
    encodeMirrorHeadCore(nextHead),
    s3,
  );
  if (nextEtag === null || nextEtag.length === 0) failCore(DiagCode.E_MIRROR_FENCED, "mirror heartbeat PUT missing etag", "engine");
  return { head: nextHead, etag: nextEtag };
}
export async function initMirrorSeed(cfg: MirrorConfig, db: string, id: string, now: number, s3: S3Deps): Promise<MirrorLease> {
  const baseKey = buildMirrorBaseKeyCore(cfg.uri, 0);
  await putImmutableObject(baseKey, vacuumSnapshotBytes(db), s3);
  const head = freshMirrorHeadCore({ epoch: 1, holder_id: id, gen: 0, wal_bytes: 0, base_key: baseKey, heartbeat_ts: now });
  const headEtag = await s3PutObject(buildMirrorHeadKeyCore(cfg.uri), buildMirrorIfNoneMatchHeadersCore(), encodeMirrorHeadCore(head), s3);
  if (headEtag === null || headEtag.length === 0) failCore(DiagCode.E_MIRROR_IO, "mirror head PUT missing etag", "engine");
  return { head, etag: headEtag };
}
export async function flushMirrorCheckpoint(
  cfg: MirrorConfig,
  db: string,
  lease: MirrorLease,
  now: number,
  s3: S3Deps,
): Promise<MirrorLease> {
  checkpointSqliteTruncate(db);
  const head = normalizeMirrorHeadCore(lease.head);
  const baseUrl = buildMirrorBaseKeyCore(cfg.uri, head.gen + 1);
  const created = await putImmutableObject(baseUrl, vacuumSnapshotBytes(db), s3);
  try {
    const next = freshMirrorHeadCore({ ...head, gen: head.gen + 1, wal_bytes: 0, base_key: baseUrl });
    return await refreshMirrorHeartbeat(cfg, { head: next, etag: lease.etag }, now, s3);
  } catch (err) {
    if (isFenced(err instanceof Error ? err : null) && created) await s3DeleteObject(baseUrl, s3);
    throw err;
  }
}
const shipNeedsResync = (head: MirrorHeadExtCore, segmentSize: number, headerSalt: string): boolean =>
  segmentSize < head.wal_bytes ||
  (head.wal_salt !== null && head.wal_salt !== headerSalt) ||
  (head.wal_bytes > 0 && (head.wal_salt === null || head.wal_cksum === null));
export async function shipWalChunks(cfg: MirrorConfig, db: string, lease: MirrorLease, now: number, s3: S3Deps): Promise<MirrorLease> {
  const head = normalizeMirrorHeadCore(lease.head);
  const segment = readWalSegment(db, head.wal_bytes);
  if (segment.size === 0) return head.wal_bytes === 0 ? lease : flushMirrorCheckpoint(cfg, db, lease, now, s3);
  const header = parseWalHeaderCore(segment.header);
  if (header === null) return lease;
  if (shipNeedsResync(head, segment.size, header.salt)) return flushMirrorCheckpoint(cfg, db, lease, now, s3);
  const scan =
    head.wal_bytes === 0
      ? scanWalCore(segment.delta)
      : scanWalCore(segment.delta, {
          salt: header.salt,
          pageSize: header.pageSize,
          checksum: head.wal_cksum ?? [0, 0],
          bigEndianChecksums: header.bigEndianChecksums,
        });
  if (scan.status === "corrupt") failCore(DiagCode.E_MIRROR_IO, "local WAL corrupt before commit boundary; refusing to ship", "engine");
  if (scan.commitCount === 0 || scan.committedBytes === 0 || scan.checksum === null) return lease;
  const chunk = segment.delta.subarray(0, scan.committedBytes);
  const sha256 = sha256Bytes(chunk);
  await putImmutableObject(buildMirrorWalChunkKeyCore(cfg.uri, head.gen, head.wal_bytes), chunk, s3);
  const nextHead: MirrorHeadExtCore = {
    ...head,
    wal_bytes: head.wal_bytes + chunk.byteLength,
    wal_salt: header.salt,
    wal_cksum: scan.checksum,
    wal_page_size: header.pageSize,
    wal_big_endian: header.bigEndianChecksums,
    wal_chunks: [...(head.wal_bytes === 0 ? [] : head.wal_chunks), { offset: head.wal_bytes, bytes: chunk.byteLength, sha256 }],
  };
  return refreshMirrorHeartbeat(cfg, { head: nextHead, etag: lease.etag }, now, s3);
}
async function fetchClaimChunkRaw(
  cfg: MirrorConfig,
  head: MirrorHeadExtCore,
  chunk: MirrorHeadExtCore["wal_chunks"][number],
  s3: S3Deps,
): Promise<Uint8Array> {
  const obj = await s3GetObject(buildMirrorWalChunkKeyCore(cfg.uri, head.gen, chunk.offset), {}, s3);
  if (obj === null) throw mirrorChunkMissingError(chunk.offset);
  const raw = zstdDecompressBytesCapped(obj.bytes, 2_147_483_647);
  if (chunk.bytes > 0 && raw.byteLength !== chunk.bytes) {
    failCore(DiagCode.E_MIRROR_IO, `mirror wal chunk at ${chunk.offset} has ${raw.byteLength} bytes, head says ${chunk.bytes}`, "engine");
  }
  if (chunk.sha256.length > 0 && sha256Bytes(raw) !== chunk.sha256) {
    failCore(DiagCode.E_MIRROR_IO, `mirror wal chunk sha256 mismatch at offset ${chunk.offset}`, "engine");
  }
  return raw;
}
async function assembleClaimWal(cfg: MirrorConfig, head: MirrorHeadExtCore, s3: S3Deps): Promise<Uint8Array> {
  const listed = await s3ListKeys(buildMirrorWalPrefixCore(cfg.uri, head.gen), s3);
  const plan = planMirrorWalClaimCore(head, listed);
  const parts: Uint8Array[] = [];
  let cursor = 0;
  for (const chunk of plan) {
    if (chunk.offset !== cursor) failCore(DiagCode.E_MIRROR_IO, `mirror wal chunk gap at ${cursor}, next at ${chunk.offset}`, "engine");
    const raw = await fetchClaimChunkRaw(cfg, head, chunk, s3);
    parts.push(raw);
    cursor += raw.byteLength;
  }
  assertMirrorWalAssemblyCore(head, cursor);
  const assembled = new Uint8Array(cursor);
  let at = 0;
  for (const part of parts) {
    assembled.set(part, at);
    at += part.byteLength;
  }
  if (cursor === 0) return assembled;
  const scan = scanWalCore(assembled);
  if (head.wal_salt !== null && scan.salt !== head.wal_salt) {
    failCore(DiagCode.E_MIRROR_IO, `mirror wal salt ${scan.salt} != head wal_salt ${head.wal_salt}`, "engine");
  }
  if (head.wal_chunks.length > 0 && (scan.status !== "ok" || scan.committedBytes !== cursor)) {
    failCore(DiagCode.E_MIRROR_IO, `mirror wal chain ${scan.status}, committed ${scan.committedBytes} of ${cursor}`, "engine");
  }
  return assembled.subarray(0, scan.committedBytes);
}
export async function claimMirrorOnBoot(cfg: MirrorConfig, db: string, id: string, now: number, s3: S3Deps): Promise<MirrorLease> {
  const headObj = await s3GetObject(buildMirrorHeadKeyCore(cfg.uri), {}, s3);
  if (headObj === null) failCore(DiagCode.E_MIRROR_IO, "mirror head.json not found", "engine");
  if (headObj.etag === null || headObj.etag.length === 0) failCore(DiagCode.E_MIRROR_IO, "mirror head GET missing etag", "engine");
  const head = decodeMirrorHeadExtCore(headObj.bytes);
  assertMirrorHeadBaseKeyCore(head, cfg.uri);
  const baseObj = await s3GetObject(buildMirrorBaseKeyCore(cfg.uri, head.gen), {}, s3);
  if (baseObj === null) failCore(DiagCode.E_MIRROR_IO, `mirror base object gen ${head.gen} not found`, "engine");
  const wal_bytes = await assembleClaimWal(cfg, head, s3);
  const tmpPath = `${db}.claim-${newTraceId()}.tmp`;
  try {
    writeAtomicBytes(tmpPath, zstdDecompressBytesCapped(baseObj.bytes, 2_147_483_647), { mode: 0o600 });
    writeWalFile(tmpPath, wal_bytes);
    openEngineStore(tmpPath, { kind: "bootstrap" }).close();
    verifyDbFile(tmpPath);
    assertMirrorIdentityCore(readDbInstanceId(tmpPath), id);
    const locks = acquireDbReplacementLocks(db, tmpPath);
    try {
      const acquired = await refreshMirrorHeartbeat(
        cfg,
        { head: { ...head, epoch: head.epoch + 1, holder_id: id }, etag: headObj.etag },
        now,
        s3,
      );
      unlinkStaleWalSidecars(db);
      renameWithRetry(tmpPath, db);
      if (fileExists(`${tmpPath}-wal`)) renameWithRetry(`${tmpPath}-wal`, `${db}-wal`);
      unlinkStaleWalSidecars(tmpPath);
      return await flushMirrorCheckpoint(cfg, db, acquired, now, s3);
    } finally {
      locks.release();
    }
  } catch (err) {
    unlinkFile(tmpPath);
    unlinkStaleWalSidecars(tmpPath);
    throw err;
  }
}

export async function pushRestoredMirrorSnapshot(cfg: MirrorConfig, db: string, id: string, now: number, s3: S3Deps): Promise<MirrorLease> {
  const headObj = await s3GetObject(buildMirrorHeadKeyCore(cfg.uri), {}, s3);
  const prevHead = headObj !== null ? decodeMirrorHeadExtCore(headObj.bytes) : null;
  if (prevHead !== null) assertMirrorHeadBaseKeyCore(prevHead, cfg.uri);
  const nextGen = (prevHead?.gen ?? 0) + 1;
  const baseUrl = buildMirrorBaseKeyCore(cfg.uri, nextGen);
  await putImmutableObject(baseUrl, vacuumSnapshotBytes(db), s3);
  const baseHead: MirrorHead = {
    epoch: (prevHead?.epoch ?? 0) + 1,
    holder_id: id,
    gen: nextGen,
    wal_bytes: 0,
    base_key: baseUrl,
    heartbeat_ts: now,
  };
  const nextHead = freshMirrorHeadCore(baseHead);
  const cond =
    headObj?.etag !== undefined && headObj.etag !== null && headObj.etag.length > 0
      ? buildMirrorIfMatchHeadersCore(headObj.etag)
      : buildMirrorIfNoneMatchHeadersCore();
  const etag = await s3PutObject(buildMirrorHeadKeyCore(cfg.uri), cond, encodeMirrorHeadCore(nextHead), s3);
  if (etag === null || etag.length === 0) failCore(DiagCode.E_MIRROR_IO, "restored mirror head PUT missing etag", "engine");
  return { head: nextHead, etag };
}

export async function verifyMirrorHeadFreshness(store: EngineStore, mirror: MirrorBinding, nowMs: number): Promise<MirrorLease> {
  const headObj = await s3GetObject(buildMirrorHeadKeyCore(mirror.config.uri), {}, mirror.s3);
  if (headObj === null) {
    markMirrorFenced(store);
    failCore(DiagCode.E_MIRROR_FENCED, "mirror head.json missing; this holder is fenced, restart to re-claim before writing", "engine");
  }
  if (headObj.etag === null || headObj.etag.length === 0) {
    markMirrorFenced(store);
    failCore(DiagCode.E_MIRROR_FENCED, "mirror head GET missing etag; this holder is fenced, restart to re-claim before writing", "engine");
  }
  const head = decodeMirrorHeadExtCore(headObj.bytes);
  const leaseHead = normalizeMirrorHeadCore(mirror.lease.head);
  if (head.epoch !== leaseHead.epoch || head.holder_id !== leaseHead.holder_id) {
    markMirrorFenced(store);
    failCore(
      DiagCode.E_MIRROR_FENCED,
      `mirror head epoch/holder ${head.epoch}/${head.holder_id} != lease ${leaseHead.epoch}/${leaseHead.holder_id}; this holder is fenced, restart to re-claim before writing`,
      "engine",
    );
  }
  try {
    const bumped = await refreshMirrorHeartbeat(mirror.config, { head, etag: headObj.etag }, nowMs, mirror.s3);
    mirror.on_lease?.(bumped);
    return bumped;
  } catch (err) {
    latchMirrorFenceOnError(store, err);
    throw err;
  }
}

async function withMirrorFenceLatch<T>(store: EngineStore, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    latchMirrorFenceOnError(store, err);
    throw err;
  }
}

const requireMirrorBinding = (store: EngineStore, mirror: MirrorBinding | undefined, remedy: string): MirrorBinding | undefined => {
  if (!mirrorSyncEnabledForStore(store)) return undefined;
  if (mirror === undefined) {
    markMirrorFenced(store);
    failCore(DiagCode.E_MIRROR_FENCED, remedy, "engine");
  }
  return mirror;
};

export async function assertMirrorFreshForWrite(
  store: EngineStore,
  mirror: MirrorBinding | undefined,
  nowMs: number,
): Promise<MirrorLease | undefined> {
  const binding = requireMirrorBinding(
    store,
    mirror,
    "mirror_sync is on but no mirror binding was supplied; head freshness is unverifiable, refusing to write",
  );
  if (binding === undefined) return undefined;
  const lease = await withMirrorFenceLatch(store, () => verifyMirrorHeadFreshness(store, binding, nowMs));
  armMirrorWriteLease(store, lease);
  return lease;
}

export async function shipMirrorForWrite(
  store: EngineStore,
  mirror: MirrorBinding | undefined,
  now: number,
  lease?: MirrorLease,
): Promise<MirrorLease | undefined> {
  const binding = requireMirrorBinding(
    store,
    mirror,
    "mirror_sync is on but no mirror binding was supplied; write cannot ship before ack, refusing to ack",
  );
  if (binding === undefined) return undefined;
  const before = lease ?? binding.lease;
  try {
    const shipped = await withMirrorFenceLatch(store, async () => {
      const walShipped = await shipWalChunks(binding.config, store.db_path, before, now, binding.s3);
      return walShipped === before ? flushMirrorCheckpoint(binding.config, store.db_path, before, now, binding.s3) : walShipped;
    });
    binding.on_lease?.(shipped);
    return shipped;
  } finally {
    disarmMirrorWriteLease(store);
  }
}

export async function withMirrorWriteLease<T>(
  store: EngineStore,
  mirror: MirrorBinding | undefined,
  nowMs: number,
  work: () => T,
  shouldShip: (result: T) => boolean,
): Promise<T> {
  const lease = await assertMirrorFreshForWrite(store, mirror, nowMs);
  const result = work();
  if (shouldShip(result)) await shipMirrorForWrite(store, mirror, nowMs, lease);
  return result;
}

interface WalSegment {
  readonly header: Uint8Array;
  readonly delta: Uint8Array;
  readonly size: number;
}

function readWalSegment(dbPath: string, offsetBytes: number): WalSegment {
  const walPath = `${dbPath}-wal`;
  if (!fileExists(walPath)) return { header: new Uint8Array(), delta: new Uint8Array(), size: 0 };
  const size = stat(walPath).size;
  const header = readFileRange(walPath, 0, Math.min(32, size));
  const delta = size > offsetBytes ? readFileRange(walPath, offsetBytes, size - offsetBytes) : new Uint8Array();
  return { header, delta, size };
}

function writeWalFile(dbPath: string, bytes: Uint8Array): void {
  if (bytes.byteLength === 0) return;
  overwriteFileBytes(`${dbPath}-wal`, bytes, { mode: 0o600 });
}

export function readS3CredentialsFromEnv(): S3Credentials {
  const access_key_id = readEnvVar("AWS_ACCESS_KEY_ID") ?? "";
  const secret_access_key = readEnvVar("AWS_SECRET_ACCESS_KEY") ?? "";
  if (access_key_id.length === 0 || secret_access_key.length === 0) {
    failCore(DiagCode.E_MISSING_SECRET, "missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY", "caller");
  }
  return {
    access_key_id,
    secret_access_key,
    session_token: readEnvVar("AWS_SESSION_TOKEN"),
    region: readEnvVar("AWS_REGION") ?? readEnvVar("AWS_DEFAULT_REGION") ?? "us-east-1",
    endpoint: readEnvVar("AWS_ENDPOINT_URL_S3") ?? readEnvVar("S3_ENDPOINT"),
  };
}

const signingCredsOf = (deps: S3Deps): S3SigningCreds => ({
  ...deps.credentials,
  amz_date: formatAmzDateCore(deps.now_ms()),
});

const transportOf = (deps: S3Deps): S3TransportFn => deps.transport ?? ((req) => pinnedHttpRequest(req, { allow_loopback: true }));

interface SignedFetchInput {
  readonly method: string;
  readonly httpUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly deps: S3Deps;
  readonly maxBytes: number;
  readonly body?: Uint8Array | undefined;
}

const signedFetch = async (input: SignedFetchInput): Promise<PinnedHttpResponse> => {
  const { method, httpUrl, headers, deps, maxBytes, body } = input;
  const url = assertSafeEgressUrl(httpUrl, { s3: true });
  const payloadHash = body !== undefined && body.byteLength > 0 ? sha256Bytes(body) : "";
  const signed = signS3RequestCore({
    method,
    urlStr: httpUrl,
    headers,
    payloadSha256: payloadHash,
    creds: signingCredsOf(deps),
    crypto: { sha256Hex, hmacSha256Bytes },
  });
  const res = await transportOf(deps)({
    url: httpUrl,
    method,
    headers: signed,
    body: body !== undefined && method !== "GET" && method !== "HEAD" ? body : undefined,
    https_only: url.protocol === "https:",
    max_bytes: maxBytes,
    timeout_ms: S3_TIMEOUT_MS,
  });
  if (res.status >= 300 && res.status < 400) {
    failCore(DiagCode.E_IO_SSRF, `s3 ${method} redirect refused (HTTP ${res.status})`, "caller");
  }
  return res;
};

const resolveUrl = (deps: S3Deps, rawUrl: string) => resolveS3UrlCore(rawUrl, deps.credentials.region, deps.credentials.endpoint);

export async function s3PutObject(
  url: string,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array,
  deps: S3Deps,
): Promise<string | null> {
  const { httpUrl } = resolveUrl(deps, url);
  const res = await signedFetch({ method: "PUT", httpUrl, headers, deps, maxBytes: S3_SMALL_RESPONSE_BYTES, body });
  assertS3StatusOkCore(res.status, "PUT");
  return res.headers["etag"] ?? null;
}

export async function s3GetObject(url: string, headers: Readonly<Record<string, string>>, deps: S3Deps): Promise<S3GetObjectResult | null> {
  const { httpUrl } = resolveUrl(deps, url);
  const res = await signedFetch({ method: "GET", httpUrl, headers, deps, maxBytes: S3_GET_RESPONSE_BYTES });
  if (res.status === 404) return null;
  assertS3StatusOkCore(res.status, "GET");
  return { bytes: res.body, etag: res.headers["etag"] ?? null };
}

export async function s3DeleteObject(url: string, deps: S3Deps): Promise<void> {
  const { httpUrl } = resolveUrl(deps, url);
  const res = await signedFetch({ method: "DELETE", httpUrl, headers: {}, deps, maxBytes: S3_SMALL_RESPONSE_BYTES });
  if (res.status !== 404) assertS3StatusOkCore(res.status, "DELETE");
}

export async function s3ListKeys(prefixUrl: string, deps: S3Deps): Promise<readonly string[]> {
  const { httpUrl, schemePrefix, key: prefix } = resolveUrl(deps, prefixUrl);
  const baseUrl = httpUrl.slice(0, httpUrl.length - prefix.length);
  const keys: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < S3_MAX_LIST_PAGES; page += 1) {
    const listQuery = `list-type=2&prefix=${encodeURIComponent(prefix)}${token !== undefined ? `&continuation-token=${encodeURIComponent(token)}` : ""}`;
    const res = await signedFetch({
      method: "GET",
      httpUrl: `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}${listQuery}`,
      headers: {},
      deps,
      maxBytes: S3_LIST_RESPONSE_BYTES,
    });
    assertS3StatusOkCore(res.status, "LIST");
    const parsed = parseS3ListXmlCore(decodeUtf8(res.body));
    for (const k of parsed.keys) keys.push(`${schemePrefix}${k}`);
    token = parsed.continuationToken ?? undefined;
    if (parsed.continuationToken === null) return keys.sort();
  }
  failCore(DiagCode.E_MIRROR_IO, "s3 LIST page limit exceeded", "engine");
}

export function checkpointSqliteTruncate(dbPath: string): void {
  const db = openSqliteDatabase(dbPath, { pragmas: { busyTimeoutMs: 500 } });
  try {
    assertCheckpointDone(db.session.get<CheckpointRow>("PRAGMA wal_checkpoint(FULL)"), "FULL");
    assertCheckpointDone(db.session.get<CheckpointRow>("PRAGMA wal_checkpoint(TRUNCATE)"), "TRUNCATE");
  } finally {
    db.close();
  }
}

function vacuumDbFileInto(dbPath: string, destPath: string): void {
  ensureDir(parentDir(destPath), { mode: 0o700 });
  const db = openSqliteDatabase(dbPath, { pragmas: { busyTimeoutMs: 500 } });
  try {
    vacuumSqliteInto(db.session, parentDir(destPath), destPath);
  } finally {
    db.close();
  }
}

interface CheckpointRow {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

const assertCheckpointDone = (row: CheckpointRow | null, mode: string): void => {
  if (row === null) failCore(DiagCode.E_MIRROR_IO, `wal_checkpoint(${mode}) returned no row`, "engine");
  if (row.busy !== 0) failCore(DiagCode.E_MIRROR_IO, `wal_checkpoint(${mode}) busy`, "engine");
  if (row.log >= 0 && row.log !== row.checkpointed) {
    failCore(DiagCode.E_MIRROR_IO, `wal_checkpoint(${mode}) checkpointed ${row.checkpointed} of ${row.log} frames`, "engine");
  }
};
