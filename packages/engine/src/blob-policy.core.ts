import { DiagCode, createCapcliError } from "@capcli/protocol";

export function assertBlobUploadPolicyCore(bytesLength: number, mime: string, allowedMime: readonly string[], maxBytes: number): void {
  if (!Number.isInteger(bytesLength) || bytesLength < 0 || bytesLength > maxBytes) {
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `blob ${bytesLength} bytes exceeds ${maxBytes}`,
      culprit: "caller",
      measured: bytesLength,
      ceiling: maxBytes,
    });
  }
  const norm = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!allowedMime.some((m) => m.toLowerCase() === norm))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `disallowed blob mime ${mime}`, culprit: "caller" });
}

export function assertBlobScopeAccessCore(blobScopes: readonly string[], requestedScope: string, strictIsolation: boolean): void {
  if (!strictIsolation || requestedScope === "*") return;
  if (!blobScopes.includes(requestedScope))
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `blob denied for scope ${requestedScope}`, culprit: "caller" });
}
