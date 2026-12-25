import type { ScenarioSpec } from "@capcli/protocol";
import { assertNonEmptyCore, fail, isUnknownFn } from "./fail.core.js";
import type { ScenarioBuilder, TypedScenarioHarness } from "./resource-scenario.types.js";

const UNSAFE_SCENARIO_ID = /[/\\\0]|\.\./;

export function scenario(id: string): ScenarioBuilder {
  const safeId = assertNonEmptyCore(id, "scenario id");
  if (UNSAFE_SCENARIO_ID.test(safeId)) return fail(`invalid scenario id ${safeId}`);
  return Object.freeze({
    scope: (scopeKey: string) => {
      const safeScope = assertNonEmptyCore(scopeKey, "scenario scopeKey");
      return Object.freeze({
        run: (fn: (t: TypedScenarioHarness) => Promise<void> | void): ScenarioSpec<TypedScenarioHarness> => {
          if (!isUnknownFn(fn)) return fail("scenario run must be a function");
          return Object.freeze({ id: safeId, scopeKey: safeScope, run: fn });
        },
      });
    },
  });
}
