import { createCapcliError } from "./diagnostics.types.js";
import { isArrayOf } from "./primitives.core.js";
import type { CapcliVerb, CliFlagSpec, CliFlagValueRule } from "./protocol.types.js";
import type { JcsValue } from "./wire.types.js";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/;

interface ValueRuleDef {
  readonly re: RegExp;
  readonly hint: string;
  readonly message?: ((flag: string, raw: string) => string) | undefined;
}

const VALUE_RULES: Readonly<Record<CliFlagValueRule, ValueRuleDef>> = Object.freeze({
  scope_key: { re: /^(\*|[A-Za-z0-9][A-Za-z0-9._-]*)$/, hint: "expected * or a scope key like tenant_acme" },
  corr_id: { re: ID_RE, hint: "expected a correlation id" },
  pick_path: { re: /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/, hint: "expected a JSON field path like items.0.id" },
  session_label: { re: /^[A-Za-z0-9._:@/-]{1,64}$/, hint: "expected 1..64 chars of [A-Za-z0-9._:@/-]" },
  cell_id: { re: /^[a-z][a-z0-9_]*$/, hint: "expected a cell id like escrow_order" },
  mime_type: { re: /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/, hint: "expected a mime type like application/pdf" },
  within_duration: { re: /^[1-9]\d*(ms|s|m|h|d)$/, hint: "expected <N>(ms|s|m|h|d) like 30m or 1h" },
  mirror_uri: {
    re: /^(?:none|s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[^\s?#]*)?)$/,
    hint: "expected s3://<bucket>[/<prefix>] or none",
  },
  idempotency_key: { re: ID_RE, hint: "expected an idempotency key" },
  id_token: { re: ID_RE, hint: "expected an id" },
  sync_token: {
    re: /^[A-Za-z0-9][A-Za-z0-9._:@/,-]*~?[A-Za-z0-9._:@/,-]*$/,
    hint: "pass the token verbatim from a prior frame",
    message: (flag, raw) => `invalid ${flag} token ${JSON.stringify(raw)}; pass the token verbatim from a prior frame`,
  },
  sync_have: {
    re: /^[^:\s]+:(0|[1-9][0-9]*)$/,
    hint: "expected <attestation>:<cas>",
    message: (_flag, raw) => `invalid --have ${JSON.stringify(raw)}; expected <attestation>:<cas>`,
  },
  after_cursor: {
    re: /^-?[A-Za-z0-9][A-Za-z0-9._:@/-]*$/,
    hint: "expected the next_cursor value from a prior page",
    message: (_flag, raw) => `invalid --after cursor ${JSON.stringify(raw)}; expected the next_cursor value from a prior page`,
  },
  fields_list: { re: /^[a-z_][a-z0-9_]*$/, hint: "expected column names" },
});

const usageFor = (verb: CapcliVerb | undefined): string | undefined => (verb === undefined ? undefined : `capcli ${verb} --help`);

const contractError = (message: string, verb: CapcliVerb | undefined): Error =>
  createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: message, culprit: "caller", nextCommand: usageFor(verb) });

function assertValueRule(spec: CliFlagSpec, raw: string, verb: CapcliVerb | undefined): void {
  if (spec.valueRule === undefined) return;
  const rule = VALUE_RULES[spec.valueRule];
  if (rule.re.test(raw)) return;
  const message =
    rule.message !== undefined
      ? rule.message(spec.cliFlag, raw)
      : `invalid ${spec.cliFlag} value ${JSON.stringify(raw)}; ${spec.valueRuleHint ?? rule.hint}`;
  throw contractError(message, verb);
}

function validateBoolean(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): boolean {
  if (typeof raw === "boolean") return raw;
  if (!strict && (raw === "true" || raw === "false")) return raw === "true";
  throw contractError(`invalid ${spec.cliFlag} value ${JSON.stringify(raw)}; valid values: true|false`, verb);
}

function parseIntegerRaw(raw: JcsValue, strict: boolean): number {
  if (typeof raw === "number") return raw;
  if (!strict && typeof raw === "string" && /^-?\d+$/.test(raw)) return Number(raw);
  return Number.NaN;
}

