import { DiagCode, createCapcliError, decodeUtf8Lossy, extractErrCode } from "@capcli/protocol";
import {
  appendTextFile,
  currentPlatform,
  dirname,
  ensureDir,
  lstat,
  randomBytes,
  readEnvVar,
  readTextFile,
  sleepSyncMs,
  spawnSyncProcess,
  unlinkFile,
  writeNewFile,
} from "@capcli/runtime";

export interface HmacKeyAclDeps {
  readonly platform: string;
  readonly principal: string | undefined;
  readonly runIcacls: (cmd: readonly string[]) => { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
}

interface IcaclsAce {
  readonly principal: string;
  readonly rights: readonly string[];
  readonly deny: boolean;
}

const INHERITANCE_RIGHTS: readonly string[] = Object.freeze(["I", "OI", "CI", "IO", "NP"]);
const READ_RIGHTS: readonly string[] = Object.freeze(["R", "RX", "F", "M", "GR", "GA"]);

function system32Exe(name: string): string {
  const root = readEnvVar("SystemRoot") ?? readEnvVar("SYSTEMROOT") ?? "C:\\Windows";
  return `${root}\\System32\\${name}`;
}

function tokenPrincipal(): string | undefined {
  try {
    const res = spawnSyncProcess([system32Exe("whoami.exe")]);
    if (res.exitCode !== 0) return undefined;
    const name = decodeUtf8Lossy(res.stdout).trim().split(/\r?\n/)[0]?.trim();
    return name?.includes("\\") ? name : undefined;
  } catch {
    return undefined;
  }
}

function defaultDeps(): HmacKeyAclDeps {
  const platform = currentPlatform();
  return {
    platform,
    principal: platform === "win32" ? tokenPrincipal() : undefined,
    runIcacls: (cmd) => {
      const res = spawnSyncProcess([system32Exe("icacls.exe"), ...cmd.slice(1)]);
      return { exitCode: res.exitCode, stdout: decodeUtf8Lossy(res.stdout), stderr: decodeUtf8Lossy(res.stderr) };
    },
  };
}

function aclError(remedy: string): Error {
  return createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy, culprit: "engine" });
}

function requirePrincipal(hmacKeyPath: string, deps: HmacKeyAclDeps): string {
  const principal = deps.principal;
  if (principal === undefined || !/^[^:\\/()"]+\\[^:\\/()"]+$/.test(principal))
    throw aclError(
      `hmac key permissions unverifiable on win32 (token principal missing or invalid): ${hmacKeyPath}; run the daemon as a named user account`,
    );
  return principal;
}

export function parseIcaclsAces(
  hmacKeyPath: string,
  stdout: string,
): readonly { readonly principal: string; readonly rights: readonly string[]; readonly deny: boolean }[] {
  const aces: IcaclsAce[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.startsWith(hmacKeyPath) ? rawLine.slice(hmacKeyPath.length).trim() : rawLine.trim();
    const sep = line.indexOf(":(");
    if (sep <= 0) continue;
    const principal = line.slice(0, sep).trim();
    const rights = [...line.slice(sep + 1).matchAll(/\(([^)]*)\)/g)].flatMap((m) =>
      (m[1] ?? "")
        .split(",")
        .map((r) => r.trim().toUpperCase())
        .filter((r) => r.length > 0),
    );
    if (principal.length === 0 || rights.length === 0) continue;
    aces.push({ principal, rights, deny: rights.includes("DENY") });
  }
  return aces;
}

function isOwnerPrincipal(principal: string, owner: string): boolean {
  return principal.toLowerCase() === owner.toLowerCase();
}

function queryAces(hmacKeyPath: string, deps: HmacKeyAclDeps): readonly IcaclsAce[] {
  const res = deps.runIcacls(["icacls", hmacKeyPath]);
  if (res.exitCode !== 0)
    throw aclError(
      `hmac key permissions unverifiable on win32: icacls failed for ${hmacKeyPath} (exit ${res.exitCode}) ${res.stderr.trim()}; fix the key ACL or delete the key file`,
    );
  const aces = parseIcaclsAces(hmacKeyPath, res.stdout);
  if (aces.length === 0)
    throw aclError(
      `hmac key permissions unverifiable on win32: icacls reported no ACL entries for ${hmacKeyPath}; fix the key ACL or delete the key file`,
    );
  return aces;
}

function remedyCommand(hmacKeyPath: string, owner: string): string {
  return `icacls "${hmacKeyPath}" /inheritance:r /remove:d "${owner}" /grant:r "${owner}:(R,W)" and remove every other principal with icacls "${hmacKeyPath}" /remove <principal>`;
}

function ownerCanReadAces(hmacKeyPath: string, owner: string, aces: readonly IcaclsAce[]): boolean {
  let ownerCanRead = false;
  for (const ace of aces) {
    if (ace.rights.includes("IO")) continue;
    const granted = ace.rights.filter((r) => r !== "DENY" && !INHERITANCE_RIGHTS.includes(r));
    if (isOwnerPrincipal(ace.principal, owner)) {
      if (ace.deny && granted.some((r) => READ_RIGHTS.includes(r) || r === "W"))
        throw aclError(`hmac key ACL denies owner access: ${hmacKeyPath}; run: ${remedyCommand(hmacKeyPath, owner)}`);
      if (!ace.deny && granted.some((r) => READ_RIGHTS.includes(r))) ownerCanRead = true;
    } else if (!ace.deny && granted.length > 0) {
      throw aclError(
        `hmac key permissions too open: ${hmacKeyPath} grants ${ace.principal} (${granted.join(",")}); run: ${remedyCommand(hmacKeyPath, owner)}`,
      );
    }
  }
  return ownerCanRead;
}

