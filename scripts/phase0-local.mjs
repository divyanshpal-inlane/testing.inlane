// LOCAL ONLY. No dotenv, Supabase CLI, remote URLs, or external notification calls.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const LOCAL_DB = "supabase_db_csnzgfzxnscumvjefpon";
export function docker(args, input) {
  const r = spawnSync("docker", args, {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MSYS_NO_PATHCONV: "1" },
  });
  // Do not include commands, environment values, or SQL bodies in failures.
  if (r.status !== 0)
    throw new Error(r.stderr || "Local Docker operation failed");
  return r.stdout;
}
export function assertLocalDocker() {
  // DOCKER_HOST can override a local selected context. Never trust the context
  // name alone, and never print a potentially credential-bearing override.
  if (
    process.env.DOCKER_HOST &&
    !/^(npipe:\/\/\/\/\.\/pipe\/dockerDesktopLinuxEngine|unix:\/\/)/.test(
      process.env.DOCKER_HOST,
    )
  )
    throw new Error(
      "STOP: Docker host override is not a verified local endpoint",
    );
  const endpoint = docker([
    "context",
    "inspect",
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]);
  if (
    !/^(npipe:\/\/\/\/\.\/pipe\/dockerDesktopLinuxEngine|unix:\/\/)/.test(
      endpoint.trim(),
    )
  )
    throw new Error("STOP: Docker daemon is not a verified local endpoint");
}
export function assertLocalDatabase(
  container,
  database = "postgres",
  allowStopped = false,
) {
  assertLocalDocker();
  if (database !== "postgres") throw new Error("STOP: unexpected database");
  const i = JSON.parse(docker(["inspect", container]))[0];
  if (
    (!allowStopped && !i.State.Running) ||
    !i.Config.Image.startsWith("public.ecr.aws/supabase/postgres:15.8.1.020")
  )
    throw new Error("STOP: unexpected local PostgreSQL container");
  if (container === LOCAL_DB) {
    if (
      !i.NetworkSettings.Ports["5432/tcp"]?.some((p) => p.HostPort === "54322")
    )
      throw new Error("STOP: local database port binding is absent");
  } else if (
    !/^phase0-test-\d+-\d+$/.test(container) ||
    i.Config.Labels?.["inlane.phase0"] !== "isolated" ||
    i.HostConfig.NetworkMode !== "none"
  ) {
    throw new Error("STOP: test database is not isolated/local");
  }
  return true;
}
export function sql(container, text, { readOnly = false, admin = false } = {}) {
  // Verify immediately before EVERY SQL operation, including each mutation.
  assertLocalDatabase(container);
  // The platform-admin password stays inside the already verified container;
  // never put it in a host environment, argument value, log, or SQL body.
  const command =
    admin && container === LOCAL_DB
      ? [
          "sh",
          "-c",
          'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -w -U supabase_admin -d postgres -At -v ON_ERROR_STOP=1',
        ]
      : [
          "psql",
          "-X",
          "-w",
          "-U",
          container === LOCAL_DB ? "postgres" : "supabase_admin",
          "-d",
          "postgres",
          "-At",
          "-v",
          "ON_ERROR_STOP=1",
        ];
  return docker(
    ["exec", "-i", container, ...command],
    readOnly ? `BEGIN READ ONLY;\n${text}\nCOMMIT;` : text,
  );
}
export const migrations = () =>
  readdirSync("supabase/migrations")
    .filter((f) => /^20261013\d{6}_phase0_/.test(f))
    .sort();
