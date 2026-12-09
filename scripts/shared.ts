import { resolve } from "node:path";
import ts from "typescript";

export function loadBaseTsConfig(rootDir: string): ts.ParsedCommandLine {
  const configSf = ts.readJsonConfigFile(resolve(rootDir, "tsconfig.base.json"), ts.sys.readFile);
  return ts.parseJsonSourceFileConfigFileContent(configSf, ts.sys, rootDir);
}
