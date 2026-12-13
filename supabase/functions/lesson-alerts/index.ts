import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const RECIPIENT = "Laneschool@inlane.in";
const INDIA_OFFSET_MS = 330 * 60 * 1000;
const DEFAULT_LOCATION_RADIUS_METERS = 500;
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const TEST_SCENARIOS = [
  "lesson_reminder_15m",
  "lesson_assignment_issue_15m",
  "lesson_start_missing_3m",
  "lesson_start_missing_5m",
  "lesson_start_missing_15m",
  "lesson_start_escalation_10m",
  "lesson_start_location_missing_10m",
  "lesson_location_missing_10m",
  "lesson_location_far_10m",
  "lesson_start_late_5m",
  "lesson_tracking_stalled_5m",
  "lesson_end_missing_5m",
  "lesson_ended_early",
  "lesson_completed_without_otp",
  "lesson_still_not_started_end",
  "lesson_changed_after_reminder",
  "email_delivery_retry_test",
] as const;

type TestScenario = (typeof TEST_SCENARIOS)[number];

type AlertType =
  | "lesson_reminder_15m"
  | "lesson_assignment_issue_15m"
  | "lesson_start_missing_3m"
  | "lesson_start_missing_5m"
  | "lesson_start_missing_15m"
  | "lesson_start_escalation_10m"
  | "lesson_start_location_missing_10m"
  | "lesson_start_late_5m"
  | "lesson_location_missing_10m"
  | "lesson_location_far_10m"
  | "lesson_tracking_stalled_5m"
  | "lesson_end_missing_5m"
  | "lesson_ended_early"
  | "lesson_completed_without_otp"
  | "lesson_still_not_started_end"
  | "lesson_changed_after_reminder";

const LIVE_ALERT_TYPES: AlertType[] = [
  "lesson_reminder_15m",
  "lesson_assignment_issue_15m",
  "lesson_start_missing_3m",
  "lesson_start_missing_5m",
  "lesson_start_missing_15m",
  "lesson_start_escalation_10m",
  "lesson_start_location_missing_10m",
  "lesson_start_late_5m",
  "lesson_location_missing_10m",
  "lesson_location_far_10m",
  "lesson_tracking_stalled_5m",
  "lesson_end_missing_5m",
  "lesson_ended_early",
  "lesson_completed_without_otp",
  "lesson_still_not_started_end",
  "lesson_changed_after_reminder",
];

const DEFAULT_ENABLED_ALERT_TYPES: AlertType[] = [
  "lesson_start_missing_15m",
  "lesson_ended_early",
  "lesson_completed_without_otp",
  "lesson_changed_after_reminder",
];

function normalizeEnabledAlertTypes(value: unknown): AlertType[] {
  if (!Array.isArray(value)) return [...DEFAULT_ENABLED_ALERT_TYPES];
  return [...new Set(value)].filter(
    (type): type is AlertType =>
      typeof type === "string" && LIVE_ALERT_TYPES.includes(type as AlertType),
  );
}

interface ScheduleRow {
  id: number;
  date: string;
  start_time: string;
  end_time: string;
  status: string | null;
  started_at: string | null;
  ended_at: string | null;
  isTentative: boolean | null;
  learner_id: string | null;
  instructor_id: string | null;
  Learner: {
    name: string | null;
    phone: string | null;
    address_lat: number | null;
    address_lng: number | null;
    pick_up_location: string | null;
  } | null;
  Instructor: {
    name: string | null;
    email: string | null;
    phone: string | null;
  } | null;
}

interface TrackingPoint {
  latitude: number;
  longitude: number;
  captured_at: string;
  type: string;
}

interface AlertLogRow {
  event_key: string;
  schedule_id: number;
  alert_type: AlertType;
  details: Record<string, unknown> | null;
  sent_at: string | null;
  attempts: number;
  updated_at: string;
}

interface DueAlert {
  schedule: ScheduleRow;
  type: AlertType;
  trackingPoint?: TrackingPoint;
  previousDetails?: Record<string, unknown>;
  eventKey?: string;
  retryContent?: { subject: string; html: string };
}

function scheduleSnapshot(schedule: ScheduleRow) {
  return {
    date: schedule.date,
    start_time: schedule.start_time,
    instructor_id: schedule.instructor_id,
    instructor_name: schedule.Instructor?.name,
    learner_name: schedule.Learner?.name,
    pickup_location: schedule.Learner?.pick_up_location,
    status: schedule.status,
  };
}

const escapeHtml = (value: unknown) =>
  String(value ?? "—").replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });

function indiaNow() {
  return new Date(Date.now() + INDIA_OFFSET_MS);
}

function indiaDateString(date: Date) {
  return date.toISOString().slice(0, 10);
}

function scheduleStartMs(schedule: ScheduleRow) {
  return Date.parse(`${schedule.date}T${schedule.start_time}+05:30`);
}

function scheduleEndMs(schedule: ScheduleRow) {
  return Date.parse(`${schedule.date}T${schedule.end_time}+05:30`);
}

function formatInstant(instant: string | number | null | undefined) {
  if (instant == null) return "Not recorded";
  return (
    new Date(instant).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      dateStyle: "medium",
      timeStyle: "short",
    }) + " IST"
  );
}

