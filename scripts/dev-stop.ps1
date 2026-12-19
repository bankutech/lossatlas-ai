$ErrorActionPreference = "SilentlyContinue"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$PidFile = Join-Path $Root ".lossatlas-pids.json"

function Stop-ProcessTree([int]$ParentPid) {
    if ($ParentPid -le 0) { return }
    $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $ParentPid" -ErrorAction SilentlyContinue
    foreach ($c in $children) {
        Stop-ProcessTree -ParentPid ([int]$c.ProcessId)
    }
    Stop-Process -Id $ParentPid -Force -ErrorAction SilentlyContinue
}

if (Test-Path $PidFile) {
    $pids = Get-Content $PidFile | ConvertFrom-Json
    foreach ($prop in $pids.PSObject.Properties) {
        $procId = [int]$prop.Value
        if ($procId -gt 0) {
            Stop-ProcessTree -ParentPid $procId
            Write-Host "Stopped $($prop.Name) ($procId)"
        }
    }
    Remove-Item -Force $PidFile -ErrorAction SilentlyContinue
} else {
    Write-Host "No .lossatlas-pids.json file found."
}

$PgBin = Join-Path $Root "data\pgsql\bin"
$PgData = Join-Path $Root "data\pgdata"
if ((Test-Path (Join-Path $PgBin "pg_ctl.exe")) -and (Test-Path (Join-Path $PgData "postmaster.pid"))) {
    Start-Process -FilePath (Join-Path $PgBin "pg_ctl.exe") `
        -ArgumentList "-D", "`"$PgData`"", "stop", "-m", "fast" `
        -WindowStyle Hidden -Wait | Out-Null
    Write-Host "Stopped local portable PostgreSQL ($PgData)"
}

Write-Host "All native LossAtlas AI processes stopped."
