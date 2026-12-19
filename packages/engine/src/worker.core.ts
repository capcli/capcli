import { type JcsValue, type TurnOutputEnvelope, UnimplementedError, type UpcastOutputEnvelope, createCapcliError } from "@capcli/protocol";

export function validateWorkerEgressCore(bytesLength: number, ceilingBytes: number): void {
  if (bytesLength > ceilingBytes) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `worker payload ${bytesLength} bytes exceeds ${ceilingBytes}`,
      "cell",
      bytesLength,
      ceilingBytes,
    );
  }
}

export function decodeTurnOutputCore(_parsed: JcsValue): TurnOutputEnvelope {
  throw new UnimplementedError("worker.decodeTurnOutput");
}

export function decodeUpcastOutputCore(_parsed: JcsValue): UpcastOutputEnvelope {
  throw new UnimplementedError("worker.decodeUpcastOutput");
}
