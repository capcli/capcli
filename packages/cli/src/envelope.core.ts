import {
  type Affordance,
  type CliEnvelope,
  type Diagnostic,
  type ExitCode,
  type JcsObject,
  type JcsValue,
  type OutputFormat,
  type RuntimeEnv,
  UnimplementedError,
} from "@capcli/protocol";
import type { DyffrOutcome } from "@dyffr/cli";
import type { CapcliVerb, VerbCommandOptions } from "./surface.types";

function buildAffordancesCore(_verb: CapcliVerb, _exitCode: ExitCode, _stateModified: boolean, _env?: RuntimeEnv): readonly Affordance[] {
  throw new UnimplementedError("envelope.buildAffordances");
}

export function buildCliEnvelopeCore(
  _exitCode: ExitCode,
  _stateModified: boolean,
  _data: JcsValue,
  _diagnostic?: Diagnostic,
  _affordances?: readonly Affordance[],
): CliEnvelope {
  throw new UnimplementedError("envelope.build");
}

export function assertEnvelopeStableCore(_envelope: CliEnvelope, _format: OutputFormat, _isCapsView?: boolean): void {
  throw new UnimplementedError("envelope.assertStable");
}

export function mapDyffrOutcomeExitCore(_outcome: DyffrOutcome): ExitCode {
  throw new UnimplementedError("envelope.mapExit");
}

export function okEnvelope(verb: CapcliVerb, stateModified: boolean, data: JcsObject, opts: VerbCommandOptions): CliEnvelope {
  return buildCliEnvelopeCore(0, stateModified, data, undefined, buildAffordancesCore(verb, 0, stateModified, opts.env));
}
