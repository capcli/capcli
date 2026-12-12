import { type InstanceConfig, type RuntimeEnv, UnimplementedError } from "@capcli/protocol";

export function assertSafeDbPathCore(_dbPath: string): string {
  throw new UnimplementedError("store.open");
}

export function buildCoreSchemaDdlCore(): readonly string[] {
  throw new UnimplementedError("store.schemaDdl");
}

export function assertBootPragmaCore(_journalMode: string, _synchronous: number, _userVersion: number, _expectedVersion: number): void {
  throw new UnimplementedError("store.assertBootPragma");
}

export function parseRuntimeInstanceConfigCore(_instanceConfigJson: string): InstanceConfig {
  throw new UnimplementedError("store.parseInstanceConfig");
}

export function assertEnvMatchCore(_actualEnv: RuntimeEnv, _requestedEnv: RuntimeEnv): void {
  throw new UnimplementedError("store.assertEnvMatch");
}
