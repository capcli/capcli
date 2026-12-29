import { isAlias, isMap, isScalar, parseDocument, stringify, visit } from "yaml";
import type { Node } from "yaml";
import { defineTextCodec, invalid } from "./codec.core.js";
import type { CodecOptions, FsCodec } from "./codec.types.js";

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
  return defineTextCodec<Doc>(options, {
    id: "yaml",
    render: (value) => stringify(value, { schema: "core", sortMapEntries: true }),
    parse: (text) => {
      const document = parseDocument(text, { schema: "core", uniqueKeys: true, strict: true });
      const problem = document.errors[0] ?? document.warnings[0];
      if (problem !== undefined) return invalid(`malformed YAML: ${problem.message.split("\n")[0] ?? problem.code}`);
      assertPlainYamlTree(document.contents);
      return documentValue(document);
    },
  });
}
