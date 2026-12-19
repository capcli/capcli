-- @cell escrow_order
-- @key order_id
-- @priority risk_rank
-- @optional status_filter
SELECT
  partition_key AS order_id,
  CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END AS risk_rank,
  json_extract(json_state, '$.status') AS status,
  json_extract(json_state, '$.buyer.account_id') AS buyer_account_id,
  CAST(json_extract(json_state, '$.escrow.gross_cents') AS INTEGER) AS gross_cents,
  state_epoch AS row_epoch
FROM cells
WHERE cell_type = 'escrow_order'
  AND deleted_at IS NULL
  AND (:scope_key = '*' OR scope_key = :scope_key)
  AND (:status_filter IS NULL OR json_extract(json_state, '$.status') = :status_filter)
  AND (
    :cursor_priority IS NULL
    OR :cursor IS NULL
    OR (CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END) < :cursor_priority
    OR (
      (CASE WHEN json_extract(json_state, '$.approval_gate') IS NOT NULL THEN 2 ELSE 1 END) = :cursor_priority
      AND partition_key > :cursor
    )
  )
ORDER BY risk_rank DESC, order_id ASC
LIMIT :limit;
