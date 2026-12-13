import type { RegistryJson } from "@capcli/contracts";

const WIRE_LINES: readonly string[] = [
  "# capcli SKILL.md",
  "",
  "- Invariant 1: every stdout frame is canonical @dyffr wire; follow `> next:` remedies before acting.",
  "- Invariant 2: halt cleanly on exit 6 (E_APPROVAL_REQUIRED / E_MISSING_SECRET / E_NEEDS_INPUT); never guess secrets.",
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
  "",
  "## Loop",
  "",
  "1. `capcli status` (check can_invoke_now) → 2. `capcli query <view> --since <token>` → 3. `capcli emit <target> <json> --if-state <token>`.",
  "On `! err=E_* remedy=...` follow the remedy verbatim; on exit 4 re-read and retry with fresh --if-state.",
];

export function renderSkillMdCore(_registry: RegistryJson | null): string {
  return `${WIRE_LINES.join("\n")}\n`;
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
