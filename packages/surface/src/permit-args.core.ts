import { DiagCode, type PermitSubcommand, assertSubcommandFlagRulesCore, createCapcliError } from "@capcli/protocol";
import type { VerbCommandOptions } from "./surface.types.js";

const grantFlagPresent = (opts: VerbCommandOptions): boolean =>
  [opts.principal, opts.taint, opts.rights, opts.turnBudget, opts.webhook].some((value) => value !== undefined);

export function assertPermitArgShapeCore(sub: PermitSubcommand, target: string, opts: VerbCommandOptions): void {
  const required: readonly PermitSubcommand[] = ["inspect", "revoke", "secret-set", "approve"];
  if (required.includes(sub) && target.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing <arg> for permit ${sub}; usage: capcli permit ${sub} <arg>`,
      culprit: "caller",
      nextCommand: `capcli permit ${sub} <arg>`,
    });
  if (["list", "grant"].includes(sub) && target.length > 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unexpected positional argument ${JSON.stringify(target)} for permit ${sub}`,
      culprit: "caller",
    });
  const rules: readonly (readonly [readonly string[], boolean, string])[] = [
    [["grant"], grantFlagPresent(opts), `grant flags are invalid for permit ${sub}`],
    [["approve"], opts.note !== undefined || opts.wait === true, `--note/--wait are invalid for permit ${sub}; valid on permit approve`],
    [["grant", "revoke"], opts.dryRun === true, `--dry-run is invalid for permit ${sub}`],
    [["revoke"], opts.confirm === true, `--confirm is invalid for permit ${sub}; valid on permit revoke`],
  ];
  assertSubcommandFlagRulesCore(sub, rules);
}
