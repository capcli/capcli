import { utf8Bytes } from "@capcli/protocol";

export const primaryVaultEnvKeyCore = (rel: string): string =>
  `CAPCLI_SECRET_V2_${[...utf8Bytes(rel)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()}`;
