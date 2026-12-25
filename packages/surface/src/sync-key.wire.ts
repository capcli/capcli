import { DiagCode, createCapcliError, extractErrCode } from "@capcli/protocol";
import { dirname, ensureDir, lstat, randomBytes, readTextFile, writeNewFile } from "@capcli/runtime";

function readValidatedHmacKey(hmacKeyPath: string): string {
  const st = lstat(hmacKeyPath);
  if (!st.isFile)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `hmac key must be regular file: ${hmacKeyPath}`,
      culprit: "engine",
    });
  if ((st.mode & 0o077) !== 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `hmac key permissions too open: ${hmacKeyPath}`,
      culprit: "engine",
    });
  const key = readTextFile(hmacKeyPath).trim();
  if (key.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `empty hmac key file: ${hmacKeyPath}`, culprit: "engine" });
  return key;
}

export function loadOrCreateHmacKey(hmacKeyPath: string): string {
  try {
    return readValidatedHmacKey(hmacKeyPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
  }
  ensureDir(dirname(hmacKeyPath), { mode: 0o700 });
  const generated = Array.from(randomBytes(32), (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeNewFile(hmacKeyPath, generated, { mode: 0o600 });
    return readValidatedHmacKey(hmacKeyPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "EEXIST") return readValidatedHmacKey(hmacKeyPath);
    throw err;
  }
}
