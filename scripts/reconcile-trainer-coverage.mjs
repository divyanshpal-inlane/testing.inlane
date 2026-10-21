// LOCAL, read-only audit. Never invokes the search Edge Function: that action
// can persist an escalation. Read the existing RPC snapshots and run the SAME
// pure matcher/classifier used by the app, without assignments or notifications.
import { bundleRules } from "./build-trainer-reallocation.mjs";
import { LOCAL_DB, sql } from "./phase0-local.mjs";

if (process.argv.slice(2).some((arg) => !["--json", "--check"].includes(arg)))
  throw new Error(
    "Only --json/--check are supported; this audit never applies changes",
  );
const rules = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const read = (query) => {
  const line = sql(LOCAL_DB, query, { readOnly: true })
    .split(/\r?\n/)
    .find((value) => value.startsWith("{"));
  if (!line) throw new Error("Local read returned no JSON");
  return JSON.parse(line);
};
const baseline = read(`SELECT jsonb_build_object(
  'at',now(),'today',(now() AT TIME ZONE 'Asia/Kolkata')::date,
  'projections',(SELECT jsonb_agg(public.get_trainer_reallocation_progress(id_instructor)) FROM public."Instructor")
);`);
const now = new Date(baseline.at);
const contexts = baseline.projections.map((p) => ({
  ...rules.buildCoverageProgress(
    rules.affectedLearners(p.coverage, now),
    p,
    now,
  ),
  cases: p.coverage.cases ?? [],
}));
const initial = rules.coverageQueueRows(contexts);
const ids = [
  ...new Set(
    initial.flatMap((row) =>
      row.item.coverageStatus === "reallocated"
        ? []
        : row.item.schedules
            .filter((s) => !row.item.unconfirmedScheduleIds?.includes(s.id))
            .map((s) => s.id),
    ),
  ),
];
const recordIds = [
  ...new Set(
    initial.flatMap((row) =>
      row.item.coverageStatus === "reallocated"
        ? []
        : row.item.schedules.map((s) => s.id),
    ),
  ),
];
if (!recordIds.every(Number.isSafeInteger))
  throw new Error("Invalid local class identity");
// Verify the projection against persisted records, not another copy of the
// projected list. Read only scheduling identity/state, never OTP/contact data.
const recordFields = [
  "id",
  "learner_id",
  "instructor_id",
  "date",
  "start_time",
  "end_time",
  "status",
  "isTentative",
  "started_at",
  "ended_at",
  "pause_reason",
  "course_id",
  "lesson_id",
  "enrollment_id",
];
const snapshots = recordIds.length
  ? (read(`SELECT jsonb_build_object('snapshots',jsonb_agg(jsonb_build_object(
  'id',s.id,'snapshot',public.get_trainer_reallocation_context(s.id,'${baseline.today}'::date),
  'record',jsonb_build_object(${recordFields.map((field) => `'${field}',s."${field}"`).join(",")})
))) FROM public."Schedule" s WHERE s.id IN (${recordIds.join(",")});`)
      .snapshots ?? [])
  : [];
const currentRecords = new Map(snapshots.map((s) => [s.id, s.record]));
const recordMismatches = initial.flatMap((row) =>
  row.item.schedules.flatMap((schedule) => {
    if (row.item.coverageStatus === "reallocated") return [];
    const record = currentRecords.get(schedule.id);
    const fields = record
      ? recordFields.filter(
          (field) => (schedule[field] ?? null) !== (record[field] ?? null),
        )
      : ["missing_schedule"];
    return fields.length ? [{ scheduleId: schedule.id, fields }] : [];
  }),
);
const searches = new Map(
  snapshots
    .filter(({ id }) => ids.includes(id))
    .map(({ id, snapshot }) => [
      id,
      rules.findReplacements(snapshot.context, now),
    ]),
);
const rows = rules.coverageQueueRows(contexts, searches);
const count = (view) =>
  new Set(
    rows
      .filter((row) => rules.inCoverageView(row, view))
      .map((row) => row.item.learner.id),
  ).size;
const classes = rows.flatMap((row) =>
  row.item.schedules.map((s) => {
    const search = searches.get(s.id);
    const snapshot = snapshots.find((p) => p.id === s.id)?.snapshot.context;
    return {
      learner: row.item.learner.name,
      learnerId: row.item.learner.id,
      source: row.context.instructor.name,
      sourceId: row.context.instructor.id_instructor,
      scheduleId: s.id,
      date: s.date,
      time: `${s.start_time}–${s.end_time}`,
      state:
        row.item.coverageStatus === "reallocated"
          ? "reallocated"
          : row.pendingSchedules.some((c) => c.id === s.id)
            ? "pending"
            : row.noReplacementSchedules.some((c) => c.id === s.id)
              ? "no_replacement"
              : "unclassified",
      candidates: search?.candidates.length ?? null,
      eligibleInstructors:
        search?.candidates.map((i) => ({ id: i.id, name: i.name })) ?? [],
      evidenceDates: snapshot?.evidence_dates ?? [],
      complete: search?.marketSearchComplete ?? null,
      reasons: search?.reasons ?? {},
      caseStatus: snapshot?.active_case?.status ?? null,
      enrollment: snapshot?.enrollment ?? null,
      remainingClasses:
        snapshot?.learner.remaining_classes ??
        row.item.learner.remaining_classes,
      preferences: snapshot?.preferences ?? [],
      availabilitySource: search?.availabilitySource ?? null,
      transmission:
        snapshot?.learner.coverage_preferences?.transmission ?? null,
      languages: snapshot?.learner.coverage_preferences?.languages ?? [],
    };
  }),
);
const affectedIds = new Set(rows.map((row) => row.item.learner.id));
const statusSets = ["pending", "no_replacement", "reallocated"].map(
  (view) =>
    new Set(
      rows
        .filter((row) => rules.inCoverageView(row, view))
        .map((row) => row.item.learner.id),
    ),
);
const report = {
  database: "verified local Docker / postgres, BEGIN READ ONLY",
  at: baseline.at,
  learners: Object.fromEntries(
    ["affected", "pending", "no_replacement", "reallocated", "stuck"].map(
      (view) => [view, count(view)],
    ),
  ),
  classes: Object.fromEntries(
    [
      "affected",
      "pending",
      "no_replacement",
      "reallocated",
      "unclassified",
    ].map((state) => [
      state,
      state === "affected"
        ? classes.length
        : classes.filter((s) => s.state === state).length,
    ]),
  ),
  unclassifiedLearners: [
    ...new Set(
      classes.filter((s) => s.state === "unclassified").map((s) => s.learnerId),
    ),
  ].length,
  unrepresentedLearners: [...affectedIds].filter(
    (id) => !statusSets.some((set) => set.has(id)),
  ),
  overlappingLearners: [...affectedIds].filter(
    (id) => statusSets.filter((set) => set.has(id)).length > 1,
  ),
  distinctClassCount: new Set(classes.map((s) => s.scheduleId)).size,
  recordVerification: {
    checked: recordIds.length,
    mismatches: recordMismatches,
    // This validates the local source only. It cannot certify equality with a
    // different database or claim that a local snapshot is up to date.
    source: "local Schedule table; not a production comparison",
  },
  records: classes,
};
console.log(JSON.stringify(report, null, 2));
if (
  process.argv.includes("--check") &&
  (report.classes.unclassified > 0 ||
    report.unrepresentedLearners.length > 0 ||
    report.recordVerification.mismatches.length > 0)
)
  process.exitCode = 1;
