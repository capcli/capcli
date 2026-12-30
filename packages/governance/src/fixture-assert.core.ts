import { type CellFixtureTurn, DiagCode, type Diagnostic, type Effect, type TurnOutputEnvelope, createDiagnostic } from "@capcli/protocol";

const effectTarget = (eff: Effect): string | undefined => {
  if (eff.kind === "Send") return eff.target;
  if (eff.kind === "Io") return `${eff.resource_id}.${eff.op}`;
  return eff.kind === "Cancel" ? eff.match_value : undefined;
};

const determinismDiag = (remedy: string, measured?: number, ceiling?: number): readonly Diagnostic[] => [
  createDiagnostic({
    code: DiagCode.E_VERIFY_DETERMINISM,
    remedy,
    culprit: "cell",
    ...(measured !== undefined ? { measured } : {}),
    ...(ceiling !== undefined ? { ceiling } : {}),
  }),
];

export function assertFixtureExpectEffectsCore(
  cellId: string,
  fixture: CellFixtureTurn,
  output: TurnOutputEnvelope,
): readonly Diagnostic[] {
  if (fixture.expectEffects.length !== output.effects.length) {
    return determinismDiag(
      `fixture ${cellId}.${fixture.name} expected ${fixture.expectEffects.length} effects, got ${output.effects.length}`,
      output.effects.length,
      fixture.expectEffects.length,
    );
  }
  return fixture.expectEffects.flatMap((want, i) => {
    const got = output.effects[i];
    if (got === undefined || got.kind !== want.kind) {
      return determinismDiag(`fixture ${cellId}.${fixture.name} effect[${i}] expected ${want.kind}, got ${got?.kind ?? "none"}`);
    }
    const tgt = effectTarget(got);
    return want.target !== undefined && tgt !== want.target
      ? determinismDiag(`fixture ${cellId}.${fixture.name} effect[${i}] expected target ${want.target}, got ${tgt ?? "none"}`)
      : [];
  });
}
