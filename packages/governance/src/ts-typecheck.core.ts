import { type Diagnostic, createDiagnostic } from "@capcli/protocol";
import ts from "typescript";

const PKG_ENTRY_MAP: Readonly<Record<string, readonly string[]>> = {
  "@capcli/sdk": [".capcli/worktree/sdk/index.d.ts", ".capcli/worktree/sdk/index.ts", "node_modules/@capcli/sdk/src/index.ts"],
  "@capcli/protocol": [
    ".capcli/worktree/protocol/index.d.ts",
    ".capcli/worktree/protocol/index.ts",
    "node_modules/@capcli/protocol/src/index.ts",
  ],
  "@capcli/contracts": [".capcli/worktree/contracts.d.ts"],
};

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
const dirOf = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? "" : p.slice(0, i);
};
const baseOf = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
};
const joinPosix = (base: string, rel: string): string => {
  const out: string[] = [];
  for (const s of `${base}/${rel}`.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return out.join("/");
};

export function runTypecheckFilesCore(
  stagedFiles: Readonly<Record<string, string>>,
  tsLibFiles: Readonly<Record<string, string>>,
): readonly Diagnostic[] {
  const files = new Map<string, string>();
  for (const [k, v] of Object.entries(stagedFiles)) files.set(norm(k), v);
  for (const [k, v] of Object.entries(tsLibFiles)) {
    const n = norm(k);
    files.set(n, v);
    files.set(baseOf(n), v);
  }
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noImplicitAny: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  };
  const resolveLocal = (base: string, spec: string): string | undefined => {
    const stem = joinPosix(base, spec);
    return [stem, `${stem}.ts`, `${stem}.d.ts`, `${stem}/index.ts`, `${stem}/index.d.ts`].find((c) => files.has(c));
  };
  const host: ts.CompilerHost = {
    getSourceFile: (fileName, lang) => {
      const txt = files.get(norm(fileName));
      return txt === undefined ? undefined : ts.createSourceFile(fileName, txt, lang, true);
    },
    writeFile: () => undefined,
    getCurrentDirectory: () => "",
    getDirectories: () => [],
    fileExists: (fileName) => files.has(norm(fileName)),
    readFile: (fileName) => files.get(norm(fileName)),
    getCanonicalFileName: (fileName) => norm(fileName),
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    getDefaultLibFileName: (opts) => ts.getDefaultLibFileName(opts),
    resolveModuleNames: (names, containingFile) =>
      names.map((name) => {
        const pkgHit = PKG_ENTRY_MAP[name]?.find((c) => files.has(c));
        const hit =
          pkgHit ?? (name.startsWith("./") || name.startsWith("../") ? resolveLocal(dirOf(norm(containingFile)), name) : undefined);
        return hit === undefined
          ? undefined
          : {
              resolvedFileName: hit,
              isExternalLibraryImport: false,
              extension: hit.endsWith(".d.ts") ? ts.Extension.Dts : ts.Extension.Ts,
            };
      }),
  };
  const roots = Object.keys(stagedFiles)
    .map(norm)
    .filter((f) => f.endsWith(".ts") && !f.includes(".capcli/worktree/"));
  const program = ts.createProgram(roots, options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    const span =
      d.file !== undefined && d.start !== undefined
        ? (() => {
            const pos = d.file.getLineAndCharacterOfPosition(d.start);
            return { file: d.file.fileName, line: pos.line + 1, col: pos.character + 1 };
          })()
        : undefined;
    return createDiagnostic("E_VERIFY_COMPILE", msg, "cell", undefined, undefined, undefined, span);
  });
}
