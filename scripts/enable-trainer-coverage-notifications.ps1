<#
.SYNOPSIS
Manually allow NEW Trainer Coverage WhatsApp attempts in production.
.DESCRIPTION
This is NOT a database migration and is never run by builds/migrations.
Run only after production reconciliation, migrations, template settings,
provider approval, existing Operations access checks, current Edge/frontend
deployment and an approved controlled delivery check.

This permits reassignment WhatsApp attempts only. The next real
assignment can send immediately. It does not activate cron,
change database policy, deploy functions or retry previously claimed events.
The flag is not a global switch for every legacy app message.

Requires the installed Supabase CLI and an already authorized CLI login.
No credential is embedded/read/printed here. Supabase CLI handles its own auth.
.EXAMPLE
.\scripts\enable-trainer-coverage-notifications.ps1 -ConfirmProduction -WhatIf
Preview only. Does not invoke the CLI or access production.
.EXAMPLE
.\scripts\enable-trainer-coverage-notifications.ps1 -ConfirmProduction
REAL production secret update. Execute manually only after approval.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [switch]$ConfirmProduction
)

$ErrorActionPreference = 'Stop'
$ProjectRef = 'csnzgfzxnscumvjefpon'

if (-not $ConfirmProduction) {
  throw 'No change made. Explicit -ConfirmProduction is required after deployment, template, recipient and backlog verification. Use -ConfirmProduction -WhatIf to preview safely.'
}

$Action = 'Set TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS=false; allow NEW learner/trainer reassignment WhatsApp attempts'
if (-not $PSCmdlet.ShouldProcess("PRODUCTION Supabase project $ProjectRef", $Action)) {
  return
}

$Cli = Get-Command -Name 'supabase' -ErrorAction SilentlyContinue
if ($null -eq $Cli) {
  throw 'No change made. Install the Supabase CLI and sign in with an authorized account first; this script does not download tools or create credentials.'
}

$CliArguments = @(
  'secrets',
  'set',
  'TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS=false',
  '--project-ref',
  $ProjectRef
)
$global:LASTEXITCODE = 0
& $Cli @CliArguments
if ($LASTEXITCODE -ne 0) {
  throw 'Supabase CLI reported failure. Verify the remote flag securely before retrying; no automatic retry was attempted.'
}

Write-Host 'Supabase CLI reported the production notification flag updated. No database policy, cron or deployment was changed by this script.'
Write-Host 'This is not proof of delivery. Verify the deployed runtime and an explicitly approved controlled notification.'
Write-Host 'To pause new reassignment WhatsApp attempts later, set TRAINER_REALLOCATION_DISABLE_NOTIFICATIONS=true for the same project.'