export function assertHmacKeyPermissions(hmacKeyPath: string, mode: number, deps: HmacKeyAclDeps = defaultDeps()): void {
  if (deps.platform !== "win32") {
    if ((mode & 0o077) !== 0) throw aclError(`hmac key permissions too open: ${hmacKeyPath}; run: chmod 600 ${hmacKeyPath}`);
    return;
  }
  const owner = requirePrincipal(hmacKeyPath, deps);
  if (!ownerCanReadAces(hmacKeyPath, owner, queryAces(hmacKeyPath, deps)))
    throw aclError(`hmac key ACL grants owner no read access: ${hmacKeyPath}; run: ${remedyCommand(hmacKeyPath, owner)}`);
}

export function hardenHmacKeyAcl(hmacKeyPath: string, deps: HmacKeyAclDeps = defaultDeps()): void {
  if (deps.platform !== "win32") throw aclError(`hmac key ACL hardening is win32-only, platform is ${deps.platform}: ${hmacKeyPath}`);
  const owner = requirePrincipal(hmacKeyPath, deps);
  const grant = deps.runIcacls(["icacls", hmacKeyPath, "/inheritance:r", "/remove:d", owner, "/grant:r", `${owner}:(R,W)`]);
  if (grant.exitCode !== 0)
    throw aclError(
      `hmac key ACL hardening failed for ${hmacKeyPath} (icacls exit ${grant.exitCode}) ${grant.stderr.trim()}; refusing to store key material under an unverified ACL`,
    );
  const others = [
    ...new Set(
      queryAces(hmacKeyPath, deps)
        .map((ace) => ace.principal)
        .filter((p) => !isOwnerPrincipal(p, owner)),
    ),
  ];
  if (others.length > 0) {
    const remove = deps.runIcacls(["icacls", hmacKeyPath, ...others.flatMap((p) => ["/remove", p])]);
    if (remove.exitCode !== 0)
      throw aclError(
        `hmac key ACL hardening failed removing ${others.join(", ")} from ${hmacKeyPath} (icacls exit ${remove.exitCode}) ${remove.stderr.trim()}; refusing to store key material under an unverified ACL`,
      );
  }
  assertHmacKeyPermissions(hmacKeyPath, 0o600, deps);
}

function readValidatedHmacKey(hmacKeyPath: string, deps: HmacKeyAclDeps): string {
  const st = lstat(hmacKeyPath);
  if (!st.isFile) throw aclError(`hmac key must be regular file: ${hmacKeyPath}`);
  assertHmacKeyPermissions(hmacKeyPath, st.mode, deps);
  const key = readTextFile(hmacKeyPath).trim();
  if (key.length === 0) throw aclError(`empty hmac key file: ${hmacKeyPath}`);
  return key;
}

function isTransientKeyError(err: unknown, hmacKeyPath: string, deps: HmacKeyAclDeps): boolean {
  if (deps.platform !== "win32") return false;
  const remedy = err instanceof Error ? err.message : "";
  if (remedy.startsWith(`empty hmac key file: ${hmacKeyPath}`)) return true;
  if (!remedy.startsWith(`hmac key permissions too open: ${hmacKeyPath}`)) return false;
  try {
    return lstat(hmacKeyPath).size === 0;
  } catch {
    return false;
  }
}

function readConcurrentlyCreatedKey(hmacKeyPath: string, deps: HmacKeyAclDeps): string {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return readValidatedHmacKey(hmacKeyPath, deps);
    } catch (err) {
      if (!isTransientKeyError(err, hmacKeyPath, deps) || attempt >= 50) throw err;
      sleepSyncMs(100);
    }
  }
}

export function loadOrCreateHmacKey(hmacKeyPath: string, deps: HmacKeyAclDeps = defaultDeps()): string {
  try {
    return readConcurrentlyCreatedKey(hmacKeyPath, deps);
  } catch (err) {
    if (extractErrCode(err) !== "ENOENT") throw err;
  }
  ensureDir(dirname(hmacKeyPath), { mode: 0o700 });
  const generated = Array.from(randomBytes(32), (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    if (deps.platform === "win32") {
      writeNewFile(hmacKeyPath, "", { mode: 0o600 });
      try {
        hardenHmacKeyAcl(hmacKeyPath, deps);
        appendTextFile(hmacKeyPath, generated);
        return readValidatedHmacKey(hmacKeyPath, deps);
      } catch (err) {
        try {
          unlinkFile(hmacKeyPath);
        } catch (unlinkErr) {
          throw aclError(
            `hmac key creation failed and cleanup unlink failed for ${hmacKeyPath}: ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}; delete the key file manually`,
          );
        }
        throw err;
      }
    }
    writeNewFile(hmacKeyPath, generated, { mode: 0o600 });
    return readValidatedHmacKey(hmacKeyPath, deps);
  } catch (err) {
    if (extractErrCode(err) === "EEXIST") return readConcurrentlyCreatedKey(hmacKeyPath, deps);
    throw err;
  }
}
