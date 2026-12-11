import { UnimplementedError } from "@capcli/protocol";
import type { ScenarioBuilder } from "./builder.types";

export function createScenarioBuilderCore(_id: string): ScenarioBuilder {
  throw new UnimplementedError("scenario.builder");
}
