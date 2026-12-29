-- @cell buyer_profile
-- @key account_id
-- @optional account_id
-- @fence-cols blocked,manual_review
SELECT
  partition_key AS account_id,
  CAST(json_extract(json_state, '$.blocked') AS INTEGER) AS blocked,
  CAST(json_extract(json_state, '$.manual_review') AS INTEGER) AS manual_review,
  json_extract(json_state, '$.tier') AS tier,
  state_epoch AS row_epoch
FROM cells
WHERE cell_type = 'buyer_profile'
  AND deleted_at IS NULL
  AND (:scope_key = '*' OR scope_key = :scope_key)
  AND (:account_id IS NULL OR :account_id = '*' OR partition_key = :account_id)
  AND (:cursor IS NULL OR partition_key > :cursor)
ORDER BY account_id ASC
LIMIT :limit;
