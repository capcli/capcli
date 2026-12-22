import { acceptedFlagsForVerb, buildCliHelpText } from "@capcli/client";

export const acceptedFlagsForVerbCore = (...args: Parameters<typeof acceptedFlagsForVerb>): ReturnType<typeof acceptedFlagsForVerb> =>
  acceptedFlagsForVerb(...args);
export const buildCliHelpTextCore = (...args: Parameters<typeof buildCliHelpText>): ReturnType<typeof buildCliHelpText> =>
  buildCliHelpText(...args);
