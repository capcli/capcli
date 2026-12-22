import { extractCapcliShellArgs, parseMcpHttpAddr, rejectBannedFlags, scanOutputFormat, wantsVersion } from "@capcli/client";

export const extractCapcliShellArgsCore = (...args: Parameters<typeof extractCapcliShellArgs>): ReturnType<typeof extractCapcliShellArgs> =>
  extractCapcliShellArgs(...args);
export const parseMcpHttpAddrCore = (...args: Parameters<typeof parseMcpHttpAddr>): ReturnType<typeof parseMcpHttpAddr> =>
  parseMcpHttpAddr(...args);
export const rejectBannedFlagsCore = (...args: Parameters<typeof rejectBannedFlags>): ReturnType<typeof rejectBannedFlags> =>
  rejectBannedFlags(...args);
export const scanOutputFormatCore = (...args: Parameters<typeof scanOutputFormat>): ReturnType<typeof scanOutputFormat> =>
  scanOutputFormat(...args);
export const wantsVersionCore = (...args: Parameters<typeof wantsVersion>): ReturnType<typeof wantsVersion> => wantsVersion(...args);
