import { canonicalizeJcs, isArrayOf, parseJcs, utf8Bytes } from "@capcli/protocol";
import type { SchemaNode } from "@capcli/protocol";
import type { CodecOptions } from "./codec-json.core.js";
import { assertValidValue, checkedDoc, decodeUtf8OrInvalid, invalid, notPermitted } from "./codec.core.js";
import type { FsCodec } from "./codec.types.js";
import { deepEqualStrict } from "./conformance.core.js";

export interface JsonlDiff<Doc> {
  readonly created: readonly Doc[];
  readonly updated: readonly Doc[];
  readonly deleted: readonly string[];
}

export interface JsonlCodec<Doc = unknown> extends FsCodec<Doc> {
  decode(bytes: Uint8Array, schema: SchemaNode): readonly Doc[];
  diff(prevRows: readonly Doc[], nextRows: readonly Doc[]): JsonlDiff<Doc>;
}

export interface JsonlCodecOptions<Doc> extends CodecOptions {
  readonly diffKey?: ((row: Doc) => string) | undefined;
}

export function jsonlCodec<Doc = unknown>(options: JsonlCodecOptions<Doc> = {}): JsonlCodec<Doc> {
  const validate = options.validate;
  const strictCanonical = options.strictCanonical === true;
  const diffKey = options.diffKey;
  const codec: JsonlCodec<Doc> = {
    id: "jsonl",
    ext: "jsonl",
    mode: diffKey === undefined ? "ro" : "rw",
    encode(input: Doc | readonly Doc[], schema: SchemaNode): Uint8Array {
      if (!isArrayOf<Doc>(input)) return invalid("jsonl encode requires an array of rows");
      const lines = input.map((row) => canonicalizeJcs(assertValidValue(schema, row, validate)));
      return utf8Bytes(lines.length === 0 ? "" : `${lines.join("\n")}\n`);
    },
    decode(bytes: Uint8Array, schema: SchemaNode): readonly Doc[] {
      if (diffKey === undefined) return notPermitted("jsonl is read-only without a diffKey");
      const text = decodeUtf8OrInvalid(bytes);
      if (text === "") return [];
      const lines = text.split("\n");
      if (lines[lines.length - 1] === "") lines.pop();
      return lines.map((rawLine, index) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line === "") return invalid("empty jsonl line", { line: index + 1 });
        let parsed: unknown;
        try {
          parsed = parseJcs(line);
        } catch (error) {
          return invalid(`malformed jsonl line: ${error instanceof Error ? error.message : String(error)}`, { line: index + 1 });
        }
        if (strictCanonical && canonicalizeJcs(parsed) !== line) return invalid("jsonl line is not canonical JCS", { line: index + 1 });
        try {
          return checkedDoc<Doc>(assertValidValue(schema, parsed, validate));
        } catch (error) {
          if (error instanceof Error) return invalid(error.message, { line: index + 1 });
          throw error;
        }
      });
    },
    diff(prevRows: readonly Doc[], nextRows: readonly Doc[]): JsonlDiff<Doc> {
      if (diffKey === undefined) return notPermitted("jsonl diff requires a diffKey");
      const prevByKey = new Map<string, Doc>();
      for (const row of prevRows) {
        const key = diffKey(row);
        if (prevByKey.has(key)) return invalid(`duplicate jsonl diff key in previous rows: ${key}`);
        prevByKey.set(key, row);
      }
      const created: Doc[] = [];
      const updated: Doc[] = [];
      const nextKeys = new Set<string>();
      for (const row of nextRows) {
        const key = diffKey(row);
        if (nextKeys.has(key)) return invalid(`duplicate jsonl diff key in next rows: ${key}`);
        nextKeys.add(key);
        const prev = prevByKey.get(key);
        if (prev === undefined) created.push(row);
        else if (!deepEqualStrict(prev, row)) updated.push(row);
      }
      const deleted = [...prevByKey.keys()].filter((key) => !nextKeys.has(key));
      return { created, updated, deleted };
    },
  };
  if (diffKey !== undefined) {
    return { ...codec, diffKey };
  }
  return codec;
}
