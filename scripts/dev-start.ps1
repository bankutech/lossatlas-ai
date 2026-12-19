$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$EnvFile = Join-Path $Root ".env"
$PidFile = Join-Path $Root ".lossatlas-pids.json"
$LogDir = Join-Path $Root ".logs"
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

if (-not (Test-Path $EnvFile)) {
    Write-Error "Missing .env file. Run: Copy-Item .env.example .env and configure DATABASE_URL (PostgreSQL 16+ with pgvector)."
}

Get-Content $EnvFile | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith("#")) { return }
    $idx = $line.IndexOf("=")
    if ($idx -lt 1) { return }
    $k = $line.Substring(0, $idx).Trim()
    $v = $line.Substring($idx + 1).Trim()
    if (-not ($v.StartsWith('"') -or $v.StartsWith("'"))) {
        $hashIdx = $v.IndexOf(" #")
        if ($hashIdx -gt 0) { $v = $v.Substring(0, $hashIdx).Trim() }
    } else {
        $v = $v.Trim('"', "'")
    }
    [Environment]::SetEnvironmentVariable($k, $v, "Process")
}

$DbUrl = [Environment]::GetEnvironmentVariable("DATABASE_URL", "Process")
if (-not $DbUrl) {
    Write-Error "DATABASE_URL is empty in .env. Configure a PostgreSQL + pgvector instance (e.g., Neon Free Tier or native/WSL2 Postgres)."
}

$PyExe = Join-Path $Root "ai-service\.venv\Scripts\python.exe"
if (-not (Test-Path $PyExe)) {
    Write-Host "Creating Python 3.12 virtual environment..."
    py -3.12 -m venv (Join-Path $Root "ai-service\.venv")
    & $PyExe -m pip install -r (Join-Path $Root "ai-service\requirements.txt")
}

$PgBin = Join-Path $Root "data\pgsql\bin"
$PgData = Join-Path $Root "data\pgdata"
$StartedLocalPg = $false
if ((Test-Path (Join-Path $PgBin "pg_ctl.exe")) -and (Test-Path (Join-Path $PgData "PG_VERSION")) -and ($DbUrl -match '@(127\.0\.0\.1|localhost)(?::(\d+))?/')) {
    $PgPort = if ($Matches[2]) { $Matches[2] } else { "5432" }
    & (Join-Path $PgBin "pg_isready.exe") -h 127.0.0.1 -p $PgPort -q 2>$null
    if ($LASTEXITCODE -ne 0) {
        $PidFilePg = Join-Path $PgData "postmaster.pid"
        if (Test-Path $PidFilePg) {
            $firstLine = (Get-Content $PidFilePg -TotalCount 1 -ErrorAction SilentlyContinue)
            $oldPid = 0
            if ([int]::TryParse(($firstLine -as [string]), [ref]$oldPid) -and $oldPid -gt 0) {
                $alive = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
                if (-not $alive) {
                    Write-Host "Removing stale postmaster.pid (dead PID $oldPid)..."
                    Remove-Item -Force $PidFilePg -ErrorAction SilentlyContinue
                }
            }
        }
        Write-Host "Starting portable local PostgreSQL 17 cluster (127.0.0.1:$PgPort)..."
        $pgOutLog = Join-Path $LogDir "postgresql.out.log"
        $pgErrLog = Join-Path $LogDir "postgresql.err.log"
        $pgProc = Start-Process -FilePath (Join-Path $PgBin "postgres.exe") `
            -ArgumentList "-D", "`"$PgData`"", "-p", "$PgPort" `
            -RedirectStandardOutput $pgOutLog `
            -RedirectStandardError $pgErrLog `
            -WindowStyle Hidden -PassThru
        $pgDeadline = (Get-Date).AddSeconds(30)
        $pgUp = $false
        while ((Get-Date) -lt $pgDeadline) {
            & (Join-Path $PgBin "pg_isready.exe") -h 127.0.0.1 -p $PgPort -q 2>$null
            if ($LASTEXITCODE -eq 0) { $pgUp = $true; break }
            if ($pgProc.HasExited) {
                Write-Error "Local PostgreSQL exited prematurely (code $($pgProc.ExitCode)). Check $pgErrLog"
            }
            Start-Sleep -Milliseconds 300
        }
        if (-not $pgUp) {
            Write-Error "Local PostgreSQL cluster did not accept connections on 127.0.0.1:$PgPort within 30s. Check $pgErrLog"
        }
        $StartedLocalPg = $true
    }
}

Write-Host "Checking PostgreSQL + pgvector connectivity..."
$env:PYTHONPATH = Join-Path $Root "ai-service"
@'
import os
from app.db_conn import open_pg_connection
conn = open_pg_connection(os.environ['DATABASE_URL'], timeout=8.0)
cur = conn.cursor()
cur.execute("SELECT version()")
print("Connected:", cur.fetchone()[0][:60])
cur.execute("SELECT extversion FROM pg_extension WHERE extname = 'vector'")
row = cur.fetchone()
print("pgvector:", row[0] if row else "NOT INSTALLED (will try CREATE EXTENSION in migration 001)")
cur.close()
conn.close()
'@ | & $PyExe - 2>&1 | ForEach-Object { Write-Host "  $_" }
if ($LASTEXITCODE -ne 0) {
    Write-Error "Unable to connect to PostgreSQL using DATABASE_URL in .env. Verify the database is reachable."
}

