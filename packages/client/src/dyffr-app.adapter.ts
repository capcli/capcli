import type { TransportApp as DyffrTransportApp } from "@dyffr/contracts";
import type { TransportApp } from "./transport.types.js";

export function adaptDyffrApp(app: DyffrTransportApp): TransportApp {
  return {
    name: app.name,
    version: app.version,
    capabilities: app.capabilities,
    commands: app.commands,
    invoke: (input, onProgress) => app.invoke(input, onProgress),
  };
}
