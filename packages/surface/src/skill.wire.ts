import { type RegistryJson, SKILL_MD_FILE } from "@capcli/protocol";
import { readOptionalTextFile, writeTextFile } from "@capcli/runtime";

export const SKILL_MD_CARD = `# capcli — SKILL.md (auto-generated; do not edit)

## Laws
- Never touch \`.capcli/\` or SQLite directly; read via \`query\`/\`inspect\`, write via \`emit\`.
- Cells are pure sync state machines \`(state, msg, views) -> effects[]\`; runtime owns IO, secrets, retries, leases.
- \`Permit\` bounds \`scope_key\`, \`rights\`, \`taint\`, and \`turn_budget\`. Webhook/external input is \`untrusted\`.
- Default servers and polyglot \`ViewServer\` peers share one capability IPC; \`ExternalViews\` are read-only overlays (never \`prefetch[]\`).

## Turn 1
\`capcli status --caps\` -> \`capcli inspect <cell|resource:id|view:id>\` -> \`capcli help <verb>\`

## Loop
1. Read: \`capcli query <view|provider.view> '<json>' --fields <cols> --budget 60\`
2. Poll: \`capcli query <view> '<json>' --since <tok> --fields <cols> --budget 60\`
3. Check: \`capcli emit <target> '<json>' --dry-run\`
4. Write: \`capcli emit <target> '<json>' --dedup-key <k> --if-state <tok> --intent "<why>" --wait\` (blobs: \`@blob:./path\`)

## Wire Legend
\`@Scope/View:CAS~ViewSig\` header | \`=:<CAS>\` unchanged | \`+\` add \`~\` diff \`-\` del | \`!big\` truncated | \`> next:\` hint | \`! err=\` fault

## Exit Codes
- \`0\` OK
- \`1\` policy/contract — fix input or grant; do not blind-retry
- \`4\` conflict/fence — refetch, retry with fresh \`--if-state <tok>\`
- \`5\` engine/upstream/leak — check \`status\`, halt on \`E_SECRET_LEAK\`
- \`6\` needs input/approval/parked — stop & escalate \`op_id\`

## Hard Bans
- No retry loops on \`E_PERMISSION_DENIED\` (triggers \`E_THRASH_COOLDOWN\`).
- No re-emit on \`E_IO_AMBIGUOUS\`; run \`data reconcile-io\` first.
- No external \`topic.*\` or \`io_reply\` emits; module \`private\` targets are not external emit/query targets; no banned flags (\`--force\`).
- Never hand-edit \`SKILL.md\` or \`contracts.d.ts\`.

## Pointers
\`status --caps [--module <id>]|--drift|--attention\` | \`inspect <cell|trace|corr|session>\` | \`data repair <cell:pk|provider>\` | code authors: \`.capcli/worktree/sdk/GUIDE.md\`
`;

export function renderSkillMd(registry?: RegistryJson | null): string {
  void registry;
  return SKILL_MD_CARD;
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

const skillMdPath = (workspaceDir: string): string => `${workspaceDir}/${SKILL_MD_FILE}`;

export function readSkillMdFile(workspaceDir: string): string | undefined {
  return readOptionalTextFile(skillMdPath(workspaceDir)) ?? undefined;
}

export function syncSkillMd(workspaceDir: string, registry?: RegistryJson | null): void {
  writeTextFile(skillMdPath(workspaceDir), renderSkillMd(registry));
}
