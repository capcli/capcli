export type ProtocolVersion = 1;

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export interface JsonSchemaObject {
  readonly type: string;
  readonly description?: string | undefined;
  readonly properties?: Readonly<Record<string, JsonSchemaObject>> | undefined;
  readonly required?: readonly string[] | undefined;
  readonly additionalProperties?: boolean | undefined;
}

export interface AxisFlags {
  readonly format?: "compact" | "json" | "human" | undefined;
  readonly repair?: string | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly budget?: number | undefined;
  readonly after?: string | undefined;
  readonly ifState?: string | undefined;
  readonly kind?: string | undefined;
  readonly token?: string | undefined;
  readonly entities?: readonly string[] | undefined;
  readonly ops?: readonly string[] | undefined;
  readonly have?: string | undefined;
  readonly viewId?: string | undefined;
  readonly since?: string | undefined;
}

export type EntityRecord = JsonObject;

export interface EntityPolicyConfig<E extends EntityRecord = EntityRecord> {
  readonly key: string;
  readonly identity: readonly string[];
  readonly volatile: readonly string[];
  readonly secret: readonly string[];
  readonly noise: readonly string[];
  readonly _record?: E;
}

export interface CompiledEntityPolicy<E extends EntityRecord = EntityRecord> {
  readonly viewId: string;
  readonly config: EntityPolicyConfig<E>;
}

export interface FieldsRegistry {
  readonly fields: readonly string[];
}

export type FrameKind = "plan" | "unchanged" | "delta" | "snapshot";

export interface FrameJsonEnvelope {
  readonly scope: string;
  readonly state: string;
  readonly cas: string;
}

export interface FramePayloadBase {
  readonly kind: FrameKind;
  readonly token: string | null;
  readonly text: string;
  readonly json: string;
}

export interface FramePayload extends FramePayloadBase {
  readonly envelope: FrameJsonEnvelope;
  readonly sliceEntities: readonly JsonObject[];
  readonly renderEntities: readonly JsonObject[];
}

export type TransportFramePayload = FramePayloadBase;

export type ViewSig = string;

export interface ParsedToken {
  readonly scope: string | null;
  readonly state: string;
  readonly cas: string;
  readonly viewSig: ViewSig | null;
  readonly viewId?: string | undefined;
}

export interface CryptoProvider {
  readonly algorithm?: "hmac-sha256" | undefined;
  readonly hmac: (value: string) => string;
}

export interface TransportSyncSection extends AxisFlags {}

export type TransportInvocationOutcome = "OK" | "CONFLICT" | "GATE_TIMEOUT" | "AMBIGUOUS_COMMIT" | "NEEDS_INPUT" | "ERROR";

export type TransportExitCode = 0 | 1 | 4 | 5 | 6;

export interface TransportInvocationInput {
  readonly command: string;
  readonly args: Readonly<Record<string, JsonValue | undefined>>;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly authHeader?: string | undefined;
  readonly traceId?: string | undefined;
  readonly sync: TransportSyncSection;
}

export interface TransportInvocationResult {
  readonly outcome: TransportInvocationOutcome;
  readonly exitCode: TransportExitCode;
  readonly error?: TransportErrorPayload | undefined;
  readonly frame?: TransportFramePayload | undefined;
  readonly renderEntities?: readonly JsonObject[] | undefined;
}

export interface TransportErrorPayload {
  readonly code: string;
  readonly retryable: boolean;
  readonly trace_id: string;
  readonly hint?: string | undefined;
}

export interface TransportCommandSpec {
  readonly name: string;
  readonly kind: "query" | "mutate";
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly requireOpId: boolean;
  readonly argKeys: readonly string[];
}

export interface TransportCapabilities {
  readonly baseline: boolean;
  readonly merkle: boolean;
  readonly wal: boolean;
  readonly gate: boolean;
}

export interface TransportApp {
  readonly name: string;
  readonly version: number;
  readonly capabilities: TransportCapabilities;
  readonly commands: readonly TransportCommandSpec[];
  readonly invoke: (input: TransportInvocationInput) => Promise<TransportInvocationResult>;
}
