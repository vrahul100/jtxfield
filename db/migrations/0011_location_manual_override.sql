-- Manual manager/foreman site verification override audit fields on buckets.
-- Keeps manual overrides strictly separated from device GPS checks (never fabricates lat/lng).

ALTER TABLE buckets
    ALTER COLUMN location_source TYPE varchar(24),
    ADD COLUMN IF NOT EXISTS location_override_by integer REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS location_override_note text;
