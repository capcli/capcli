-- @cell schema_def
-- @key kind
-- @optional kind
SELECT
  partition_key AS kind,
  json_extract(json_state, '$.fields') AS fields,
  state_epoch AS row_epoch
FROM cells
WHERE cell_type = 'schema_def'
  AND deleted_at IS NULL
  AND (:scope_key = '*' OR scope_key = :scope_key)
  AND (:kind IS NULL OR :kind = '*' OR partition_key = :kind)
  AND (:cursor IS NULL OR partition_key > :cursor)
ORDER BY kind ASC
LIMIT :limit;
