-- Trigger the Supabase Edge Function `process-bucket` asynchronously on media_jobs inserts.
-- Safe no-op if pg_net or app.settings.process_bucket_url is not configured (e.g. local/CI).

CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

CREATE OR REPLACE FUNCTION public.notify_process_bucket()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    fn_url text;
    fn_secret text;
BEGIN
    IF NEW.state <> 'queued' THEN
        RETURN NEW;
    END IF;

    fn_url := current_setting('app.settings.process_bucket_url', true);
    fn_secret := current_setting('app.settings.process_bucket_secret', true);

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

DROP TRIGGER IF EXISTS media_jobs_edge_trigger ON public.media_jobs;

CREATE TRIGGER media_jobs_edge_trigger
    AFTER INSERT ON public.media_jobs
    FOR EACH ROW
    EXECUTE FUNCTION public.notify_process_bucket();
