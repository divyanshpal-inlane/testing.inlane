/* eslint-env es2020 */
// node --test tests/trainer-coverage-permissions/server.test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))(
  "esbuild",
);
const built = await build({
  entryPoints: ["supabase/functions/_shared/trainer-coverage-permissions.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const {
  trainerCoveragePermissions,
  canUseTrainerCoverage,
  TRAINER_COVERAGE_PERMISSIONS: keys,
} = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
);
function fixture({
  admins = [{ id: "actor", phone: "9000000001", is_super_admin: false }],
  permissions = [keys[0]],
  members = [],
  memberPermissions = [],
  fail = "",
} = {}) {
  const reads = [];
  const service = {
    from(table) {
      reads.push(table);
      const q = {
        select: () => q,
        in: () => q,
        limit: () => q,
        eq: () => q,
        then(resolve) {
          return Promise.resolve({
            data:
              table === "Admin"
                ? admins
                : table === "User"
                  ? members
                  : (table === "user_permissions"
                      ? memberPermissions
                      : permissions
                    ).map((permission) => ({ permission })),
            error:
              table === fail ? { message: "Synthetic read failure" } : null,
          }).then(resolve);
        },
      };
      return q;
    },
  };
  return { service, reads };
}
test("server registry contains exactly the four requested permission keys", () => {
  assert.deepEqual(keys, [
    "trainer_coverage_view",
    "trainer_coverage_reassign",
    "trainer_coverage_escalations",
    "trainer_coverage_config",
  ]);
});
for (const key of keys) {
  test(`existing admin_permissions recognizes ${key} without assigning any persona`, async () => {
    const f = fixture({ permissions: [key] });
    assert.deepEqual(
      [...(await trainerCoveragePermissions(f.service, { id: "actor" }))],
      [key],
    );
    assert.deepEqual(f.reads, ["Admin", "admin_permissions"]);
  });
}
for (const action of [
  "affected",
  "affectedBatch",
  "search",
  "reschedule",
  "overrideSearch",
  "overrideAssign",
  "escalationRescheduleSearch",
  "escalationReschedule",
]) {
  test(`${action} requires the view foundation and its specific action permission`, () => {
    assert.equal(canUseTrainerCoverage(new Set(), action), false);
    assert.equal(canUseTrainerCoverage(new Set([keys[3]]), action), false);
    const extra =
      action === "reschedule"
        ? keys[1]
        : /override|escalation/.test(action)
          ? keys[2]
          : null;
    assert.equal(canUseTrainerCoverage(new Set([keys[0]]), action), !extra);
    assert.equal(
      canUseTrainerCoverage(
        new Set([keys[0], ...(extra ? [extra] : [])]),
        action,
      ),
      true,
    );
  });
}
for (const phone of ["9000000001", "919000000001", "+919000000001"]) {
  test(`verified auth phone matches the existing Admin phone convention: ${phone}`, async () => {
    const f = fixture();
    assert(
      (
        await trainerCoveragePermissions(f.service, {
          id: "auth-id-differs-from-profile",
          phone,
        })
      ).has(keys[0]),
    );
  });
}
test("super admin bypass is taken from the stored Admin row, not JWT metadata", async () => {
  const f = fixture({
    admins: [{ id: "actor", phone: "9000000001", is_super_admin: true }],
    permissions: [],
  });
  assert.deepEqual(
    [...(await trainerCoveragePermissions(f.service, { id: "actor" }))],
    keys,
  );
  assert.deepEqual(f.reads, ["Admin"]);
  const denied = fixture({ admins: [], permissions: keys });
  assert.equal(
    (
      await trainerCoveragePermissions(denied.service, {
        id: "not-an-admin",
        user_metadata: { user_role: "super_admin" },
      })
    ).size,
    0,
  );
});
test("existing team-member precedence and super-admin bypass match the frontend", async () => {
  const f = fixture({
    permissions: keys,
    members: [{ id: "member" }],
    memberPermissions: [keys[0]],
  });
  assert.deepEqual(
    [
      ...(await trainerCoveragePermissions(f.service, {
        id: "actor",
        phone: "919000000001",
      })),
    ],
    [keys[0]],
  );
});
for (const table of ["Admin", "User", "admin_permissions"]) {
  test(`permission lookup failure in ${table} fails closed`, async () => {
    const f = fixture({ fail: table });
    await assert.rejects(() =>
      trainerCoveragePermissions(f.service, {
        id: "actor",
        phone: "919000000001",
      }),
    );
  });
}
test("unrelated permissions do not grant Trainer Coverage", async () => {
  const f = fixture({
    permissions: ["schedule_management", "instructor_zone_map", "settings"],
  });
  const permissions = await trainerCoveragePermissions(f.service, {
    id: "actor",
  });
  assert.equal(canUseTrainerCoverage(permissions, "search"), false);
  assert(permissions.has("schedule_management"));
});
