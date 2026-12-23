import { hmacSha256Hex } from "@capcli/runtime";
import { synthesizePiiCore } from "./privacy-leak.core.js";

export const synthesizePii = (
  value: Parameters<typeof synthesizePiiCore>[0],
  schema: Parameters<typeof synthesizePiiCore>[1],
  seed: string,
): ReturnType<typeof synthesizePiiCore> => synthesizePiiCore(value, schema, seed, hmacSha256Hex);
