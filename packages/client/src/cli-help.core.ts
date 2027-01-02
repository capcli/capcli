import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  type CapcliVerb,
  type CliFlagSpec,
  DATA_SUBCOMMANDS,
  MAX_BUDGET_TOKENS,
  MAX_LIMIT_ROWS,
  MAX_TURN_BUDGET,
  PERMIT_SUBCOMMANDS,
  VIEW_SYNC_FLAGS,
  contractError,
  specAppliesToVerb,
  utf8Bytes,
} from "@capcli/protocol";

const FLAG_NOTES: Readonly<Record<string, string>> = {
  "--permit": "permit token (default: CAPCLI_PERMIT, then local root.key on a human TTY)",
  "--scope-key": "narrow scope key (default: permit scope)",
  "--intent": "audit intent, required for agent emit/apply outside dev, max 120 chars (emit/apply only)",
  "--corr": "correlation id for the emitted signal (emit only)",
  "--pick": "print only this JSON field path of the result",
  "--out": "write result JSON to this workspace-relative file; stdout prints only an out= receipt",
  "--dry-run": "preview without committing (init/emit/apply/permit/data; subcommand rules below)",
  "--confirm": "confirm a gated mutation (emit prod io probe, permit revoke, data restore/repair/reconcile-io)",
  "--env": "one of dev|sim|prod (init default dev; other verbs must match stored env)",
  "--quiet": "suppress stdout on success in every format, including json; errors still print (mcp: accepted, protocol stream unchanged)",
  "--no-color": "disable ANSI color (mcp: accepted, protocol stream unchanged)",
  "--format":
    "one of compact|json|human (default compact headless, human on a human TTY); json errors are one JSON object on stdout, stderr empty (mcp: accepted, protocol stream unchanged)",
  "--help": "show help and exit 0; must be the only action flag besides --format",
  "--state-dir": "state directory (default CAPCLI_STATE_DIR or <workspace>/.capcli)",
  "--slice": "cell id slice; must name a known cell",
  "--seed": "seed starter cell/view/scenario (init workspace mode only)",
  "--mirror": "s3://<bucket>[/<prefix>] mirror uri, or none to disable (validated before any secret check)",
  "--refresh-surface":
    "reload instance.json into pinned instance_config_json and rewrite sdk/contracts.d.ts/tsconfig/SKILL.md surface files (init only, no other mode flags)",
  "--from-corr": "scaffold from a journal correlation id (init only; combine with one --to-* kind, default fixture)",
  "--to-cell": "scaffold kind cell (init --from-corr only)",
  "--to-scenario": "scaffold kind scenario (init --from-corr only)",
  "--to-fixture": "scaffold kind fixture (init --from-corr only)",
  "--to-mock": "scaffold kind mock (init --from-corr only)",
  "--openapi": "openapi spec file in workspace, or URL with --fetch (init resource mode only)",
  "--ops": "comma-separated openapi operation ids (init resource mode only)",
  "--fetch": "fetch remote openapi spec (init resource mode only, requires --openapi)",
  "--profile": "built-in init profile: minimal|knowledge-graph|observability (init workspace mode only)",
  "--template": "local init template directory with capcli-template.json; URLs rejected (init workspace mode only)",
  "--attention": "triage inbox projection (sync flags allowed)",
  "--caps": "capabilities projection (sync flags allowed)",
  "--module": "module id; expand that module in the --caps projection (requires --caps)",
  "--drift": "bundle drift projection",
  "--receipt": "include last journal receipt",
  "--watch": "live refresh, interactive human TTY only",
  "--fast": "fast verify stages only",
  "--contracts-only": "verify contracts only",
  "--infer-rights": "infer and report required rights",
  "--no-surface": "skip SKILL.md surface conformance check",
  "--bundle-out": "export staged bundle to this directory",
  "--stage": "stage the bundle without applying (same as --dry-run)",
  "--approve": "approve pending apply id (mutually exclusive with --reject, --stage, positional)",
  "--reject": "reject pending apply id (mutually exclusive with --approve, --stage, positional)",
  "--session": "session audit label, max 64 chars (default CAPCLI_SESSION)",
  "--for": "permit id for coverage (inspect <cell> only, not with --turns)",
  "--turns": "list journal turns (inspect <cell> or <permit_id> only)",
  "--within": "journal lookback duration <N>(ms|s|m|h|d), e.g. 30m, 1h, 7d (requires --turns)",
  "--outcome":
    "filter turns by outcome: committed|denied|cell_fault|engine_fault|cancelled|cancelled_revoked|dlq|expired|ambiguous (requires --turns)",
  "--limit": `max rows, integer 1..${MAX_LIMIT_ROWS}, default 20 (requires --turns; query uses params.limit 1..${MAX_LIMIT_ROWS})`,
  "--target": "explicit emit target (alternative to positional; supplying both is an error)",
  "--expected-epoch": "cell state epoch CAS guard, integer >= 0",
  "--dedup-key": "idempotency key",
  "--wait": "wait for settle: settled exit 0; dead_lettered/rejected typed nonzero with reason; parked/timeout exit 6 E_WAIT_PARKED",
  "--replay-dlq": "dead-lettered signal id to replay (requires --dry-run or --confirm)",
  "--fixture": "cell fixture name; payload comes from the fixture (not with explicit payload)",
  "--state": "dry-run pre-state JSON or @file (requires --dry-run)",
  "--principal": "one of human|agent|service (permit grant only, default agent)",
  "--taint": "one of clean|untrusted (permit grant only, default grantor taint)",
  "--rights":
    "comma-separated rights, required for permit grant; grammar *, verify, apply, blob:put, emit:<cell>.<msg|*>, io:<resource>.<op>, view:<view>, view:resource:<id>, approve:<name>; unknown rights reject at grant (pre-apply, run capcli verify first so the staged registry seeds known rights)",
  "--turn-budget": `integer 1..${MAX_TURN_BUDGET} (permit grant only, default 100)`,
  "--webhook": "webhook resource id (permit grant only)",
  "--note": "approval note (permit approve only)",
  "--mime": "blob mime type (data blob-put only, default application/octet-stream)",
  "--drop-poison": "drop poisoned signal (data repair only)",
  "--resolution": "one of ok|fail (data reconcile-io only, default ok)",
  "--payload": "reconcile payload JSON (data reconcile-io only)",
  "--recovery": "recovery read-only mode (up only)",
  "--webhook-addr": "webhook bind host:port only, port 0..65535, 0 = ephemeral (default 127.0.0.1:8080; no scheme/path/query/fragment)",
  "--rpc-addr":
    "rpc bind host:port[/path], http://host:port[/path], unix://<socket-path>, <dir>/<name>.sock, or <drive>:\\<dir>\\<name>.sock, port 1..65535, no query/fragment/credentials (default <state>/public/capcli.sock; init also accepts https://host:port[/path] endpoint to record; ssh:// unsupported)",
  "--rpc-tls-cert": "rpc TLS certificate file or PEM (up only; requires --rpc-tls-key and --rpc-addr http(s)://host:port)",
  "--rpc-tls-key": "rpc TLS private key file or PEM (up only; requires --rpc-tls-cert)",
  "--rpc-tls-ca": "rpc TLS client CA file or PEM for mTLS (up only; requires --rpc-tls-cert/--rpc-tls-key)",
  "--rpc-allow-plaintext-nonloopback": "allow plaintext non-loopback rpc/webhook bind (up only)",
  "--mcp-addr":
    "serve MCP over streamable HTTP at host:port only, port 0..65535, 0 = ephemeral (default stdio, HTTP path /mcp; no scheme/path/query/fragment; non-loopback requires TLS via CAPCLI_MCP_TLS_CERT/CAPCLI_MCP_TLS_KEY or CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK=1, plus bearer auth)",
  "--since": "sync delta token verbatim from a prior frame",
  "--have": "sync attestation <id>:<cas>",
  "--repair": "sync repair subtree prefix token from a !big frame",
  "--fields": "comma-separated projection fields; each must be a column of the view",
  "--budget": `sync frame token budget, integer 1..${MAX_BUDGET_TOKENS}`,
  "--after": "pagination cursor: next_cursor value from a prior page",
  "--if-state": "scoped view fence token from a prior frame (emit only; drift exits 4)",
};

