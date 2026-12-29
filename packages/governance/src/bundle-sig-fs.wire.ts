import { BUNDLE_SIG_FILENAME } from "@capcli/engine";
import { utf8Bytes } from "@capcli/protocol";
import { join, readOptionalTextFile, writeAtomicBytes } from "@capcli/runtime";

export function writeBundleSig(bundleDir: string, sigJson: string): void {
  writeAtomicBytes(join(bundleDir, BUNDLE_SIG_FILENAME), utf8Bytes(sigJson), { mode: 0o644 });
}

export const readBundleSigText = (bundleDir: string): string | null => readOptionalTextFile(join(bundleDir, BUNDLE_SIG_FILENAME));
