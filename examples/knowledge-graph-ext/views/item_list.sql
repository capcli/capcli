-- @cell item
-- @key id
SELECT
  partition_key AS id,
  json_extract(json_state, '$.kind') AS kind,
  json_extract(json_state, '$.title') AS title,
  state_epoch AS row_epoch
FROM cells
WHERE cell_type = 'item'
  AND deleted_at IS NULL
  AND (:scope_key = '*' OR scope_key = :scope_key)
  AND (:cursor IS NULL OR partition_key > :cursor)
ORDER BY id ASC
LIMIT :limit;
