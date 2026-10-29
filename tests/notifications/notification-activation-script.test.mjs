// node --test tests/notifications/notification-activation-script.test.mjs
// PowerShell subprocess tests. EVERY Supabase invocation is a local function
// mock; no CLI authentication, production, database or provider is contacted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const file = path.resolve("scripts/enable-trainer-coverage-notifications.ps1");
const powershell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const probe = spawnSync(
  powershell,
  ["-NoProfile", "-NonInteractive", "-Command", "Write-Output ready"],
  { encoding: "utf8", windowsHide: true },
);
const available = probe.status === 0;
const options = { skip: available ? false : "PowerShell is not installed" };
function run(mode, exitCode = 0) {
  const command = `
$ErrorActionPreference='Stop'
$global:MockCliCalls=@()
$global:MockLookups=0
$global:LASTEXITCODE=99
function global:supabase {
  $global:MockCliCalls+=,@($args)
  $global:LASTEXITCODE=[int]$env:INLANE_TEST_CLI_EXIT
}
function global:Get-Command {
  param([string]$Name,[object]$ErrorAction)
  $global:MockLookups++
  if($Name -ne 'supabase'){throw 'Unexpected command lookup in isolated test'}
  if($env:INLANE_TEST_MODE -eq 'missing'){return $null}
  return Microsoft.PowerShell.Core\\Get-Command -Name supabase -CommandType Function
}
$errorText=$null
try {
  if($env:INLANE_TEST_MODE -eq 'no-confirm') {
    & $env:INLANE_TEST_SCRIPT
  } elseif($env:INLANE_TEST_MODE -eq 'preview') {
    & $env:INLANE_TEST_SCRIPT -ConfirmProduction -WhatIf
  } elseif($env:INLANE_TEST_MODE -eq 'wrong-project') {
    & $env:INLANE_TEST_SCRIPT -ConfirmProduction -ProjectRef 'another-project'
  } else {
    & $env:INLANE_TEST_SCRIPT -ConfirmProduction
  }
} catch { $errorText=$_.Exception.Message }
$result=[PSCustomObject]@{calls=@($global:MockCliCalls);lookups=$global:MockLookups;error=$errorText}
Write-Output ('ACTIVATION_TEST_RESULT:'+($result|ConvertTo-Json -Depth 5 -Compress))
`;
  const result = spawnSync(
    powershell,
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      env: {
        ...process.env,
        INLANE_TEST_SCRIPT: file,
        INLANE_TEST_MODE: mode,
        INLANE_TEST_CLI_EXIT: String(exitCode),
      },
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout
    .split(/\r?\n/)
    .find((l) => l.startsWith("ACTIVATION_TEST_RESULT:"));
  assert(line, result.stdout + result.stderr);
  return {
    ...JSON.parse(line.slice("ACTIVATION_TEST_RESULT:".length)),
    output: result.stdout,
  };
}

test("PowerShell activation file parses without errors", options, () => {
  const result = spawnSync(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `
$t=$null;$e=$null
[System.Management.Automation.Language.Parser]::ParseFile($env:INLANE_TEST_SCRIPT,[ref]$t,[ref]$e)|Out-Null
if($e.Count){$e|ForEach-Object {$_.Message};exit 1}
`,
    ],
    {
      env: { ...process.env, INLANE_TEST_SCRIPT: file },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
test(
  "without explicit production confirmation nothing is invoked",
  options,
  () => {
    const result = run("no-confirm");
    assert.deepEqual(result.calls, []);
    assert.equal(result.lookups, 0);
    assert.match(result.error, /Explicit -ConfirmProduction is required/);
  },
);
test(
  "WhatIf is a true offline preview even without touching the CLI",
  options,
  () => {
    const result = run("preview");
    assert.deepEqual(result.calls, []);
    assert.equal(result.lookups, 0);
    assert.equal(result.error, null);
    assert.match(
      result.output,
      /TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS=false/,
    );
    assert(
      !result.output.includes(
        "CLI reported the production notification flag updated",
      ),
    );
  },
);
test(
  "confirmed run sets only the one flag on the exact intended project",
  options,
  () => {
    const result = run("confirmed");
    assert.equal(result.error, null);
    assert.equal(result.lookups, 1);
    assert.deepEqual(result.calls, [
      [
        "secrets",
        "set",
        "TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS=false",
        "--project-ref",
        "csnzgfzxnscumvjefpon",
      ],
    ]);
    assert.match(result.output, /not proof of delivery/);
  },
);
test(
  "missing CLI fails without downloading tools or making a request",
  options,
  () => {
    const result = run("missing");
    assert.deepEqual(result.calls, []);
    assert.match(result.error, /Install the Supabase CLI/);
  },
);
test(
  "CLI failure is propagated without retries or a false success claim",
  options,
  () => {
    const result = run("confirmed", 1);
    assert.equal(result.calls.length, 1);
    assert.match(
      result.error,
      /Verify the remote flag securely before retrying/,
    );
    assert(
      !result.output.includes(
        "CLI reported the production notification flag updated",
      ),
    );
  },
);
test(
  "the production project cannot be replaced using an unrecognized parameter",
  options,
  () => {
    const result = run("wrong-project");
    assert.deepEqual(result.calls, []);
    assert(result.error);
  },
);
test("SQL activation references the separate script rather than pretending SQL changes Edge secrets", () => {
  const sql = readFileSync(
    "sql/enable_trainer_coverage_escalation.sql",
    "utf8",
  );
  assert(
    sql.includes(
      "enable-trainer-coverage-notifications.ps1 -ConfirmProduction -WhatIf",
    ),
  );
  assert(sql.includes("SQL cannot change a deployed Edge secret"));
  assert(
    sql.includes("SET LOCAL trainer_coverage.activation_approved = 'false';"),
  );
  assert(
    !readFileSync("package.json", "utf8").includes(
      "enable-trainer-coverage-notifications",
    ),
  );
});
