param(
  [string]$AppDataPath = $env:APPDATA,
  [string]$DocumentsPath, # Accepted for old uninstallers; backups stay on local disk.
  [string]$InstallRoot
)

$ErrorActionPreference = "Stop"
$stamp = (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + [Guid]::NewGuid().ToString("N")
$appExeName = ([string][char]0x0646 + [char]0x0628 + [char]0x062A + [char]0x0629) + ".exe"

function Assert-NabtaStopped {
  $appExecutables = @($appExeName, "Nabta.exe", "Nabta-POS.exe")
  $processes = @(Get-CimInstance Win32_Process | Where-Object {
    ($appExecutables -contains $_.Name) -or
    ($InstallRoot -and $_.CommandLine -like "*--run-server*" -and $_.ExecutablePath -and
      $_.ExecutablePath.StartsWith($InstallRoot.TrimEnd('\') + "\", [StringComparison]::OrdinalIgnoreCase))
  })
  if ($processes.Count -gt 0) {
    throw "Nabta is still running. Close all Nabta windows and let the local host stop before updating."
  }
  $service = Get-Service -Name "NabtaPOSServer" -ErrorAction SilentlyContinue
  if ($service -and $service.Status -ne "Stopped") {
    throw "The legacy NabtaPOSServer service is running. Stop it normally before copying the database."
  }
  if (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue) {
    $task = Get-ScheduledTask -TaskName "NabtaPOSServer" -ErrorAction SilentlyContinue
    if ($task -and $task.State -eq "Running") {
      throw "The legacy NabtaPOSServer scheduled task is running. Stop it normally before copying the database."
    }
  }
}

function Copy-VerifiedTree([string]$Source, [string]$Destination) {
  if (-not (Test-Path -LiteralPath $Source)) { return }
  $sourceItem = Get-Item -LiteralPath $Source -Force
  if (($sourceItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Refusing a junction or symbolic-link data source: $Source"
  }
  if (-not $sourceItem.PSIsContainer) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Destination) | Out-Null
    Copy-Item -LiteralPath $Source -Destination $Destination
    if ((Get-FileHash -LiteralPath $Source -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash) {
      throw "Nabta backup checksum verification failed."
    }
    return
  }

  # Inspect each directory before descending into it. In particular, Windows
  # PowerShell 5.1 may follow junctions when asked for an unrestricted recurse.
  $items = New-Object 'System.Collections.Generic.List[System.IO.FileSystemInfo]'
  $queue = New-Object 'System.Collections.Generic.Queue[string]'
  $queue.Enqueue($sourceItem.FullName)
  while ($queue.Count -gt 0) {
    foreach ($item in (Get-ChildItem -LiteralPath ($queue.Dequeue()) -Force)) {
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Unexpected junction or symbolic link inside Nabta data."
      }
      $items.Add($item)
      if ($item.PSIsContainer) { $queue.Enqueue($item.FullName) }
    }
  }
  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  & robocopy.exe $Source $Destination /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /XJ /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Nabta backup copy failed (robocopy $LASTEXITCODE)." }

  $files = @($items | Where-Object { -not $_.PSIsContainer })
  $copied = @(Get-ChildItem -LiteralPath $Destination -File -Force -Recurse)
  if ($files.Count -ne $copied.Count) { throw "Nabta backup file count mismatch." }
  foreach ($file in $files) {
    $relative = $file.FullName.Substring($sourceItem.FullName.TrimEnd('\').Length).TrimStart('\')
    $target = Join-Path $Destination $relative
    if (-not (Test-Path -LiteralPath $target -PathType Leaf)) { throw "Nabta backup is incomplete." }
    if ((Get-Item -LiteralPath $target).Length -ne $file.Length -or
        (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash) {
      throw "Nabta backup checksum verification failed."
    }
  }
}

function Save-Snapshot([string]$Root, [string]$BackupParent, [string[]]$Names) {
  if (-not (Test-Path -LiteralPath $Root -PathType Container)) { return }
  $existing = @($Names | Where-Object { Test-Path -LiteralPath (Join-Path $Root $_) })
  if ($existing.Count -eq 0) { return }

  Assert-NabtaStopped
  $partial = Join-Path $BackupParent ($stamp + ".partial")
  $complete = Join-Path $BackupParent $stamp
  New-Item -ItemType Directory -Force -Path $partial | Out-Null
  foreach ($name in $existing) {
    Copy-VerifiedTree (Join-Path $Root $name) (Join-Path $partial $name)
  }
  Assert-NabtaStopped
  Rename-Item -LiteralPath $partial -NewName $stamp
  Write-Output "Verified Nabta backup: $complete"

  # Every update adds a full copy of the store. Keep the newest verified
  # snapshots so repeated updates cannot silently fill the disk. Only folders
  # named exactly like this script's own snapshots are considered.
  $keep = 10
  $snapshots = @(Get-ChildItem -LiteralPath $BackupParent -Directory -Force |
    Where-Object { $_.Name -match '^\d{8}-\d{6}-[0-9a-f]{32}$' } |
    Sort-Object Name -Descending)
  foreach ($old in ($snapshots | Select-Object -Skip $keep)) {
    if (($old.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
      Remove-Item -LiteralPath $old.FullName -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

try {
  # Per-machine NSIS can execute using another administrator's profile. Find
  # every existing Nabta store under normal/elevated Windows user profiles,
  # without ever changing the contents of the original application data.
  $roamingPaths = @($AppDataPath, $env:APPDATA, [Environment]::GetFolderPath("ApplicationData"))
  $profiles = @(Get-ChildItem -LiteralPath "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList")
  foreach ($profile in $profiles) {
    $profilePath = (Get-ItemProperty -LiteralPath $profile.PSPath).ProfileImagePath
    if ($profilePath) {
      $roamingPaths += Join-Path ([Environment]::ExpandEnvironmentVariables($profilePath)) "AppData\Roaming"
    }
  }
  foreach ($roaming in ($roamingPaths | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Sort-Object -Unique)) {
    $desktop = Join-Path $roaming "@nabta\desktop"
    $backupParent = Join-Path $roaming "@nabta\desktop-preinstall-backups"
    # The host Chromium profile is transient, and backup archives already live
    # outside the active database. Snapshot the database, recovery candidates,
    # and runtime secrets plus configuration files; leave existing archives intact.
    $names = @("connection.json", "hardware-settings.json", "hardware-settings.previous.json", "Local Storage", "IndexedDB", "blob_storage")
    $localData = Join-Path $desktop "local-data"
    if (Test-Path -LiteralPath $localData -PathType Container) {
      $names += @(Get-ChildItem -LiteralPath $localData -Force -Directory | Where-Object {
        $_.Name -eq "runtime" -or $_.Name -eq "pglite" -or $_.Name -like "pglite.*"
      } | ForEach-Object { Join-Path "local-data" $_.Name })
    }
    Save-Snapshot $desktop $backupParent $names
  }
  if ($env:ProgramData) {
    $legacyRoot = Join-Path $env:ProgramData "Nabta"
    Save-Snapshot $legacyRoot (Join-Path $legacyRoot "preinstall-backups") @("data", "server")
  }
  # An older release may have left its own detached tunnel process active.
  # Stop only the executable explicitly bundled by this Nabta installation;
  # unrelated Cloudflare services are not touched.
  if ($InstallRoot) {
    Assert-NabtaStopped
    $ownedTunnelPaths = @(
      (Join-Path $InstallRoot "resources\cloudflared\cloudflared.exe"),
      (Join-Path $InstallRoot "resources\app.asar.unpacked\cloudflared\cloudflared.exe")
    )
    foreach ($tunnel in (Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'")) {
      if ($tunnel.ExecutablePath -and $ownedTunnelPaths -contains $tunnel.ExecutablePath) {
        Stop-Process -Id $tunnel.ProcessId -ErrorAction Stop
      }
    }
  }
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