export function reconcileLocalBaseline(container) {
  // This is an adoption manifest, NOT a claim that missing historical migrations ran.
  // Validate the actual prerequisites; never replay the old directory or repair
  // Supabase's historical version identifiers by guessing equivalence.
  const check = sql(
    container,
    `SELECT count(*) FROM information_schema.columns
    WHERE table_schema='public' AND ((table_name='Schedule' AND column_name IN
      ('id','instructor_id','enrollment_id','started_at','ended_at','calendar_sequence'))
      OR (table_name='enrollment' AND column_name IN ('id','payment_status')));
    SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname IN
      ('can_reallocate_trainers','get_trainer_reallocation_context','get_trainer_coverage','trainer_decision_affected_schedules');`,
    { readOnly: true },
  );
  if (!check.includes("\n8\n4\n"))
    throw new Error("STOP: inspected Phase 0 baseline prerequisites differ");
  const files = readdirSync("supabase/migrations").filter((f) =>
    f.endsWith(".sql"),
  );
  const prefixes = files.map((f) => f.split("_")[0]);
  const collisions = [
    ...new Set(prefixes.filter((v, n) => prefixes.indexOf(v) !== n)),
  ];
  // Pre-existing work is not renamed. The manifest explicitly acknowledges the
  // imported/manual-applied baseline; new migrations use unique 14-digit IDs.
  sql(
    container,
    `BEGIN;
    CREATE TABLE IF NOT EXISTS public.phase0_local_migration_manifest (
      version text PRIMARY KEY, checksum text NOT NULL, kind text NOT NULL,
      details jsonb NOT NULL DEFAULT '{}', installed_at timestamptz NOT NULL DEFAULT now());
    ALTER TABLE public.phase0_local_migration_manifest ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public.phase0_local_migration_manifest FROM PUBLIC,anon,authenticated;
    INSERT INTO public.phase0_local_migration_manifest(version,checksum,kind,details)
    SELECT 'adopted-local-baseline',md5(string_agg(table_name||column_name||udt_name,',' ORDER BY table_name,ordinal_position)),
      'adopted-not-replayed',jsonb_build_object('historical_prefix_collisions','${JSON.stringify(collisions).replace(/'/g, "''")}'::jsonb,
      'history_policy','Historical entries are not rewritten; absent unrelated objects remain explicit limitations',
      'recorded_versions',(SELECT jsonb_agg(version ORDER BY version) FROM supabase_migrations.schema_migrations))
    FROM information_schema.columns WHERE table_schema='public'
    ON CONFLICT(version) DO NOTHING;
    COMMIT;`,
  );
}
export function applyMigrations(container) {
  if (container === LOCAL_DB)
    throw new Error(
      "Use scripts/apply-phase0-local.mjs for the protected atomic local installation",
    );
  reconcileLocalBaseline(container);
  for (const file of migrations()) {
    const body = readFileSync(`supabase/migrations/${file}`, "utf8");
    const checksum = createHash("sha256")
      .update(body.replace(/\r\n/g, "\n"))
      .digest("hex");
    const installed = sql(
      container,
      `SELECT checksum FROM public.phase0_local_migration_manifest WHERE version='${file}';`,
      { readOnly: true },
    )
      .split(/\r?\n/)
      .find((v) => /^[a-f0-9]{64}$/.test(v));
    if (installed) {
      if (installed !== checksum)
        throw new Error(`STOP: applied migration checksum changed: ${file}`);
      console.log(`Already applied locally: ${file}`);
      continue;
    }
    // Each file and its honest history entry commit atomically. Files contain no
    // transaction terminators so a failed migration cannot partially install.
    sql(
      container,
      `BEGIN;\n${body}\nINSERT INTO public.phase0_local_migration_manifest(version,checksum,kind)
      VALUES ('${file}','${checksum}','migration');
      INSERT INTO supabase_migrations.schema_migrations(version,name,statements)
      VALUES ('${file.split("_")[0]}','${file.slice(15, -4)}',ARRAY['Applied with guarded phase0-local runner'])
      ON CONFLICT(version) DO NOTHING;\nCOMMIT;`,
    );
    console.log(`Applied locally: ${file}`);
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  assertLocalDatabase(LOCAL_DB);
  if (process.argv.includes("--apply")) {
    // A separate process avoids a top-level-await import cycle: the protected
    // runner itself imports this module's locality checks.
    process.exitCode =
      spawnSync(
        process.execPath,
        [fileURLToPath(new URL("./apply-phase0-local.mjs", import.meta.url))],
        { stdio: "inherit" },
      ).status ?? 1;
  } else
    console.log(
      "Verified local database. --apply adopts the inspected baseline and applies only new Phase 0 migrations.",
    );
}
