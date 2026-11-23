# Lesson email alerts

The `lesson-alerts` Edge Function checks lessons every minute and sends
operational alerts to `Laneschool@inlane.in`:

1. About 15 minutes before start: reminder, when an instructor is assigned.
2. 15 minutes before start: missing instructor assignment, email, or phone.
3. 3 minutes after start: still booked; start OTP missing (grace period).
4. 5 minutes after start: still booked; start OTP missing.
5. 15 minutes after start: still booked; start OTP missing.
6. 10 minutes after start: still booked; start OTP missing, with GPS status
   included.
7. 10 minutes after start: separate alert when no start GPS point was recorded
   while the lesson remains booked.
8. 10 minutes after start: ongoing lesson has no start GPS point or pickup
   coordinates, so location cannot be confirmed.
9. 10 minutes after start: recorded start point exceeds the pickup radius.
10. Start OTP is recorded at least 5 minutes late: includes actual start time and
    delay.
11. Ongoing lesson has no recent GPS point for 5 minutes.
12. 5 minutes after scheduled end: lesson remains ongoing; end OTP missing.
13. Completed lesson is at least 15 minutes shorter than scheduled.
14. 5 minutes after scheduled end: lesson is marked completed but lacks a start
    or end OTP timestamp.
15. 5 minutes after scheduled end: lesson remains booked and never started.
16. Cancellation, pause, reschedule, or instructor reassignment after the
    reminder was sent.
17. Email failures are retried up to three attempts and recorded in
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

Admins can open `/admin/lesson-alerts` from the admin home page. Each of the 17
test buttons sends one clearly marked test message to the configured recipient
using synthetic lesson data. It records results in
`public.lesson_alert_test_runs`; no live lesson is modified. The delivery retry
test simulates two transient failures and sends a single message on attempt 3.
Apply the expansion and alert-preferences migrations before using the
dashboard so the test history and live alert settings are available.

The dashboard's **Live alert email settings** control which operational alerts
the scheduled function sends. The initial selection enables only
`lesson_start_missing_15m`, `lesson_ended_early`,
`lesson_completed_without_otp`, and `lesson_changed_after_reminder`; all other
operational alert types start disabled. Changes are saved to
`app_settings.lesson_alerts_enabled` and apply on the next scheduled run.
Manual test emails are still sent only when an admin clicks a test button.
