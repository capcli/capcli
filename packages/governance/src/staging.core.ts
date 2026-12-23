import { assertEntityId } from "@capcli/protocol";

export function countCodeLoc(text: string): number {
  let inBlock = false;
  return text.split("\n").filter((line) => {
    const t = line.trim();
    if (inBlock) {
      if (t.includes("*/")) inBlock = false;
      return false;
    }
    if (t.length === 0 || t.startsWith("//")) return false;
    if (t.startsWith("/*")) {
      if (!t.includes("*/")) inBlock = true;
      return false;
    }
    return true;
  }).length;
}

export const parseCellPath = (rel: string): { readonly cellId: string; readonly isEntry: boolean } => {
  const sub = rel.slice(6);
  const slash = sub.indexOf("/");
  if (slash === -1) return { cellId: assertEntityId(sub.slice(0, -3), "cell id"), isEntry: true };
  const cellId = assertEntityId(sub.slice(0, slash), "cell id");
  return { cellId, isEntry: sub.slice(slash + 1) === "index.ts" };
};
