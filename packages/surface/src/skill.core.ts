import { DIAGNOSTIC_META, EXIT_CODES, type RegistryJson, objectEntries } from "@capcli/protocol";

export const SKILL_MD_FILE = "SKILL.md";

const EXIT_6_CODES = objectEntries(DIAGNOSTIC_META)
  .filter(([, [, exitCode]]) => exitCode === EXIT_CODES.PARKED)
  .map(([code]) => code)
  .sort()
  .join(" / ");

const WIRE_LINES: readonly string[] = [
  "# capcli SKILL.md",
  "",
  "- Invariant 1: stdout is canonical @dyffr wire; follow `> next:` remedies before acting.",
  `- Invariant 2: halt on exit 6 (${EXIT_6_CODES}); never guess secrets.`,
  "",
  "## @dyffr wire legend (compact stdout)",
  "- `@<scope>/<state>:<cas>~<viewsig>`: snapshot header (opaque @dyffr CAS + ViewSig).",
  "- `=` / `=:<cas>`: unchanged frame (no rows) since the given CAS token.",
  "- `+ <key> <field>=<v> ...`: upserted entity row.",
  "- `~ <key> <field>:<old>→<new>` / `- <key>`: field delta / deleted entity.",
  "- `> next: <cmd>` / `< <since>`: recommended next command / rewind cursor.",
  "- `... <shown>/<total> >lastKey`: pagination boundary.",
  "- `!big`: frame exceeds --budget; re-read with explicit --fields/--budget.",
  "",
  "## Flags",
  "- `--since <token>`: delta poll (query, status --caps/--attention, view inspect, inspect --turns only); `--if-state <token>`: OCC guard on emit (exit 4 on drift).",
  "- `--have <attest>`: attestation check; `--repair <subtree>`: server-side subtree recovery.",
  "- `--budget <1..500>`: compact frame token ceiling; `--fields <a,b>`: projection (view columns only).",
  "- `--format <compact|json|human>`: output mode (compact is headless default).",
  "- `--confirm`: required for mutating verbs in prod; `--intent <text>`: required for agent emits.",
  "- `--env <dev|sim|prod>`: target environment; `--scope-key <scope>`: narrow read/write scope.",
  "- `--session <id>`: correlate turns; `--permit <token>`: explicit permit token.",
  "- `verify [--fast] [--contracts-only] [--no-surface]`, `apply [--stage] [--approve <id> | --reject <id>]`.",
  "- `permit grant --rights <a,b>` (required; defaults principal agent, turn-budget 100), `permit secret-set <vault_ref> < secret_file`.",
  "",
  "## Loop",
  "1. `status --caps` → 2. `inspect <cell>` → 3. `emit <target> [--fixture --dry-run] [--if-state <tok>]` → `query <view> --since <tok>`.",
  "On `! err=E_*` run `inspect <turn_id>` / follow remedy; on exit 4 re-read and retry with fresh --if-state.",
];

function registryTableLines(registry: RegistryJson | null): readonly string[] {
  if (registry === null) return [];
  const cellLines = objectEntries(registry.cells).map(([id, c]) => {
    const handles = Object.keys(c.messages).join("/");
    return `- cell ${id} v${c.schema_ver}: ${handles}${c.retired ? " (retired)" : ""}`;
  });
  const resourceLines = objectEntries(registry.resources).map(([id, r]) => `- resource ${id}: ${Object.keys(r.operations).join("/")} ops`);
  if (cellLines.length === 0 && resourceLines.length === 0) return [];
  return ["", "## Live registry", "", ...cellLines, ...resourceLines];
}

export function renderSkillMd(registry?: RegistryJson | null): string {
  return `${[...WIRE_LINES, ...registryTableLines(registry ?? null)].join("\n")}\n`;
}

export function checkSkillDriftCore(actualSkillMd: string, expectedSkillMd: string): readonly string[] {
  const actual = actualSkillMd.split("\n").map((l) => l.trimEnd());
  const expected = expectedSkillMd.split("\n").map((l) => l.trimEnd());
  const drift: string[] = [];
  const shared = Math.min(actual.length, expected.length);
  if (actual.length !== expected.length) drift.push(`skill line count drift: expected ${expected.length}, found ${actual.length}`);
  for (let i = 0; i < shared; i += 1) {
    if (actual[i] !== expected[i]) drift.push(`skill line ${i + 1} drift: expected '${expected[i]}'`);
  }
  return drift;
}
