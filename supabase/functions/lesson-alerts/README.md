# Lesson email alerts

The `lesson-alerts` Edge Function checks lessons every minute and sends
operational alerts to `ankit.soni@inlane.in`:

1. About 15 minutes before start: reminder, when an instructor is assigned.
2. 15 minutes before start: missing instructor assignment, email, or phone.
3. 3 minutes after start: still booked; start OTP missing (grace period).
4. 5 minutes after start: still booked; start OTP missing.
5. 10 minutes after start: still booked; start OTP missing, with GPS status
   included.
6. 10 minutes after start: separate alert when no start GPS point was recorded
   while the lesson remains booked.
7. 10 minutes after start: ongoing lesson has no start GPS point or pickup
   coordinates, so location cannot be confirmed.
8. 10 minutes after start: recorded start point exceeds the pickup radius.
9. Start OTP is recorded at least 5 minutes late: includes actual start time and
   delay.
10. Ongoing lesson has no recent GPS point for 5 minutes.
11. 5 minutes after scheduled end: lesson remains ongoing; end OTP missing.
12. Completed lesson is at least 15 minutes shorter than scheduled.
13. 5 minutes after scheduled end: lesson is marked completed but lacks a start
    or end OTP timestamp.
14. 5 minutes after scheduled end: lesson remains booked and never started.
15. Cancellation, pause, reschedule, or instructor reassignment after the
    reminder was sent.
16. Email failures are retried up to three attempts and recorded in
    `lesson_alert_log` with the error.

The 10-minute location emails report missing GPS as unconfirmed location. They
do not claim the instructor is away without location evidence. The default
pickup radius is 500 meters; override with
`LESSON_ALERT_LOCATION_RADIUS_METERS` in Edge Function secrets. Tracking-stale
alerts use a 5-minute threshold. Early-completion alerts use a 15-minute
shortfall threshold.

## Enable in Supabase

1. Generate a random shared secret. Set it for the Edge Function:

   ```sh
   supabase secrets set LESSON_ALERT_CRON_SECRET='replace-with-generated-random-secret'
   ```

2. Store the same value in Supabase Vault under the name
   `lesson_alert_cron_secret` using the SQL Editor:

   ```sql
   select vault.create_secret('replace-with-generated-random-secret', 'lesson_alert_cron_secret');
   ```

3. Apply the migration. It creates the alert log and a `pg_cron` job that calls
   the function every minute. The migration expects Vault and `pg_net`, which
   are available on the hosted Supabase project.
4. Deploy the function from an up-to-date checkout:

   ```sh
   supabase functions deploy lesson-alerts
   ```

The function also needs the existing `MY_SUPABASE_URL`,
`MY_SUPABASE_SERVICE_ROLE_KEY`, `SMTP_USERNAME`, `SMTP_PASSWORD`, and
`SMTP_FROM` Edge Function secrets. The function config disables JWT validation
because the cron request is authenticated with the dedicated shared secret.

Alert events are deduplicated by schedule, alert type, and scheduled start.
Review `public.lesson_alert_log` for delivery status, schedule snapshots, retry
count, and errors.

Admins can open `/admin/lesson-alerts` from the admin home page. Each of the 16
test buttons sends one clearly marked test message to the configured recipient
using synthetic lesson data. It records results in
`public.lesson_alert_test_runs`; no live lesson is modified. The delivery retry
test simulates two transient failures and sends a single message on attempt 3.
Apply the expansion migration before using the dashboard so the test history
table exists.
