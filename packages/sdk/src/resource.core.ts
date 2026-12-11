import { UnimplementedError } from "@capcli/protocol";
import type { ResourceBuilder } from "./builder.types";

export function createResourceBuilderCore(_id: string): ResourceBuilder {
  throw new UnimplementedError("resource.builder");
}