const value_hint = (spec: CliFlagSpec): string => {
  if (spec.value_hint !== undefined) return ` ${spec.value_hint}`;
  if (spec.kind === "boolean") return " [true|false]";
  if (spec.kind === "string_list") return " <a,b>";
  if (spec.enum_values !== undefined) return ` <${spec.enum_values.join("|")}>`;
  return " <value>";
};

const flagLine = (spec: CliFlagSpec, verb: CapcliVerb): string => {
  const rpcNote =
    spec.cli_flag === "--rpc-addr" && verb !== "init" && verb !== "up"
      ? "daemon rpc endpoint host:port[/path], http(s)://host:port[/path], unix://<socket-path>, <dir>/<name>.sock, or <drive>:\\<dir>\\<name>.sock, port 1..65535, no query/fragment/credentials; ssh:// unsupported (default CAPCLI_ENDPOINT, .capcli-root endpoint/profile, or <state>/public/capcli.sock)"
      : undefined;
  return `  ${spec.cli_flag}${value_hint(spec)}  ${rpcNote ?? FLAG_NOTES[spec.cli_flag] ?? spec.description}`;
};

function flagSections(verb: CapcliVerb): readonly string[] {
  const specs = CLI_FLAG_SPECS.filter((spec) => spec.wire_only !== true && specAppliesToVerb(spec, verb));
  const plain = specs.filter((spec) => !VIEW_SYNC_FLAGS.includes(spec.cli_flag));
  const sync = specs.filter((spec) => VIEW_SYNC_FLAGS.includes(spec.cli_flag));
  const syncConditions: Readonly<Record<string, string>> = {
    query: "Sync flags (always allowed on query):",
    status: "Sync flags (only with --caps or --attention; rejected on bare status):",
    inspect: "Sync flags (only for view-backed targets and --turns; rejected on static targets):",
  };
  const syncCondition = syncConditions[verb] ?? "";
  return [
    "Flags:",
    ...plain.map((spec) => flagLine(spec, verb)),
    ...(sync.length > 0 ? ["", syncCondition, ...sync.map((spec) => flagLine(spec, verb))] : []),
  ];
}