function parseDecimalRaw(raw: JcsValue, strict: boolean): number {
  if (typeof raw === "number") return raw;
  if (!strict && typeof raw === "string" && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  return Number.NaN;
}

function validateRangedNumber(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): number {
  const parsed = parseIntegerRaw(raw, strict);
  const min = spec.min ?? 0;
  const max = spec.max ?? 0;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw contractError(`${spec.cliFlag} must be an integer ${min}..${max}`, verb);
  return parsed;
}

function validateUnrangedNumber(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): number {
  const parsed = parseDecimalRaw(raw, strict);
  if (!Number.isFinite(parsed) || Object.is(parsed, -0)) throw contractError(`flag ${spec.cliFlag} requires a finite JCS number`, verb);
  if (spec.integer === true && !Number.isSafeInteger(parsed)) throw contractError(`flag ${spec.cliFlag} requires a safe integer`, verb);
  if (spec.min !== undefined && parsed < spec.min) throw contractError(`flag ${spec.cliFlag} must be >= ${spec.min}`, verb);
  if (spec.max !== undefined && parsed > spec.max) throw contractError(`flag ${spec.cliFlag} must be <= ${spec.max}`, verb);
  return parsed;
}

function validateNumber(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): number {
  if (typeof raw === "string" && raw.length === 0) throw contractError(`flag ${spec.cliFlag} requires a non-empty value`, verb);
  return spec.min !== undefined && spec.max !== undefined
    ? validateRangedNumber(spec, raw, verb, strict)
    : validateUnrangedNumber(spec, raw, verb, strict);
}

function listItems(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): readonly string[] {
  if (typeof raw === "string" && !strict) return raw.split(",").map((item) => item.trim());
  if (!isArrayOf(raw)) throw contractError(`flag ${spec.cliFlag} requires string[]`, verb);
  return raw.map((item) => {
    if (typeof item !== "string") throw contractError(`flag ${spec.cliFlag} requires string[]`, verb);
    return strict ? item : item.trim();
  });
}

function validateList(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined, strict: boolean): readonly string[] {
  const items = listItems(spec, raw, verb, strict);
  if (items.length === 0 || items.some((item) => item.length === 0))
    throw contractError(`flag ${spec.cliFlag} requires a non-empty comma-separated list without empty items`, verb);
  if (new Set(items).size !== items.length) throw contractError(`flag ${spec.cliFlag} has duplicate items`, verb);
  if (spec.valueRule === "fields_list") {
    for (const item of items) {
      if (!VALUE_RULES.fields_list.re.test(item))
        throw createCapcliError({
          code: "E_CONTRACT_VIOLATION",
          remedy: `invalid --fields item ${JSON.stringify(item)}; expected column names`,
          culprit: "caller",
        });
    }
  }
  return Object.freeze(items);
}

function validateString(spec: CliFlagSpec, raw: JcsValue, verb: CapcliVerb | undefined): string {
  if (typeof raw !== "string") throw contractError(`flag ${spec.cliFlag} requires string`, verb);
  if (raw.length === 0) throw contractError(`flag ${spec.cliFlag} requires a non-empty value`, verb);
  if (spec.enumValues !== undefined && !spec.enumValues.includes(raw))
    throw contractError(`invalid ${spec.cliFlag} value ${JSON.stringify(raw)}; valid values: ${spec.enumValues.join("|")}`, verb);
  assertValueRule(spec, raw, verb);
  if (spec.max !== undefined && raw.length > spec.max) throw contractError(`${spec.cliFlag} must be at most ${spec.max} chars`, verb);
  return raw;
}

export function validateCliFlagValueCore(
  spec: CliFlagSpec,
  raw: JcsValue,
  verb?: CapcliVerb,
  opts?: { readonly strict?: boolean | undefined },
): JcsValue {
  const strict = opts?.strict === true;
  if (raw === null) throw contractError(`flag ${spec.cliFlag} must not be null; omit it instead`, verb);
  if (spec.kind === "boolean") return validateBoolean(spec, raw, verb, strict);
  if (spec.kind === "number") return validateNumber(spec, raw, verb, strict);
  if (spec.kind === "string_list") return validateList(spec, raw, verb, strict);
  return validateString(spec, raw, verb);
}
