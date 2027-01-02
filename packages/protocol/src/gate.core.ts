import { AWAITING_APPROVAL_STATUS } from "./constants.core.js";
import type { CellMessageManifest, TransitionPair } from "./engine.types.js";
import { hasOwn } from "./record.core.js";

export type CellRight = `emit:${string}` | `io:${string}` | `view:${string}`;

export type RequireRight = CellRight | `approve:${string}`;

export type IpcRight = "view:journal" | `view:${string}.${string}` | `outbox:claim:${string}`;

const CELL_RIGHT_RE: RegExp = /^(emit|io|view):[A-Za-z0-9_*-]+(\.[A-Za-z0-9_*-]+)*$/;
const REQUIRE_RIGHT_RE: RegExp = /^(approve|emit|io|view):[A-Za-z0-9_-]+(\.[A-Za-z0-9_*-]+)*$/;
const GRANT_RIGHT_RE: RegExp =
  /^(verify|apply|blob:put|(emit|io):[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*|\.\*)?|(emit|io|view|approve):\*|view:([a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?|resource:[a-z][a-z0-9_]*)|outbox:claim:[a-z][a-z0-9_]*|approve:[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*)$/;
const KERNEL_RIGHT_RE: RegExp = /^view:[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/;
const OUTBOX_CLAIM_RIGHT_RE: RegExp = /^outbox:claim:[a-z][a-z0-9_-]*$/;
const NAMESPACE_WILDCARD_RE: RegExp = /__\*($|\.)/;
const GRANT_NAMESPACE_WILDCARD_RE: RegExp = /^(emit|view|io|approve):([a-z][a-z0-9_]*)__(\*.*|\*\..*)$/;

export const isCellRightCore = (right: string): right is CellRight => CELL_RIGHT_RE.test(right);

export const isRequireRightCore = (right: string): right is RequireRight => REQUIRE_RIGHT_RE.test(right);

export const isGrantRightCore = (right: string): boolean => GRANT_RIGHT_RE.test(right);

export const isKernelRightCore = (right: string): right is IpcRight =>
  right === "view:journal" || KERNEL_RIGHT_RE.test(right) || OUTBOX_CLAIM_RIGHT_RE.test(right);

export const hasNamespaceWildcardCore = (right: string): boolean => NAMESPACE_WILDCARD_RE.test(right);

export const grantNamespaceWildcardModuleCore = (right: string): string | undefined => GRANT_NAMESPACE_WILDCARD_RE.exec(right)?.[2];

export const matchPermitRightCore = (grantedRights: readonly string[], requiredRight: string): boolean =>
  grantedRights.some(
    (granted) =>
      granted === "*" ||
      granted === requiredRight ||
      ((granted.endsWith(".*") || granted.endsWith(":*")) && requiredRight.startsWith(granted.slice(0, -1))),
  );

export function rankApprovalGateMessage(name: string, spec: CellMessageManifest, transitions: readonly TransitionPair[]): number {
  const hasGateId = spec.schema.kind === "object" && hasOwn(spec.schema.properties, "gate_id");
  const fromGate = transitions.some(([from]) => from === AWAITING_APPROVAL_STATUS);
  if (name === "approve") return 4;
  if (hasGateId && fromGate) return 3;
  if (hasGateId) return 2;
  if (fromGate) return 1;
  return spec.require_right?.startsWith("approve:") ? 0 : -1;
}