const POSITIONAL_HELP: Readonly<Record<CapcliVerb, readonly string[]>> = {
  init: [
    "Usage: capcli init [flags]                       initialize workspace (no positional)",
    "       capcli init scaffold [<cell|view|scenario>] [<name>]   scaffold a file (name default draft)",
    "       capcli init scaffold --from-corr <corr> [--to-cell|--to-scenario|--to-fixture|--to-mock]",
    "       capcli init resource <id> --openapi <file|url> [--ops <a,b>] [--fetch]",
    "       capcli init worktree [--slice <cell>]     sync sdk + contracts.d.ts into .capcli/worktree",
    "       capcli init --profile <name>              scaffold a built-in profile workspace",
    "       capcli init --template <dir>              scaffold from a local template directory",
    "       capcli init --refresh-surface             reload instance.json, rewrite surface files",
    "Unknown positionals are rejected. --dry-run prints the plan and writes nothing.",
  ],
  up: ["Usage: capcli up [flags]", "Starts the daemon in the foreground. No positional."],
  down: ["Usage: capcli down [flags]", "Stops the daemon. No positional."],
  mcp: [
    "Usage: capcli mcp [--mcp-addr <host:port>] [--format <compact|json|human>] [--quiet] [--no-color]",
    "Serves MCP over stdio, or streamable HTTP at /mcp with --mcp-addr (port 0 = ephemeral). No positional.",
    "--format/--quiet/--no-color are accepted on mcp and do not alter the MCP protocol stream.",
  ],
  query: [
    "Usage: capcli query <view|provider.view> [params-json]",
    "<view> is a SQL view id or <provider>.<view> external ViewServer overlay (right view:<provider>.<view>).",
    "[params-json] is a JSON object, @file, or - for stdin; unknown param keys are rejected;",
    `params.limit is an integer 1..${MAX_LIMIT_ROWS}. Reserved params cursor/cursor_priority/offset/after/scope_key/cut_key are rejected; paginate with --after.`,
  ],
  inspect: [
    "Usage: capcli inspect <target>",
    "<target> is required, exactly one: <cell>, <cell>:<key>, <turn_id>, <corr_id>, <permit_id>, session:<id>,",
    "resource:<id>, view:<id>, inbox|dlq|quarantined|ambiguous|pending_applies.",
  ],
  emit: [
    "Usage: capcli emit <target> [payload-json]",
    "<target> is <cell>.<msg>, <cell>:<key>.<msg>, or io.<resource>.<op>; or use --target, --fixture, --replay-dlq.",
    "[payload-json] is a JSON object, @file, or - for stdin (default {}). Positional target plus --target is an error.",
  ],
  status: [
    "Usage: capcli status [flags]",
    "No positional. --caps/--attention/--drift/--receipt/--watch select projections. --module <id> requires --caps.",
  ],
  verify: [
    "Usage: capcli verify [<cell>] [flags]",
    "Optional positional is a cell slice, same as --slice (supplying both with different values is an error).",
  ],
  apply: [
    "Usage: capcli apply [<bundle-sha>|<bundle-dir>] [flags]",
    "Optional positional selects the staged bundle (default latest staged). --stage/--dry-run stages only;",
    "--approve <id> / --reject <id> resolve a pending apply and take no positional.",
  ],
  permit: [
    "Usage: capcli permit <subcommand> [arg] [flags]",
    `Subcommands: ${PERMIT_SUBCOMMANDS.join(", ")} (secret set/reload also accepted as two words).`,
    "  list                  no arg",
    "  inspect <permit_id>   arg required",
    "  grant                 no arg; --rights is required, other grant flags have documented defaults; --dry-run previews",
    "  revoke <permit_id>    arg required; requires --dry-run or --confirm",
    "  secret-set <vault_ref>  arg required; secret is read from stdin, never argv",
    "  secret-reload [<name>]  optional vault name; default reloads all registry refs",
    "  approve <gate_id>     arg required; --note/--wait apply here only",
  ],
  data: [
    "Usage: capcli data <subcommand> [arg] [flags]",
    `Subcommands: ${DATA_SUBCOMMANDS.join(", ")} (blob put/get also accepted as two words).`,
    "  backup [<out-dir>]    snapshot the store (default <state>/private/snapshots); --dry-run previews",
    "  restore <snapshot-id|path>  arg required; daemon must be down; --dry-run validates only",
    "  blob-put <file>       arg required; --mime applies here only; --dry-run hashes only",
    "  blob-get <sha256>     arg required; --out <file> required unless --dry-run",
    "  repair <cell>[:<key>]|<provider>   arg required; provider rebuilds its view (quarantine.ndjson preserved); --drop-poison applies here only",
    "  reconcile-io <io_id>  arg required; unknown io id is an error; --resolution/--payload apply here only",
  ],
};

