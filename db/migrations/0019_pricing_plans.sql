-- Associate a pricing plan with each company (node). Not enforced yet.
ALTER TABLE nodes
    ADD COLUMN IF NOT EXISTS pricing_plan varchar(32) NOT NULL DEFAULT 'starter',
    ADD COLUMN IF NOT EXISTS pricing_plan_selected_at timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'nodes_pricing_plan_check'
    ) THEN
        ALTER TABLE nodes
            ADD CONSTRAINT nodes_pricing_plan_check
            CHECK (pricing_plan IN ('starter', 'growth', 'pro'));
    END IF;
END $$;
