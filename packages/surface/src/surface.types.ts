import type {
  AuthenticatedPermit,
  CapcliVerb,
  Diagnostic,
  DiagnosticCode,
  ExitCode,
  JcsObject,
  JournalOutcome,
  Principal,
  ResourceSpec,
  RuntimeEnv,
  ScaffoldTargetKind,
  SchemaNode,
  SimulateTurnResult,
  Taint,
  ViewFenceSpec,
} from "@capcli/protocol";
import type { DyffrErrorDetails, FramePayload } from "@dyffr/contracts";
import type {
  CapsResult,
  DriftEntry,
  FixtureDryRunResult,
  InspectCellResult,
  InspectCorrResult,
  InspectResourceResult,
  InspectSessionResult,
  InspectTurnResult,
  VerifyPresentation,
} from "./projection.types.js";

export type SurfacePresentation =
  | { readonly kind: "caps"; readonly value: CapsResult }
  | { readonly kind: "drift"; readonly value: readonly DriftEntry[] }
  | { readonly kind: "inspect_cell"; readonly value: InspectCellResult }
  | { readonly kind: "inspect_turn"; readonly value: InspectTurnResult }
  | { readonly kind: "inspect_session"; readonly value: InspectSessionResult }
  | { readonly kind: "inspect_corr"; readonly value: InspectCorrResult }
  | { readonly kind: "inspect_resource"; readonly value: InspectResourceResult }
  | { readonly kind: "dry_run"; readonly value: SimulateTurnResult | FixtureDryRunResult }
  | { readonly kind: "verify"; readonly value: VerifyPresentation };

export interface VerbResult {
  readonly verb: CapcliVerb;
  readonly stateModified: boolean;
  readonly data: JcsObject;
  readonly presentation?: SurfacePresentation | undefined;
  readonly entities?: readonly JcsObject[] | undefined;
  readonly syncFrame?: FramePayload | undefined;
  readonly clientFiles?: Readonly<Record<string, string>> | undefined;
  readonly failure?:
    | {
        readonly code: DiagnosticCode;
        readonly exitCode: ExitCode;
        readonly remedy: string;
        readonly nextCommand?: string | undefined;
        readonly retryable?: boolean | undefined;
      }
    | undefined;
  readonly nextCommand: string;
}

export type SurfaceTextRenderer = (result: VerbResult, isTty: boolean) => string;

export interface VerbCommandOptions {
  readonly env?: RuntimeEnv | undefined;
  readonly permit?: string | undefined;
  readonly scopeKey?: string | undefined;
  readonly intent?: string | undefined;
  readonly corrId?: string | undefined;
  readonly pick?: string | undefined;
  readonly out?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly confirm?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly noColor?: boolean | undefined;
  readonly help?: boolean | undefined;
  readonly sliceCell?: string | undefined;
  readonly seed?: boolean | undefined;
  readonly mirror?: string | undefined;
  readonly refreshSurface?: boolean | undefined;
  readonly fromCorr?: string | undefined;
  readonly toKind?: ScaffoldTargetKind | undefined;
  readonly openapi?: string | undefined;
  readonly ops?: readonly string[] | undefined;
  readonly fetchRemote?: boolean | undefined;
  readonly attention?: boolean | undefined;
  readonly caps?: boolean | undefined;
  readonly drift?: boolean | undefined;
  readonly receipt?: boolean | undefined;
  readonly watch?: boolean | undefined;
  readonly fast?: boolean | undefined;
  readonly contractsOnly?: boolean | undefined;
  readonly inferRights?: boolean | undefined;
  readonly noSurface?: boolean | undefined;
  readonly bundleOut?: string | undefined;
  readonly stageOnly?: boolean | undefined;
  readonly approveId?: string | undefined;
  readonly rejectId?: string | undefined;
  readonly expectedEpoch?: number | undefined;
  readonly dedupKey?: string | undefined;
  readonly wait?: boolean | undefined;
  readonly replayDlq?: string | undefined;
  readonly target?: string | undefined;
  readonly session?: string | undefined;
  readonly forPermit?: string | undefined;
  readonly turns?: boolean | undefined;
  readonly within?: string | undefined;
  readonly outcome?: JournalOutcome | undefined;
  readonly limit?: number | undefined;
  readonly fixture?: string | undefined;
  readonly state?: string | undefined;
  readonly principal?: Principal | undefined;
  readonly taint?: Taint | undefined;
  readonly rights?: readonly string[] | undefined;
  readonly turnBudget?: number | undefined;
  readonly webhook?: string | undefined;
  readonly note?: string | undefined;
  readonly mime?: string | undefined;
  readonly dropPoison?: boolean | undefined;
  readonly resolution?: "ok" | "fail" | undefined;
  readonly payload?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly webhookAddr?: string | undefined;
  readonly rpcAddr?: string | undefined;
  readonly mcpAddr?: string | undefined;
}

export interface ParsedCommand {
  readonly verb: CapcliVerb;
  readonly positional: readonly string[];
  readonly options: VerbCommandOptions;
}

export type LineErrorFormatter = (msg: string, code?: string, retryable?: boolean) => string;

export interface RpcGate {
  readonly tryAcquire: () => (() => void) | null;
}

export interface RpcSocketDeps {
  readonly createGate: (max: number) => RpcGate;
  readonly drainActive: (active: ReadonlySet<Promise<void>>) => Promise<void>;
}

export interface RpcServerHandle {
  readonly endpoint: string;
  readonly stop: () => Promise<void>;
}

export interface SurfaceContext {
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly storePath: string;
  readonly isTty: boolean;
  readonly endpoint?: string | undefined;
  readonly permitToken?: string | undefined;
  readonly hostUid?: number | undefined;
  readonly preAuth?: AuthenticatedPermit | undefined;
  readonly remoteMode?: boolean | undefined;
  readonly traceId?: string | undefined;
  readonly viewFence?: ViewFenceSpec | undefined;
  readonly onWatchTick?: ((result: VerbResult) => void) | undefined;
}

export type CaughtFailure =
  | { readonly kind: "capcli"; readonly diagnostic: Diagnostic; readonly exitCode: ExitCode }
  | {
      readonly kind: "dyffr";
      readonly mappedCode: DiagnosticCode | null;
      readonly code: string;
      readonly retryable: boolean;
      readonly message: string;
      readonly details: DyffrErrorDetails;
    }
  | { readonly kind: "other"; readonly message: string };

export interface DaemonTlsOptions {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string | undefined;
}

export interface RpcHttpOptions {
  readonly tls?: DaemonTlsOptions | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
}

export interface DaemonStartOptions {
  readonly env: RuntimeEnv;
  readonly workspaceDir: string;
  readonly stateDir: string;
  readonly mirrorUri?: string | undefined;
  readonly webhookAddr: string;
  readonly rpcAddr?: string | undefined;
  readonly recovery?: boolean | undefined;
  readonly tls?: DaemonTlsOptions | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
}

export interface DaemonHandle {
  readonly rpcEndpoint: string;
  readonly webhookAddr: string;
  readonly stop: () => Promise<void>;
  readonly waitUntilStopped: () => Promise<void>;
}

export type InspectProjectionDispatch =
  | { readonly kind: "result"; readonly result: VerbResult }
  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject; readonly limit?: number | undefined };

export type WebhookEntry = { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean };
export type MirrorLock = <T>(fn: () => Promise<T>) => Promise<T>;