const EXIT_LINES: readonly string[] = [
  "Exit codes: 0 ok; 1 contract/usage-value/scope error; 4 conflict/fence/CAS; 5 gate/leak;",
  "6 needs-input/approval/parked-wait/missing-secret — branch on the error code field:",
  "  E_NEEDS_INPUT (missing arg/value or runtime input), E_MISSING_SECRET, E_APPROVAL_REQUIRED, E_WAIT_PARKED, E_IO_AMBIGUOUS.",
  "Bool flags: --flag, --flag=true|false, or --flag true|false. Repeated flags are rejected, including --format.",
  "Tokens after -- are positional. Unknown verbs/flags/subcommands/positionals are rejected with a did-you-mean hint when close.",
];

export interface RenderHelpOpts {
  readonly verb?: CapcliVerb | undefined;
  readonly remote?: boolean | undefined;
  readonly envLines?: readonly string[] | undefined;
}

function buildCliHelpText(verb: CapcliVerb | undefined, envLines: readonly string[]): string {
  if (verb !== undefined) {
    const spec = CLI_COMMAND_SPECS.find((cmd) => cmd.verb === verb);
    return [
      `capcli ${verb} — ${spec?.description ?? verb}`,
      "",
      ...POSITIONAL_HELP[verb],
      "",
      ...flagSections(verb),
      "",
      ...EXIT_LINES,
      "",
    ].join("\n");
  }
  const verbLines = CLI_COMMAND_SPECS.map((spec) => `  ${spec.verb.padEnd(8)} ${spec.description}`);
  return [
    "capcli — deterministic signal ledger",
    "",
    "Usage: capcli [--format <compact|json|human>] [--state-dir <path>] <verb> [args] [flags]",
    "       capcli help [<verb>] [--format <compact|json|human>]   show global or verb help",
    "       capcli <verb> --help [--format <compact|json|human>]   show verb help (only action flag besides --format)",
    "       capcli --version [--format <compact|json|human>]   print version (no verb or other flags)",
    "Only --format and --state-dir may precede the verb; every other flag follows the verb.",
    "",
    "Verbs:",
    ...verbLines,
    "",
    "Universal flags apply only where listed in verb help; --dry-run/--confirm/--intent/--corr are rejected on reads.",
    "Banned flags: --force, --override-budget, --force-prod, --verbose (E_BANNED_FLAG).",
    "",
    ...envLines,
    "",
    ...EXIT_LINES,
    "",
  ].join("\n");
}

