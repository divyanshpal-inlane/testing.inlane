# Trainer coverage: direct Operations reallocation

## Current flow

Instructor Management → the existing Instructor Polygon Map (`/admin/instructor-zone-map`) identifies affected learners. Operations can choose a learner/class and immediately view eligible replacement instructors and their available slots. **No learner instructor-choice request, response deadline or approval is collected or required**, in-app or over WhatsApp/Heltar.

- **Affected Learners** is the overview: current affected learners plus learners with verified completed reassignments from that source.
- **Reallocation Pending** shows learners with remaining affected classes, including partial reassignments and existing assignments not yet confirmed. No learner response is required.
- **Reallocated** shows learners with no remaining affected class and a committed reassignment backed by a real scheduled class with the audited new instructor. Merely choosing a candidate, viewing slots, an audit label or a failed booking does not complete reallocation.
- Instructor-specific **Affected Learners** remains scoped to that instructor. Queue and no-replacement views reuse the same context/cache and map highlighting.
- Flow: **affected learner selected → eligible nearby instructors (top 3, plus remaining below) → instructor's available slots → mandatory Reason → Reschedule Class**, with back navigation at every step. Selecting a candidate or a slot only updates local UI state; nothing is written until **Reschedule Class** is clicked, and it stays disabled until an instructor, a slot and a reason are all set.
- Clicking Reschedule Class reuses the existing eligibility/ranking/availability engine and the existing atomic, audited `assign_trainer_slot` commit path (the same one every other reallocation route uses) - no duplicate API, table or booking logic. A successful commit refreshes the existing coverage/scheduling caches so the learner reflects **Reallocated** only once a real `Schedule` row and audit event exist; a rejected commit (stale class, slot taken, concurrent booking) leaves the learner Pending with the server's validation message. No automatic assignment, worker, cron, learner approval or messaging flow is introduced.
- Polygon editing, rough/verified modes, status/search/location filters and dirty-state protection are preserved.

### Learner search in all four sections

**Affected Learners**, **Reallocation Pending**, **Reallocated**
and **No Replacement Found** share a learner-name search input that filters
**immediately as Support types**, like the polygon map's instructor filter.
The input fills the row: there is no separate Search button, and the clear
control sits inside the field without shrinking it. Matches are trimmed,
case-insensitive partial names; no Enter press is required. Deleting text updates
results immediately, and an empty input or **Clear learner search** restores the list. Search filters only that
section's existing qualified rows, without new API calls or changes to section
counts, eligibility, class selection, assignment or history. No matches have a
separate message from a genuinely empty section. Opening a learner and returning
preserves the search; changing section or instructor scope clears it. Polling
continues to refresh the underlying list, so removed learners cannot linger in
search results.

## Phase 1 - detect unavailable trainers

The existing affected/reallocation flow detects three independent causes:

- Status `inactive`, `on_break`, `suspended` or `offboarded`. `active` alone never triggers detection; an Active trainer can still qualify through incidents or approved leave.
- At least **3 committed reschedule events** for the same learner–original-trainer pair, counted from Phase 0 `schedule_change_event`. Both ordinary and reassignment-with-time-change events count against the outgoing trainer. Requests, retries/no-op writes, tentative edits, unpaid booking-slot changes and another learner/trainer's history do not manufacture counts.
- At least **1 explicitly trainer-attributed missed class**: an existing Phase 0 outcome with instructor responsibility, or a non-dismissed existing instructor no-show report whose immutable Phase 0 class snapshot identifies that pair. Automatic missed/unknown-cause outcomes and learner-caused misses never imply trainer fault. Null legacy snapshots cannot establish historical blame. A future no-show report does not count before its class.

`trainer_coverage_signals(uuid)` derives the incident thresholds once from existing records. Both existing context RPCs and the completion projection consume it; discovery and replacement matching read the same pair-scoped signal. There are no new tracking tables, counter writes, automatic assignments, notifications or background workers. Current assignment remains authoritative in `Schedule`, and the existing enabled-learner, paid/active-enrollment and genuine future-class qualification remains intact; no unscheduled placeholder class is invented.

The new statuses are supported by the existing status selector, confirmation and polygon-map visibility controls. Instructor Management's list filter chips show only **All / Active / On Break / Inactive**; Suspended/Offboarded chips and their count requests are hidden there. Old links to those hidden filters fall back to All while preserving other URL filters. Stored statuses and coverage detection are unchanged. Existing On Break booking semantics outside this detection flow are unchanged. Status/no-show mutations invalidate coverage/search caches; the existing 20-second on-demand polling also catches changes made elsewhere. Approved-leave overlap remains an independent OR path, not a replacement for status/incident detection. Dismissal removes a no-show signal without deleting its history. Reactivation removes status-only detection and closes the old incident window; new qualifying incidents and independent current approved leave remain detectable.

```bash
node scripts/apply-local-phase1-detection.mjs          # guarded local inspection only
node scripts/apply-local-phase1-detection.mjs --apply  # local metadata only, with backup and locked record hashes
node tests/trainer-reallocation/detection-db.mjs       # installed-schema clone, synthetic Phase 0 commits/reports
```

Migration `20261018100000_phase1_trainer_coverage_detection.sql` expands the existing status CHECK, adds private read helpers/source index and narrowly patches the existing coverage/context/completion RPC bodies while preserving security/ACLs and other logic. It never replays Phase 0 or updates instructor, learner, class, incident or payment records. Production deployment/application is not part of this local work.

## Instructor discovery: the whole roster

The Affected Learners instructor picker lists **every active, non-backup instructor**, like the Reschedule Requests picker, instead of only the first successful radius stage. It is an opt-in mode of the shared engine (`findTrainerReplacements(..., { broad: true })`, exposed as `findAllInstructorReplacements()`), so the instructor-leave flow and Manual Recovery keep their existing strict behaviour.

