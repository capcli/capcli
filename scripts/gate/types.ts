import type ts from "typescript";

export interface GateIssue {
  file: string;
  line: number;
  col: number;
  rule: string;
  message: string;
}

export interface PackageContext {
  key: string;
  dirPrefix: string;
  root: string;
  isPure: boolean;
}

export const PURE_PACKAGE_DIRS: ReadonlySet<string> = new Set(["protocol", "contracts", "sdk"]);
export const ZERO_EXT_DEP_PKGS: ReadonlySet<string> = new Set(["@capcli/protocol", "@capcli/contracts", "@capcli/sdk", "@capcli/runtime"]);

export const CODE_EXTS: ReadonlySet<string> = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export const TRANSPORT_CONSOLE_ALLOW: ReadonlySet<string> = new Set([
  "packages/cli/src/stdio.adapter.ts",
  "packages/cli/src/bin-io.adapter.ts",
  "packages/client/src/stdio.adapter.ts",
  "packages/client/src/bin-io.adapter.ts",
  "packages/sdk/src/stdio.adapter.ts",
  "packages/dyffr-cli/src/cli.adapter.ts",
]);

export const FORBIDDEN_PURE_GLOBALS: ReadonlySet<string> = new Set([
  "Bun",
  "Buffer",
  "Date",
  "Function",
  "WebSocket",
  "XMLHttpRequest",
  "clearImmediate",
  "clearInterval",
  "clearTimeout",
  "console",
  "crypto",
  "eval",
  "fetch",
  "globalThis",
  "performance",
  "process",
  "require",
  "setImmediate",
  "setInterval",
  "setTimeout",
]);

export const FORBIDDEN_NODE_BARE: ReadonlySet<string> = new Set([
  "buffer",
  "child_process",
  "crypto",
  "dgram",
  "events",
  "fs",
  "fs/promises",
  "http",
  "https",
  "net",
  "os",
  "path",
  "stream",
  "timers",
  "timers/promises",
  "url",
  "util",
  "worker_threads",
]);

export const NATIVE_REPLACED_NODE_IMPORTS: ReadonlySet<string> = new Set([
  "buffer",
  "child_process",
  "crypto",
  "http",
  "https",
  "node:buffer",
  "node:child_process",
  "node:crypto",
  "node:http",
  "node:https",
]);

export const BANNED_NPM_DEPS: ReadonlySet<string> = new Set([
  "@aws-sdk/client-s3",
  "axios",
  "better-sqlite3",
  "chalk",
  "chokidar",
  "commander",
  "date-fns",
  "dayjs",
  "dotenv",
  "express",
  "fast-glob",
  "fastify",
  "fs-extra",
  "glob",
  "got",
  "hono",
  "ioredis",
  "kleur",
  "koa",
  "lodash",
  "lodash-es",
  "minimist",
  "mkdirp",
  "moment",
  "nanoid",
  "node-fetch",
  "ora",
  "redis",
  "rimraf",
  "sqlite3",
  "underscore",
  "undici",
  "uuid",
  "ws",
  "yargs",
]);

export const MUTATING_METHODS: ReadonlySet<string> = new Set([
  "add",
  "clear",
  "copyWithin",
  "delete",
  "fill",
  "pop",
  "push",
  "reverse",
  "set",
  "shift",
  "sort",
  "splice",
  "unshift",
]);

export const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
export const WEAK_MATCHERS: ReadonlySet<string> = new Set(["toBeDefined", "toBeTruthy", "toBeFalsy", "toBeTypeOf"]);
export const MOCK_TEST_IMPORTS: ReadonlySet<string> = new Set(["mock", "spyOn"]);
export const SKIP_TEST_PROPS: ReadonlySet<string> = new Set(["skip", "todo", "only"]);

export const PACKAGE_TIER_RANK: Readonly<Record<string, number>> = {
  "@capcli/protocol": 0,
  "@capcli/contracts": 0,
  "@capcli/sdk": 1,
  "@capcli/runtime": 1,
  "@capcli/engine": 2,
  "@capcli/governance": 3,
  "@capcli/client": 3,
  "@capcli/surface": 4,
  "@capcli/cli": 5,
  "@capcli/dyffr-cli": 5,
};

export const ALLOWED_WORKSPACE_DEPS: Record<string, readonly string[]> = {
  "@capcli/protocol": [],
  "@capcli/contracts": [],
  "@capcli/sdk": ["@capcli/protocol", "@capcli/contracts"],
  "@capcli/runtime": ["@capcli/protocol", "@capcli/contracts"],
  "@capcli/client": ["@capcli/protocol", "@capcli/contracts", "@capcli/runtime", "@dyffr/contracts"],
  "@capcli/engine": ["@capcli/protocol", "@capcli/contracts", "@capcli/sdk", "@capcli/runtime"],
  "@capcli/governance": ["@capcli/protocol", "@capcli/contracts", "@capcli/sdk", "@capcli/runtime", "@capcli/engine"],
  "@capcli/surface": [
    "@capcli/client",
    "@capcli/protocol",
    "@capcli/contracts",
    "@capcli/sdk",
    "@capcli/runtime",
    "@capcli/engine",
    "@capcli/governance",
    "@dyffr/contracts",
    "@dyffr/codec",
    "@dyffr/viewsig",
    "@dyffr/merkle",
  ],
  "@capcli/cli": [
    "@capcli/client",
    "@capcli/protocol",
    "@capcli/contracts",
    "@capcli/sdk",
    "@capcli/runtime",
    "@capcli/engine",
    "@capcli/governance",
    "@capcli/surface",
    "@dyffr/contracts",
    "@dyffr/cli",
    "@dyffr/mcp",
  ],
  "@capcli/dyffr-cli": ["@dyffr/contracts", "@dyffr/cli"],
};

