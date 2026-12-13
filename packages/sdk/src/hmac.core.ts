import { UnimplementedError } from "@capcli/contracts";

export function sha256HexCore(_data: string): string {
  throw new UnimplementedError("hmac.sha256Hex");
}

export function hmacSha256HexCore(_key: string, _message: string): string {
  throw new UnimplementedError("hmac.hmacSha256Hex");
}

export function deriveTurnUuidCore(_permitId: string, _signalId: string, _opSeq: number): string {
  throw new UnimplementedError("hmac.deriveTurnUuid");
}
