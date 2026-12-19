import { createHash } from "node:crypto";

export const sha256HexAdapter = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");
