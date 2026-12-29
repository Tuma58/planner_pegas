param(
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{40}$')][string]$Thumbprint,
  [Parameter(Mandatory)][ValidatePattern('^https://')][string]$TimestampUrl
)
$ErrorActionPreference = 'Stop'
$publisher = Get-Item "Cert:\CurrentUser\My\$Thumbprint"
if (-not $publisher.HasPrivateKey) { throw 'Signing identity unavailable' }
$pin = $publisher.GetCertHashString([System.Security.Cryptography.HashAlgorithmName]::SHA256)
$project = Join-Path $PSScriptRoot 'Planner.csproj'
$out = Join-Path $PSScriptRoot "../build/release-$([Guid]::NewGuid())"
dotnet restore $project --locked-mode
if ($LASTEXITCODE) { throw 'Locked restore failed' }
dotnet publish $project -c Release --no-restore --self-contained false "-p:PublisherSHA256=$pin" -o $out
if ($LASTEXITCODE) { throw 'Build failed' }
foreach ($name in 'Planner.dll','Planner.exe') {
  $path = Join-Path $out $name
  signtool.exe sign /sha1 $Thumbprint /fd SHA256 /tr $TimestampUrl /td SHA256 $path
  if ($LASTEXITCODE) { throw "Signing failed for $name" }
  signtool.exe verify /pa /all $path
  if ($LASTEXITCODE) { throw "Verification failed for $name" }
}
Get-ChildItem -LiteralPath $out -File | Get-FileHash -Algorithm SHA256
