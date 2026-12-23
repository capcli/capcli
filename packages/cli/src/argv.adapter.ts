export function readProcessArgv(): readonly string[] {
  return process.argv.slice(2);
}