function buildRemoteCliHelpText(verb: CapcliVerb | undefined, envLines: readonly string[]): string {
  if (verb === "init" || verb === "up") {
    const remoteVerbs = CLI_COMMAND_SPECS.filter((spec) => spec.verb !== "init" && spec.verb !== "up")
      .map((spec) => spec.verb)
      .join(", ");
    return [
      `capcli-remote ${verb} — unavailable`,
      "",
      `${verb} is a local lifecycle verb; capcli-remote cannot run it. Use the full capcli client: capcli ${verb}`,
      "",
      `Remote verbs: ${remoteVerbs}`,
      "",
    ].join("\n");
  }
  return buildCliHelpText(verb, envLines)
    .split("\n")
    .filter((line) => !/^ {2}(init|up)\s/.test(line))
    .map((line) =>
      line
        .replace(/^capcli —/, "capcli-remote —")
        .replace(/^capcli /, "capcli-remote ")
        .replace(/^Usage: capcli /, "Usage: capcli-remote ")
        .replace(/^ {7}capcli /, "       capcli-remote ")
        .replaceAll("capcli verify", "capcli-remote verify"),
    )
    .join("\n")
    .replace(
      "Universal flags apply only where listed in verb help;",
      "init and up are unavailable in capcli-remote; use the full capcli client for local lifecycle verbs.\nUniversal flags apply only where listed in verb help;",
    );
}

export function renderHelpTextCore(opts: RenderHelpOpts = {}): string {
  return opts.remote === true ? buildRemoteCliHelpText(opts.verb, opts.envLines ?? []) : buildCliHelpText(opts.verb, opts.envLines ?? []);
}

export interface HelpPage {
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number | null;
  readonly totalLines: number;
}

const helpOffsetCore = (after: string | undefined, lineCount: number): number => {
  const rawAfter = after ?? "0";
  if (!/^(0|[1-9]\d*)$/.test(rawAfter))
    throw contractError(`sync.after for help must be a line offset (0..${lineCount}); got ${JSON.stringify(rawAfter)}`);
  const offset = Number(rawAfter);
  if (!Number.isSafeInteger(offset) || offset > lineCount)
    throw contractError(`sync.after for help must be a line offset (0..${lineCount}); got ${rawAfter}`);
  return offset;
};

const helpPageLinesCore = (lines: readonly string[], offset: number, budget: number | undefined): readonly string[] => {
  if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 1 || budget > MAX_BUDGET_TOKENS))
    throw contractError(`sync.budget for help must be an integer 1..${MAX_BUDGET_TOKENS}`);
  const budgetBytes = Math.min((budget ?? MAX_BUDGET_TOKENS) * 4, MAX_BUDGET_TOKENS * 4);
  const page: string[] = [];
  let used = 0;
  for (let idx = offset; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const cost = utf8Bytes(line).byteLength + 1;
    if (page.length > 0 && used + cost > budgetBytes - 96) break;
    page.push(line);
    used += cost;
  }
  return page;
};

