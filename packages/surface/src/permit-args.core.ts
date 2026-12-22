import { type PermitSubcommand, createCapcliError } from "@capcli/protocol";
import type { VerbCommandOptions } from "./surface.types.js";

const grantFlagPresent = (opts: VerbCommandOptions): boolean =>
  [opts.principal, opts.taint, opts.rights, opts.turnBudget, opts.webhook].some((value) => value !== undefined);

export function assertPermitArgShapeCore(sub: PermitSubcommand, target: string, opts: VerbCommandOptions): void {
  const required: readonly PermitSubcommand[] = ["inspect", "revoke", "secret-set", "approve"];
  if (required.includes(sub) && target.length === 0)
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `missing <arg> for permit ${sub}; usage: capcli permit ${sub} <arg>`,
      "caller",
      undefined,
      undefined,
      `capcli permit ${sub} <arg>`,
    );
  if (["list", "grant"].includes(sub) && target.length > 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected positional argument ${JSON.stringify(target)} for permit ${sub}`, "caller");
  const rules: readonly (readonly [readonly string[], boolean, string])[] = [
    [["grant"], grantFlagPresent(opts), `grant flags are invalid for permit ${sub}`],
    [["approve"], opts.note !== undefined || opts.wait === true, `--note/--wait are invalid for permit ${sub}; valid on permit approve`],
    [["grant", "revoke"], opts.dryRun === true, `--dry-run is invalid for permit ${sub}`],
    [["revoke"], opts.confirm === true, `--confirm is invalid for permit ${sub}; valid on permit revoke`],
  ];
  for (const [allowed, present, message] of rules) {
    if (present && !allowed.includes(sub)) throw createCapcliError("E_CONTRACT_VIOLATION", message, "caller");
  }
}
