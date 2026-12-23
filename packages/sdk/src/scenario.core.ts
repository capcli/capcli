import { DiagCode, type ScenarioSpec, createCapcliError } from "@capcli/protocol";
import { assertNonEmptyCore } from "./fail.core.js";
import type { ScenarioBuilder, TypedScenarioHarness } from "./resource-scenario.types.js";

const UNSAFE_SCENARIO_ID = /[/\\\0]|\.\./;

export function createScenarioBuilderCore(id: string): ScenarioBuilder {
  const safeId = assertNonEmptyCore(id, "scenario id");
  if (UNSAFE_SCENARIO_ID.test(safeId))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid scenario id ${safeId}` });
  return Object.freeze({
    scope: (scopeKey: string) => {
      const safeScope = assertNonEmptyCore(scopeKey, "scenario scopeKey");
      return Object.freeze({
        run: (fn: (t: TypedScenarioHarness) => Promise<void> | void): ScenarioSpec<TypedScenarioHarness> => {
          if (typeof fn !== "function")
            throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "scenario run must be a function" });
          return Object.freeze({ id: safeId, scopeKey: safeScope, run: fn });
        },
      });
    },
  });
}
