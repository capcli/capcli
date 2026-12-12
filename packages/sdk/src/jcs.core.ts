import { type JcsValue, UnimplementedError } from "@capcli/protocol";

export function canonicalizeJcsCore(_value: JcsValue): string {
  throw new UnimplementedError("jcs.canonicalize");
}

export function parseJcsCore(_raw: string): JcsValue {
  throw new UnimplementedError("jcs.parse");
}

export function assertStrictJcsCore(_value: unknown): JcsValue {
  throw new UnimplementedError("jcs.assertStrict");
}

export function canonicalizeEnvelopeCore(value: object): string {
  return canonicalizeJcsCore(assertStrictJcsCore(value));
}
