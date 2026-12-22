import {
  formatCapsResult,
  formatControlResult,
  formatDrift,
  formatDryRun,
  formatInspectCell,
  formatInspectCorr,
  formatInspectResource,
  formatInspectSession,
  formatInspectTurn,
  formatSurfaceResult,
  formatVerify,
} from "@capcli/client";

export const formatControlResultCore = (...args: Parameters<typeof formatControlResult>): ReturnType<typeof formatControlResult> =>
  formatControlResult(...args);
export const formatCapsResultCore = (...args: Parameters<typeof formatCapsResult>): ReturnType<typeof formatCapsResult> =>
  formatCapsResult(...args);
export const formatInspectCellCore = (...args: Parameters<typeof formatInspectCell>): ReturnType<typeof formatInspectCell> =>
  formatInspectCell(...args);
export const formatInspectTurnCore = (...args: Parameters<typeof formatInspectTurn>): ReturnType<typeof formatInspectTurn> =>
  formatInspectTurn(...args);
export const formatInspectSessionCore = (...args: Parameters<typeof formatInspectSession>): ReturnType<typeof formatInspectSession> =>
  formatInspectSession(...args);
export const formatInspectCorrCore = (...args: Parameters<typeof formatInspectCorr>): ReturnType<typeof formatInspectCorr> =>
  formatInspectCorr(...args);
export const formatInspectResourceCore = (...args: Parameters<typeof formatInspectResource>): ReturnType<typeof formatInspectResource> =>
  formatInspectResource(...args);
export const formatDriftCore = (...args: Parameters<typeof formatDrift>): ReturnType<typeof formatDrift> => formatDrift(...args);
export const formatDryRunCore = (...args: Parameters<typeof formatDryRun>): ReturnType<typeof formatDryRun> => formatDryRun(...args);
export const formatVerifyCore = (...args: Parameters<typeof formatVerify>): ReturnType<typeof formatVerify> => formatVerify(...args);
export const formatSurfaceResultCore = (...args: Parameters<typeof formatSurfaceResult>): ReturnType<typeof formatSurfaceResult> =>
  formatSurfaceResult(...args);
