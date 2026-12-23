import { decodeUtf8, utf8Bytes } from "@capcli/protocol";
export const legacyVaultEnvKeyCore = (rel: string): string => `CAPCLI_SECRET_${rel.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
export const primaryVaultEnvKeyCore = (rel: string): string =>
  `CAPCLI_SECRET_V2_${[...utf8Bytes(rel)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()}`;

const decodePrimaryEnvKey = (envKey: string): string | null => {
  const hex = envKey.slice("CAPCLI_SECRET_V2_".length);
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9A-F]+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.byteLength; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  try {
    return decodeUtf8(bytes);
  } catch {
    return null;
  }
};

export const assertNoLegacyVaultEnvCollisionCore = (
  rels: readonly string[],
  readEnv: (envKey: string) => string | undefined,
  listEnvKeys: (prefix: string) => readonly string[],
  collisionError: (rel: string, primaryKey: string) => Error,
): void => {
  for (const rel of rels) {
    if (readEnv(primaryVaultEnvKeyCore(rel)) !== undefined || readEnv(legacyVaultEnvKeyCore(rel)) === undefined) continue;
    const batchCollision = rels.some((other) => other !== rel && legacyVaultEnvKeyCore(other) === legacyVaultEnvKeyCore(rel));
    const envCollision = listEnvKeys("CAPCLI_SECRET_V2_").some((envKey) => {
      const other = decodePrimaryEnvKey(envKey);
      return other !== null && other !== rel && legacyVaultEnvKeyCore(other) === legacyVaultEnvKeyCore(rel);
    });
    if (batchCollision || envCollision) throw collisionError(rel, primaryVaultEnvKeyCore(rel));
  }
};
