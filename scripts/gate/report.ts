import type { GateIssue } from "./types.js";

interface Shadows {
  readonly hollowFiles: Set<string>;
  readonly clonedPairs: Set<string>;
  readonly jsonParseSites: Set<string>;
}

interface Buckets {
  dag: Set<string>;
  hollow: string[];
  dupFile: Set<string>;
  dupFn: Set<string>;
  dupDto: Map<string, Set<string>>;
  owner: Map<string, Map<string, Set<string>>>;
  sink: Map<string, Map<string, Set<string>>>;
  reqEdge: Map<string, Set<string>>;
  importOrder: Set<string>;
  mutBag: Set<string>;
  tramp: string[];
  arity: string[];
  fan: string[];
  ts: Set<string>;
  knip: Set<string>;
  other: Map<string, string[]>;
}

const HOLLOW_SUPPRESSED: ReadonlySet<string> = new Set([
  "no-trampoline",
  "no-suffix-launder",
  "no-reexport",
  "layer-barrel",
  "knip-dead-code",
  "srp-fan-out",
  "import-order",
]);

function shortPath(raw: string): string {
  return raw
    .replace(/^@capcli\//, "")
    .replace(/^packages\/([^/]+)\/src\//, "$1/")
    .replace(/^packages\/([^/]+)\/package\.json$/, "$1/package.json")
    .replace(/\.ts$/, "");
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

function addSet(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key) ?? new Set<string>();
  set.add(value);
  map.set(key, set);
}

function addNestedSet(map: Map<string, Map<string, Set<string>>>, outer: string, inner: string, value: string): void {
  const sub = map.get(outer) ?? new Map<string, Set<string>>();
  addSet(sub, inner, value);
  map.set(outer, sub);
}

function factorPaths(items: readonly string[]): string {
  const buckets = new Map<string, string[]>();
  const plain: string[] = [];
  for (const item of items) {
    const m = /^([^/]+\/)([^/:(]+)(\.(?:wire|core|adapter|types))$/.exec(item);
    if (m === null) {
      plain.push(item);
      continue;
    }
    const key = `${m[1]}\0${m[3]}`;
    const list = buckets.get(key) ?? [];
    list.push(m[2] ?? "");
    buckets.set(key, list);
  }
  const out: string[] = [...plain];
  for (const [key, names] of buckets) {
    const [prefix = "", suffix = ""] = key.split("\0");
    const sorted = [...new Set(names)].toSorted();
    out.push(sorted.length === 1 ? `${prefix}${sorted[0]}${suffix}` : `${prefix}{${sorted.join(",")}}${suffix}`);
  }
  return out.toSorted().join(" ");
}

function collectShadows(issues: readonly GateIssue[]): Shadows {
  const shadows: Shadows = { hollowFiles: new Set(), clonedPairs: new Set(), jsonParseSites: new Set() };
  for (const issue of issues) {
    if (issue.rule === "no-hollow-file") shadows.hollowFiles.add(issue.file);
    else if (issue.rule === "single-owner-sink" && issue.message.startsWith("'JSON.parse'")) {
      shadows.jsonParseSites.add(`${issue.file}:${issue.line}`);
    } else if (issue.rule === "duplicate-code" && issue.line === 1) {
      const m = /^\d+% structural clone of (\S+) \(([^:]+):1\)/.exec(issue.message);
      if (m?.[1] === m?.[2] && m?.[2] !== undefined) shadows.clonedPairs.add(pairKey(issue.file, m[2]));
    }
  }
  return shadows;
}

function isShadowed(issue: GateIssue, shadows: Shadows): boolean {
  if (HOLLOW_SUPPRESSED.has(issue.rule) && shadows.hollowFiles.has(issue.file)) return true;
  if (issue.rule === "no-any-or-unknown" && issue.message.startsWith("implicit 'any'")) {
    return shadows.jsonParseSites.has(`${issue.file}:${issue.line}`);
  }
  if (issue.rule === "knip-dead-code") {
    const knipFile = /^(?:Unused file:\s+)?(packages\/[^\s:]+)/.exec(issue.message)?.[1];
    return knipFile !== undefined && shadows.hollowFiles.has(knipFile);
  }
  if (issue.rule === "duplicate-code" && issue.line > 1) {
    const src = /\(([^:]+):\d+\)/.exec(issue.message)?.[1];
    return src !== undefined && shadows.clonedPairs.has(pairKey(issue.file, src));
  }
  return false;
}

function routeDagBoundary(issue: GateIssue, b: Buckets): boolean {
  if (issue.message.startsWith("@") && !issue.message.includes(" ")) {
    b.dag.add(`${shortPath(issue.file).split("/")[0] ?? "?"}!>${shortPath(issue.message)}`);
    return true;
  }
  const m = /^(@[^ ]+) (?:must not depend on|cannot import|cannot depend on|devDep|\(tier \d+\) cannot (?:import|depend on)) ([^ )]+)/.exec(
    issue.message,
  );
  if (m?.[1] !== undefined && m[2] !== undefined) {
    b.dag.add(`${shortPath(m[1])}!>${shortPath(m[2])}`);
    return true;
  }
  return false;
}

function shortOwners(raw: string): string {
  return raw
    .split(/\s*(?:,| or )\s*/)
    .map(shortPath)
    .join("|");
}

function routeDag(issue: GateIssue, b: Buckets): boolean {
  if (issue.rule === "dag-boundary" || issue.rule === "pkg-tier-inversion") return routeDagBoundary(issue, b);
  if (issue.rule === "no-circular-pkg-deps" || issue.rule === "no-circular-imports") {
    const target = /->\s*(\S+)/.exec(issue.message)?.[1] ?? "?";
    b.dag.add(`cycle:${shortPath(issue.file)}<->${shortPath(target)}`);
    return true;
  }
  return false;
}

function routeDup(issue: GateIssue, b: Buckets): boolean {
  if (issue.rule === "duplicate-code") {
    const m = /^(\d+)% structural clone of (\S+) \(([^:]+):(\d+)\)/.exec(issue.message);
    if (m === null) return false;
    const [, pct = "100", label = "", src = "", srcLine = "1"] = m;
    if (label === src && issue.line === 1) {
      b.dupFile.add(`${shortPath(issue.file)}==${shortPath(src)}${pct === "100" ? "" : `(${pct}%)`}`);
    } else {
      b.dupFn.add(`${shortPath(issue.file)}:${issue.line}~${shortPath(src)}:${srcLine}(${pct}%)`);
    }
    return true;
  }
  if (issue.rule === "duplicate-dto") {
    const m = /^(\S+) duplicates (\S+) \(([^:]+):\d+\)/.exec(issue.message);
    if (m === null) return false;
    const [, bName = "", , src = ""] = m;
    addSet(b.dupDto, `${shortPath(issue.file)}\0${shortPath(src)}`, bName);
    return true;
  }
  return false;
}

function routeSink(issue: GateIssue, shadows: Shadows, b: Buckets): boolean {
  const m = /^'([^']+)' restricted to (.+)$/.exec(issue.message);
  if (m === null) return false;
  const key = m[1] === "JSON.parse" && shadows.jsonParseSites.has(`${issue.file}:${issue.line}`) ? "JSON.parse+any" : (m[1] ?? "");
  addNestedSet(b.sink, shortOwners(m[2] ?? ""), shortPath(issue.file), key);
  return true;
}

