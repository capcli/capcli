import { DiagCode, createCapcliError } from "@capcli/protocol";

export function assertKnownSliceCore(known: ReadonlySet<string>, sliceCell: string): void {
  if (sliceCell.length === 0 || known.has(sliceCell)) return;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `unknown --slice cell ${JSON.stringify(sliceCell)}; known cells: ${[...known].sort().join(", ") || "(none)"}`,
    culprit: "caller",
  });
}
