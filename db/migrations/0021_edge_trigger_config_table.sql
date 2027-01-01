-- Replace ALTER DATABASE app.settings.* (restricted on hosted Supabase) with a
-- locked-down config table readable only by the SECURITY DEFINER trigger function.

CREATE TABLE IF NOT EXISTS public.edge_function_config (
    key text PRIMARY KEY,
    value text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.edge_function_config ENABLE ROW LEVEL SECURITY;

-- Explicitly revoke direct access from API roles.
REVOKE ALL ON public.edge_function_config FROM PUBLIC;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON public.edge_function_config FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON public.edge_function_config FROM authenticated;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.notify_process_bucket()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    fn_url text;
    fn_secret text;
BEGIN
    IF NEW.state <> 'queued' THEN
        RETURN NEW;
    END IF;

    SELECT value INTO fn_url FROM public.edge_function_config WHERE key = 'process_bucket_url';
    SELECT value INTO fn_secret FROM public.edge_function_config WHERE key = 'process_bucket_secret';

    IF fn_url IS NULL OR fn_url = '' OR fn_secret IS NULL OR fn_secret = '' THEN
        RETURN NEW;
    END IF;

    PERFORM net.http_post(
        url := fn_url,
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || fn_secret
        ),
        body := jsonb_build_object(
            'nodeId', NEW.node_id,
            'bucketId', NEW.bucket_id,
            'eventId', NEW.event_id
        )
    );

    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'notify_process_bucket skipped: %', SQLERRM;
    RETURN NEW;
END;
$$;