function routeOwnerOrSink(issue: GateIssue, shadows: Shadows, b: Buckets): boolean {
  if (issue.rule === "wrong-owner") {
    const m = /^'([^']+)' belongs in ([^(]+)/.exec(issue.message);
    if (m === null) return false;
    addNestedSet(b.owner, shortOwners((m[2] ?? "").trim()), `${shortPath(issue.file)}:${issue.line}`, m[1] ?? "");
    return true;
  }
  if (issue.rule === "ssot-magic") {
    const m = /^(?:constant|diagnostic code) '([^']+)'/.exec(issue.message);
    if (m === null) return false;
    addNestedSet(b.owner, "protocol|contracts", `${shortPath(issue.file)}:${issue.line}`, m[1] ?? "");
    return true;
  }
  if (issue.rule === "single-owner-import" || issue.rule === "single-owner-sink") return routeSink(issue, shadows, b);
  return false;
}

function routeWire(issue: GateIssue, b: Buckets): boolean {
  if (issue.rule === "required-edge") {
    const target = /must import '([^']+)'/.exec(issue.message)?.[1];
    if (target === undefined) return false;
    addSet(b.reqEdge, shortPath(issue.file), shortPath(target));
    return true;
  }
  if (issue.rule === "import-order") {
    b.importOrder.add(`${shortPath(issue.file)}:${issue.line}`);
    return true;
  }
  if (issue.rule === "no-shared-mutable-bag") {
    const sig = /parameter bag \(([^)]+)\)/.exec(issue.message)?.[1] ?? shortPath(issue.file);
    b.mutBag.add(sig);
    return true;
  }
  return false;
}