export const SINGLE_OWNER_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  fs: ["packages/runtime/src/fs-safe.adapter.ts"],
  "node:fs": ["packages/runtime/src/fs-safe.adapter.ts"],
  "fs/promises": ["packages/runtime/src/fs-safe.adapter.ts"],
  "node:fs/promises": ["packages/runtime/src/fs-safe.adapter.ts"],
  crypto: ["packages/runtime/src/crypto.adapter.ts"],
  "node:crypto": ["packages/runtime/src/crypto.adapter.ts"],
  http: ["packages/runtime/src/http-server.adapter.ts", "packages/engine/src/http-egress.adapter.ts"],
  "node:http": ["packages/runtime/src/http-server.adapter.ts", "packages/engine/src/http-egress.adapter.ts"],
  https: ["packages/runtime/src/http-server.adapter.ts", "packages/engine/src/http-egress.adapter.ts"],
  "node:https": ["packages/runtime/src/http-server.adapter.ts", "packages/engine/src/http-egress.adapter.ts"],
  tls: ["packages/runtime/src/tls.adapter.ts"],
  "node:tls": ["packages/runtime/src/tls.adapter.ts"],
  net: ["packages/runtime/src/rpc-socket.adapter.ts"],
  "node:net": ["packages/runtime/src/rpc-socket.adapter.ts"],
};

export const SINGLE_OWNER_CALLS: Readonly<Record<string, readonly string[]>> = {
  "JSON.parse": ["packages/protocol/src/decode.core.ts"],
  "new TextEncoder": ["packages/protocol/src/utf8.core.ts"],
  "new TextDecoder": ["packages/protocol/src/utf8.core.ts"],
  "Bun.serve": ["packages/runtime/src/http-server.adapter.ts"],
  "Date.now": ["packages/runtime/src/runtime.adapter.ts"],
  setTimeout: ["packages/runtime/src/runtime.adapter.ts"],
  timingSafeEqual: ["packages/runtime/src/crypto.adapter.ts"],
  randomUUID: ["packages/runtime/src/crypto.adapter.ts"],
  mkdirSync: ["packages/runtime/src/fs-safe.adapter.ts"],
  writeFileSync: ["packages/runtime/src/fs-safe.adapter.ts"],
  renameSync: ["packages/runtime/src/fs-safe.adapter.ts"],
  readdirSync: ["packages/runtime/src/fs-safe.adapter.ts"],
  rmSync: ["packages/runtime/src/fs-safe.adapter.ts"],
};

export const SINGLE_OWNER_MEMBER_READS: Readonly<Record<string, readonly string[]>> = {
  "process.argv": ["packages/cli/src/argv.core.ts"],
};

export const SINGLE_OWNER_LITERALS: Readonly<Record<string, readonly string[]>> = {
  "SKILL.md": ["packages/surface/src/skill.core.ts"],
};

const CORE_CAPCLI_KEYS: ReadonlySet<string> = new Set([
  "@capcli/protocol",
  "@capcli/contracts",
  "@capcli/sdk",
  "@capcli/runtime",
  "@capcli/engine",
  "@capcli/governance",
]);

const FORBIDDEN_CORE_DEP_RE: RegExp = /^(?:@dyffr\/|cbor|blake3)/;
const FORBIDDEN_CLI_DEP_RE: RegExp = /^@dyffr\/(?:store[^/]*|wal|gate)$/;

export function isPackageAsset(relPath: string): boolean {
  return /^packages\/[^/]+\/assets\//.test(relPath);
}

export function isForbiddenPkgDep(pkgKey: string, specifier: string): string | null {
  if (pkgKey === "@capcli/cli") return FORBIDDEN_CLI_DEP_RE.test(specifier) ? specifier : null;
  if (CORE_CAPCLI_KEYS.has(pkgKey)) return FORBIDDEN_CORE_DEP_RE.test(specifier) ? specifier : null;
  return null;
}

export function isNoIoProductTarget(pkg: PackageContext | null, relPath: string): boolean {
  return isPureCoreTarget(pkg, relPath) || (isProductSrc(relPath) && relPath.endsWith(".wire.ts"));
}

export function isPureCoreTarget(pkg: PackageContext | null, relPath: string): boolean {
  if (!isProductSrc(relPath)) return false;
  if (relPath.endsWith(".core.ts")) return true;
  if (pkg !== null && pkg.key === "@capcli/contracts") return true;
  return pkg !== null && pkg.isPure === true && !relPath.endsWith(".wire.ts") && !relPath.endsWith(".adapter.ts");
}

export function isProductSrc(relPath: string): boolean {
  const [group, , dir] = relPath.split("/");
  return !isTestPath(relPath) && group === "packages" && dir === "src";
}

export function isTestPath(relPath: string): boolean {
  return relPath.endsWith(".test.ts") || relPath.endsWith(".spec.ts");
}

export function lineColAt(content: string, offset: number): { line: number; col: number } {
  let line = 1;
  let lastNl = -1;
  const limit = Math.min(offset, content.length);
  for (let i = 0; i < limit; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lastNl = i;
    }
  }
  return { line, col: limit - lastNl };
}

export function addNodeIssue(sf: ts.SourceFile, relPath: string, node: ts.Node, rule: string, message: string, issues: GateIssue[]): void {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  issues.push({ file: relPath, line: pos.line + 1, col: pos.character + 1, rule, message });
}