function formatTime(time: string) {
  const [hour, minute] = time.split(":").map(Number);
  const suffix = hour >= 12 ? "PM" : "AM";
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${suffix} IST`;
}

function distanceMeters(
  latitudeA: number,
  longitudeA: number,
  latitudeB: number,
  longitudeB: number,
) {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const earthRadius = 6_371_000;
  const deltaLatitude = radians(latitudeB - latitudeA);
  const deltaLongitude = radians(longitudeB - longitudeA);
  const a =
    Math.sin(deltaLatitude / 2) ** 2 +
    Math.cos(radians(latitudeA)) *
      Math.cos(radians(latitudeB)) *
      Math.sin(deltaLongitude / 2) ** 2;
  return earthRadius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function alertContent(
  type: AlertType,
  schedule: ScheduleRow,
  trackingPoint?: TrackingPoint,
  radiusMeters = DEFAULT_LOCATION_RADIUS_METERS,
  previousDetails?: Record<string, unknown>,
) {
  const start = scheduleStartMs(schedule);
  const date = new Date(start).toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  const learner = schedule.Learner?.name || "Learner not found";
  const learnerPhone = schedule.Learner?.phone || "Not available";
  const instructor = schedule.Instructor?.name || "Instructor not found";
  const pickup = schedule.Learner?.pick_up_location || "Not available";
  let subject = "";
  let headline = "";
  let detail = "";

  if (type === "lesson_reminder_15m") {
    subject = "Lesson starts in about 15 minutes";
    headline = "Upcoming lesson reminder";
    detail = "The lesson is scheduled to start in approximately 15 minutes.";
  } else if (
    type === "lesson_start_missing_3m" ||
    type === "lesson_start_missing_5m" ||
    type === "lesson_start_missing_15m"
  ) {
    const minutes =
      type === "lesson_start_missing_3m"
        ? 3
        : type === "lesson_start_missing_5m"
          ? 5
          : 15;
    subject = `Lesson has not started (${minutes} minutes late)`;
    headline = "Start OTP not recorded";
    detail = `The lesson is still booked and no start OTP has been recorded ${minutes} minutes after its scheduled start.`;
  } else if (type === "lesson_start_escalation_10m") {
    subject = "Lesson start escalation (10 minutes)";
    headline = "Lesson start needs attention";
    if (schedule.status === "booked") {
      detail = trackingPoint
        ? "The lesson is still booked 10 minutes after its scheduled start. The start OTP has not been recorded, although a start GPS point exists."
        : "The lesson is still booked 10 minutes after its scheduled start. The start OTP has not been recorded. No start GPS point exists; see the separate location alert.";
    } else if (!trackingPoint) {
      detail =
        "The lesson has started, but no start GPS point was recorded. The instructor's location cannot be confirmed.";
    } else if (
      schedule.Learner?.address_lat == null ||
      schedule.Learner?.address_lng == null
    ) {
      detail =
        "The lesson has started, but pickup coordinates are unavailable, so the start location could not be compared.";
    } else {
      const distance = Math.round(
        distanceMeters(
          Number(trackingPoint.latitude),
          Number(trackingPoint.longitude),
          Number(schedule.Learner.address_lat),
          Number(schedule.Learner.address_lng),
        ),
      );
      detail =
        distance > radiusMeters
          ? `The start GPS point was approximately ${distance} m from the pickup location (configured radius: ${radiusMeters} m).`
          : `The lesson started and the recorded start point was approximately ${distance} m from the pickup location.`;
    }
  } else if (type === "lesson_start_location_missing_10m") {
    subject = "No start location recorded 10 minutes after lesson time";
    headline = "Lesson start location not recorded";
    detail =
      "The lesson is still booked and no start GPS point was recorded by 10 minutes after its scheduled start. Since the start OTP is also missing, the instructor's location cannot be confirmed.";
  } else if (type === "lesson_assignment_issue_15m") {
    subject = "Lesson assignment needs attention";
    headline = "Instructor assignment or contact is missing";
    if (!schedule.instructor_id) {
      detail =
        "The lesson is scheduled to start in about 15 minutes, but no instructor is assigned.";
    } else {
      const missingContact = [
        !schedule.Instructor?.email && "email address",
        !schedule.Instructor?.phone && "phone number",
      ]
        .filter(Boolean)
        .join(" and ");
      detail = `The lesson is assigned, but the instructor's ${missingContact || "contact details"} are missing. This alert was sent to Operations.`;
    }
  } else if (type === "lesson_start_late_5m") {
    const lateBy = schedule.started_at
      ? Math.max(
          0,
          Math.round((Date.parse(schedule.started_at) - start) / 60_000),
        )
      : 0;
    subject = `Lesson started ${lateBy} minutes late`;
    headline = "Late lesson start recorded";
    detail = `Scheduled start: ${formatTime(schedule.start_time)}. Actual OTP start: ${formatInstant(schedule.started_at)}.`;
  } else if (type === "lesson_location_missing_10m") {
    subject = trackingPoint
      ? "Pickup location could not verify lesson start"
      : "Lesson start location was not recorded";
    headline = trackingPoint
      ? "Start location cannot be compared"
      : "Start location unavailable";
    detail = trackingPoint
      ? "The lesson is ongoing and a start GPS point exists, but pickup coordinates are unavailable, so the distance could not be checked."
      : "The lesson is ongoing, but no start GPS point was recorded. This can happen if location permission, GPS, or connectivity was unavailable; it does not confirm the instructor's location.";
  } else if (type === "lesson_location_far_10m") {
    subject = "Lesson start point is far from pickup";
    headline = "Review lesson start location";
    const distance =
      trackingPoint &&
      schedule.Learner?.address_lat != null &&
      schedule.Learner?.address_lng != null
        ? Math.round(
            distanceMeters(
              Number(trackingPoint.latitude),
              Number(trackingPoint.longitude),
              Number(schedule.Learner.address_lat),
              Number(schedule.Learner.address_lng),
            ),
          )
        : null;
    detail = `Recorded start point: ${distance ?? "Unavailable"} m from pickup (configured radius: ${radiusMeters} m). Captured: ${formatInstant(trackingPoint?.captured_at)}. GPS distance is an estimate.`;
  } else if (type === "lesson_tracking_stalled_5m") {
    subject = "Lesson GPS tracking has stopped";
    headline = "Recent lesson tracking point missing";
    detail = `No GPS tracking point has been received for at least 5 minutes. Latest point: ${formatInstant(trackingPoint?.captured_at)}. Tracking may be unavailable because of connectivity, app state, or location permissions.`;
  } else if (type === "lesson_end_missing_5m") {
    subject = "Lesson is still ongoing after scheduled end";
    headline = "End OTP not recorded";
    detail = `The lesson remains ongoing more than 5 minutes after its scheduled end (${formatTime(schedule.end_time)}).`;
  } else if (type === "lesson_ended_early") {
    const actualMinutes =
      schedule.started_at && schedule.ended_at
        ? Math.max(
            0,
            Math.round(
              (Date.parse(schedule.ended_at) -
                Date.parse(schedule.started_at)) /
                60_000,
            ),
          )
        : 0;
    const scheduledMinutes = Math.max(
      0,
      Math.round((scheduleEndMs(schedule) - start) / 60_000),
    );
    subject = "Lesson ended earlier than scheduled";
    headline = "Review lesson duration";
    detail = `Recorded duration was ${actualMinutes} minutes; scheduled duration was ${scheduledMinutes} minutes. Started: ${formatInstant(schedule.started_at)}. Ended: ${formatInstant(schedule.ended_at)}.`;
  } else if (type === "lesson_completed_without_otp") {
    subject = "Lesson completed without full OTP timestamps";
    headline = "Completion needs review";
    detail = `The lesson is marked completed, but ${!schedule.started_at && !schedule.ended_at ? "start and end" : !schedule.started_at ? "start" : "end"} OTP timestamp${!schedule.started_at && !schedule.ended_at ? "s are" : " is"} missing. This may be an admin/manual completion.`;
  } else if (type === "lesson_still_not_started_end") {
    subject = "Lesson never started during its scheduled window";
    headline = "Lesson remains booked after end time";
    detail = `The lesson is still booked more than 5 minutes after its scheduled end (${formatTime(schedule.end_time)}), and no start OTP is recorded.`;
  } else {
    const oldDate = String(previousDetails?.date ?? "unknown date");
    const oldTime = String(previousDetails?.start_time ?? "unknown time");
    const oldInstructor = String(
      previousDetails?.instructor_name ?? "unassigned",
    );
    const cancelled = ["cancelled", "canceled", "paused"].includes(
      String(schedule.status).toLowerCase(),
    );
    subject = cancelled
      ? "Lesson cancelled or paused after reminder"
      : "Lesson changed after reminder";
    headline = cancelled
      ? "Previously reminded lesson was cancelled or paused"
      : "Previously reminded lesson was rescheduled or reassigned";
    detail = cancelled
      ? `The lesson previously scheduled for ${oldDate} at ${oldTime} with ${oldInstructor} is now ${schedule.status}.`
      : `The lesson changed after its reminder. Previous: ${oldDate} at ${oldTime} with ${oldInstructor}. Current: ${schedule.date} at ${formatTime(schedule.start_time)} with ${schedule.Instructor?.name || "unassigned"}.`;
  }

  const html = `
    <div style="font-family:Arial,sans-serif;line-height:1.55;color:#222;max-width:640px">
      <h2>${escapeHtml(headline)}</h2>
      <p>${escapeHtml(detail)}</p>
      <dl>
        <dt><strong>Learner</strong></dt><dd>${escapeHtml(learner)}</dd>
        <dt><strong>Customer phone</strong></dt><dd>${escapeHtml(learnerPhone)}</dd>
        <dt><strong>Instructor</strong></dt><dd>${escapeHtml(instructor)}</dd>
        <dt><strong>Lesson</strong></dt><dd>${escapeHtml(date)} at ${escapeHtml(formatTime(schedule.start_time))}</dd>
        <dt><strong>Pickup</strong></dt><dd>${escapeHtml(pickup)}</dd>
        <dt><strong>Schedule ID</strong></dt><dd>${escapeHtml(schedule.id)}</dd>
        <dt><strong>Status</strong></dt><dd>${escapeHtml(schedule.status)}</dd>
      </dl>
      <p><a href="${escapeHtml(Deno.env.get("APP_URL") || "https://inlane-web-app.vercel.app")}/admin/schedules">Open admin schedules</a></p>
      <p style="color:#666;font-size:12px">Automated InLane lesson alert. Times are shown in India Standard Time.</p>
    </div>`;

  return { subject, html };
}

