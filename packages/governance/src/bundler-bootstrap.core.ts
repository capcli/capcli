export const CELL_BOOTSTRAP = `import { parseJcs, canonicalizeJcs } from "@capcli/protocol";
const request = parseJcs(await Bun.file(new URL("./descriptors.request.json", import.meta.url)).text());
const pick = (ns) => {
  if (Object.hasOwn(ns, "default")) return ns.default;
  const found = Object.values(ns).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "manifest") && Object.hasOwn(v, "handle") && Object.hasOwn(v, "fixtures"));
  if (found !== undefined) return found;
  if (Object.hasOwn(ns, "manifest") && Object.hasOwn(ns, "handle") && Object.hasOwn(ns, "fixtures"))
    return { manifest: ns.manifest, handle: ns.handle, fixtures: ns.fixtures, upcastState: ns.upcastState, upcastSignal: ns.upcastSignal };
  return undefined;
};
const pickResource = (ns) => (Object.hasOwn(ns, "default") ? ns.default : Object.values(ns).find((v) => typeof v === "object" && v !== null));
const out = { cells: [], resources: [], externalViews: [], errors: {} };
for (const p of request.cells) {
  try {
    const mod = pick(await import(p));
    out.cells.push({ manifest: mod.manifest, fixtures: mod.fixtures, file_path: p });
  } catch (e) {
    out.errors[p] = e instanceof Error ? e.message : String(e);
  }
}
for (const p of request.resources) {
  try {
    const mod = pickResource(await import(p));
    if (mod === undefined || typeof mod !== "object" || mod === null) throw new Error("invalid resource descriptor");
    out.resources.push({ spec: mod, file_path: p });
  } catch (e) {
    out.errors[p] = e instanceof Error ? e.message : String(e);
  }
}
// External view descriptors are plain data: importing the staged module
// offline is the whole load. Governance never spawns a provider binary.
for (const p of request.externalViews) {
  try {
    const mod = pickResource(await import(p));
    if (mod === undefined || typeof mod !== "object" || mod === null) throw new Error("invalid external view descriptor");
    out.externalViews.push({ spec: mod, file_path: p });
  } catch (e) {
    out.errors[p] = e instanceof Error ? e.message : String(e);
  }
}
await Bun.write(Bun.stdout, canonicalizeJcs(out));
`;

export const SCENARIO_BOOTSTRAP = `import { createScenarioHarness } from "@capcli/governance";
import { openEngineStore } from "@capcli/engine";
import { canonicalizeJcs, parseJcs } from "@capcli/protocol";
const request = parseJcs(await Bun.file(new URL("./scenarios.request.json", import.meta.url)).text());
const store = openEngineStore({ dbPath: request.snapPath, policy: { kind: "bootstrap" } });
const out = [];
for (const s of request.scenarios) {
  try {
    const mod = await import(s.file_path);
    const spec = Object.hasOwn(mod, "default")
      ? mod.default
      : Object.values(mod).find((v) => typeof v === "object" && v !== null && Object.hasOwn(v, "run") && Object.hasOwn(v, "scopeKey"));
    const harness = createScenarioHarness(store, request.bundleDir, request.artifacts, spec.scopeKey, request.startMs);
    await spec.run(harness);
    await harness.drain();
    out.push({ id: s.id, ok: true, code: "", message: "" });
  } catch (e) {
    const code = e !== null && typeof e === "object" && e.diagnostic !== undefined && typeof e.diagnostic.code === "string"
      ? e.diagnostic.code
      : "E_VERIFY_SCENARIO";
    out.push({ id: s.id, ok: false, code, message: e instanceof Error ? e.message : String(e) });
  }
}
store.close();
await Bun.write(Bun.stdout, canonicalizeJcs({ outcomes: out }));
`;
