import assert from "node:assert/strict";
import test from "node:test";

import { bundleRules } from "../../scripts/build-trainer-reallocation.mjs";
import { context, ids, instructor, ring } from "./fixtures.mjs";

const { findReplacements, findExactSlotReplacements } = await import(
  `data:text/javascript;base64,${Buffer.from(await bundleRules()).toString("base64")}`
);
const monday = "2030-01-07",
  now = new Date(`${monday}T00:00:00Z`);
function selected() {
  const c = context();
  c.today = monday;
  c.schedule.date = monday;
  c.config.instructor_gap_minutes = 0;
  c.preferences = [{ day_of_week: 1, time_slot: "7-8" }];
  c.strict_preferences = false;
  return c;
}
function slots(c) {
  return findReplacements(c, now).candidates.flatMap((i) => i.slots);
}

for (const legacy of [undefined, false, true])
  test(`Monday 07:00–08:00 is mandatory with legacy strict_preferences=${legacy}`, () => {
    const c = selected();
    c.strict_preferences = legacy;
    const result = findReplacements(c, now);
    assert.equal(result.strictPreferences, true);
    assert.equal(result.candidates.length, 1);
    assert.deepEqual(result.candidates[0].slots, [
      { date: monday, start_time: "07:00", end_time: "08:00", preferred: true },
    ]);
  });

test("free at another time or weekday is not a replacement", () => {
  const c = selected();
  c.instructors[1].unavailability = [
    {
      day_of_week: "monday",
      all_day: false,
      booked_start_time: "07:00",
      booked_end_time: "08:00",
    },
  ];
  assert.equal(findReplacements(c, now).candidates.length, 0);
  c.instructors[1].unavailability = [{ day_of_week: "monday", all_day: true }];
  assert.equal(findReplacements(c, now).candidates.length, 0);
});

test("existing broad saved blocks intersect actual instructor availability, not arbitrary free times", () => {
  const c = selected();
  c.preferences = [{ day_of_week: 1, time_slot: "6-9" }];
  c.instructors[1].unavailability = [
    {
      day_of_week: "monday",
      booked_start_time: "00:00",
      booked_end_time: "07:00",
    },
    {
      day_of_week: "monday",
      booked_start_time: "08:00",
      booked_end_time: "23:59",
    },
  ];
  assert.deepEqual(slots(c), [
    { date: monday, start_time: "07:00", end_time: "08:00", preferred: true },
  ]);
});

for (const preferences of [[], null, undefined])
  test(`missing choices use only the saved affected class, not arbitrary availability: ${JSON.stringify(preferences)}`, () => {
    const c = selected();
    c.preferences = preferences;
    const before = structuredClone(c),
      r = findReplacements(c, now);
    assert.equal(r.availabilitySource, "scheduled_class");
    assert.equal(r.candidates.length, 1);
    assert.equal(r.stage, 3); // Radius filtering is retained, unlike leave exact mode.
    assert.deepEqual(r.candidates[0].slots, [
      {
        date: monday,
        start_time: c.schedule.start_time,
        end_time: c.schedule.end_time,
        preferred: false,
      },
    ]);
    assert.deepEqual(c, before); // No invented or persisted learner preferences.
  });

test("an existing 06:00–07:00 class finds a genuinely free instructor without preference rows", () => {
  const c = selected();
  c.preferences = [];
  c.schedule.start_time = "06:00:00";
  c.schedule.end_time = "07:00:00";
  const r = findReplacements(c, now);
  assert.equal(r.candidates.length, 1);
  assert.deepEqual(r.candidates[0].slots, [
    {
      date: monday,
      start_time: "06:00:00",
      end_time: "07:00:00",
      preferred: false,
    },
  ]);
});

test("saved class fallback cannot move to a different time/day when that appointment is occupied", () => {
  const c = selected();
  c.preferences = [];
  c.instructors[1].unavailability = [
    {
      booked_date: monday,
      booked_start_time: "10:30",
      booked_end_time: "10:45",
    },
  ];
  assert.equal(findReplacements(c, now).candidates.length, 0);
  c.instructors[1].unavailability = [];
  c.schedules.push({
    ...c.schedule,
    id: 202,
    instructor_id: ids.candidate,
    learner_id: "other",
  });
  assert.equal(findReplacements(c, now).candidates.length, 0);
});

