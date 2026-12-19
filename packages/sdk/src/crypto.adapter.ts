import { createHash, createHmac } from "node:crypto";

export const sha256HexAdapter = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");
export const hmacSha256HexAdapter = (key: string, message: string): string =>
  createHmac("sha256", key).update(message, "utf8").digest("hex");
