import {
  AUTH_TYPES,
  DELIVERY_MODES,
  DiagCode,
  HTTP_METHODS,
  type JcsObject,
  type JcsValue,
  type ResourceOpSpec,
  type ResourceSpec,
  type VaultRef,
  WEBHOOK_SCHEMES,
  type WebhookSpec,
  createCapcliError,
  fromEntries,
  isArrayOf,
  isPlainObject,
  objectEntries,
  optStr,
  reqEnum,
  reqNonNegInt,
  reqPlainObj,
  reqStr,
  reqStrArr,
} from "@capcli/protocol";
import { reqEndpointRef, reqRecordOf, reqSchema, toVaultRef } from "./registry-schema.core.js";

const decodeWebhookVaultRef = (raw: JcsValue | undefined): VaultRef | readonly VaultRef[] => {
  if (typeof raw === "string") return toVaultRef(raw, "vaultRef");
  if (isArrayOf(raw) && raw.every((v): v is string => typeof v === "string")) return raw.map((v) => toVaultRef(v, "vaultRef"));
  throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "webhook.vaultRef must be vault:// string or string[]" });
};

const decodePayloadMap = (raw: JcsValue | undefined): Readonly<Record<string, string>> | undefined => {
  if (!isPlainObject(raw)) return undefined;
  return fromEntries(
    objectEntries(raw).map(([k, v]) => {
      if (typeof v !== "string") throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `payloadMap.${k} must be string` });
      return [k, v];
    }),
  );
};

const decodeWebhook = (raw: JcsObject): WebhookSpec => {
  const scopeKey = optStr(raw, "scopeKey");
  const scopeKeyFrom = optStr(raw, "scopeKeyFrom");
  if ((scopeKey === undefined) === (scopeKeyFrom === undefined))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "webhook requires exactly one of scopeKey | scopeKeyFrom" });
  const partitionKeyFrom = optStr(raw, "partitionKeyFrom");
  const payloadMap = decodePayloadMap(raw["payloadMap"]);
  const base = {
    signatureHeader: reqStr(raw, "signatureHeader"),
    scheme: reqEnum(raw, "scheme", WEBHOOK_SCHEMES),
    vaultRef: decodeWebhookVaultRef(raw["vaultRef"]),
    toleranceSeconds: reqNonNegInt(raw, "toleranceSeconds"),
    target: reqStr(raw, "target"),
    ...(partitionKeyFrom !== undefined ? { partitionKeyFrom } : {}),
    ...(payloadMap !== undefined ? { payloadMap } : {}),
  };
  return scopeKey !== undefined ? { ...base, scopeKey } : { ...base, scopeKeyFrom: reqStr(raw, "scopeKeyFrom") };
};

export const decodeRegistryResource = (raw: JcsObject): ResourceSpec => {
  const http = reqPlainObj(raw, "http");
  const auth = reqPlainObj(http, "auth");
  const rateLimit = reqPlainObj(http, "rateLimit");
  const lockRaw = raw["openapi_lock"];
  const webhookRaw = raw["webhook"];
  return {
    id: reqStr(raw, "id"),
    http: {
      baseUrlRef: reqEndpointRef(http, "baseUrlRef"),
      auth: { type: reqEnum(auth, "type", AUTH_TYPES), vaultRef: toVaultRef(reqStr(auth, "vaultRef"), "auth.vaultRef") },
      rateLimit: { callsPerMin: reqNonNegInt(rateLimit, "callsPerMin"), callsPerMonth: reqNonNegInt(rateLimit, "callsPerMonth") },
    },
    ...(isPlainObject(lockRaw) ? { openapi_lock: { specSha256: reqStr(lockRaw, "specSha256"), ops: reqStrArr(lockRaw, "ops") } } : {}),
    operations: fromEntries(
      reqRecordOf(raw, "operations").map(([op, spec]): readonly [string, ResourceOpSpec] => {
        const idempotencyHeader = optStr(spec, "idempotencyHeader");
        return [
          op,
          {
            method: reqEnum(spec, "method", HTTP_METHODS),
            path: reqStr(spec, "path"),
            delivery: reqEnum(spec, "delivery", DELIVERY_MODES),
            ...(idempotencyHeader !== undefined ? { idempotencyHeader } : {}),
            req: reqSchema(spec, "req"),
            res: reqSchema(spec, "res"),
            ...(spec["simMock"] !== undefined ? { simMock: spec["simMock"] } : {}),
          },
        ];
      }),
    ),
    ...(isPlainObject(webhookRaw) ? { webhook: decodeWebhook(webhookRaw) } : {}),
    vault_refs: reqStrArr(raw, "vault_refs").map((v) => toVaultRef(v, "vault_refs")),
  };
};
