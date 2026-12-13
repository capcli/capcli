import { UnimplementedError } from "@capcli/contracts";
import type { ScenarioBuilder } from "./resource-scenario.types";

export function createScenarioBuilderCore(_id: string): ScenarioBuilder {
  throw new UnimplementedError("scenario.builder");
}