function routeTrimOrTool(issue: GateIssue, b: Buckets): boolean {
  if (issue.rule === "no-trampoline") {
    const callee = /wrapper around '([^']+)'/.exec(issue.message)?.[1] ?? "?";
    b.tramp.push(`${shortPath(issue.file)}:${issue.line}(${callee})`);
  } else if (issue.rule === "max-params") {
    const count = /has (\d+) params/.exec(issue.message)?.[1] ?? "?";
    b.arity.push(`${shortPath(issue.file)}:${issue.line}(${count})`);
  } else if (issue.rule === "srp-fan-out") {
    const count = /imports (\d+) local/.exec(issue.message)?.[1] ?? "?";
    b.fan.push(`${shortPath(issue.file)}(${count})`);
  } else if (issue.rule.startsWith("ts-")) {
    const brief = issue.message.replace(/\s+/g, " ").slice(0, 80);
    b.ts.add(`${issue.rule}:${shortPath(issue.file)}:${issue.line}(${brief})`);
  } else if (issue.rule === "knip-dead-code") {
    b.knip.add(
      issue.message
        .replace(/^Unused file:\s+/, "file:")
        .replace(/packages\/([^/]+)\/src\//g, "$1/")
        .replace(/\.ts\b/g, ""),
    );
  } else return false;
  return true;
}

function emptyBuckets(): Buckets {
  return {
    dag: new Set(),
    hollow: [],
    dupFile: new Set(),
    dupFn: new Set(),
    dupDto: new Map(),
    owner: new Map(),
    sink: new Map(),
    reqEdge: new Map(),
    importOrder: new Set(),
    mutBag: new Set(),
    tramp: [],
    arity: [],
    fan: [],
    ts: new Set(),
    knip: new Set(),
    other: new Map(),
  };
}

function routeIssue(issue: GateIssue, shadows: Shadows, b: Buckets): void {
  if (issue.rule === "no-hollow-file") {
    const ratio = /^(\d+\/\d+)/.exec(issue.message)?.[1] ?? "";
    b.hollow.push(ratio === "" ? shortPath(issue.file) : `${shortPath(issue.file)}(${ratio})`);
    return;
  }
  if (routeDag(issue, b) || routeDup(issue, b) || routeOwnerOrSink(issue, shadows, b) || routeWire(issue, b) || routeTrimOrTool(issue, b))
    return;
  const list = b.other.get(issue.rule) ?? [];
  list.push(`${shortPath(issue.file)}:${issue.line}(${issue.message})`);
  b.other.set(issue.rule, list);
}

function populateBuckets(issues: readonly GateIssue[], shadows: Shadows): Buckets {
  const b = emptyBuckets();
  for (const issue of issues) {
    if (!isShadowed(issue, shadows)) routeIssue(issue, shadows, b);
  }
  return b;
}

