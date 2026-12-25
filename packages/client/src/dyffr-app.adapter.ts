import type { TransportApp as DyffrTransportApp } from "@dyffr/contracts";
import type { TransportApp } from "./transport.types.js";

/**
 * Sole `@dyffr/contracts` edge in the client. A dyffr transport app (the
 * surface daemon app) is adapted once into the client-canonical
 * `TransportApp`; every other client module codes against protocol types.
 * The shapes are structurally identical, so adaptation is field mapping
 * with compile-time proof on both sides — drift fails here, nowhere else.
 */
export function adaptDyffrApp(app: DyffrTransportApp): TransportApp {
  return {
    name: app.name,
    version: app.version,
    capabilities: app.capabilities,
    commands: app.commands,
    invoke: (input, onProgress) => app.invoke(input, onProgress),
  };
}
