import { cell, s } from "@capcli/sdk";

export const { manifest, handle, fixtures } = cell("legacy_fee_calc")
  .doc("Retired pre-v1 fee helper preserved solely for journal lineage")
  .summary("Retired pre-v1 fee helper")
  .stateless()
  .retired()
  .rights([])
  .messages({ noop: { schema: s.object({}), require_clean: true } })
  .handlers({ noop: () => [] })
  .fixtures(() => [])
  .build();
