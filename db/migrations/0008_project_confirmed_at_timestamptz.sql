-- Store members.project_confirmed_at with explicit UTC timezone so non-UTC Node hosts
-- never interpret the wall-clock timestamp in local time (which caused negative MRU ages).
ALTER TABLE members
    ALTER COLUMN project_confirmed_at TYPE timestamptz
    USING project_confirmed_at AT TIME ZONE 'UTC';
