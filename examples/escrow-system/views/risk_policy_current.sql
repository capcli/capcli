-- @cell risk_policy
-- @key policy_key
SELECT
  partition_key AS policy_key,
  CAST(json_extract(json_state, '$.high_value_cents') AS INTEGER) AS high_value_cents,
  CAST(json_extract(json_state, '$.freeze_captures') AS INTEGER) AS freeze_captures,
  state_epoch AS row_epoch
FROM cells
WHERE cell_type = 'risk_policy'
  AND deleted_at IS NULL
  AND (:scope_key = '*' OR scope_key = :scope_key)
  AND (:cursor IS NULL OR partition_key > :cursor)
ORDER BY policy_key ASC
LIMIT :limit;
