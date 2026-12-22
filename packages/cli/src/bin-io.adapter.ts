interface BinIoAdapter {
  readonly writeOut: (text: string) => void;
  readonly writeErr: (text: string) => void;
  readonly argv: () => readonly string[];
  readonly envValue: (name: string) => string | undefined;
  readonly isTty: () => boolean;
  readonly bunBeBun: () => boolean;
  readonly exit: (code: number) => void;
}

export const binIoAdapter: BinIoAdapter = {
  writeOut: (text) => {
    process.stdout.write(text);
  },
  writeErr: (text) => {
    process.stderr.write(text);
  },
  argv: () => process.argv.slice(2),
  envValue: (name) => process.env[name],
  isTty: () => Boolean(process.stdout.isTTY),
  bunBeBun: () => process.env["BUN_BE_BUN"] === "1",
  exit: (code) => {
    process.exit(code);
  },
};
