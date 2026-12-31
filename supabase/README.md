# Supabase: Edge Functions and migrations

The Windows app never touches tables. Every table has RLS on with no client policies; the Edge Functions use the service key and check RBAC themselves (`_shared/permissions.ts`).

## Edge Functions

Each function is one domain. `GET` routes on a `?action=` query param (none = the default listing); mutations are a `POST` whose JSON body names an `action`, dispatched through one `MUTATIONS` table that binds each action to its permission. Every function starts with `withAuthorizedCaller` (`_shared/serve.ts`).

| Function | Covers |
|---|---|
| `people_administration` | People (one `profiles` row per login): invite, edit, roles, expiry, disable, delete, MFA reset |
| `access_role_administration` | Access roles and their permission matrix; the caller's own access (`?resource=me`) |
| `client_administration` | Clients and their files |
| `engagement_administration` | Engagements, their administrators and their files |
| `document_administration` | The Documents page: every engagement and client file |
| `board_administration` | Boards: columns (each with the least and most time a card should stay in it), cards (each with a status, a priority, its people, each with a role, a checklist whose items can be for someone and due on a day, and comments that can be edited, resolved, replied to and mention people, read 30 threads at a time and marked as read; a number on its board, an ID of its own (`C-` and eight characters, as a board has `B-`), a revision a save can be made against, and an archive; one can be copied, or moved to another board of its team, and only a board's managers delete one), a card limit that can hold, labels, fields (each with the columns it shows in, is required in and can't be left without), who may see, comment on or change each (never someone who can't see the client or engagement it belongs to), archived boards, a search of cards (by words, number or ID), templates, the files on a card, and what is new for the caller (`card_news`, which the app polls for its notifications). Finished cards are archived by the hourly `board-archive-done` job, in the database |
| `audit_administration` | The audit log: reading it by team, engagement, file or card, the export, and who the auditors are |
| `bug_administration` | In-app defect log and crash reports |
| `connection_administration` | The assistants (Claude, Copilot and the like) a person has connected: reading, approving and denying a sign-in request, and disconnecting |
| `oauth_consent` | Where Supabase Auth's OAuth server sends the browser to ask the person: it redirects to `docket://consent` for the Windows app. Deployed with `--no-verify-jwt` |
| `mcp` | Docket's MCP server for assistants, on an OAuth token bound to an approval made in Docket. Offers the tools of the abilities the organisation ticks (`assistant_abilities`) while `assistants` is on; runs the Documents, Clients, Engagements and Boards handlers as the person. Deployed with `--no-verify-jwt` |
| `bin_sweep` | The nightly clean-up. Called by the database only |
| `job_worker` | Works off background jobs. Called by the database only |

## Function secrets

Set in the Supabase dashboard (not the frontend `.env`):

- `SUPABASE_URL`, `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`), `SUPABASE_PUBLISHABLE_KEY` (or `SUPABASE_ANON_KEY`)
- `ALLOWED_ORIGINS`: comma-separated browser origins
- `CRON_SECRET`: lets the database's scheduled jobs call `bin_sweep` and `job_worker`. Any long random value.

## The nightly recycle bin job

`bin_sweep` deletes for good what has been in the recycle bin longer than the organisation keeps it (500 at a time for about 40 seconds; a very full bin is finished over a few nights), then clears uploads that were never filed (stored objects older than a day that no file row names, up to 500 a night, oldest first), files of a bulk upload whose check was given up on, lapsed check-outs, and the history that is only kept so long: `opened` lines older than the organisation's `opened_events_keep_months`, sync log lines older than 90 days, rate-limit buckets and unfiled upload addresses left for a day, where deleted files sat (a week) and finished background jobs (30 days). Last, it counts the night's storage (`record_usage_day`) and emails the organisation's global admins once storage passes 80% or 90%, fills or is about to stop uploads; that mail needs `RESEND_API_KEY` and `ALERT_FROM`, as alerts do, and without them the count still happens. The scheduler's own record of its runs (`cron.job_run_details`) is cleared after a week by a job of its own (`trim-cron-history`, 01:45 UTC). The database calls it every night (`cron.schedule('recycle-bin-sweep', ...)`, 01:15 UTC). It has no signed-in caller, so it is deployed with `--no-verify-jwt`, and it lets in only a call carrying `CRON_SECRET` in the `x-cron-secret` header.

Set once per project, in the SQL editor, never in a migration:

```sql
select vault.create_secret('https://<ref>.supabase.co', 'project_url');
select vault.create_secret('<the same value as CRON_SECRET>', 'cron_secret');
```

Deploy with `SUPABASE_PROJECT_REF=<ref> node scripts/deploy-fn.mjs bin_sweep --no-verify-jwt`. To see how the runs went: `select * from cron.job_run_details order by start_time desc limit 5;` and `select status_code, content from net._http_response order by created desc limit 5;`.

## The background job worker

`job_worker` works off the `jobs` table: deleting a client with more than 500 file versions, a batch over more than 200 files, and the content checks on a bulk upload. The database calls it every minute, and only while a job is queued or running (`cron.schedule('job-worker', '* * * * *', ...)`, set up by the `jobs` migration). Each run claims the oldest waiting job, works on it in chunks for about 40 seconds and leaves the rest to the next minute.

Like `bin_sweep` it has no signed-in caller: it uses the same `CRON_SECRET` function secret and the same two Vault secrets (`project_url`, `cron_secret`), so a project where the nightly job already runs needs nothing more than the deploy. Deploy with `SUPABASE_PROJECT_REF=<ref> node scripts/deploy-fn.mjs job_worker --no-verify-jwt`. Deployed any other way the gateway refuses the database's call, and jobs stay queued.

To see what is waiting or went wrong: `select id, kind, state, progress_done, progress_total, attempts, error, updated_at from public.jobs order by created_at desc limit 10;`. A job is safe to queue again by hand (`update public.jobs set state = 'queued', attempts = 0 where id = '...'`): it carries on from its saved progress.

## Uploading many files, and big ones

- **Many files**: `document_upload_urls` then `register_documents` (on `client_administration` and `engagement_administration`), up to 100 files a request. The files are filed at once and checked afterwards by a job; until then they read `inspection: "pending"` and can't be opened. If the job is given up on, the files it had not checked are refused ("This file could not be checked. Upload it again."), at once or by the nightly `bin_sweep`, so none stays pending.
- **Files over 6 MB**: the app should send them with Supabase Storage's own resumable (TUS) endpoint, `https://<ref>.supabase.co/storage/v1/upload/resumable`, in 6 MB chunks, and smaller files with the plain signed upload as now. Nothing on the server changes for this: the buckets stay private with no storage policies, and the token `document_upload_url` already returns is what authorises the upload. Storage accepts that token on the resumable endpoint's signed route (`/storage/v1/upload/resumable/sign`, the token in an `x-signature` header, `bucketName` and `objectName` in the upload metadata). The token lasts two hours, so an upload paused for longer asks for a new URL and starts again. This has not been tried against this project: prove it with one real upload to the test project before the app relies on it. If it does not hold, the other way is an insert policy on `storage.objects` for signed-in people, which would let the app write to the buckets with its own token; that is a change to the rule that the app never touches storage directly, and the owner's to make.
- The bucket's size limit (the organisation's `upload_max_mb`, 50 MB at most) holds whichever way a file is sent.

## Migrations

`migrations/` starts fresh (2026-10-31) and builds only the kept schema. `docs/reference-schema.sql` records what the old project held, for reference only.
