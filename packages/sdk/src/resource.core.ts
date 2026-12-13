import { UnimplementedError } from "@capcli/contracts";
import type { ResourceBuilder } from "./resource-scenario.types";

export function createResourceBuilderCore(_id: string): ResourceBuilder {
  throw new UnimplementedError("resource.builder");
}
