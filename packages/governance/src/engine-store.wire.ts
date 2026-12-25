import type { openEngineStore } from "@capcli/engine";

/**
 * The engine store as governance consumes it: the explicit EngineStore value
 * returned by openEngineStore ({ dbPath, caches, session, close }). Tracked
 * via ReturnType so governance follows the engine ABI without a second
 * hand-copied shape.
 */
export type GovernanceStore = ReturnType<typeof openEngineStore>;
