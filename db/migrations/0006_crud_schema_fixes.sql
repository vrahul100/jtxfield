-- Align rate_cards schema with API expectations (updated_at + uniqueness per company/position).
ALTER TABLE rate_cards ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now();

DELETE FROM rate_cards a
USING rate_cards b
WHERE a.id < b.id
  AND a.company_id = b.company_id
  AND LOWER(a.position_name) = LOWER(b.position_name);

CREATE UNIQUE INDEX IF NOT EXISTS rate_cards_company_position_unique
    ON rate_cards (company_id, position_name);
