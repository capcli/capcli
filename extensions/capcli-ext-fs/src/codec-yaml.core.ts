import { utf8Bytes } from "@capcli/protocol";
import type { SchemaNode } from "@capcli/protocol";
import { isAlias, isMap, isScalar, parseDocument, stringify, visit } from "yaml";
import type { Node } from "yaml";
import type { CodecOptions } from "./codec-json.core.js";
import { assertValidValue, checkedDoc, decodeUtf8OrInvalid, invalid } from "./codec.core.js";
import type { FsCodec } from "./codec.types.js";

const documentValue = (document: { toJS(): unknown }): unknown => document.toJS();

function assertNoAnchorOrTag(node: unknown): void {
  if (typeof node !== "object" || node === null) return;
  if ("anchor" in node && node.anchor !== undefined) invalid(`YAML anchor is forbidden: ${node.anchor}`);
  if ("tag" in node && node.tag !== undefined) invalid(`YAML tag is forbidden: ${node.tag}`);
}

function assertStringMapKeys(node: unknown): void {
  if (!isMap(node)) return;
  for (const pair of node.items) {
    const key = pair.key;
    if (!isScalar(key)) invalid("YAML map keys must be strings");
    if (typeof key.value !== "string") invalid("YAML map keys must be strings");
    if (key.value === "<<" && key.type === "PLAIN") invalid("YAML merge key is forbidden");
  }
}

function assertPlainYamlTree(contents: Node | null): void {
  if (contents === null) return;
  visit(contents, (_key, node) => {
    if (isAlias(node)) return invalid(`YAML alias is forbidden: ${node.source}`);
    assertNoAnchorOrTag(node);
    assertStringMapKeys(node);
    return undefined;
  });
}

export function yamlCodec<Doc = unknown>(options: CodecOptions = {}): FsCodec<Doc> {
  const validate = options.validate;
  return {
    id: "yaml",
    ext: "yaml",
    mode: "rw",
    encode(input: Doc | readonly Doc[], schema: SchemaNode): Uint8Array {
      const value = assertValidValue(schema, input, validate);
      const text = stringify(value, { schema: "core", sortMapEntries: true });
      return utf8Bytes(text.endsWith("\n") ? text : `${text}\n`);
    },
    decode(bytes: Uint8Array, schema: SchemaNode): Doc {
      const text = decodeUtf8OrInvalid(bytes);
      const document = parseDocument(text, { schema: "core", uniqueKeys: true, strict: true });
      const problem = document.errors[0] ?? document.warnings[0];
      if (problem !== undefined) return invalid(`malformed YAML: ${problem.message.split("\n")[0] ?? problem.code}`);
      assertPlainYamlTree(document.contents);
      return checkedDoc<Doc>(assertValidValue(schema, documentValue(document), validate));
    },
  };
}
