[CmdletBinding()]
param(
    [string]$DshCli = $env:BEACON_DSH_CLI,
    [string]$Profile = $env:BEACON_DSH_PROFILE
)

$ErrorActionPreference = 'Stop'
if (!$DshCli) { $DshCli = 'dsh' }
if (!$Profile) { $Profile = 'desktop' }
$cli = Get-Command $DshCli -CommandType Application -ErrorAction Stop
$version = '1.28.6'
$expectedHash = '7d6d677fe52fe786cce0e1e19ded5ad496628dcf8bbf768e10b5e8a5c7c8e6c2'
$filename = "beacon-dsh-plugin-$version.tgz"
$url = "https://test.fpigeon.fun/downloads/beacon-dsh/$filename"
$directory = Join-Path $HOME '.dsh/beacon/packages'
$package = Join-Path $directory $filename
$stage = Join-Path $directory ('.beacon-dsh-' + [guid]::NewGuid())

New-Item -ItemType Directory -Force -Path $directory | Out-Null
try {
    if (!(Test-Path -LiteralPath $package -PathType Leaf) -or
        (Get-FileHash -LiteralPath $package -Algorithm SHA256).Hash -ne $expectedHash) {
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $stage -TimeoutSec 60
        if ((Get-FileHash -LiteralPath $stage -Algorithm SHA256).Hash -ne $expectedHash) {
            throw 'Beacon plugin package SHA-256 verification failed.'
        }
        Move-Item -LiteralPath $stage -Destination $package -Force
    }
    & $cli.Source plugin --profile $Profile add $package
    if ($LASTEXITCODE -ne 0) { throw "DSH plugin installation failed (exit $LASTEXITCODE)." }
    Write-Output "Beacon DSH plugin $version installed. Restart DeepSeek Harness."
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force }
}