export function pageHelpTextCore(text: string, after: string | undefined, budget: number | undefined): HelpPage {
  const lines = text.trimEnd().split("\n");
  const offset = helpOffsetCore(after, lines.length);
  const page = helpPageLinesCore(lines, offset, budget);
  const nextOffset = offset + page.length;
  const hasMore = nextOffset < lines.length;
  const footer = hasMore
    ? `[help lines ${offset}-${nextOffset} of ${lines.length}; next page: sync.after=${nextOffset}]`
    : `[help lines ${offset}-${nextOffset} of ${lines.length}; end]`;
  return { text: `${page.join("\n")}\n${footer}`, offset, nextOffset: hasMore ? nextOffset : null, totalLines: lines.length };
}

export const helpPageJsonCore = (verb: CapcliVerb | undefined, help: string, page: HelpPage): string =>
  JSON.stringify({
    verb: verb ?? null,
    help,
    help_offset: page.offset,
    help_next_offset: page.nextOffset,
    help_total_lines: page.totalLines,
  });

export const HELP_ENV_LINES: readonly string[] = [
  "Environment:",
  "  CAPCLI_STATE_DIR  state directory (same as --state-dir; flag wins)",
  "  CAPCLI_ENDPOINT   daemon endpoint host:port[/path], http(s)://host:port[/path], unix://<socket-path>, <dir>/<name>.sock, or <drive>:\\<dir>\\<name>.sock; ssh:// unsupported",
  "  CAPCLI_PERMIT     permit token (same as --permit; flag wins)",
  "  CAPCLI_SESSION    session audit label (same as --session; flag wins)",
  "  CAPCLI_MIRROR     s3:// mirror uri (same as --mirror; flag wins)",
  "  CAPCLI_MASTER_KEY master key for sync-cache HMAC derivation; never printed",
  "  CAPCLI_RPC_CA     CA PEM file for self-signed daemon RPC TLS (client)",
  "  CAPCLI_RPC_CERT   mTLS client certificate PEM file for daemon RPC (with CAPCLI_RPC_KEY)",
  "  CAPCLI_RPC_KEY    mTLS client key PEM file for daemon RPC (with CAPCLI_RPC_CERT)",
  "  CAPCLI_MCP_TLS_CERT  MCP HTTP TLS certificate PEM file (with CAPCLI_MCP_TLS_KEY)",
  "  CAPCLI_MCP_TLS_KEY   MCP HTTP TLS key PEM file (with CAPCLI_MCP_TLS_CERT)",
  "  CAPCLI_MCP_TLS_CA    MCP HTTP mTLS client CA PEM file",
  "  CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK  1 allows plaintext non-loopback MCP HTTP bind (bearer permit still required)",
  "  CAPCLI_METRICS_TOKEN  bearer token for /metrics; does not authorize a non-loopback webhook bind",
  "  CAPCLI_VAULT_BACKEND vault backend aes256gcm|plaintext; must match instance.json vault.backend when both are set",
  "  CAPCLI_VAULT_KEY  vault key, base64-encoded 32 bytes; empty is an error, never unset",
  "  CAPCLI_VAULT_KEY_PREVIOUS previous vault key (base64-encoded 32 bytes) for rotation; secret-reload re-encrypts under CAPCLI_VAULT_KEY",
  "  Vault key file: <state>/private/keys/vault.key, base64-encoded 32 bytes (44 base64 chars, optional trailing newline), mode 0600 or stricter, owner-checked; hex and raw bytes are rejected",
  "  CAPCLI_SECRET_V2_<hex of vault path> env secret value; takes precedence over the vault file and is reported as source=env on secret-reload",
  "  CAPCLI_BUNDLE_PUBKEY pinned bundle Ed25519 public key (base64 SPKI DER or PEM); empty is an error, never unset",
  "  CAPCLI_BUNDLE_SIGNING_KEY bundle signing key path (Ed25519 PKCS8 PEM, mode 0600 or stricter); empty is an error, never unset",
  "  CAPCLI_ALLOW_UNSIGNED_BUNDLE 1 accepts unsigned bundles outside prod and re-signs on apply; refused in prod; other values are an error",
];
