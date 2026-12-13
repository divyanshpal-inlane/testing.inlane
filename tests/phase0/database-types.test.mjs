import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const root = process.cwd();
const contractFile = path.join(root, "tests/phase0/database-types.contract.ts");
const preamble = `
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "../../src/types/database.types";
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;
type Tables = Database["public"]["Tables"];
`;

// A virtual compilation root: no file is written, SDK client instantiated,
// database contacted, project compiler setting changed or diagnostic suppressed.
function diagnostics(contract) {
  const host = ts.createCompilerHost({});
  const read = host.readFile.bind(host);
  host.readFile = (file) =>
    path.resolve(file) === contractFile ? preamble + contract : read(file);
  host.getSourceFile = (file, languageVersion) => {
    const source = host.readFile(file);
    return source === undefined
      ? undefined
      : ts.createSourceFile(file, source, languageVersion, true);
  };
  const program = ts.createProgram(
    [contractFile],
    {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      types: [],
    },
    host,
  );
  return ts.getPreEmitDiagnostics(program);
}

const describe = (errors) =>
  errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "));

test("Phase 0 profile Row/Insert/Update types match their nullable SQL columns", () => {
  const sql = readFileSync(
    "supabase/migrations/20261013120000_phase0_schedule_integrity.sql",
    "utf8",
  );
  for (const declaration of [
    "ADD COLUMN IF NOT EXISTS languages text[]",
    "ADD COLUMN IF NOT EXISTS max_daily_classes integer",
    "ADD COLUMN IF NOT EXISTS gender text",
    "ADD COLUMN IF NOT EXISTS coverage_preferences jsonb",
  ])
    assert.ok(sql.includes(declaration), declaration);

  const checks = [];
  const columns = [
    ["Instructor", "languages", "string[] | null"],
    ["Instructor", "max_daily_classes", "number | null"],
    ["Instructor", "gender", "string | null"],
    ["Learner", "coverage_preferences", "Json | null"],
  ];
  for (const [table, column, type] of columns) {
    for (const mode of ["Row", "Insert", "Update"]) {
      const expected = mode === "Row" ? type : `${type} | undefined`;
      checks.push(
        `type Check_${table}_${column}_${mode} = Expect<Same<Tables["${table}"]["${mode}"]["${column}"], ${expected}>>;`,
      );
    }
  }
  const errors = diagnostics(checks.join("\n"));
  assert.equal(errors.length, 0, describe(errors).join("\n"));
});

test("typed SDK profile reads and partial/null/zero updates require no casts", () => {
  const errors = diagnostics(`
    declare const client: SupabaseClient<Database>;
    const instructors = client.from("Instructor")
      .select("languages, max_daily_classes, gender");
    type InstructorData = NonNullable<Awaited<typeof instructors>["data"]>[number];
    type LanguageRead = Expect<Same<InstructorData["languages"], string[] | null>>;
    type CapacityRead = Expect<Same<InstructorData["max_daily_classes"], number | null>>;
    type GenderRead = Expect<Same<InstructorData["gender"], string | null>>;
    const learners = client.from("Learner").select("coverage_preferences");
    type LearnerData = NonNullable<Awaited<typeof learners>["data"]>[number];
    type PreferencesRead = Expect<Same<LearnerData["coverage_preferences"], Json | null>>;
    const empty: Tables["Instructor"]["Update"] = {};
    const clear: Tables["Instructor"]["Update"] = {
      languages: null, max_daily_classes: null, gender: null,
    };
    const zeroCapacity: Tables["Instructor"]["Update"] = { max_daily_classes: 0 };
    const preferences: Pick<Tables["Learner"]["Update"], "coverage_preferences"> = {
      coverage_preferences: { language: "Kannada" },
    };
    const clearPreferences: typeof preferences = { coverage_preferences: null };
    type ClassId = Expect<Same<Tables["Schedule"]["Row"]["id"], number>>;
    type OriginalIds = Expect<Same<Tables["reschedule_requests"]["Row"]["original_schedule_ids"], number[] | null>>;
    type Snapshot = Expect<Same<Tables["schedule_no_show"]["Row"]["class_snapshot"], Json | null>>;
    type Course = Expect<Same<Database["public"]["Functions"]["ops_fulfill_schedule_request"]["Args"]["p_course_id"], string | null>>;
  `);
  assert.equal(errors.length, 0, describe(errors).join("\n"));
});

test("Phase 0 profile types reject wrong language/capacity/preference values", () => {
  const errors = diagnostics(`
    const languages: Tables["Instructor"]["Update"] = { languages: [123] };
    const capacity: Tables["Instructor"]["Update"] = { max_daily_classes: "one" };
    const gender: Tables["Instructor"]["Update"] = { gender: 123 };
    const preferences: Pick<Tables["Learner"]["Update"], "coverage_preferences"> = {
      coverage_preferences: () => "not JSON",
    };
  `);
  assert.equal(errors.length, 4, describe(errors).join("\n"));
  assert.ok(
    errors.every((d) => d.code === 2322),
    describe(errors).join("\n"),
  );
});
