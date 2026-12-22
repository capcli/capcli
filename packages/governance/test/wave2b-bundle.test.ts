import { describe, expect, test } from "bun:test";
import { normalizeArchiveEntriesCore } from "@capcli/protocol";
import { isRuntimeArchiveEntry, runtimeArchiveEntries } from "../src/bundle-seed.core.js";

const entry = (path: string, text: string) => ({ path, bytes: new TextEncoder().encode(text) });

describe("bundle identity instance independence", () => {
  test("instance config entries are not runtime archive entries", () => {
    expect(isRuntimeArchiveEntry(".capcli-root")).toBe(false);
    expect(isRuntimeArchiveEntry("instance.json")).toBe(false);
    expect(isRuntimeArchiveEntry("cells/order/src/index.ts")).toBe(true);
    expect(isRuntimeArchiveEntry("scenarios/e2e.ts")).toBe(false);
  });
  test("runtime entries identical across instance_id change", () => {
    const base = [entry("cells/order/src/index.ts", "export default 1"), entry("system.manifest", "{}")];
    const a = runtimeArchiveEntries({ entries: [...base, entry(".capcli-root", '{"instance_id":"a"}')] });
    const b = runtimeArchiveEntries({
      entries: [...base, entry(".capcli-root", '{"instance_id":"b"}'), entry("instance.json", '{"env":"prod"}')],
    });
    expect(a.map((e) => e.path)).toEqual(b.map((e) => e.path));
    expect(a.map((e) => new TextDecoder().decode(e.bytes))).toEqual(b.map((e) => new TextDecoder().decode(e.bytes)));
  });
  test("normalized archive drops root instance config", () => {
    const archive = normalizeArchiveEntriesCore([
      entry(".capcli-root", '{"instance_id":"a"}'),
      entry("instance.json", "{}"),
      entry("cells/order/src/index.ts", "export default 1"),
    ]);
    expect(archive.entries.map((e) => e.path)).toEqual(["cells/order/src/index.ts"]);
  });
});
