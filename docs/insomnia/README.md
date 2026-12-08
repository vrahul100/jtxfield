# Insomnia / Postman collections — Harness manual test

Importable **Postman Collection v2.1** JSON (Insomnia: **Application → Import → From File**).

| File | Use |
|---|---|
| [harness-mode-a.postman_collection.json](./harness-mode-a.postman_collection.json) | **Mode A** — no Twilio; curl-style `/twhook` + tick |
| [harness-mode-b.postman_collection.json](./harness-mode-b.postman_collection.json) | **Mode B** — tick against public URL; phones for inbound |
| [harness-local.postman_environment.json](./harness-local.postman_environment.json) | Local env vars (`base_url`, phones, `cron_secret`) |

## Import (Insomnia)

1. Open Insomnia → **Import** → **From File**.
2. Import `harness-mode-a.postman_collection.json` (and Mode B if needed).
3. Import `harness-local.postman_environment.json` as an environment (or create one and copy the variables).
4. Set active environment. Update:
   - `worker_phone` / `foreman_phone` / `lead_phone` from  
     `SELECT full_name, phone_number, member_kind FROM members;`
   - `cron_secret` to match `CRON_SECRET` in `.env`
   - `project_name` to a seeded project
5. API must be running (`npm run dev`) with Mode A flags:
   ```dotenv
   DISABLE_TWILIO_VALIDATION=true
   CRON_SECRET=test-secret
   HARNESS_TURN_LOG=true
   # TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN unset
   ```

## Suggested order (Mode A)

1. **Tick — unauthorized** → 401  
2. **Tick — GET authorized** → 200  
3. **Crew — labor report** → TwiML; check SQL  
4. **Crew — duplicate SID** → identical ack  
5. **System 0 — refuse payroll** → refuse text  
6. **Foreman — ask worker** → jobs/deliveries/intents (send may fail without Twilio)  
7. **Crew — blocker report** → goal `blocked`  
8. **Tick — GET authorized** → drain / escalate  
9. Change `MessageSid` on every *new* inbound you want processed (Twilio idempotency key).

Full checklist: [../coordinator_harness_manual_test.md](../coordinator_harness_manual_test.md).
