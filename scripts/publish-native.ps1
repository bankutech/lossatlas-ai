$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Dist = Join-Path $Root "dist-native"
Remove-Item -Recurse -Force $Dist -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Dist | Out-Null

Write-Host "[1/3] Building React SPA..."
Push-Location (Join-Path $Root "web")
npm ci --no-audit --no-fund
npm run build
Pop-Location

Write-Host "[2/3] Publishing ASP.NET Core 10 API + bundled React SPA into dist-native/api..."
$ApiOut = Join-Path $Dist "api"
dotnet publish (Join-Path $Root "backend\src\LossAtlas.Api\LossAtlas.Api.csproj") -c Release -o $ApiOut
$WwwRoot = Join-Path $ApiOut "wwwroot"
New-Item -ItemType Directory -Force -Path $WwwRoot | Out-Null
Copy-Item -Recurse -Force (Join-Path $Root "web\dist\*") $WwwRoot
$MigOut = Join-Path $ApiOut "migrations"
New-Item -ItemType Directory -Force -Path $MigOut | Out-Null
Copy-Item -Force (Join-Path $Root "db\migrations\*.sql") $MigOut

Write-Host "[3/3] Staging Python AI service into dist-native/ai-service..."
$AiOut = Join-Path $Dist "ai-service"
New-Item -ItemType Directory -Force -Path $AiOut | Out-Null
Copy-Item -Force (Join-Path $Root "ai-service\requirements.txt") $AiOut
Copy-Item -Recurse -Force (Join-Path $Root "ai-service\app") (Join-Path $AiOut "app")

Write-Host "Done! Native deployment bundles ready in: $Dist" -ForegroundColor Green
