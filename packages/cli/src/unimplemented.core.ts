import { UnimplementedError } from "@capcli/protocol";

export function rejectUnimplementedCore(op: string): never {
  throw new UnimplementedError(op);
}