function jsonResponse(data: unknown, status = 200) {
  return Response.json(data, { status, headers: CORS_HEADERS });
}

async function authenticateAdmin(
  request: Request,
  supabaseUrl: string,
  serviceRoleKey: string,
) {
  const authorization = request.headers.get("Authorization");
  const accessToken = authorization?.replace(/^Bearer\s+/i, "");
  if (!accessToken) return null;

  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const { data, error } = await supabase.auth.getUser(accessToken);
  if (error || !data.user?.phone) return null;

  const { data: admins, error: adminError } = await supabase
    .from("Admin")
    .select("id, phone, is_admin, is_super_admin")
    .or("is_admin.eq.true,is_super_admin.eq.true");
  if (adminError) {
    console.error("Failed to verify admin for alert test", adminError);
    return null;
  }

  const userDigits = data.user.phone.replace(/\D/g, "").slice(-10);
  return (
    admins?.find(
      (admin) => admin.phone?.replace(/\D/g, "").slice(-10) === userDigits,
    ) ?? null
  );
}

function indiaParts(epochMs: number) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(epochMs);
  const value = Object.fromEntries(
    parts.map((part) => [part.type, part.value]),
  );
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(epochMs);
  const timeValue = Object.fromEntries(
    time.map((part) => [part.type, part.value]),
  );
  return {
    date: `${value.year}-${value.month}-${value.day}`,
    time: `${timeValue.hour}:${timeValue.minute}:00`,
  };
}

