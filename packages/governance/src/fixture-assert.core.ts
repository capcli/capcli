import { type CellFixtureTurn, DiagCode, type Diagnostic, type Effect, type TurnOutputEnvelope, createDiagnostic } from "@capcli/protocol";

const effectTarget = (eff: Effect): string | undefined => {
  if (eff.kind === "Send") return eff.target;
  if (eff.kind === "Io") return `${eff.resource_id}.${eff.op}`;
  return eff.kind === "Cancel" ? eff.match_value : undefined;
};
export function assertFixtureExpectEffectsCore(
  cellId: string,
  fixture: CellFixtureTurn,
  output: TurnOutputEnvelope,
): readonly Diagnostic[] {
  if (fixture.expectEffects.length !== output.effects.length) {
    return [
      createDiagnostic({
        code: DiagCode.E_VERIFY_DETERMINISM,
        remedy: `fixture ${cellId}.${fixture.name} expected ${fixture.expectEffects.length} effects, got ${output.effects.length}`,
        culprit: "cell",
        measured: output.effects.length,
        ceiling: fixture.expectEffects.length,
      }),
    ];
  }
  return fixture.expectEffects.flatMap((want, i) => {
    const got = output.effects[i];
    if (got === undefined || got.kind !== want.kind) {
      return [
        createDiagnostic({
          code: DiagCode.E_VERIFY_DETERMINISM,
          remedy: `fixture ${cellId}.${fixture.name} effect[${i}] expected ${want.kind}, got ${got?.kind ?? "none"}`,
          culprit: "cell",
        }),
      ];
    }
    const tgt = effectTarget(got);
    return want.target !== undefined && tgt !== want.target
      ? [
          createDiagnostic({
            code: DiagCode.E_VERIFY_DETERMINISM,
            remedy: `fixture ${cellId}.${fixture.name} effect[${i}] expected target ${want.target}, got ${tgt ?? "none"}`,
            culprit: "cell",
          }),
        ]
      : [];
  });
}
