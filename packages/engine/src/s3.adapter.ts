import { UnimplementedError } from "@capcli/protocol";
import type { S3GetObjectResult } from "./driver.types";

export function s3PutObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>, _body: Uint8Array): Promise<string | null> {
  throw new UnimplementedError("s3.putObject");
}

export function s3GetObjectAdapter(_url: string, _headers: Readonly<Record<string, string>>): Promise<S3GetObjectResult | null> {
  throw new UnimplementedError("s3.getObject");
}

export function s3ListKeysAdapter(_prefixUrl: string, _headers: Readonly<Record<string, string>>): Promise<readonly string[]> {
  throw new UnimplementedError("s3.listKeys");
}
