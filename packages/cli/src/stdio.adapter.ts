import {
  isPathInsideDir,
  listDir,
  pathExists,
  readStdinLines,
  readStdinText,
  registerCliEntrypoint,
  relativePath,
  removePath,
  resolvePath,
  resolveWorkspaceDir,
  serveDyffrCli,
  stringWidth,
  writeAtomicBytes,
  writeSecretFile,
  writeStderrPayload,
  writeStdoutFrame,
} from "@capcli/client";

export const writeAtomicBytesAdapter = (...args: Parameters<typeof writeAtomicBytes>): ReturnType<typeof writeAtomicBytes> =>
  writeAtomicBytes(...args);
export const relativePathAdapter = (...args: Parameters<typeof relativePath>): ReturnType<typeof relativePath> => relativePath(...args);
export const writeSecretFileAdapter = (...args: Parameters<typeof writeSecretFile>): ReturnType<typeof writeSecretFile> =>
  writeSecretFile(...args);
export const removePathAdapter = (...args: Parameters<typeof removePath>): ReturnType<typeof removePath> => removePath(...args);
export const isPathInsideDirAdapter = (...args: Parameters<typeof isPathInsideDir>): ReturnType<typeof isPathInsideDir> =>
  isPathInsideDir(...args);
export const resolveWorkspaceDirAdapter = (...args: Parameters<typeof resolveWorkspaceDir>): ReturnType<typeof resolveWorkspaceDir> =>
  resolveWorkspaceDir(...args);
export const stringWidthAdapter = (...args: Parameters<typeof stringWidth>): ReturnType<typeof stringWidth> => stringWidth(...args);
export const writeStdoutFrameAdapter = (...args: Parameters<typeof writeStdoutFrame>): ReturnType<typeof writeStdoutFrame> =>
  writeStdoutFrame(...args);
export const writeStderrPayloadAdapter = (...args: Parameters<typeof writeStderrPayload>): ReturnType<typeof writeStderrPayload> =>
  writeStderrPayload(...args);
export const serveDyffrCliAdapter = (...args: Parameters<typeof serveDyffrCli>): ReturnType<typeof serveDyffrCli> => serveDyffrCli(...args);
export const registerCliEntrypointAdapter = (...args: Parameters<typeof registerCliEntrypoint>): ReturnType<typeof registerCliEntrypoint> =>
  registerCliEntrypoint(...args);
export const readStdinTextAdapter = (...args: Parameters<typeof readStdinText>): ReturnType<typeof readStdinText> => readStdinText(...args);
export const resolvePathAdapter = (...args: Parameters<typeof resolvePath>): ReturnType<typeof resolvePath> => resolvePath(...args);
export const pathExistsAdapter = (...args: Parameters<typeof pathExists>): ReturnType<typeof pathExists> => pathExists(...args);
export const listDirAdapter = (...args: Parameters<typeof listDir>): ReturnType<typeof listDir> => listDir(...args);
export const readStdinLinesAdapter = (...args: Parameters<typeof readStdinLines>): ReturnType<typeof readStdinLines> =>
  readStdinLines(...args);
