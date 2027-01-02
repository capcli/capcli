import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DIAGNOSTIC_META, DiagCode, decodeTransportResult, encodeTransportResult, getDiagnosticExitCode } from "@capcli/protocol";

const repoRoot = join(import.meta.dir, "..", "..", "..");

function readTree(dir: string): string {
  let out = "";
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out += readTree(full);
    else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".json"))) out += readFileSync(full, "utf8");
  }
  return out;
}

describe("dedup-3 law proofs owned by cli/integration", () => {
  test("E_SCOPE_DENIED exits 1; OCC/CAS conflicts exit 4", () => {
    expect(getDiagnosticExitCode(DiagCode.E_SCOPE_DENIED)).toBe(1);
    expect(DIAGNOSTIC_META[DiagCode.E_SCOPE_DENIED].exit_code).toBe(1);
    expect(getDiagnosticExitCode(DiagCode.E_STALE_FENCE)).toBe(4);
    expect(getDiagnosticExitCode(DiagCode.E_CAS_DRIFT)).toBe(4);
    expect(getDiagnosticExitCode(DiagCode.E_HIDDEN_TARGET)).toBe(4);
    expect(getDiagnosticExitCode(DiagCode.E_FIELD_MASKED)).toBe(4);
  });

  test("RpcErrorPayload round-trips with and without trace_id", () => {
    const withoutHint = { code: DiagCode.E_IO_UPSTREAM, message: "boom", retryable: true };
    const decodedWithout = decodeTransportResult(
      JSON.stringify(encodeTransportResult({ outcome: "ERROR", exit_code: 1, error: withoutHint })),
    );
    expect(decodedWithout.result.error).toEqual(withoutHint);
    const withHint = { ...withoutHint, trace_id: "trace_1" };
    const decodedWith = decodeTransportResult(JSON.stringify(encodeTransportResult({ outcome: "ERROR", exit_code: 1, error: withHint })));
    expect(decodedWith.result.error).toEqual(withHint);
  });

  test("escrow contracts.d.ts augments @capcli/sdk; zero @capcli/contracts in escrow tree", () => {
    const escrow = join(repoRoot, "examples", "escrow-system");
    const contractsDts = readFileSync(join(escrow, "contracts.d.ts"), "utf8");
    expect(contractsDts).toContain('declare module "@capcli/sdk"');
    expect(readTree(escrow)).not.toContain("@capcli/contracts");
  });

  test("zero dyffr identifiers in protocol/runtime/sdk/engine/governance src", () => {
    for (const pkg of ["protocol", "runtime", "sdk", "engine", "governance"]) {
      expect(readTree(join(repoRoot, "packages", pkg, "src"))).not.toMatch(/dyffr/i);
    }
  });
});