**What the search does**

- Searches the 3, 5 and 8 km stages together and never stops at the first match. `searchedRadii` is always `[3, 5, 8]` (or the configured stages) and `stage` is `"service-area"`.
- Lists each instructor once. The learner-window search and the unchanged-class-time search are merged per instructor (`withSameTimeOptions`), so nobody is duplicated and the slots are the union.
- Adds no new request: the existing `search` action and the existing `Instructor` read now also return `areas` for the picker label (one read, in batches of at most 60 ids).

**Filters removed from discovery and eligibility** (and not re-added in another layer of the search): verified service-area polygon, vehicle details, transmission and language preference, and the two-wheeler "cannot be verified" stop. A missing pickup location no longer hides everyone; it only leaves distance and badges blank.

**Checks that remain (unchanged):** company-backup exclusion, a mandatory gender requirement, payment / enrollment / class eligibility, full-duration availability inside the learner's selected windows, bookings and the travel buffer, unavailability and imported calendar events, daily capacity, learner unavailability and the consecutive / two-hour rules, and the fresh re-match plus the assignment RPC on every save. Active/enabled status and approved leave are judged **at the affected class time** rather than "currently active" — see the next section.

**Listed is not assignable.** An instructor who cannot take the class right now (a scheduling conflict, daily capacity reached, or a Phase 0 calendar/unavailability restriction) is still listed, but with **no slots** and `unassignableReasons`. An instructor who is not eligible **at the affected class time** (inactive, on break, or on approved leave covering it) is not listed at all — see below. The picker shows the reason when a listed-but-blocked instructor is selected, nothing can be selected or sent for them, and the server refuses a forged slot. Only an instructor with a real slot counts as a replacement option: the queue, the No Replacement case, the map highlight, the legacy list and the bulk suggestion all use `slots.length > 0`.

**Ordering** (distance, then workload and name, inside each group): 1) within 3 km, 2) within 5 km, 3) within 8 km, 4) other instructors inside a verified service area, 5) everyone else. Unknown locations sort last in their group and are never given a fabricated distance.

**Badges** (`instructor-label.ts`): **Matching Area** when the pickup is inside the instructor's verified, non-rough polygon; **Matching Radius** when the instructor's base is within the 3 / 5 / 8 km search (the stage is kept in `radiusKm`, not repeated). Each badge appears at most once, in the order Area then Radius (both when both apply, as in Reschedule Requests); neither means just the name and the distance. The label is "Name (areas)", falling back to a shortened registered address.

**No Replacement Found.** A learner is No Replacement only when the roster check completed and _nobody_ has an assignable slot (everyone is busy, on leave, at capacity or inactive). It is never decided by polygon, vehicle, transmission or language. Pending means at least one instructor has a real slot. The original case, Manual Recovery (Manual Override / Reschedule) and audit history are unchanged.

## Database assignment validation matches broad discovery

The standard Trainer Reallocation assignment (the `reschedule` action on an Affected Learner) now accepts an instructor discovered by the broad search — outside the polygon, or with a vehicle / transmission / language mismatch — **provided every mandatory check still passes**. The mandatory checks (company-backup exclusion, mandatory gender, payment, full-duration availability, bookings/buffer, leave/calendar, daily capacity, learner constraints) are unchanged and independently re-checked by the database on every save.