test("an existing saved class beyond the new-booking horizon is checked at its own appointment", () => {
  const c = selected();
  c.preferences = [];
  c.schedule.date = "2030-01-20"; // Beyond the two-day booking limit, inside the 60-day evidence window.
  const r = findReplacements(c, now);
  assert.equal(r.marketSearchComplete, true);
  assert.equal(r.candidates.length, 1);
  assert.deepEqual(r.candidates[0].slots, [
    {
      date: c.schedule.date,
      start_time: c.schedule.start_time,
      end_time: c.schedule.end_time,
      preferred: false,
    },
  ]);
});

for (const evidence_dates of [undefined, [], ["2030-05-02"]])
  test(`far-future saved class remains incomplete without evidence for its exact date: ${JSON.stringify(evidence_dates)}`, () => {
    const c = selected();
    c.preferences = [];
    c.schedule.date = "2030-05-01";
    c.evidence_dates = evidence_dates;
    const r = findReplacements(c, now);
    assert.equal(r.candidates.length, 0);
    assert.equal(r.marketSearchComplete, false);
    assert.match(
      JSON.stringify(r.reasons),
      /outside the available search horizon/,
    );
  });

test("the existing snapshot's exact-date evidence makes a far-future saved class fully searchable", () => {
  const c = selected();
  c.preferences = [];
  c.schedule.date = "2030-05-01";
  c.evidence_dates = [c.schedule.date];
  const before = structuredClone(c);
  for (const match of [findReplacements, findExactSlotReplacements]) {
    const r = match(c, now);
    assert.equal(r.marketSearchComplete, true);
    assert.equal(r.candidates.length, 1);
    assert.ok(
      r.candidates[0].slots.every(
        (s) =>
          s.date === c.schedule.date &&
          s.start_time === c.schedule.start_time &&
          s.end_time === c.schedule.end_time,
      ),
    );
  }
  assert.deepEqual(c, before);
});

for (const [label, block] of [
  [
    "booked class",
    (c) =>
      c.schedules.push({
        ...c.schedule,
        id: 202,
        instructor_id: ids.candidate,
        learner_id: "other",
      }),
  ],
  [
    "approved leave",
    (c) =>
      c.leaves.push({
        instructor_id: ids.candidate,
        status: "approved",
        from_date: c.schedule.date,
        to_date: c.schedule.date,
        all_day: true,
      }),
  ],
  [
    "unavailability",
    (c) => {
      c.instructors[1].unavailability = [
        { booked_date: c.schedule.date, all_day: true },
      ];
    },
  ],
])
  test(`far-future exact-date evidence still enforces ${label}`, () => {
    const c = selected();
    c.preferences = [];
    c.schedule.date = "2030-05-01";
    c.evidence_dates = [c.schedule.date];
    block(c);
    const r = findReplacements(c, now);
    assert.equal(r.marketSearchComplete, true);
    assert.equal(r.candidates.length, 0);
  });

test("saved exact interval keeps off-grid starts and the full two-hour duration", () => {
  const c = selected();
  c.preferences = [];
  c.schedule.start_time = "10:15:00";
  c.schedule.end_time = "12:15:00";
  const s = slots(c)[0];
  assert.equal(s.start_time, c.schedule.start_time);
  assert.equal(s.end_time, c.schedule.end_time);
});

test("an explicit selected window is never overridden by the saved class fallback", () => {
  const c = selected();
  c.instructors[1].unavailability = [
    {
      booked_date: monday,
      booked_start_time: "07:00",
      booked_end_time: "08:00",
    },
  ];
  const r = findReplacements(c, now);
  assert.equal(r.availabilitySource, "learner_preferences");
  assert.equal(r.candidates.length, 0); // Saved 10–11 is free but is NOT selected.
});

for (const preferences of [
  [{ day_of_week: 7, time_slot: "7-8" }],
  [{ day_of_week: 1, time_slot: "bad" }],
  [{ day_of_week: 1, time_slot: "8-7" }],
  [{ day_of_week: 1, time_slot: "7-25" }],
  [{ day_of_week: "1", time_slot: "7-8" }],
  [null],
])
  test(`malformed recorded selections fail closed: ${JSON.stringify(preferences)}`, () => {
    const c = selected();
    c.preferences = preferences;
    const result = findReplacements(c, now);
    assert.equal(result.candidates.length, 0);
    assert.match(
      Object.keys(result.reasons)[0],
      /selected availability missing or invalid/,
    );
  });

