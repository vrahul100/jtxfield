# `process-bucket` Supabase Edge Function

Co-located Deno Edge Function triggered automatically by Postgres
(`pg_net.http_post`) on `media_jobs` inserts.

## What it does

1. Atomically claims the queued `media_jobs` row (`FOR UPDATE SKIP LOCKED` +
   lease token).
2. Copies Twilio images & audio into durable Supabase Storage (`media` bucket).
3. Runs Groq Whisper transcription (when missing) and Groq Vision mismatch
   flagging (never mutates worker hours).
4. Updates `buckets` (`image_urls`, `audio_urls`, `transcripts`, `summary`,
   `is_flagged`, `flag_reason`).
5. Links the bucket to active `site_goals` (EN/ES keyword & synonym matching)
   and sends a WhatsApp blocker alert to the foreman immediately.
6. Writes `usage_events` directly inside Postgres.

## Deploy & Activate (DEV first: `ourvebdzvojdexygcmbl`)

```bash
# 1. Deploy the Edge Function
supabase functions deploy process-bucket --project-ref ourvebdzvojdexygcmbl

# 2. Set function secrets
supabase secrets set \
  PROCESS_BUCKET_SECRET="<random-secret>" \
  GROQ_API_KEY="<groq-key>" \
  TWILIO_ACCOUNT_SID="<twilio-sid>" \
  TWILIO_AUTH_TOKEN="<twilio-token>" \
  TWILIO_FROM_WHATSAPP="whatsapp:+14155238886" \
  VISION_MODEL="qwen/qwen3.6-27b" \
  WHISPER_MODEL="whisper-large-v3" \
  --project-ref ourvebdzvojdexygcmbl

# 3. Point the Postgres trigger at the deployed Edge Function
# (Run in Supabase SQL editor — uses public.edge_function_config since hosted Supabase restricts ALTER DATABASE SET)
INSERT INTO public.edge_function_config (key, value) VALUES
  ('process_bucket_url', 'https://ourvebdzvojdexygcmbl.supabase.co/functions/v1/process-bucket'),
  ('process_bucket_secret', '<same-random-secret>')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
```

## Manual smoke test

```bash
curl -s -X POST "https://ourvebdzvojdexygcmbl.supabase.co/functions/v1/process-bucket" \
  -H "Authorization: Bearer <PROCESS_BUCKET_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{"limit": 5}'
```
