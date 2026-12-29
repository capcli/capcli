import { hexOfBytesCore, utf8Bytes } from "@capcli/protocol";

export const primaryVaultEnvKeyCore = (rel: string): string => `CAPCLI_SECRET_V2_${hexOfBytesCore(utf8Bytes(rel), true)}`;