$ApiPort = if ($env:API_PORT) { $env:API_PORT } else { "8080" }
$AiPort = if ($env:AI_PORT) { $env:AI_PORT } else { "8000" }
$WebPort = if ($env:WEB_PORT) { $env:WEB_PORT } else { "5173" }

$env:ASPNETCORE_URLS = "http://127.0.0.1:$ApiPort"
$env:AiService__BaseUrl = "http://127.0.0.1:$AiPort"
$env:AiService__InternalToken = $env:INTERNAL_SERVICE_TOKEN
$env:Jwt__SigningKey = $env:JWT_SIGNING_KEY
$env:Jwt__Issuer = $env:JWT_ISSUER
$env:Jwt__Audience = $env:JWT_AUDIENCE
$env:Storage__LocalPath = Join-Path $Root "storage"
$env:LOCAL_STORAGE_PATH = Join-Path $Root "storage"
$env:Migrations__Path = Join-Path $Root "db\migrations"
$env:Seed__DemoUsers = $env:SEED_DEMO_USERS
$env:Seed__DemoPassword = $env:SEED_DEMO_PASSWORD
$env:Security__FourEyesReviewEnabled = $env:FOUR_EYES_REVIEW_ENABLED
$env:Security__IpHashSalt = $env:IP_HASH_SALT

New-Item -ItemType Directory -Force -Path $env:LOCAL_STORAGE_PATH | Out-Null

if (-not (Test-Path (Join-Path $Root "samples\generated\synthetic_01_reactor_overpressure_prelim.pdf"))) {
    & $PyExe (Join-Path $Root "samples\generate_samples.py")
}

Write-Host "Starting Python FastAPI inference service (127.0.0.1:$AiPort)..."
$aiProc = Start-Process -FilePath $PyExe -ArgumentList "-u", "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", $AiPort `
    -WorkingDirectory (Join-Path $Root "ai-service") `
    -RedirectStandardOutput (Join-Path $LogDir "ai-service.out.log") `
    -RedirectStandardError (Join-Path $LogDir "ai-service.err.log") `
    -WindowStyle Hidden -PassThru

Write-Host "Starting Python AI background worker..."
$workerProc = Start-Process -FilePath $PyExe -ArgumentList "-u", "-m", "app.worker" `
    -WorkingDirectory (Join-Path $Root "ai-service") `
    -RedirectStandardOutput (Join-Path $LogDir "ai-worker.out.log") `
    -RedirectStandardError (Join-Path $LogDir "ai-worker.err.log") `
    -WindowStyle Hidden -PassThru

Write-Host "Building & starting ASP.NET Core 10 API (127.0.0.1:$ApiPort)..."
Push-Location (Join-Path $Root "backend")
dotnet build "src\LossAtlas.Api\LossAtlas.Api.csproj" -c Debug -v minimal
if ($LASTEXITCODE -ne 0) { Pop-Location; Write-Error "dotnet build failed for LossAtlas.Api." }
Pop-Location
$ApiExe = Join-Path $Root "backend\src\LossAtlas.Api\bin\Debug\net10.0\LossAtlas.Api.exe"
$apiProc = Start-Process -FilePath $ApiExe `
    -WorkingDirectory (Join-Path $Root "backend\src\LossAtlas.Api") `
    -RedirectStandardOutput (Join-Path $LogDir "api.out.log") `
    -RedirectStandardError (Join-Path $LogDir "api.err.log") `
    -WindowStyle Hidden -PassThru

Write-Host "Starting React Vite UI (127.0.0.1:$WebPort)..."
$ViteJs = Join-Path $Root "web\node_modules\vite\bin\vite.js"
if (Test-Path $ViteJs) {
    $webProc = Start-Process -FilePath "node" -ArgumentList "node_modules\vite\bin\vite.js", "--port", $WebPort, "--host", "127.0.0.1" `
        -WorkingDirectory (Join-Path $Root "web") `
        -RedirectStandardOutput (Join-Path $LogDir "web.out.log") `
        -RedirectStandardError (Join-Path $LogDir "web.err.log") `
        -WindowStyle Hidden -PassThru
} else {
    $webProc = Start-Process -FilePath "npm.cmd" -ArgumentList "run", "dev", "--", "--port", $WebPort, "--host", "127.0.0.1" `
        -WorkingDirectory (Join-Path $Root "web") `
        -RedirectStandardOutput (Join-Path $LogDir "web.out.log") `
        -RedirectStandardError (Join-Path $LogDir "web.err.log") `
        -WindowStyle Hidden -PassThru
}

@{
    aiServicePid = $aiProc.Id
    aiWorkerPid  = $workerProc.Id
    apiPid       = $apiProc.Id
    webPid       = $webProc.Id
} | ConvertTo-Json | Set-Content $PidFile

Write-Host ""
Write-Host "LossAtlas AI native stack started (ZERO Docker):" -ForegroundColor Green
Write-Host "  UI:       http://127.0.0.1:$WebPort"
Write-Host "  API:      http://127.0.0.1:$ApiPort/health/ready"
Write-Host "  AI:       http://127.0.0.1:$AiPort/internal/health"
Write-Host "  Logs:     $LogDir"
Write-Host "  Stop all: powershell -ExecutionPolicy Bypass -File .\scripts\dev-stop.ps1"
