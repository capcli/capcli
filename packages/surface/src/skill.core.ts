import { DIAGNOSTIC_META, EXIT_CODES, type RegistryJson } from "@capcli/protocol";

const EXIT_6_CODES = Object.entries(DIAGNOSTIC_META)
  .filter(([, [, exitCode]]) => exitCode === EXIT_CODES.PARKED)
  .map(([code]) => code)
  .sort()
  .join(" / ");

const WIRE_LINES: readonly string[] = [
  "# capcli SKILL.md",
  "",
  "- Invariant 1: every stdout frame is canonical @dyffr wire; follow `> next:` remedies before acting.",
  `- Invariant 2: halt cleanly on exit 6 (${EXIT_6_CODES}); never guess secrets.`,
  "",
  "## @dyffr wire legend (compact stdout)",
  "",
  "- `@<scope>/<state>:<cas>~<viewsig>`: snapshot header (scope optional; opaque @dyffr CAS + ViewSig).",
  "- `=` / `=:<cas>`: unchanged frame (no rows) since the given CAS token.",
  "- `+ <key> <field>=<v> ...`: upserted entity row.",
  "- `~ <key> <field>:<old>→<new>` / `- <key>`: field delta / deleted entity.",
  "- `> next: <cmd>` / `< <since>`: recommended next command / rewind cursor.",
  "- `... <shown>/<total> >lastKey`: pagination boundary.",
  "- `!big`: frame exceeds --budget; re-read with explicit --fields/--budget.",
  "",
  "## Flags",
  "",
  "- `--since <token>`: delta poll from token; `--if-state <token>`: OCC guard on emit (exit 4 on drift).",
  "- `--have <attest>`: boolean attestation check (false forces full snapshot).",
  "- `--repair <subtree>`: server-side subtree extraction instead of full snapshot.",
  "- `--budget <tokens>`: compact frame token ceiling; `--fields <a,b>`: projection.",
  "- `--format <compact|json|human>`: output mode (compact is headless default).",
  "- `--confirm`: required for mutating verbs in prod; `--intent <text>`: required for agent emits.",
  "- `--env <dev|prod>`: target environment; `--scope-key <scope>`: narrow read/write scope.",
  "- `--session <id>`: correlate turns; `--permit <token>`: explicit permit token.",
  "- `verify [--fast] [--contracts-only] [--no-surface]`, `apply [--stage] [--approve <id> | --reject <id>]`.",
  "- `permit grant --rights <a,b> --turn-budget <N> [--taint <clean|untrusted>]`, `permit secret-set <vault_ref> < secret_file`.",
  "",
  "## Loop",
  "",
  "1. `capcli status --caps` → 2. `capcli inspect <cell>` → 3. `capcli emit <target> [--fixture --dry-run] [--if-state <token>]` → `query <view> --since <token>`.",
  "On `! err=E_*` run `inspect <turn_id>` / follow remedy verbatim; on exit 4 re-read and retry with fresh --if-state.",
];

function registryTableLines(registry: RegistryJson | null): readonly string[] {
  if (registry === null) return [];
  const cellLines = Object.entries(registry.cells).map(([id, c]) => {
    const handles = Object.keys(c.messages).join("/");
    return `- cell ${id} v${c.schema_ver}: ${handles}${c.retired ? " (retired)" : ""}`;
  });
  const resourceLines = Object.entries(registry.resources).map(([id, r]) => `- resource ${id}: ${Object.keys(r.operations).join("/")} ops`);
  if (cellLines.length === 0 && resourceLines.length === 0) return [];
  return ["", "## Live registry", "", ...cellLines, ...resourceLines];
}

export function renderSkillMdCore(registry?: RegistryJson | null): string {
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
