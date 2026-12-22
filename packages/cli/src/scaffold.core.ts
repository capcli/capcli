import {
  renderInstanceConfig,
  renderRootConfig,
  renderScaffoldFromCorr,
  renderScaffoldTarget,
  renderWorkspaceManifest,
  renderWorktreeTsconfig,
} from "@capcli/client";

export const renderRootConfigCore = (...args: Parameters<typeof renderRootConfig>): ReturnType<typeof renderRootConfig> =>
  renderRootConfig(...args);
export const renderWorkspaceManifestCore = (
  ...args: Parameters<typeof renderWorkspaceManifest>
): ReturnType<typeof renderWorkspaceManifest> => renderWorkspaceManifest(...args);
export const renderWorktreeTsconfigCore = (...args: Parameters<typeof renderWorktreeTsconfig>): ReturnType<typeof renderWorktreeTsconfig> =>
  renderWorktreeTsconfig(...args);
export const renderScaffoldFromCorrCore = (...args: Parameters<typeof renderScaffoldFromCorr>): ReturnType<typeof renderScaffoldFromCorr> =>
  renderScaffoldFromCorr(...args);
export const renderScaffoldTargetCore = (...args: Parameters<typeof renderScaffoldTarget>): ReturnType<typeof renderScaffoldTarget> =>
  renderScaffoldTarget(...args);
export const renderInstanceConfigCore = (...args: Parameters<typeof renderInstanceConfig>): ReturnType<typeof renderInstanceConfig> =>
  renderInstanceConfig(...args);
