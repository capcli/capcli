export const sha256HexAdapter = (data: string): string => new Bun.CryptoHasher("sha256").update(data, "utf8").digest("hex");
