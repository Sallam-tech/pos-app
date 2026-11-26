param(
 [Parameter(Mandatory=$true)][string]$ElectronDirectory,
 [Parameter(Mandatory=$true)][string]$NodeExecutable,
 [Parameter(Mandatory=$true)][string]$InnoCompiler,
 [Parameter(Mandatory=$true)][string]$CloudConfig,
 [Parameter(Mandatory=$true)][string]$OutputDirectory,
 [string]$Release='1.0.0'
)
# Builds the read-only owner viewer. The page bundle comes from the reviewed web toolchain (no extra install).
# CloudConfig is a JSON file with exactly {"url":"https://<project>.supabase.co","publishableKey":"..."}: no service key.
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$projectRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$OutputDirectory=[IO.Path]::GetFullPath($OutputDirectory)
if(-not $OutputDirectory.StartsWith($projectRoot+'\',[StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $OutputDirectory)){throw 'A new workspace artifact directory is required.'}
function RequireHash([string]$File,[string]$Expected){if((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Expected){throw ('Reviewed tool hash mismatch: '+[IO.Path]::GetFileName($File))}}
# Same reviewed tools as the Shop POS build (Electron 45.4.1, Node 24.22.3, Inno Setup 7.1.1).
RequireHash (Join-Path $ElectronDirectory 'electron.exe') 'a547b53fbee4dd4adca1a88e215270d06f7cb1e7d333ee402fb3dd677392a87a'
RequireHash $NodeExecutable '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
RequireHash $InnoCompiler 'e0f9f1dc32032650c6629f6dee41eb6d20ba140e4e3c07c25d8a24f9ba781644'
$cloud=Get-Content -LiteralPath $CloudConfig -Raw | ConvertFrom-Json
if((@($cloud.PSObject.Properties.Name) | Sort-Object) -join ',' -ne 'publishableKey,url'){throw 'Cloud config must contain only url and publishableKey.'}
if($cloud.url -notmatch '^https://[a-z0-9]{20}\.supabase\.co$'){throw 'Cloud URL must be a Supabase project address.'}
if($cloud.publishableKey -notmatch '^(sb_publishable_[A-Za-z0-9_-]{20,120}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})$'){throw 'The key must be a publishable (public) key.'}
if($cloud.publishableKey -match 'service_role'){throw 'A service key must never be packaged.'}
$work=Join-Path $OutputDirectory 'work'; $payload=Join-Path $work 'payload'; $installers=Join-Path $OutputDirectory 'installers'
New-Item -ItemType Directory -Force -Path $payload,$installers | Out-Null
# 1. Page bundle.
Push-Location $PSScriptRoot
try{
 & $NodeExecutable (Join-Path $projectRoot 'web\node_modules\vite\bin\vite.js') build
 if($LASTEXITCODE -ne 0){throw 'Viewer bundle build failed.'}
}finally{Pop-Location}
$dist=Join-Path $PSScriptRoot 'dist'
$indexFile=Join-Path $dist 'index.html'
$index=(Get-Content -LiteralPath $indexFile -Raw).Replace('__CONNECT_SRC__',$cloud.url)
if($index.Contains('__CONNECT_SRC__')){throw 'CSP placeholder was not replaced.'}
[IO.File]::WriteAllText($indexFile,$index,(New-Object Text.UTF8Encoding($false)))
# 2. Application directory: the reviewed Electron runtime plus the viewer.
Copy-Item -Path (Join-Path $ElectronDirectory '*') -Destination $payload -Recurse -Force
Remove-Item -LiteralPath (Join-Path $payload 'resources\default_app.asar') -Force -ErrorAction SilentlyContinue
Rename-Item -LiteralPath (Join-Path $payload 'electron.exe') -NewName 'Shop POS Remote.exe'
$app=Join-Path $payload 'resources\app'
New-Item -ItemType Directory -Force -Path $app | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Destination $app
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'electron') -Destination $app -Recurse
Copy-Item -LiteralPath $dist -Destination $app -Recurse
Copy-Item -LiteralPath (Join-Path $projectRoot 'desktop\shop-logo.ico') -Destination $app
[IO.File]::WriteAllText((Join-Path $payload 'resources\cloud.json'),('{"url":"'+$cloud.url+'","publishableKey":"'+$cloud.publishableKey+'"}'),(New-Object Text.UTF8Encoding($false)))
# 3. Safety checks on what is about to ship.
$text=Get-ChildItem -LiteralPath $app -Recurse -File | Where-Object { $_.Extension -in '.js','.cjs','.html','.json','.css' } | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw }
if(($text -join "`n") -match 'service_role|pos_publish_batch|pos_claim_device_enrollment'){throw 'Viewer contains a forbidden reference.'}
# 4. Installer.
& $InnoCompiler "/DPayload=$payload" "/DOutput=$installers" "/DAppRelease=$Release" (Join-Path $PSScriptRoot 'installer-remote.iss')
if($LASTEXITCODE -ne 0){throw 'Installer compile failed.'}
$setup=Get-ChildItem -LiteralPath $installers -Filter '*.exe' | Select-Object -First 1
Write-Output ('Installer: '+$setup.FullName)
Write-Output ('SHA-256: '+(Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash.ToLowerInvariant())