test("the complete class must fit: no partial overlap, overflow or shortened two-hour lesson", () => {
  const c = selected();
  c.schedule.end_time = "12:00:00";
  c.learner.prefers_two_hour_classes = true;
  assert.equal(slots(c).length, 0);
  c.preferences = [{ day_of_week: 1, time_slot: "6-9" }];
  assert.ok(slots(c).length > 0);
  assert.ok(
    slots(c).every(
      (s) =>
        Number(s.end_time.slice(0, 2)) - Number(s.start_time.slice(0, 2)) ===
          2 && s.end_time <= "09:00",
    ),
  );
});

test("adjacent selected blocks may cover a whole class, but an unselected gap never does", () => {
  const c = selected();
  c.schedule.end_time = "12:00:00";
  c.preferences = [
    { day_of_week: 1, time_slot: "6-9" },
    { day_of_week: 1, time_slot: "9-12" },
  ];
  assert.ok(
    slots(c).some((s) => s.start_time === "08:00" && s.end_time === "10:00"),
  );
  c.preferences[1].time_slot = "12-15";
  assert.ok(!slots(c).some((s) => s.start_time === "08:00"));
  assert.ok(
    slots(c).every((s) => s.end_time <= "09:00" || s.start_time >= "12:00"),
  );
});

test("all selected days are alternatives; duplicate windows do not duplicate returned slots or mutate input", () => {
  const c = selected();
  c.preferences.push(
    { day_of_week: 2, time_slot: "8-9" },
    { ...c.preferences[0] },
  );
  const before = structuredClone(c),
    all = slots(c);
  assert.deepEqual(
    all.map((s) => `${s.date} ${s.start_time}`),
    ["2030-01-07 07:00", "2030-01-08 08:00"],
  );
  assert.deepEqual(c, before);
});

for (const [name, mismatch] of [
  [
    "transmission",
    (c) => {
      c.instructors[1].car_make = "automatic";
    },
  ],
  [
    "language",
    (c) => {
      c.instructors[1].languages = ["English"];
    },
  ],
  [
    "daily capacity",
    (c) => {
      c.instructors[1].max_daily_classes = 0;
    },
  ],
  [
    "mandatory gender policy",
    (c) => {
      c.instructors[1].gender = "male";
    },
  ],
  [
    "instructor weekly settings",
    (c) => {
      c.instructors[1].unavailability = [
        { day_of_week: "monday", all_day: true },
      ];
    },
  ],
  [
    "approved leave",
    (c) => {
      c.leaves = [
        {
          instructor_id: ids.candidate,
          status: "approved",
          from_date: monday,
          to_date: monday,
          all_day: true,
        },
      ];
    },
  ],
  [
    "calendar",
    (c) => {
      c.instructors[1].imported_calendar_events = [
        { start: { date: monday }, end: { date: "2030-01-08" } },
      ];
    },
  ],
  [
    "status",
    (c) => {
      c.instructors[1].status = "on_break";
    },
  ],
  [
    "disabled",
    (c) => {
      c.instructors[1].enabled = false;
    },
  ],
  [
    "company backup",
    (c) => {
      c.instructors[1].is_company_instructor = true;
    },
  ],
  [
    "rough polygon",
    (c) => {
      c.zones[0].is_rough = true;
    },
  ],
  [
    "uncovered location",
    (c) => {
      c.zones = [];
    },
  ],
  [
    "double booking",
    (c) => {
      c.schedules.push({
        ...c.schedule,
        id: 202,
        instructor_id: ids.candidate,
        learner_id: "other",
        start_time: "07:30",
        end_time: "08:30",
      });
    },
  ],
  [
    "learner overlap",
    (c) => {
      c.schedules.push({
        ...c.schedule,
        id: 202,
        instructor_id: "other",
        start_time: "07:30",
        end_time: "08:30",
      });
    },
  ],
  [
    "learner unavailability",
    (c) => {
      c.learner.unavailability = [
        {
          day_of_week: "monday",
          booked_start_time: "07:30",
          booked_end_time: "07:45",
        },
      ];
    },
  ],
  [
    "payment",
    (c) => {
      c.enrollment.payment_status = "unpaid";
    },
  ],
])
  test(`matching time never bypasses ${name}`, () => {
    const c = selected();
    c.learner.coverage_preferences = {
      transmission: "manual",
      languages: ["Kannada"],
    };
    c.instructors[1].languages = ["Kannada"];
    c.female_preference = true;
    c.config.female_instructor_mode = "mandatory";
    c.instructors[1].gender = "female";
    assert.equal(findReplacements(c, now).candidates.length, 1);
    mismatch(c);
    assert.equal(findReplacements(c, now).candidates.length, 0);
  });