function testFixture(scenario: TestScenario) {
  const now = Date.now();
  const startMs =
    scenario === "lesson_start_late_5m"
      ? now - 10 * 60_000
      : scenario === "lesson_start_missing_15m"
        ? now - 17 * 60_000
        : scenario === "lesson_start_missing_3m"
          ? now - 4 * 60_000
          : scenario === "lesson_start_missing_5m"
            ? now - 7 * 60_000
            : [
                  "lesson_end_missing_5m",
                  "lesson_ended_early",
                  "lesson_completed_without_otp",
                  "lesson_still_not_started_end",
                ].includes(scenario)
              ? now - 65 * 60_000
              : [
                    "lesson_start_escalation_10m",
                    "lesson_start_location_missing_10m",
                    "lesson_location_missing_10m",
                    "lesson_location_far_10m",
                    "lesson_tracking_stalled_5m",
                  ].includes(scenario)
                ? now - 12 * 60_000
                : now + 20 * 60_000;
  const start = indiaParts(startMs);
  const end = indiaParts(startMs + 60 * 60_000);
  const status =
    scenario === "lesson_ended_early" ||
    scenario === "lesson_completed_without_otp"
      ? "completed"
      : scenario === "lesson_end_missing_5m" ||
          scenario === "lesson_location_missing_10m" ||
          scenario === "lesson_location_far_10m" ||
          scenario === "lesson_tracking_stalled_5m" ||
          scenario === "lesson_start_late_5m"
        ? "ongoing"
        : scenario === "lesson_changed_after_reminder"
          ? "cancelled"
          : "booked";
  const noInstructor = scenario === "lesson_assignment_issue_15m";
  const schedule: ScheduleRow = {
    id: 0,
    date: start.date,
    start_time: start.time,
    end_time: end.time,
    status,
    started_at:
      scenario === "lesson_start_late_5m"
        ? new Date(startMs + 8 * 60_000).toISOString()
        : scenario === "lesson_ended_early"
          ? new Date(startMs).toISOString()
          : scenario === "lesson_end_missing_5m" ||
              scenario === "lesson_location_missing_10m" ||
              scenario === "lesson_location_far_10m" ||
              scenario === "lesson_tracking_stalled_5m"
            ? new Date(startMs).toISOString()
            : null,
    ended_at:
      scenario === "lesson_ended_early"
        ? new Date(startMs + 40 * 60_000).toISOString()
        : scenario === "lesson_completed_without_otp"
          ? null
          : null,
    isTentative: false,
    learner_id: "test-learner",
    instructor_id: noInstructor ? null : "test-instructor",
    Learner: {
      name: "Test Learner",
      phone: "+919888888888",
      address_lat: 12.9716,
      address_lng: 77.5946,
      pick_up_location: "Test pickup location, Bengaluru",
    },
    Instructor: noInstructor
      ? null
      : {
          name: "Test Instructor",
          email: "test-instructor@example.invalid",
          phone: "+919999999999",
        },
  };

  let trackingPoint: TrackingPoint | undefined;
  if (scenario === "lesson_location_far_10m") {
    trackingPoint = {
      latitude: 13.05,
      longitude: 77.7,
      captured_at: new Date(now - 12 * 60_000).toISOString(),
      type: "start",
    };
  } else if (scenario === "lesson_tracking_stalled_5m") {
    trackingPoint = {
      latitude: 12.9716,
      longitude: 77.5946,
      captured_at: new Date(now - 8 * 60_000).toISOString(),
      type: "tracking",
    };
  } else if (scenario === "lesson_start_escalation_10m") {
    trackingPoint = {
      latitude: 12.9716,
      longitude: 77.5946,
      captured_at: new Date(now - 12 * 60_000).toISOString(),
      type: "start",
    };
  }

  return {
    schedule,
    trackingPoint,
    previousDetails:
      scenario === "lesson_changed_after_reminder"
        ? {
            date: start.date,
            start_time: "09:00:00",
            instructor_name: "Previous Instructor",
          }
        : undefined,
  };
}

serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  let requestBody: {
    action?: string;
    scenario?: string;
    enabledAlertTypes?: unknown;
  } = {};
  try {
    requestBody = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON request body" }, 400);
  }

  const supabaseUrl = Deno.env.get("MY_SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("MY_SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "Missing Supabase configuration" }, 500);
  }
  const supabase = createClient(supabaseUrl, serviceRoleKey);

  if (
    requestBody.action === "history" ||
    requestBody.action === "test" ||
    requestBody.action === "get_settings" ||
    requestBody.action === "update_settings"
  ) {
    const admin = await authenticateAdmin(request, supabaseUrl, serviceRoleKey);
    if (!admin) {
      return jsonResponse({ error: "Admin authentication required" }, 401);
    }

    if (requestBody.action === "history") {
      const { data, error } = await supabase
        .from("lesson_alert_test_runs")
        .select(
          "id, scenario, recipient, status, attempts, note, error, subject, created_at, completed_at",
        )
        .order("created_at", { ascending: false })
        .limit(32);
      if (error) {
        console.error("Failed to load alert test history", error);
        return jsonResponse({ error: "Failed to load test history" }, 500);
      }
      return jsonResponse({ runs: data ?? [] });
    }

    if (requestBody.action === "get_settings") {
      const { data, error } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", "lesson_alerts_enabled")
        .maybeSingle();
      if (error) {
        console.error("Failed to load lesson alert settings", error);
        return jsonResponse({ error: "Failed to load alert settings" }, 500);
      }
      return jsonResponse({
        enabledAlertTypes: normalizeEnabledAlertTypes(data?.value),
      });
    }

    if (requestBody.action === "update_settings") {
      const requestedTypes = requestBody.enabledAlertTypes;
      if (
        !Array.isArray(requestedTypes) ||
        requestedTypes.some(
          (type) =>
            typeof type !== "string" ||
            !LIVE_ALERT_TYPES.includes(type as AlertType),
        )
      ) {
        return jsonResponse({ error: "Invalid enabled alert types" }, 400);
      }
      const enabledAlertTypes = normalizeEnabledAlertTypes(requestedTypes);
      const { error } = await supabase.from("app_settings").upsert(
        {
          key: "lesson_alerts_enabled",
          value: enabledAlertTypes,
          description: "Alert types enabled for operational lesson emails",
          updated_at: new Date().toISOString(),
        },
        { onConflict: "key" },
      );
      if (error) {
        console.error("Failed to update lesson alert settings", error);
        return jsonResponse({ error: "Failed to save alert settings" }, 500);
      }
      return jsonResponse({ enabledAlertTypes });
    }

    const scenario = requestBody.scenario;
    if (!scenario || !TEST_SCENARIOS.includes(scenario as TestScenario)) {
      return jsonResponse({ error: "Unknown alert test scenario" }, 400);
    }
    const smtpUsername = Deno.env.get("SMTP_USERNAME");
    const smtpPassword = Deno.env.get("SMTP_PASSWORD");
    const smtpFrom = Deno.env.get("SMTP_FROM");
    if (!smtpUsername || !smtpPassword || !smtpFrom) {
      return jsonResponse({ error: "Missing SMTP configuration" }, 500);
    }

    const { data: run, error: insertError } = await supabase
      .from("lesson_alert_test_runs")
      .insert({
        scenario,
        recipient: RECIPIENT,
        requested_by: admin.id,
        status: "sending",
      })
      .select("id")
      .single();
    if (insertError || !run) {
      console.error("Failed to record alert test run", insertError);
      return jsonResponse({ error: "Could not start alert test" }, 500);
    }

    const fixture = testFixture(scenario as TestScenario);
    const alertType: AlertType =
      scenario === "email_delivery_retry_test"
        ? "lesson_reminder_15m"
        : (scenario as AlertType);
    const alert = alertContent(
      alertType,
      fixture.schedule,
      fixture.trackingPoint,
      Number(Deno.env.get("LESSON_ALERT_LOCATION_RADIUS_METERS")) ||
        DEFAULT_LOCATION_RADIUS_METERS,
      fixture.previousDetails,
    );
    const subject = `[TEST: ${scenario}] InLane lesson alert: ${alert.subject}`;
    const html = `<div style="padding:12px;background:#fff7d6;border:1px solid #eab308;margin-bottom:16px"><strong>TEST EMAIL</strong> — simulated scenario; no real lesson was changed.</div>${alert.html}`;
    const retrySimulation = scenario === "email_delivery_retry_test";
    let attempts = 0;
    let lastError: string | null = null;
    let sent = false;

    for (let attempt = 1; attempt <= 3; attempt++) {
      attempts = attempt;
      const smtp = new SMTPClient({
        connection: {
          hostname: "smtp.gmail.com",
          port: 465,
          tls: true,
          auth: { username: smtpUsername, password: smtpPassword },
        },
      });
      try {
        if (retrySimulation && attempt < 3) {
          throw new Error(`Simulated transient delivery failure ${attempt}/2`);
        }
        await smtp.send({ from: smtpFrom, to: RECIPIENT, subject, html });
        sent = true;
        break;
      } catch (sendError) {
        lastError =
          sendError instanceof Error ? sendError.message : String(sendError);
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      } finally {
        try {
          await smtp.close();
        } catch (closeError) {
          console.warn("Failed to close alert test SMTP client", closeError);
        }
      }
    }

    const note = retrySimulation
      ? "Simulated two transient failures; the test email was sent on attempt 3."
      : null;
    const { error: finishError } = await supabase
      .from("lesson_alert_test_runs")
      .update({
        status: sent ? "sent" : "failed",
        attempts,
        note,
        error: sent ? null : lastError,
        subject,
        completed_at: new Date().toISOString(),
      })
      .eq("id", run.id);
    if (finishError) {
      console.error("Failed to update alert test history", finishError);
    }

    return jsonResponse({
      ok: sent,
      id: run.id,
      scenario,
      recipient: RECIPIENT,
      status: sent ? "sent" : "failed",
      attempts,
      note,
      error: sent ? null : lastError,
    });
  }

  const expectedSecret = Deno.env.get("LESSON_ALERT_CRON_SECRET");
  if (
    !expectedSecret ||
    request.headers.get("x-lesson-alert-secret") !== expectedSecret
  ) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  const { data: alertSettings, error: alertSettingsError } = await supabase
    .from("app_settings")
    .select("value")
    .eq("key", "lesson_alerts_enabled")
    .maybeSingle();
  if (alertSettingsError) {
    console.error("Failed to load lesson alert settings", alertSettingsError);
    return jsonResponse({ error: "Failed to load alert settings" }, 500);
  }
  const enabledAlertTypes = new Set(
    normalizeEnabledAlertTypes(alertSettings?.value),
  );

  const smtpUsername = Deno.env.get("SMTP_USERNAME");
  const smtpPassword = Deno.env.get("SMTP_PASSWORD");
  const smtpFrom = Deno.env.get("SMTP_FROM");
  if (!smtpUsername || !smtpPassword || !smtpFrom) {
    return jsonResponse({ error: "Missing SMTP configuration" }, 500);
  }

  const now = new Date();
  const { error: snapshotCleanupError } = await supabase
    .from("lesson_alert_snapshots")
    .delete()
    .lt(
      "captured_at",
      new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString(),
    );
  if (snapshotCleanupError) {
    console.error(
      "Failed to clean up lesson alert snapshots",
      snapshotCleanupError,
    );
  }
  const todayIndia = indiaDateString(indiaNow());
  const yesterdayIndia = indiaDateString(
    new Date(Date.now() + INDIA_OFFSET_MS - 24 * 60 * 60 * 1000),
  );
  const tomorrowIndia = indiaDateString(
    new Date(Date.now() + INDIA_OFFSET_MS + 24 * 60 * 60 * 1000),
  );
  const radiusMeters =
    Number(Deno.env.get("LESSON_ALERT_LOCATION_RADIUS_METERS")) ||
    DEFAULT_LOCATION_RADIUS_METERS;

  const { data, error } = await supabase
    .from("Schedule")
    .select(
      "id, date, start_time, end_time, status, started_at, ended_at, isTentative, learner_id, instructor_id, Learner(name, phone, address_lat, address_lng, pick_up_location), Instructor(name, email, phone)",
    )
    .gte("date", yesterdayIndia)
    .lte("date", tomorrowIndia)
    .or("isTentative.is.null,isTentative.eq.false");

  if (error) {
    console.error("Failed to fetch today's lessons", error);
    return Response.json({ error: "Failed to fetch lessons" }, { status: 500 });
  }

  const schedules = (data ?? []) as unknown as ScheduleRow[];
  const due: DueAlert[] = [];
  if (enabledAlertTypes.has("lesson_changed_after_reminder")) {
    const snapshotRows = schedules
      .filter((schedule) => {
        const minutesUntilStart =
          (scheduleStartMs(schedule) - now.getTime()) / 60_000;
        return (
          schedule.status === "booked" &&
          minutesUntilStart > 0 &&
          minutesUntilStart <= 15
        );
      })
      .map((schedule) => ({
        event_key: `${schedule.id}:lesson_reminder_15m:${schedule.date}T${schedule.start_time}`,
        schedule_id: schedule.id,
        details: scheduleSnapshot(schedule),
        captured_at: now.toISOString(),
      }));
    if (snapshotRows.length > 0) {
      const { error: snapshotInsertError } = await supabase
        .from("lesson_alert_snapshots")
        .upsert(snapshotRows, {
          onConflict: "event_key",
          ignoreDuplicates: true,
        });
      if (snapshotInsertError) {
        console.error(
          "Failed to save lesson alert snapshots",
          snapshotInsertError,
        );
      }
    }
  }

  for (const schedule of schedules) {
    const minutesUntilStart =
      (scheduleStartMs(schedule) - now.getTime()) / 60_000;
    const minutesAfterEnd = (now.getTime() - scheduleEndMs(schedule)) / 60_000;
    const isBooked = schedule.status === "booked";
    const isOngoing = schedule.status === "ongoing";
    const isCompleted = schedule.status === "completed";

    if (
      isBooked &&
      minutesUntilStart > 0 &&
      minutesUntilStart <= 15 &&
      schedule.instructor_id
    ) {
      due.push({ schedule, type: "lesson_reminder_15m" });
    }
    if (
      isBooked &&
      minutesUntilStart > 0 &&
      minutesUntilStart <= 15 &&
      (!schedule.instructor_id ||
        !schedule.Instructor?.email ||
        !schedule.Instructor?.phone)
    ) {
      due.push({ schedule, type: "lesson_assignment_issue_15m" });
    }
    if (isBooked && minutesUntilStart <= -3 && minutesUntilStart > -5) {
      due.push({ schedule, type: "lesson_start_missing_3m" });
    }
    if (isBooked && minutesUntilStart <= -5 && minutesUntilStart > -10) {
      due.push({ schedule, type: "lesson_start_missing_5m" });
    }
    if (isBooked && !schedule.started_at && minutesUntilStart <= -15) {
      due.push({ schedule, type: "lesson_start_missing_15m" });
    }
    if (minutesUntilStart <= -10 && (isBooked || isOngoing)) {
      const { data: points, error: trackingError } = await supabase
        .from("lesson_tracking")
        .select("latitude, longitude, captured_at, type")
        .eq("schedule_id", schedule.id)
        .order("captured_at", { ascending: true })
        .limit(1000);
      if (trackingError)
        console.error(
          "Failed to fetch lesson start location",
          schedule.id,
          trackingError,
        );
      const trackingPoints = (points ?? []) as TrackingPoint[];
      const startPoint = trackingPoints.find((point) => point.type === "start");
      if (isBooked) {
        due.push({
          schedule,
          type: "lesson_start_escalation_10m",
          trackingPoint: startPoint,
        });
        if (!startPoint) {
          due.push({ schedule, type: "lesson_start_location_missing_10m" });
        }
      } else if (
        !startPoint ||
        schedule.Learner?.address_lat == null ||
        schedule.Learner?.address_lng == null
      ) {
        due.push({
          schedule,
          type: "lesson_location_missing_10m",
          trackingPoint: startPoint,
        });
      } else if (
        schedule.Learner?.address_lat != null &&
        schedule.Learner?.address_lng != null &&
        distanceMeters(
          Number(startPoint.latitude),
          Number(startPoint.longitude),
          Number(schedule.Learner.address_lat),
          Number(schedule.Learner.address_lng),
        ) > radiusMeters
      ) {
        due.push({
          schedule,
          type: "lesson_location_far_10m",
          trackingPoint: startPoint,
        });
      }

      if (
        isOngoing &&
        now.getTime() < scheduleEndMs(schedule) + 5 * 60_000 &&
        trackingPoints.length > 0
      ) {
        const latestPoint = trackingPoints.reduce((latest, point) =>
          Date.parse(point.captured_at) > Date.parse(latest.captured_at)
            ? point
            : latest,
        );
        if (Date.parse(latestPoint.captured_at) <= now.getTime() - 5 * 60_000) {
          due.push({
            schedule,
            type: "lesson_tracking_stalled_5m",
            trackingPoint: latestPoint,
          });
        }
      }
    }

    if (
      schedule.started_at &&
      ["ongoing", "completed"].includes(String(schedule.status)) &&
      Date.parse(schedule.started_at) >= scheduleStartMs(schedule) + 5 * 60_000
    ) {
      due.push({ schedule, type: "lesson_start_late_5m" });
    }

    if (minutesAfterEnd >= 5 && isOngoing) {
      due.push({ schedule, type: "lesson_end_missing_5m" });
    }
    if (minutesAfterEnd >= 5 && isBooked) {
      due.push({ schedule, type: "lesson_still_not_started_end" });
    }
    if (
      minutesAfterEnd >= 5 &&
      isCompleted &&
      (!schedule.started_at || !schedule.ended_at)
    ) {
      due.push({ schedule, type: "lesson_completed_without_otp" });
    }
    if (
      isCompleted &&
      schedule.started_at &&
      schedule.ended_at &&
      Date.parse(schedule.ended_at) - Date.parse(schedule.started_at) <=
        scheduleEndMs(schedule) - scheduleStartMs(schedule) - 15 * 60_000
    ) {
      due.push({ schedule, type: "lesson_ended_early" });
    }
  }

  // Delivered reminders and silent snapshots let us detect changes after the
  // 15-minute reminder point even when reminder emails are disabled.
  const { data: reminderLogs, error: reminderLogError } = await supabase
    .from("lesson_alert_log")
    .select("event_key, schedule_id, alert_type, details, sent_at")
    .eq("alert_type", "lesson_reminder_15m")
    .eq("status", "sent")
    .gte(
      "sent_at",
      new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
    );
  if (reminderLogError) {
    console.error("Failed to load sent lesson reminders", reminderLogError);
  }
  const { data: snapshots, error: snapshotsError } = await supabase
    .from("lesson_alert_snapshots")
    .select("event_key, schedule_id, details")
    .gte(
      "captured_at",
      new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(),
    );
  if (snapshotsError) {
    console.error("Failed to load lesson alert snapshots", snapshotsError);
  }
  const baselines = new Map<
    string,
    { event_key: string; schedule_id: number; details: Record<string, unknown> }
  >();
  for (const log of (reminderLogs ?? []) as unknown as AlertLogRow[]) {
    if (log.details) {
      baselines.set(log.event_key, {
        event_key: log.event_key,
        schedule_id: log.schedule_id,
        details: log.details,
      });
    }
  }
  for (const snapshot of snapshots ?? []) {
    if (snapshot.details && !baselines.has(snapshot.event_key)) {
      baselines.set(snapshot.event_key, {
        event_key: snapshot.event_key,
        schedule_id: snapshot.schedule_id,
        details: snapshot.details as Record<string, unknown>,
      });
    }
  }
  const baselineRows = [...baselines.values()];
  if (baselineRows.length) {
    const reminderIds = [
      ...new Set(baselineRows.map((row) => row.schedule_id)),
    ];
    const { data: changedSchedules, error: changedSchedulesError } =
      await supabase
        .from("Schedule")
        .select(
          "id, date, start_time, end_time, status, started_at, ended_at, isTentative, learner_id, instructor_id, Learner(name, phone, address_lat, address_lng, pick_up_location), Instructor(name, email, phone)",
        )
        .in("id", reminderIds);
    if (changedSchedulesError) {
      console.error(
        "Failed to inspect reminded schedules",
        changedSchedulesError,
      );
    } else {
      const scheduleById = new Map(
        ((changedSchedules ?? []) as unknown as ScheduleRow[]).map(
          (schedule) => [schedule.id, schedule],
        ),
      );
      for (const baseline of baselineRows) {
        const schedule = scheduleById.get(baseline.schedule_id);
        if (!schedule) continue;
        const previous = baseline.details;
        if (!previous.date || !previous.start_time) continue;
        const status = String(schedule.status ?? "").toLowerCase();
        const cancelled = ["cancelled", "canceled", "paused"].includes(status);
        const changed =
          String(previous.date ?? "") !== schedule.date ||
          String(previous.start_time ?? "") !== schedule.start_time ||
          String(previous.instructor_id ?? "") !==
            String(schedule.instructor_id ?? "");
        if (cancelled || changed) {
          due.push({
            schedule,
            type: "lesson_changed_after_reminder",
            previousDetails: previous,
            eventKey: `${schedule.id}:lesson_changed_after_reminder:${baseline.event_key}`,
          });
        }
      }
    }
  }

  const dueEventKeys = new Set(
    due.map(
      (item) =>
        item.eventKey ??
        `${item.schedule.id}:${item.type}:${item.schedule.date}T${item.schedule.start_time}`,
    ),
  );
  const { data: failedLogs, error: failedLogsError } = await supabase
    .from("lesson_alert_log")
    .select(
      "event_key, schedule_id, alert_type, details, sent_at, attempts, updated_at",
    )
    .eq("status", "failed")
    .lt("attempts", 3)
    .lt("updated_at", new Date(now.getTime() - 60_000).toISOString());
  if (failedLogsError) {
    console.error("Failed to load lesson email retries", failedLogsError);
  } else if (failedLogs?.length) {
    const retryRows = failedLogs as unknown as AlertLogRow[];
    const retryIds = [...new Set(retryRows.map((log) => log.schedule_id))];
    const { data: retrySchedules, error: retrySchedulesError } = await supabase
      .from("Schedule")
      .select(
        "id, date, start_time, end_time, status, started_at, ended_at, isTentative, learner_id, instructor_id, Learner(name, phone, address_lat, address_lng, pick_up_location), Instructor(name, email, phone)",
      )
      .in("id", retryIds);
    if (retrySchedulesError) {
      console.error(
        "Failed to load schedules for email retries",
        retrySchedulesError,
      );
    } else {
      const retryScheduleById = new Map(
        ((retrySchedules ?? []) as unknown as ScheduleRow[]).map((schedule) => [
          schedule.id,
          schedule,
        ]),
      );
      for (const log of retryRows) {
        if (dueEventKeys.has(log.event_key)) continue;
        const schedule = retryScheduleById.get(log.schedule_id);
        const subject = log.details?.retry_subject;
        const html = log.details?.retry_html;
        if (
          !schedule ||
          typeof subject !== "string" ||
          typeof html !== "string"
        )
          continue;
        due.push({
          schedule,
          type: log.alert_type,
          eventKey: log.event_key,
          retryContent: { subject, html },
        });
        dueEventKeys.add(log.event_key);
      }
    }
  }

  const enabledDue = due.filter((item) => enabledAlertTypes.has(item.type));
  const smtp = new SMTPClient({
    connection: {
      hostname: "smtp.gmail.com",
      port: 465,
      tls: true,
      auth: { username: smtpUsername, password: smtpPassword },
    },
  });

  const results = { due: enabledDue.length, sent: 0, skipped: 0, failed: 0 };
  try {
    for (const item of enabledDue) {
      const eventKey =
        item.eventKey ??
        `${item.schedule.id}:${item.type}:${item.schedule.date}T${item.schedule.start_time}`;
      const { data: claimed, error: claimError } = await supabase.rpc(
        "claim_lesson_alert",
        {
          p_event_key: eventKey,
          p_schedule_id: item.schedule.id,
          p_alert_type: item.type,
        },
      );
      if (claimError) {
        console.error("Failed to claim lesson alert", eventKey, claimError);
        results.failed += 1;
        continue;
      }
      if (!claimed) {
        results.skipped += 1;
        continue;
      }

      const content =
        item.retryContent ??
        alertContent(
          item.type,
          item.schedule,
          item.trackingPoint,
          radiusMeters,
          item.previousDetails,
        );
      if (item.retryContent) {
        content.html = content.html.replace(
          "</dl>",
          `<dt><strong>Customer phone</strong></dt><dd>${escapeHtml(item.schedule.Learner?.phone || "Not available")}</dd></dl>`,
        );
      }
      try {
        const lessonDateTime = `${item.schedule.date} ${formatTime(
          item.schedule.start_time,
        )}`;
        await smtp.send({
          from: smtpFrom,
          to: RECIPIENT,
          subject: [
            `InLane lesson alert: ${content.subject}`,
            `Lesson #${item.schedule.id}`,
            lessonDateTime,
          ].join(" | "),
          html: content.html,
        });
        await supabase.rpc("finish_lesson_alert", {
          p_event_key: eventKey,
          p_status: "sent",
          p_error: null,
          p_details: scheduleSnapshot(item.schedule),
        });
        results.sent += 1;
      } catch (sendError) {
        const message =
          sendError instanceof Error ? sendError.message : String(sendError);
        console.error("Lesson alert email failed", eventKey, message);
        await supabase.rpc("finish_lesson_alert", {
          p_event_key: eventKey,
          p_status: "failed",
          p_error: message,
          p_details: {
            ...scheduleSnapshot(item.schedule),
            retry_subject: content.subject,
            retry_html: content.html,
          },
        });
        results.failed += 1;
      }
    }
  } finally {
    await smtp.close();
  }

  return jsonResponse(results);
});
