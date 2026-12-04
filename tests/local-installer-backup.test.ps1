# Run on a disposable Windows test machine, never a customer's device.
$ErrorActionPreference = "Stop"
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ("nabta-preinstall-test-" + [Guid]::NewGuid().ToString("N"))
$roaming = Join-Path $temp "roaming"
$desktop = Join-Path $roaming "@nabta\desktop"
$localData = Join-Path $desktop "local-data"
$script = Join-Path $PSScriptRoot "..\scripts\windows\create-preinstall-backup.ps1"
$backupRoot = Join-Path $roaming "@nabta\desktop-preinstall-backups"
$exe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
try {
  New-Item -ItemType Directory -Force -Path (Join-Path $localData "pglite"), (Join-Path $localData "runtime") | Out-Null
  $live = Join-Path $localData "pglite\data.test"
  [IO.File]::WriteAllText($live, "existing POS fixture")
  [IO.File]::WriteAllText((Join-Path $localData "runtime\server-secrets.json"), '{"fixture":true}')
  [IO.File]::WriteAllText((Join-Path $desktop "connection.json"), '{"terminalId":"example"}')
  $hash = (Get-FileHash -LiteralPath $live -Algorithm SHA256).Hash

  & $exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script -AppDataPath $roaming
  if ($LASTEXITCODE -ne 0) { throw "Pre-install backup failed on fixture." }
  $snapshots = @(Get-ChildItem -LiteralPath $backupRoot -Directory)
  if ($snapshots.Count -ne 1 -or $snapshots[0].Name.EndsWith(".partial")) { throw "Expected exactly one complete backup." }
  $snapshot = $snapshots[0].FullName
  if ((Get-FileHash -LiteralPath (Join-Path $snapshot "local-data\pglite\data.test") -Algorithm SHA256).Hash -ne $hash) {
    throw "Fixture database copy changed."
  }
  if (-not (Test-Path -LiteralPath (Join-Path $snapshot "connection.json")) -or
      -not (Test-Path -LiteralPath (Join-Path $snapshot "local-data\runtime\server-secrets.json"))) {
    throw "Fixture configuration was not preserved."
  }
  if ((Get-FileHash -LiteralPath $live -Algorithm SHA256).Hash -ne $hash) { throw "Live fixture changed." }

  # A locked live file must abort backup rather than advertise partial data.
  $lock = [IO.File]::Open($live, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  try {
    & $exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script -AppDataPath $roaming
    if ($LASTEXITCODE -eq 0) { throw "Backup unexpectedly accepted a locked database file." }
  } finally { $lock.Dispose() }
  $complete = @(Get-ChildItem -LiteralPath $backupRoot -Directory | Where-Object { -not $_.Name.EndsWith(".partial") })
  if ($complete.Count -ne 1) { throw "Failed copy was incorrectly marked complete." }
  if ((Get-FileHash -LiteralPath $live -Algorithm SHA256).Hash -ne $hash) { throw "Failed backup changed live data." }
  Write-Output "Local installer backup tests passed."
} finally {
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}

# The expected locked-file failure left LASTEXITCODE=1; assertions above passed.
exit 0