test("radius expansion happens after timing/preference checks, not at the nearest mismatched trainer", () => {
  const c = selected();
  c.instructors[1].unavailability = [{ day_of_week: "monday", all_day: true }];
  const second = "10000000-0000-4000-8000-000000000003";
  c.instructors.push(
    instructor(second, { name: "Matching at 4 km", latitude: 12.036 }),
  );
  c.zones.push({ instructor_id: second, coordinates: ring, is_rough: false });
  const result = findReplacements(c, now);
  assert.equal(result.stage, 5);
  assert.deepEqual(result.searchedRadii, [3, 5]);
  assert.deepEqual(
    result.candidates.map((i) => i.id),
    [second],
  );
});

test("all applicable learner choices must match before a nearby trainer can qualify", () => {
  const c = selected();
  c.config.booking_days_ahead = 3;
  c.preferences = [
    { day_of_week: 1, time_slot: "7-8" },
    { day_of_week: 3, time_slot: "18-19" },
  ];
  c.learner.coverage_preferences = {
    transmission: "manual",
    languages: ["Kannada"],
  };
  c.instructors[0].car_make = "automatic"; // Explicit learner preference wins.
  c.female_preference = true;
  c.config.female_instructor_mode = "mandatory";
  c.instructors[1].languages = ["Kannada"];
  c.instructors[1].gender = "female";
  c.instructors[1].unavailability = [
    {
      day_of_week: "monday",
      booked_start_time: "07:00",
      booked_end_time: "08:00",
    },
    {
      day_of_week: "wednesday",
      booked_start_time: "18:00",
      booked_end_time: "19:00",
    },
  ];
  const good = "10000000-0000-4000-8000-000000000003",
    badLanguage = "10000000-0000-4000-8000-000000000004",
    badTransmission = "10000000-0000-4000-8000-000000000005";
  for (const [id, changes] of [
    [
      good,
      {
        latitude: 12.036,
        languages: ["Kannada"],
        gender: "female",
        unavailability: [{ day_of_week: "monday", all_day: true }],
      },
    ],
    [badLanguage, { languages: ["English"], gender: "female" }],
    [
      badTransmission,
      { languages: ["Kannada"], gender: "female", car_make: "automatic" },
    ],
  ]) {
    c.instructors.push(instructor(id, changes));
    c.zones.push({ instructor_id: id, coordinates: ring, is_rough: false });
  }
  const before = structuredClone(c),
    r = findReplacements(c, now);
  assert.deepEqual(
    r.candidates.map((i) => i.id),
    [good],
  );
  assert.equal(r.stage, 5);
  assert.deepEqual(r.candidates[0].slots, [
    {
      date: "2030-01-09",
      start_time: "18:00",
      end_time: "19:00",
      preferred: true,
    },
  ]);
  assert.deepEqual(c, before);
});
test("each chosen timing window is an alternative: instructors need a whole matching class, not unrelated free time", () => {
  const c = selected();
  c.config.booking_days_ahead = 3;
  c.preferences = [
    { day_of_week: 1, time_slot: "7-8" },
    { day_of_week: 3, time_slot: "18-19" },
  ];
  c.instructors[1].unavailability = [
    { day_of_week: "wednesday", all_day: true },
  ];
  const second = "10000000-0000-4000-8000-000000000003";
  c.instructors.push(
    instructor(second, {
      unavailability: [{ day_of_week: "monday", all_day: true }],
    }),
  );
  c.zones.push({ instructor_id: second, coordinates: ring, is_rough: false });
  const r = findReplacements(c, now);
  assert.equal(r.candidates.length, 2);
  assert.deepEqual(r.candidates.find((i) => i.id === ids.candidate).slots, [
    { date: monday, start_time: "07:00", end_time: "08:00", preferred: true },
  ]);
  assert.deepEqual(r.candidates.find((i) => i.id === second).slots, [
    {
      date: "2030-01-09",
      start_time: "18:00",
      end_time: "19:00",
      preferred: true,
    },
  ]);
});
test("saved-class reallocation keeps radius selection while leave exact search keeps its contract", () => {
  const c = selected();
  c.preferences = [];
  const leave = findExactSlotReplacements(c, now),
    reallocation = findReplacements(c, now);
  assert.deepEqual(leave.candidates[0].slots, reallocation.candidates[0].slots);
  assert.equal(leave.stage, "service-area");
  assert.equal(reallocation.stage, 3);
});
