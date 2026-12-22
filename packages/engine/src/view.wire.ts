import {
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryViewEntry,
  type ViewDefinition,
  type ViewEnvelope,
  type ViewQueryInput,
  createCapcliError,
} from "@capcli/protocol";
import {
  deriveEd25519PublicKeyAdapter,
  generateEd25519KeyPairAdapter,
  normalizeEd25519PublicKeyAdapter,
  sha256HexAdapter,
  signEd25519SyncAdapter,
  verifyEd25519SyncAdapter,
} from "./crypto.adapter.js";
import { executeReadonlyViewQuery } from "./sqlite-views.wire.js";
import {
  assembleViewEnvelopeCore,
  bindViewScopeParamsCore,
  buildViewDefinitionCore,
  buildViewPaginationCore,
  computeViewResultHashCore,
  convertViewRowTypesCore,
} from "./view.core.js";

const ROOT_ONLY_TABLE_RE = /\bpending_applies\b/i;

const skipQuotedSql = (sql: string, start: number): number => {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
    else if (sql[i] === "'") return i + 1;
    if (sql[i] !== "'") i += 1;
  }
  return sql.length;
};

const skipCommentSql = (sql: string, start: number): number | null => {
  if (sql[start] === "-" && sql[start + 1] === "-") {
    const eol = sql.indexOf("\n", start);
    return eol === -1 ? sql.length : eol;
  }
  if (sql[start] === "/" && sql[start + 1] === "*") {
    const end = sql.indexOf("*/", start + 2);
    return end === -1 ? sql.length : end + 2;
  }
  return null;
};

const stripSqlLiteralsAndComments = (sql: string): string => {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const commentEnd = skipCommentSql(sql, i);
    if (sql[i] === "'") {
      out += "''";
      i = skipQuotedSql(sql, i);
    } else if (commentEnd !== null) {
      i = commentEnd;
    } else {
      out += sql[i] ?? "";
      i += 1;
    }
  }
  return out;
};

export const viewSqlIsRootOnly = (sql: string): boolean => ROOT_ONLY_TABLE_RE.test(stripSqlLiteralsAndComments(sql));

const entryRootOnly = (entry: RegistryViewEntry): boolean => Object.getOwnPropertyDescriptor(entry, "root_only")?.value === true;

export function buildViewDefinition(viewId: string, sql: string, entry: RegistryViewEntry): ViewDefinition {
  const def = buildViewDefinitionCore(viewId, sql, entry);
  Object.assign(def, { rootOnly: entryRootOnly(entry) || viewSqlIsRootOnly(sql) });
  return def;
}

const defRootOnly = (def: ViewDefinition): boolean =>
  Object.getOwnPropertyDescriptor(def, "rootOnly")?.value === true || viewSqlIsRootOnly(def.sql);

export function executeViewQuery(store: EngineStoreHandle, def: ViewDefinition, input: ViewQueryInput): ViewEnvelope {
  if (defRootOnly(def) && input.scopeKey !== "*") {
    throw createCapcliError("E_SCOPE_DENIED", `view ${def.id} is root-only and requires root scope`, "caller");
  }
  const bound = bindViewScopeParamsCore(input.params, input.scopeKey, def.optionalParams, def.params, def.id);
  const limit = input.limit ?? FROZEN_LIMITS.MAX_VIEW_ROWS;
  const queried = executeReadonlyViewQuery(store, def.sql, bound, limit, input.afterKey, input.cutKey);
  const paged = buildViewPaginationCore(convertViewRowTypesCore(queried.items, def.columns), limit, def.keyCol, def.priorityCol);
  const resultSha = computeViewResultHashCore(paged.items, paged.pagination, def.volatileCols, sha256HexAdapter);
  return assembleViewEnvelopeCore(
    def,
    paged.items,
    paged.pagination,
    resultSha,
    queried.readEpoch,
    queried.staleSnapshot,
    sha256HexAdapter,
  );
}

export function signEd25519Sync(privateKeyPem: string, payload: string): string {
  return signEd25519SyncAdapter(privateKeyPem, payload);
}

export function verifyEd25519Sync(publicKey: string, payload: string, signatureBase64: string): boolean {
  return verifyEd25519SyncAdapter(publicKey, payload, signatureBase64);
}

export function generateEd25519KeyPairSync(): {
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly publicKeyBase64: string;
} {
  return generateEd25519KeyPairAdapter();
}

export function deriveEd25519PublicKeySync(privateKeyPem: string): {
  readonly publicKeyPem: string;
  readonly publicKeyBase64: string;
} {
  return deriveEd25519PublicKeyAdapter(privateKeyPem);
}

export function normalizeEd25519PublicKeySync(publicKey: string): string {
  return normalizeEd25519PublicKeyAdapter(publicKey);
}
