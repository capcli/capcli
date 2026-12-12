import type { JsonSchemaObject, TransportCommandSpec } from "@dyffr/contracts";

type SchemaProp = { readonly type: string; readonly description: string };
const sProp = (description: string): SchemaProp => ({ type: "string", description });
const bProp = (description: string): SchemaProp => ({ type: "boolean", description });

function cmd(
  name: string,
  kind: "query" | "mutate",
  description: string,
  props: Record<string, SchemaProp>,
  required: readonly string[],
): TransportCommandSpec {
  const withHelp = { ...props, help: bProp("show help") };
  const inputSchema: JsonSchemaObject = { type: "object", properties: withHelp, required, additionalProperties: false };
  return { name, kind, description, inputSchema, requireOpId: false, argKeys: Object.keys(withHelp) };
}

export function buildTransportCommandsCore(): readonly TransportCommandSpec[] {
  return [
    cmd("query", "query", "query a registered view", { view: sProp("view id"), params: sProp("params JSON") }, ["view"]),
    cmd("inspect", "query", "inspect a target or diagnostic view", { target: sProp("inspect target") }, ["target"]),
    cmd(
      "emit",
      "mutate",
      "emit a signal to a target",
      {
        target: sProp("signal target"),
        payload: sProp("payload JSON"),
        dedup_key: sProp("idempotency key"),
        expected_epoch: sProp("epoch guard"),
        wait: bProp("wait for settle"),
        replay_dlq: sProp("dlq signal id"),
      },
      [],
    ),
    cmd(
      "status",
      "query",
      "read principal status",
      {
        caps: bProp("capabilities"),
        attention: bProp("triage inbox"),
        drift: bProp("bundle drift"),
        receipt: bProp("last receipt"),
        watch: bProp("live refresh"),
        slice: sProp("cell slice"),
      },
      [],
    ),
    cmd(
      "verify",
      "query",
      "verify worktree bundle",
      {
        target: sProp("cell id"),
        fast: bProp("fast check"),
        contracts_only: bProp("contracts only"),
        infer_rights: bProp("infer rights"),
        no_surface: bProp("skip surface"),
        bundle_out: sProp("export dir"),
        slice: sProp("cell slice"),
      },
      [],
    ),
    cmd(
      "apply",
      "mutate",
      "apply a staged bundle",
      { target: sProp("bundle sha or dir"), approve: sProp("approval id"), reject: sProp("reject id"), stage: bProp("stage dry-run") },
      [],
    ),
    cmd(
      "permit",
      "mutate",
      "permit subcommand",
      {
        sub: sProp("subcommand"),
        arg: sProp("subcommand arg"),
        target: sProp("target"),
        principal: sProp("principal"),
        taint: sProp("taint"),
        rights: sProp("comma-separated rights"),
        webhook_resource: sProp("webhook resource"),
        note: sProp("approval note"),
      },
      ["sub"],
    ),
    cmd(
      "data",
      "mutate",
      "data subcommand",
      {
        sub: sProp("subcommand"),
        arg: sProp("subcommand arg"),
        mime: sProp("blob mime"),
        drop_poison: bProp("drop poisoned signal"),
        resolution: sProp("reconcile resolution"),
        payload_json: sProp("reconcile payload"),
      },
      ["sub"],
    ),
  ];
}
