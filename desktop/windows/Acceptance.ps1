param(
  [Parameter(Mandatory)][string]$Folder,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$PublisherSHA256,
  [Parameter(Mandatory)][string]$Report
)
$ErrorActionPreference = 'Stop'
$checks = [ordered]@{ checkedUtc = [DateTime]::UtcNow.ToString('o'); passed = $false }
try {
  $checks.osBuild = [Environment]::OSVersion.Version.Build
  $checks.tpm = [bool](Get-Tpm).TpmReady
  if (-not $checks.tpm) { throw 'TPM not ready' }
  foreach ($name in 'Planner.exe','Planner.dll') {
    $file = Join-Path $Folder $name
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    $checks[$name] = $signature.Status -eq 'Valid' -and
      $signature.SignerCertificate.GetCertHashString([System.Security.Cryptography.HashAlgorithmName]::SHA256) -eq $PublisherSHA256
    if (-not $checks[$name]) { throw "Unexpected publisher or invalid signature of $name" }
  }
  foreach ($probe in '--test-hardware','--test-identity') {
    $result = Start-Process -FilePath (Join-Path $Folder 'Planner.exe') -ArgumentList $probe -PassThru -Wait
    $checks[$probe] = $result.ExitCode
    if ($result.ExitCode -ne 0) { throw "$probe failed" }
  }
  $checks.passed = $true
} finally {
  $checks | ConvertTo-Json | Out-File -LiteralPath $Report -NoClobber -Encoding utf8
}
