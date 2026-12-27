import { DiagCode, type Diagnostic, createDiagnostic, objectEntries } from "@capcli/protocol";
import { dirOfPath, joinPosix, normPosix } from "@capcli/runtime";
import ts from "typescript";

const PKG_ENTRY_MAP: Readonly<Record<string, readonly string[]>> = {
  "@capcli/sdk": [
    ".capcli/worktree/sdk/index.d.ts",
    "node_modules/@capcli/sdk/dist/index.d.ts",
    ".capcli/worktree/sdk/index.ts",
    "node_modules/@capcli/sdk/src/index.ts",
  ],
  "@capcli/protocol": [
    ".capcli/worktree/protocol/index.d.ts",
    "node_modules/@capcli/protocol/dist/index.d.ts",
    ".capcli/worktree/protocol/index.ts",
    "node_modules/@capcli/protocol/src/index.ts",
  ],
  "@capcli/wire": [
    ".capcli/worktree/wire/index.d.ts",
    "node_modules/@capcli/wire/dist/index.d.ts",
    ".capcli/worktree/wire/index.ts",
    "node_modules/@capcli/wire/src/index.ts",
  ],
  "@capcli/ext-sdk": [
    ".capcli/worktree/ext-sdk/index.d.ts",
    "node_modules/@capcli/ext-sdk/dist/index.d.ts",
    ".capcli/worktree/ext-sdk/index.ts",
    "node_modules/@capcli/ext-sdk/src/index.ts",
  ],
};

const baseOf = (p: string): string => {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
};

export function runTypecheckFilesCore(
  stagedFiles: Readonly<Record<string, string>>,
  tsLibFiles: Readonly<Record<string, string>>,
): readonly Diagnostic[] {
  const files = new Map<string, string>();
  for (const [k, v] of objectEntries(stagedFiles)) files.set(normPosix(k), v);
  for (const [k, v] of objectEntries(tsLibFiles)) {
    const n = normPosix(k);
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
    const noJs = stem.endsWith(".js") ? stem.slice(0, -3) : stem;
    return [stem, `${noJs}.ts`, `${noJs}.d.ts`, `${stem}/index.ts`, `${stem}/index.d.ts`].find((c) => files.has(c));
  };
  const host: ts.CompilerHost = {
    getSourceFile: (fileName, lang) => {
      const txt = files.get(normPosix(fileName));
      return txt === undefined ? undefined : ts.createSourceFile(fileName, txt, lang, true);
    },
    writeFile: () => undefined,
    getCurrentDirectory: () => "",
    getDirectories: () => [],
    fileExists: (fileName) => files.has(normPosix(fileName)),
    readFile: (fileName) => files.get(normPosix(fileName)),
    getCanonicalFileName: (fileName) => normPosix(fileName),
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    getDefaultLibFileName: (opts) => ts.getDefaultLibFileName(opts),
    resolveModuleNames: (names, containingFile) =>
      names.map((name) => {
        const pkgHit = PKG_ENTRY_MAP[name]?.find((c) => files.has(c));
        const hit =
          pkgHit ??
          (name.startsWith("./") || name.startsWith("../") ? resolveLocal(dirOfPath(normPosix(containingFile)), name) : undefined);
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
    .map(normPosix)
    .filter(
      (f) =>
        (f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.includes(".capcli/worktree/") && !f.startsWith("node_modules/")) ||
        f === ".capcli/worktree/contracts.d.ts" ||
        f === ".capcli/worktree/sdk-ambient.d.ts",
    );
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
    return createDiagnostic({ code: DiagCode.E_VERIFY_COMPILE, remedy: msg, culprit: "cell", span });
  });
}
