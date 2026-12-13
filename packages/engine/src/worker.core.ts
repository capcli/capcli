import { type JcsValue, type TurnOutputEnvelope, UnimplementedError, type UpcastOutputEnvelope } from "@capcli/contracts";

export function validateWorkerEgressCore(_bytesLength: number, _ceilingBytes: number): void {
  throw new UnimplementedError("worker.validateEgress");
}

export function decodeTurnOutputCore(_parsed: JcsValue): TurnOutputEnvelope {
  throw new UnimplementedError("worker.decodeTurnOutput");
}

export function decodeUpcastOutputCore(_parsed: JcsValue): UpcastOutputEnvelope {
  throw new UnimplementedError("worker.decodeUpcastOutput");
}