function renderTargetMap(map: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>): string[] {
  const out: string[] = [];
  for (const [owner, files] of [...map.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    const parts = [...files.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([file, syms]) => `${file}(${[...syms].toSorted().join(",")})`);
    out.push(`  ->${owner}: ${parts.join(" ")}`);
  }
  return out;
}

function countUnits(b: Buckets): number {
  let n = b.dag.size + b.hollow.length + b.dupFile.size + b.dupFn.size + b.dupDto.size + b.reqEdge.size;
  n += b.importOrder.size + b.mutBag.size + b.tramp.length + b.arity.length + b.fan.length + b.ts.size + b.knip.size;
  for (const m of b.owner.values()) n += m.size;
  for (const m of b.sink.values()) n += m.size;
  for (const l of b.other.values()) n += l.length;
  return n;
}

function pushSection(lines: string[], header: string, body: readonly string[]): void {
  if (body.length === 0) return;
  lines.push(header);
  for (const row of body) lines.push(row);
}

function renderDupRows(b: Buckets): string[] {
  const rows: string[] = [];
  if (b.dupFile.size > 0) rows.push(`  file: ${[...b.dupFile].toSorted().join(" ")}`);
  if (b.dupFn.size > 0) rows.push(`  fn: ${[...b.dupFn].toSorted().join(" ")}`);
  for (const [pair, names] of [...b.dupDto.entries()].toSorted(([a], [b2]) => a.localeCompare(b2))) {
    const [lhs = "", rhs = ""] = pair.split("\0");
    rows.push(`  dto: ${lhs}:{${[...names].toSorted().join(",")}}==${rhs}`);
  }
  return rows;
}

function renderWireRows(b: Buckets): string[] {
  const rows: string[] = [];
  for (const [from, targets] of [...b.reqEdge.entries()].toSorted(([a], [b2]) => a.localeCompare(b2))) {
    rows.push(`  +> ${from}:${factorPaths([...targets])}`);
  }
  if (b.importOrder.size > 0) rows.push(`  import-order: ${[...b.importOrder].toSorted().join(" ")}`);
  if (b.mutBag.size > 0) rows.push(`  mut-bag: ${[...b.mutBag].toSorted().join(" ")}`);
  return rows;
}

function renderTrimRows(b: Buckets): string[] {
  const rows: string[] = [];
  if (b.tramp.length > 0) rows.push(`  tramp: ${b.tramp.toSorted().join(" ")}`);
  if (b.arity.length > 0) rows.push(`  arity: ${b.arity.toSorted().join(" ")}`);
  if (b.fan.length > 0) rows.push(`  fan>10: ${b.fan.toSorted().join(" ")}`);
  return rows;
}

function renderCheckRows(b: Buckets): string[] {
  const rows: string[] = [];
  if (b.ts.size > 0) rows.push(`  ts: ${[...b.ts].toSorted().join(" ")}`);
  if (b.knip.size > 0) rows.push(`  knip: ${[...b.knip].toSorted().join(" ")}`);
  return rows;
}

export function formatBulkReport(issues: readonly GateIssue[]): string {
  const b = populateBuckets(issues, collectShadows(issues));
  const lines: string[] = [`FAIL ${issues.length}->${countUnits(b)}u [src=packages/*/src ext=.ts !>=ban +>=req ==merge ->owner]`];
  pushSection(lines, "1.DAG:", b.dag.size > 0 ? [`  ${[...b.dag].toSorted().join(" ")}`] : []);
  pushSection(lines, "2.DEL hollow:", b.hollow.length > 0 ? [`  ${factorPaths(b.hollow)}`] : []);
  pushSection(lines, "3.MERGE dup:", renderDupRows(b));
  pushSection(lines, "4.MOVE owner:", renderTargetMap(b.owner));
  pushSection(lines, "5.SINK use-owner:", renderTargetMap(b.sink));
  pushSection(lines, "6.WIRE:", renderWireRows(b));
  pushSection(lines, "7.TRIM:", renderTrimRows(b));
  pushSection(lines, "8.TS/KNIP:", renderCheckRows(b));
  const otherRows = [...b.other.entries()]
    .toSorted(([a], [b2]) => a.localeCompare(b2))
    .map(([rule, list]) => `  [${rule}] ${list.join(" ")}`);
  pushSection(lines, "9.OTHER:", otherRows);
  return lines.join("\n");
}
