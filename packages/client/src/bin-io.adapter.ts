export const writeBinStdout = (text: string): void => {
  process.stdout.write(text);
};

export const writeBinStderr = (text: string): void => {
  process.stderr.write(text);
};

export const binArgv = (): readonly string[] => process.argv.slice(2);

export const binEnv = (): Readonly<Record<string, string | undefined>> => process.env;

export const binIsTty = (): boolean => Boolean(process.stdout.isTTY);

export const binBunBeBun = (): boolean => process.env["BUN_BE_BUN"] === "1";

export const exitBin = (code: number): void => {
  process.exit(code);
};