**How:** `phase0_assignment_rejection(p_schedule, p_instructor, p_automatic, p_affected)` (`20261013121000_phase0_scheduling_rpcs.sql`) gained a 4th, optional argument. `p_affected` is NULL for every existing caller (instructor leave replacement, Manual Recovery, Reschedule Requests) and they are validated exactly as before: current status only, and the service-area / vehicle / transmission / language checks all still apply. Only the standard reallocation assignment supplies it, which (a) judges the instructor **at the affected class time** instead of by current status (next section), and (b) skips the service-area / vehicle / transmission / language checks — the two-wheeler "cannot be verified" stop is part of the same skipped group. `assign_trainer_slot` itself **keeps its original 9-argument signature** (other migrations and local scripts patch/hash it by that exact signature); the standard flow is flagged through a new, separate, service-only entry point, `assign_trainer_slot_standard`, which sets a transaction-local flag and calls `assign_trainer_slot` — same locks, same fresh-fingerprint re-check, same audit trail, same everything else. The Edge function calls `assign_trainer_slot_standard` only for the standard `reschedule` action; every other action (Manual Recovery's `escalationReschedule`, `overrideAssign`) is unchanged and still calls `assign_trainer_slot` directly. If the database does not yet have `assign_trainer_slot_standard` (not deployed), the Edge function falls back to the original `assign_trainer_slot` — the pre-existing strict validation, never anything weaker.

A refusal the backend still enforces (for example a company-backup instructor, a mandatory gender mismatch, or an instructor made unavailable between discovery and save) is never swallowed: the Edge function turns the refusal code into a plain-language reason (and returns the `reason` code itself).

## Instructor eligibility at the affected class time

Eligibility for the standard reallocation flow (discovery _and_ assignment) is judged at the **affected class's own date/time**, not by the instructor's current status. This matters because an instructor's status changes over time and the affected class may be days or weeks away.

**What the existing data can say about the future.** `Instructor.status`/`enabled` describe the instructor **now**; `instructor_status_log` (written by an existing trigger on every status change) is a history of **past** changes. Neither records a **future** status, and a return date is never assumed from the mere passage of time — an instructor who is currently On Break or Inactive, with nothing recorded, stays **excluded** no matter how far away the class is.

**The new source of truth**, added by this task: `instructor_status_schedule` (a new table — instructor, `effective_at` timestamptz, `new_status`, who recorded it, when). A row is honoured only if no _real_ status change (in `instructor_status_log`) has happened since it was recorded — so a later manual change always overrides a stale recorded return. Reading it is internal only (no grants to `anon`/`authenticated`); Operations has no UI for it yet, so in practice every instructor is still judged by current status until rows start being recorded through some other process (a script, or a future UI). This is a conservative, additive change: with zero rows in the table, behaviour is identical to "current status, except an instructor made active by database update takes effect immediately" — nothing is assumed that was not true before.

**The rule**, implemented by three new, access-restricted SQL functions:

- `trainer_status_at(instructor, instant)`: the latest applicable recorded change at or before that instant, otherwise the current status (`enabled=false` counts as inactive, as elsewhere).
- `trainer_available_at_class_time(instructor, date, start, end)`: **true** only if the instructor is confirmed `active` at the start of the class **and** no recorded change away from `active` lands strictly inside it (a change landing exactly at the end does not count — the class has already finished), **and** no **approved** leave overlaps any part of the class (pending/rejected/cancelled leave never count; leave without usable hours is treated as overlapping; there is no travel buffer here — the buffer is the existing, separate per-slot scheduling check).
- `trainer_recorded_status_changes(instructor)`: the helper the other two share, filtering out superseded rows.

An instructor who fails this check is **excluded from the picker entirely** (not listed with no slots) — this is Scenarios A and C of the requirement: a currently-active instructor who will be inactive/on-break/on-leave at the class is never shown, and a currently-inactive/on-break instructor confirmed active throughout the class **is** shown (Scenario B), with real slots.

**Where it is wired in:** `get_trainer_reallocation_context()` now also returns `available_at_class_time` and `status_at_class` per instructor (part of the payload, so a change to either changes the context fingerprint the assignment re-checks). The TypeScript engine's broad-discovery mode (`findAllInstructorReplacements`) reads that flag when present and falls back to "currently active, no approved leave overlapping the class" when it is absent (an older payload). `phase0_assignment_rejection`'s reallocation mode (`p_affected` set) uses `trainer_available_at_class_time` directly for both the affected class and the slot actually being assigned, so a status/leave change after discovery is independently caught at save time — a stale cached search can never assign someone who has since become unavailable. The strict matcher (instructor leave, Manual Recovery) is unaffected: it still judges by current status only, exactly as before.

## No Replacement Found is a tracking view

Because discovery now lists instructors outside the service area and matching radius, "no instructor at all" is rare. **No Replacement Found** therefore tracks learners with **no NEARBY assignable instructor**: nobody with a real slot who is inside a verified service area (Matching Area) or within the 3 / 5 / 8 km search (Matching Radius).

- Membership (`queue.ts`, `classHasNoNearbyReplacement`) is evaluated per class from the same complete roster search. A class with only far-away assignable instructors is listed here **and stays in Reallocation Pending**, where those instructors can still be assigned; the categories overlap, as before. A class with nobody assignable is listed here only.
- Incomplete or failed searches are never counted (they stay unverified), exactly as before.
- Opening a learner shows the existing read-only learner, affected class and original instructor details. The instructor dropdown, slot picker, assignment controls and Manual Recovery are not shown (`viewOnly` in `TrainerReallocationPanel`). Reallocation Pending and the instructor search are unchanged.
- No database change: the classification is derived on the client; the existing no-replacement case rows and migrations are untouched.

## No travel gap in Trainer Reallocation

A free time is never refused for the class-to-class **travel gap** (`instructor_gap_minutes`, 15 minutes in the local data). The affected class's own time and the learner's preferred windows are offered whenever the instructor has no overlapping class, leave, unavailability or calendar event, even when another learner's class ends exactly when this one starts. The engine's broad mode (`findTrainerReplacements(..., { broad: true })`) validates with the gap set to 0, and `phase0_assignment_rejection` does the same when `p_affected` is supplied (the standard reallocation path). Real overlaps still block. Every other flow (instructor-leave replacement, Reschedule Requests, Manual Recovery, the Sales Dashboard) keeps the gap.

## Reallocation Pending has one section: Reallocate

The "Standard replacement" / "Manual recovery" switch and the Manual Override / Reschedule resolution forms are gone from Reallocation Pending. Broad discovery already lists every active instructor, including those outside the service area or matching radius, so there is no separate manual path: pick an instructor and a slot, give the reason and use **Reallocate Class**. The backend still validates every save. No Replacement Found is view-only (above). The standalone resolution form remains only for non-request-style layouts.

## Phase 1 - coverage queue and eligible instructor discovery

- Search the existing map roster by name, full/partial trainer ID or status; the existing geographic filter and status switches remain available. Selecting a trainer retains its scoped learners/classes. Global queue discovery remains independent of display filters.
- The map calls canonical `findReplacements()` in its existing alternatives mode: show all eligible instructors at the first successful configured radius, then expand to the whole covering market if needed. There is no map-imposed three-trainer cutoff on the underlying search, and no same-appointment-only restriction when separate learner availability exists. Every returned candidate/interval must still pass real selected learner timing, instructor preferences, verified service area, status, leave/calendar, capacity, buffer, payment and overlap rules. Missing separate choices still use **only the exact persisted affected appointment**; no dates/times are invented to manufacture a match. Existing leave exact-slot matching is unchanged.
- Removed map actions `confirm`, `override` and `alternatives` return 410 without calling an assignment/override RPC, even for stale signed-in clients.

### Top 3 + remaining instructors, slot selection and Reschedule Class

The panel presents the already-ranked `findReplacements()` list as two groups, without inventing a second ranking algorithm:

- **3 or fewer** eligible instructors render as one "Available instructors" group.
- **More than 3** split into "Top 3 nearby instructors" (the first three entries of the existing distance-first/workload-tiebreaker ranking) and "Other eligible instructors" (the rest, still selectable).

Selecting an instructor opens its slots via the existing `ReplacementSlots` component, now with each slot individually clickable (`Select <date> · <time>`). Choosing a candidate or a slot never calls the backend by itself - it only updates local UI state. Once an instructor, a slot and a non-empty **Reason** (required, 1–480 characters) are all present, **Reschedule Class** becomes enabled. Clicking it sends a single `reschedule` action to the existing Edge function, which:

1. Re-validates the learner/class are still actionable (payment, enrollment, existing unfinished-acceptance and Phase 0 affected-pair checks - unchanged).
2. Re-validates the browser's `expected` class identity against the live `Schedule` row; a changed class is rejected (409).
3. Re-derives the ranked candidate/slot list server-side via `findReplacements()` and only accepts a slot that is still present in that fresh result - the browser cannot submit an invented or stale interval.
4. Calls the **existing** `assign_trainer_slot` RPC (the same atomic, audited, double-booking-safe commit path used by every other reallocation action) with a two-line reason: the catalog code on the first line, Support's free-text justification on the second, so both land in the Phase 0 audit trail.

A successful call invalidates the existing coverage/scheduling query keys, so the learner reloads from the committed `Schedule`/case data (never an optimistic UI flag) and appears under **Reallocated** once that evidence exists. A rejected call (stale class, slot no longer available, concurrent booking) surfaces the server's validation message and leaves the learner Pending. No new API, table or ranking logic was added; no learner-approval step was introduced.

**The list heading is "Eligible Replacement Instructors"** with no explanatory copy about how matching/ranking/radius search works internally. When no candidate is eligible, exactly one short line shows ("No eligible replacement instructor found.", or "Replacement eligibility could not be fully checked. Operations review required." for an incomplete market check) - the previous per-reason debug breakdown, duplicated escalation-status line, inline radius-search trace and "matching the exact saved class" note (duplicating the already-visible class selector) were removed as UI noise. The matcher, ranking, radius expansion and escalation recording are unchanged; only the on-screen text was simplified.

#### Paused (unpaid) classes are excluded automatically

A class cannot be `booked` against an unpaid enrollment in the first place (the existing `phase0_schedule_guard` trigger enforces this at write time). The remaining real scenario is a class that **was** valid and later had its enrollment's payment reversed/paused; `get_trainer_coverage`'s existing `phase0_payment_eligible(schedule)` filter re-checks this on every read and drops that schedule from the affected list. If every one of a learner's affected schedules becomes payment-ineligible, the learner is dropped from `learners` entirely (not just hidden with an empty schedule list); if only some are paused, only the still-eligible ones surface. No new payment/status field or duplicate check was added - this is the existing DB-level filter, exercised by new `operations-db.mjs` regression checks.

#### Multi-lesson learners stay Pending until every affected lesson is rescheduled

`buildCoverageProgress()` already recomputes completion per learner from committed audit/`Schedule` evidence (see "Completion is derived from committed records" below) - the Reschedule Class flow does not add a second completion rule. Each successful reschedule commits exactly one class; the learner stays in **Reallocation Pending** with the remaining affected lesson count shown ("N class(es) still need reallocation") until every originally affected lesson for that learner has real, committed replacement evidence, at which point the learner moves to **Reallocated** showing all of them. This is proven end-to-end (three real lessons, one/two/three rescheduled) in both the DB sandbox and a dedicated Playwright test.

#### A booked slot is never offered again

On a successful reschedule the panel resets the `trainer-replacements` query cache outright (`resetQueries`, not just `invalidateQueries`) in addition to the existing `schedulingQueryKeys` invalidation, so any subsequent candidate search - for this class or any other remaining affected class of the same or a different learner - is guaranteed to re-fetch from the database rather than serve a cached list. The actual exclusion itself is the **existing** double-booking check inside `findReplacements()`/`assign_trainer_slot` (shared-instructor-or-learner overlap), not a new rule; a DB regression check confirms a different affected learner's class needing the identical already-booked date/time no longer offers that instructor.

#### The selected slot is visually highlighted

`ReplacementSlots` marks the chosen slot with a highlighted background/ring and renders its button bold with a leading checkmark (`data-selected="true"`, `aria-pressed="true"`); selecting a different slot clears the previous highlight (only one slot is ever selected per candidate, since selection is a single value, not a set). The highlight persists while the Reason field is being filled in, since selecting a new slot is the only thing that changes it.

- Checking an affected class evaluates the full database roster, independent of map name/status/location filters. Search expands **3 → 5 → 8 km → the whole eligible market**; every replacement must still cover the pickup and satisfy the real class time/preferences and other constraints. A farther qualifying trainer prevents a No Replacement classification. Missing data, disabled configuration, an unsupported search horizon or a failed request are not completed empty market searches: they require Operations review instead.
- Only a **completed** whole-market check with zero eligible replacements records the learner in **No Replacement Found**, using the existing case and shared queue. The learner remains Affected/Pending until a real reassignment succeeds. Classification happens when the affected class is checked, not via a startup scan, new worker or automatic assignment.
- A valid affected class with no replacement is recorded once in existing `trainer_reallocation`/`trainer_reallocation_event` via service-only `mark_trainer_no_replacement`. Polling does not duplicate cases/events or reset age. Existing rejected/expired case status is preserved for recovery. No new case table/counter is introduced. A genuinely later incident after completed assignment opens a new episode while retaining its resolved case/history.

`coverageQueueRows` powers the four queue filters. Rejected/expired cases remain recoverable through the existing reallocation and No Replacement paths; there is no separate learner-risk list, SQL projection or risk/inactivity configuration. The original unapplied policy migration now seeds and validates only the reschedule-search and incident-detection settings. No rollback migration or cleanup job is required. Startup retains zero global Schedule reads; closing a view cancels pending query waits and queued requests.

**Reallocated opens the completed learner list directly; there is no History button or audit-log view in any learner section.** The former history displayed technical events, including failed `no_replacement` searches (`old trainer → Unknown` and internal rejection details). Those events are not completed assignments and must never populate Reallocated. Database audit/case records remain intact for diagnostics and accountability; only their Support-facing history UI was removed. The existing `buildCoverageProgress()` projection still requires a committed new-instructor assignment backed by the actual saved Schedule record, no remaining affected classes and no unfinished instructor confirmation. Partial, failed and merely selected replacements cannot count as completed. Learner cards/details show the saved new instructor and scheduled classes, retaining live learner search, loading, empty, error and Retry states.

**Task 7 (Trainer Coverage Dashboard) is excluded.** No new metric cards, dashboard counters or dashboard polling are implemented; the existing map/roster display remains unchanged.

**Coverage SLA reporting is removed.** No breach view, deadline calculations or duration configuration are used. Escalation cases and existing instructor-acceptance rules remain intact.

### Retained local operations metadata

```bash
node scripts/apply-local-phase1-operations.mjs          # inspection only
node scripts/apply-local-phase1-operations.mjs --apply  # guarded metadata, backup, locked record/settings hashes
node tests/trainer-reallocation/operations-db.mjs       # synthetic isolated clone, actual assignment/override/audit
```

Migrations `20261018220000_complete_phase1_coverage_operations.sql` and `20261018223000_preserve_completed_coverage_case_episodes.sql` extend existing functions/cases only, retaining existing function ownership, security and ACLs. Follow-up `20261019090000_remove_trainer_coverage_sla.sql` removes deadline calculations/settings projection without rewriting applied migrations or modifying business/settings records. They remain installed locally as historical/back-office metadata; the map no longer invokes the assignment/override helpers. This UI restoration does not replay/drop applied migrations, undo committed assignments, delete case history or change settings. No real class reassignment, case seeding, policy default or production deployment was performed by the installer. Older migrations and completed Phase 1 detection remain unchanged.

## Resolving a No Replacement Found escalation

When Support selects a learner from **No Replacement Found**, a **Resolve escalation** section appears under the result. It acts on the learner's **existing** escalation record and offers two ways out. Nothing is written until Support picks an instructor (and a slot, for Reschedule), enters a reason and clicks the confirm button.

There is no table named `reallocation_escalations`: the escalation is the existing `trainer_reallocation` case (status `no_replacement`) created by `mark_trainer_no_replacement`. Both resolutions **update that same row in place** (status `reallocated`, `replacement_instructor_id`, `previous_slot`/`assigned_slot`, the Support reason, `assigned_by`) and add a `trainer_reallocation_event`; neither can insert a case. The existing partial unique index (`schedule_id`, `status <> 'resolved'`) keeps it to exactly one open escalation per class, and the Edge actions refuse any class that has no open `no_replacement` case.

### Manual Override (same date and time)

- Lists every instructor who is genuinely free at the class's **original date/time**, **nearest first** (`distanceKm` ascending; an instructor with no recorded coordinates sorts last). There is no radius staging.
- The **service-area/zone filter is the only thing relaxed**. Active status, vehicle/transmission, language, mandatory gender policy, company-backup exclusion, approved leave, imported calendar, unavailability, daily capacity, payment, the travel buffer and the double-booking check all still apply. An instructor already booked at (or inside the buffer of) that time is neither offered nor accepted by the database. An instructor outside the usual area is flagged **Outside normal service area**.
- The learner's availability windows do not gate an override (the class does not move).
- Confirming calls the existing `ops_override_trainer_coverage` RPC **as the signed-in user** (it re-checks Support permission, the open escalation, a fresh fingerprint, payment and availability). Only the instructor changes; the date/time sent is the class's own, read from the fresh server context, never the browser.

### Reschedule (the only path that changes date/time)

- Checks the **learner's own availability first**: their saved `schedule_preferences` windows, minus their own unavailability and other classes. With **no usable availability on file the search fails closed** (it never falls back to the saved class time), and the panel says so.
- Searches the **reschedule window**: the original class date through **7 days later** (clamped to the 60-day snapshot the context RPC loads). Nothing in the repo configured a reschedule window before this, so 7 days is the default. Ops can change it by setting `reschedule_window_days` (integer 1-30) in the existing `trainer_coverage` app setting; the normal search's `search_days` keeps its own meaning and is not reused. This window is anchored on the original class date, not on today.
- The normal service area **still applies**, results are nearest first, every slot keeps the class duration, and the original date/time is never offered (a reschedule must move the class).
- Confirming reuses the existing atomic `assign_trainer_slot` commit (the same one Reschedule Class uses), with the Support reason after the `trainer_unavailable` catalog code, so the Phase 0 double-booking checks, payment gates and `schedule_change_event` audit apply unchanged.

### Edge actions and safeguards

`overrideSearch`, `overrideAssign`, `escalationRescheduleSearch` and `escalationReschedule`. Searches are read-only. Commits re-derive the candidate list server-side and accept only an instructor/slot present in that fresh result, validate the class identity (`expected`), require a 3-480 character reason, and ignore any browser-supplied actor, fingerprint, date or time. The retired `confirm`, `override` and `alternatives` actions still return 410. No learner approval is collected, no migration is needed, and no notification, worker or automatic assignment is introduced.

## Removed decision workflow

The learner instructor-choice notice/page, polling and decision/deadline UI are removed. Existing lesson availability selection remains unchanged. Old `/trainer-decisions` links redirect to the normal learner home flow. The Edge actions `myDecisions`, `respondDecision` and `prepareDecision` return 410 and never call decision RPCs. `affected` is now read-only: it does not prepare or update requests. `search` checks real manager permission and loads the existing scheduling context directly, without a saved-choice gate.

**Learner decisions are retired end to end.** The two former learner files (`TrainerDecisionNotice.tsx`, `routes/TrainerDecisions.tsx`) and the decision-only scripts are deleted, and there is no WhatsApp template or sender for it (`awaiting_template` is only an unused status value). The migrations that created the table and functions (`20261009_100000`, `20261009_110000`, `20261016120000`) stay in the history because later migrations and tests build on them, but `20261016130000_direct_trainer_reallocation.sql` now closes every entry point: `EXECUTE` is revoked from every role on all decision functions except the internal read helper `trainer_decision_affected_schedules` (service role only), the `trainer_decision_episode_closed` trigger on `Instructor` is dropped, and learners lose access to `trainer_reallocation_decision` (rows are kept). Nothing can call or trigger the feature.

The retired WhatsApp decision template, sender/claims, Quick Reply mapper, leave-date form and notification status UI remain removed. Unrelated messaging (payments, reminders, OTPs, etc.) is unchanged.

Historical decision rows and applied migrations are retained, not converted to `NEW_INSTRUCTOR`, deleted or repurposed. No decision table or notification metadata is returned by the coverage API or used to filter/search. The old collection/list/response RPCs lose API-role EXECUTE permission so stale clients cannot keep collecting choices.

### Completion is derived from committed records

`get_trainer_reallocation_progress(uuid)` is a service-only, read-only projection over the existing Phase 0 `schedule_change_event`, authoritative `Schedule` and existing instructor-assignment cases. It calls the existing coverage RPC in the same snapshot. A source/audit index supports these reads; no new workflow tables or stored statuses are introduced.

`buildCoverageProgress()` combines outstanding affected classes with verified audit/class evidence. The actual learner, class ID and assigned instructor must match the audit's latest assignment. A future booked/reschedule-requested class, an already-started class or a completed class can prove scheduling succeeded. Cancelled, tentative, missed, missing, stale/undone assignments and unstarted past appointments never count as completion. Existing unfinished instructor acceptance stays Pending; this is not a learner approval step. Partial learners remain Pending until their remaining affected classes are covered. Completed learner details show the actual replacement trainer and class times and do not start another candidate search.

The same cached response serves the existing queue views. The existing `trainer-coverage` invalidation after a successful Phase 0 change and 20-second polling refresh membership; an optimistic button click never moves a learner to Reallocated.

## Eligibility and safeguards retained

Affected learners must have enabled profiles, active/payment-eligible enrollment and real future unstarted, non-tentative appointments assigned to the unavailable source. Inactive/On Break/Suspended/Offboarded affects qualifying appointments; Active sources require qualifying Phase 0 pair incidents or overlapping approved leave. Pending/rejected/cancelled leave, unscheduled old cases, remaining hours alone and past appointments do not qualify. Existing recovery behavior for future cancelled classes tied to rejected/expired recovery cases is retained.

Replacement search still uses the existing rules: active/enabled non-company instructor, verified non-rough service polygon, vehicle/transmission/language requirements, approved leave, imported calendar, travel buffers, capacity, learner conflicts, timing preferences, enrollment/payment and consecutive/two-hour constraints. These class/vehicle/timing requirements are not instructor-choice consent and are not removed. Distance ranks eligible candidates at the configured radii (normally 3 → 5 → 8 km → full covering service area); proximity never replaces polygon coverage.

The existing Operations commit RPCs retain manager authorization, payment gates, mandatory reason/responsible party, expected-row revalidation, duration preservation, availability checks, atomic commits and audit events. Only their old consent guards are removed. Map actions `assign`, `retryNotifications`, `confirm`, `override` and `alternatives` return 410; none can commit an assignment or reschedule.

### Required selected-availability matching

Reallocation searches enforce saved learner timing even when the legacy `strict_preferences` flag is false/missing. If `schedule_preferences` contains choices, the entire class must fit a selected weekday/time window; a free instructor at another time/day is not a candidate. Recorded but malformed selections fail closed and are never silently overridden.

Some existing real classes have no separate preference rows. For those classes only, the current authoritative `Schedule` record supplies the exact date/start/end already saved in the database. Reallocation checks that exact appointment, not a broader hour block, another day or a guessed weekly recurrence. `availabilitySource: "scheduled_class"` identifies this basis in the response and panel; explicit choices use `"learner_preferences"`. A fallback slot is not marked as an explicit preference. No learner choices are fabricated, backfilled or overwritten, and no new preference request is sent. No additional storage is needed: each request reloads the persistent class via the existing context RPC and the existing query cache retains its result.

The saved-class path keeps radius selection and all existing eligibility/conflict checks, preserves off-grid starts/full duration, and refuses appointments outside the configured search horizon or the context RPC's 60-day conflict/leave snapshot. An occupied saved class produces no candidate, never a different-time suggestion.

The existing selection UI stores Sunday=0 through Saturday=6 and hour blocks such as `6-9` (not an invented exact 07:00 preference). Actual free slots must fit that stored window. Adjacent selected blocks may jointly cover a whole two-hour class, but unselected gaps are never bridged. Returned alternatives keep their individual times/durations.

The inspected model has no separate instructor-preference table or additional learner-compatibility preference fields. Matching retains every existing applicable instructor setting: vehicle/transmission, supported-language compatibility, configured mandatory gender policy, recurring/date/range unavailability, separate `Instructor Unavailability` rows, approved leave, imported calendars and daily capacity. All are required alongside learner timing, bookability, verified coverage, payment/enrollment, buffers and booking conflicts. Language choices retain the existing common-language semantics. Learner-selected weekdays and full-duration time windows are the first per-slot gate, before conflict checks and staged radius selection. An instructor free only at other times is never a match; all other applicable compatibility constraints still have to pass. Multiple selected windows are alternatives: a trainer needs at least one whole matching interval, and only their matching intervals are returned. Saving new preferences resets cached replacement results before active searches refetch, so earlier recommendations are not reused for changed choices. Existing exact-slot leave replacement and Operations atomic assignment/double-booking validation remain in place. The map displays these eligible slots only; it does not commit a selection.

## Local metadata update

`supabase/migrations/20261016130000_direct_trainer_reallocation.sql` removes the exact obsolete consent blocks from installed `get_ops_replacement_context` and `ops_apply_schedule_changes`. It preserves their ownership/ACLs and other code. It also revokes API-role access to the three retired decision RPCs. It skips absent optional Phase 0 wrappers and refuses to guess if an existing guard differs.

```bash
node scripts/apply-local-direct-reallocation.mjs          # inspection only
node scripts/apply-local-direct-reallocation.mjs --apply  # guarded local metadata-only update
node tests/trainer-reallocation/direct-db.mjs             # installed-schema clone, synthetic fixtures, isolated network
```

The local installer validates Docker endpoint/container/DB binding, keeps a schema/ACL recovery archive inside the container, fingerprints business and historical decision/assignment records under locks, and records only the new migration. It never replays the original Phase 0 migrations, updates customer records, sends notifications or accesses production. Previously applied decision/messaging migrations and the narrow payment-helper ACL repair remain historical compatibility metadata; do not reapply them to enable the current flow.

### Local coverage-projection installation

```bash
node scripts/apply-local-coverage-progress.mjs          # inspection only
node scripts/apply-local-coverage-progress.mjs --apply  # guarded local projection/index installation
node tests/trainer-reallocation/progress-db.mjs         # real Phase 0 commit/overlap/audit in isolated synthetic clone
```

Migration `20261016140000_trainer_reallocation_progress.sql` adds only the read projection and source-audit index, preserving existing assignment/booking APIs and double-booking validation. The local installer backs up schema/ACLs and refuses blind replacement. No real learner, class, assignment or payment record is seeded/updated by this installation.

## Returning an unavailable instructor to Active

Reactivation ends the previous incident-detection window. The existing `instructor_status_log` is now written atomically by the database for real status transitions, including direct database/RPC updates; the status selector no longer adds a second, later browser audit. The canonical `trainer_coverage_signals` projection counts only incidents since the latest unavailable-to-active transition. Old no-shows cannot restart that episode just because someone reports or closes them later. New qualifying incidents and genuinely overlapping approved leave still work normally.

Discovery and replacement matching continue to use the same existing projections/engine. Unfinished classes still assigned to the now-available source disappear from Pending/No Replacement (and their counts), but remain real booked classes on that instructor's calendar. Saved escalations and audit records are retained, not deleted or rewritten. Committed reassignments remain anchored to the source's historical status or existing completed-case proof, not its current status. A partially reallocated learner retains their completed classes when their original instructor resumes the remaining ones; no replacement booking is undone.

Sales availability uses only current `Schedule.instructor_id` occupancy. Reassignment events refresh both outgoing and incoming instructors, recovering the outgoing owner from the cached Schedule ID when Realtime supplies only an old primary key. Refreshed blocks replace the old window rather than accumulating. Status events refresh instructor availability; focus rechecks the loaded roster if Realtime delivery is unavailable. Changes arriving during an in-flight read queue a follow-up read. Existing genuine bookings, leave/unavailability, buffers and double-booking checks are not bypassed.

Local-only installation (schema backup, business/status/audit/settings hashes and existing function-security checks; no production access):

```bash
node scripts/apply-local-reactivation.mjs          # inspect only
node scripts/apply-local-reactivation.mjs --apply  # local metadata only
node tests/trainer-reallocation/reactivation-db.mjs
node --test tests/trainer-reallocation/reactivation-availability.test.mjs
```

Migration: `20261021120000_reconcile_reactivated_trainer_coverage.sql`. Tests use an isolated installed-schema clone with synthetic data, cover all four return-to-active transitions, new versus old incidents, partial/completed reallocations, freed source slots, preserved replacement bookings/history, refresh races and automatic section-count refresh. Do not deploy/apply this to production as part of local verification.

## List-loading reliability

The Edge function uses the pinned bundled native-Deno Supabase JS build (`2.47.10?target=denonext&bundle`) to avoid npm cache races and excessive worker startup imports. Instructor discovery uses `affectedBatch`: an 8 ms coalescing window (including separate polling timer tasks), up to 12 unique IDs per request, two HTTP batches at a time, and at most four existing progress-RPC reads per batch. For a 143-instructor roster this reduces discovery/authentication requests from 143 to 12. Every member still runs the same sanitized `affected` projection; there is no new eligibility engine, status shortcut, persisted counter or database migration. The original single-instructor action remains available.

Per-instructor `trainer-coverage` and per-class `trainer-replacements` Query identities are unchanged, so every section, selected instructor and detail panel shares existing results and invalidation. Class searches have their own four-request queue rather than waiting behind unrelated instructors. Selecting a class moves its existing queued search to the front without making a duplicate request. Query combinations, queue projections, section filters and counts are memoized/structurally shared so unchanged polling responses and map edits do not rebuild learner lists. Existing 20-second discovery and 30-second search polling, focus refresh and mutation invalidations remain enabled.

Affected and Reallocated lists/counts become ready after discovery; they no longer wait for unrelated class searches. Pending and No Replacement still wait for the actual search evidence, and incomplete/failed checks never count as proof of eligibility or no replacement. Counts use the same unique-learner predicates as their lists; no partial-roster totals are presented as complete. Failed members remain individually retryable without discarding successful members. Search failures remain visible/retryable even when an independent discovery-backed list is ready.

Requests time out after 20 seconds. Closing the last owner cancels query waits and removes queued work, but cancelling one instructor never aborts other instructors sharing its HTTP batch. Closing a panel does not cancel the map's shared background loader. Older SDKs may ignore the network abort signal, so the cancellation race also releases stalled queue entries. Failed loads show Retry rather than a misleading empty list, while healthy instructor results stay visible.

**Deployment:** deploy the updated `trainer-reallocation` Edge function before releasing the frontend that sends `affectedBatch`. No SQL changes are required. Regression coverage: `coverage-loading.test.mjs`, `replacement-loading.test.mjs`, the API batch tests, and the mocked 143-instructor/readiness/refresh/retry browser checks.

## Class-detail completeness

A queue-specific selector is not the learner's complete class list. Pending and
No Replacement details retain the full affected list for that source trainer,
show the queue count alongside the total, and list every appointment with its
own status. Course remaining hours stay separate from appointment counts.

Missing, failed or incomplete searches are explicitly **not verified**, never
assumed to be eligible or zero-match. An incomplete-results notice exposes those
appointments even when none of that learner's classes can enter the current
queue. Pending/No Replacement totals remain unknown (`—`), rather than claiming
a complete zero or partial total, until verification succeeds. Retry reuses the
existing queries. A failed refresh cannot present cached replacement candidates
or slots as currently verified; last-loaded record details are labelled as
potentially stale when loading fails. No scheduling/payment rules or records are
changed by this presentation safeguard.

## Verification

```bash
node scripts/build-trainer-reallocation.mjs --check
node --test tests/trainer-reallocation/*.test.mjs
node tests/trainer-reallocation/direct-db.mjs
node tests/trainer-reallocation/progress-db.mjs
node tests/trainer-reallocation/selected-availability-db.mjs
node tests/trainer-reallocation/detection-db.mjs
node tests/trainer-reallocation/operations-db.mjs
node tests/trainer-reallocation/escalation-resolution-db.mjs  # override + reschedule against the installed schema clone
TRAINER_PLAYWRIGHT_CHANNEL=chrome node scripts/test-trainer-decisions-ui.mjs
```

The historical browser-runner filename is retained for command compatibility; it no longer tests or enables learner decision collection. It builds with dummy localhost credentials, blocks unmocked remote requests, and restores the real development bundle afterward. Sender tests use mocks only. Production services, real notifications and customer-data fixtures are never used.

Scoped lint → type check → development build is the validation order. Keep unrelated staged/unstaged work and existing diagnostic/test baselines intact.

## Manual reassignment notifications

Reallocating a class (ordinary reschedule, manual override, No Replacement reschedule) commits the assignment through the unchanged audited `assign_trainer_slot` / override RPCs and **sends no WhatsApp message**. The former post-commit hook is removed; no trigger, cron job or background worker notifies on assignment.

Operations sends the two approved messages (`reassignment_customer` to the learner, `reassignment_trainer` to the replacement instructor; existing templates and Heltar service) from the **Reallocated** list with the per-record **Send Notification** button, which is shown on every record:

| Stored state                                                    | Button                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| both Pending                                                    | Send Notification (enabled)                                                    |
| both Failed                                                     | Retry failed notifications (enabled)                                           |
| one Sent, other Pending/Failed                                  | Retry pending/failed notification (enabled)                                    |
| a recipient still Sending within 10 minutes / request in flight | Sending… (disabled, loading)                                                   |
| a recipient Sending for **more than 10 minutes** (stalled)      | Retry stalled notification (enabled; chip "Sending stalled — retry available") |
| both Sent                                                       | Sent (visible, disabled)                                                       |

Overall status: **Sent** (both sent), **Partially Sent** (exactly one sent), **Failed** (both failed), otherwise **Pending**.

Duplicate protection is in the database (existing `20261002_100000_trainer_reallocation.sql`): `trainer_reallocation_notification` holds one row per (event, recipient) with `UNIQUE(event_id, recipient)`. `claim_reassignment_notifications()` locks the event row, then claims only recipients that are pending, failed, or whose `sending` claim is older than a 10-minute lease; a **sent recipient is never claimed**. `finish_reassignment_notification()` records the outcome and only the holder of the current claim token can finish it. A recipient is marked Sent only after the Heltar service confirms delivery. The event's `notifications` / `notification_errors` summary is rewritten from these rows in the same transaction, so statuses survive refresh and sign-in. The service role has read-only access to the table; every write goes through the two functions.

### Stalled Sending and uncertain delivery

Every claim records when it started (`claimed_at`). `reassignment_notification_lease()` (10 minutes) is the only definition of how long a claim is trusted. `reassignment_notification_states()` reports each recipient's state and whether a `sending` claim is **stalled** (older than the lease, i.e. a worker that crashed or hung), using the database clock; the Reallocated list shows it as "Sending stalled — retry available" and keeps the button enabled so Operations can retry from the tab. Retrying claims only unsent recipients; a Sent recipient is never claimed and a fresh Sending claim is never taken over.

Before a stalled claim is retried, `claim_reassignment_notifications()` looks in `notification_log` (written by the existing sender only after the provider accepted the message) for proof the abandoned attempt delivered. If found, the recipient is closed as **Sent** (`confirmed_sent`) and nothing is resent. `reconcile_reassignment_notification()` applies the same evidence to a claim whose outcome is uncertain; it never marks an attempt Failed without evidence.

The Edge function prepares the sender (provider key check and module import) **before** claiming anything, so a preparation failure leaves every recipient untouched. A provider call that throws is a definite failure (Failed, retryable). A provider call that has not answered within 25 seconds is _uncertain_: it is settled from log evidence, otherwise left Sending and settled when it finally answers; it is never recorded as Failed.

Residual duplicate risk (cannot be removed without provider-side idempotency): if the provider accepted a message but its answer was lost _and_ the sender's own log row could not be written, or the log row is still `pending` when a stalled claim is retried (a provider call that is still hanging after 10 minutes), the retry sends the message again. The Heltar `refId` is deterministic per event and recipient; whether Heltar deduplicates on it has not been confirmed.

`TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS=true` (used by the local runtime) makes the send action refuse with a clear message and change nothing.
