import { assertEntityId } from "@capcli/protocol";

export function countCodeLoc(text: string): number {
  return text.split("\n").reduce(
    (acc: { readonly count: number; readonly inBlock: boolean }, line) => {
      const t = line.trim();
      if (acc.inBlock) return { count: acc.count, inBlock: !t.includes("*/") };
      if (t.length === 0 || t.startsWith("//")) return acc;
      if (t.startsWith("/*")) return { count: acc.count, inBlock: !t.includes("*/") };
      return { count: acc.count + 1, inBlock: false };
    },
    { count: 0, inBlock: false },
  ).count;
}

export const parseCellPath = (rel: string): { readonly cellId: string; readonly isEntry: boolean } => {
  const sub = rel.slice(6);
  const slash = sub.indexOf("/");
  if (slash === -1) return { cellId: assertEntityId(sub.slice(0, -3), "cell id"), isEntry: true };
  const cellId = assertEntityId(sub.slice(0, slash), "cell id");
  return { cellId, isEntry: sub.slice(slash + 1) === "index.ts" };
};

/** `contracts/views/<id>.ts` stem; the spec's own provider.view is the registry key. */
export const externalViewSourceId = (rel: string): string => assertEntityId(rel.slice("contracts/views/".length, -3), "external view id");

export const isExternalViewSourcePath = (rel: string): boolean =>
  rel.startsWith("contracts/views/") && rel.endsWith(".ts") && !rel.slice("contracts/views/".length).includes("/");
