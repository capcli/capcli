import { parseMetaAction } from "@capcli/client";

export const parseMetaActionCore = (...args: Parameters<typeof parseMetaAction>): ReturnType<typeof parseMetaAction> =>
  parseMetaAction(...args);
