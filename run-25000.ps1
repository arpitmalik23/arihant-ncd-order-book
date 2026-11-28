$ErrorActionPreference = 'Stop'

Set-Location $PSScriptRoot

$node24 = Join-Path $env:TEMP 'arihant-node-runtime\node_modules\node\bin\node.exe'
$secretPath = Join-Path $env:LOCALAPPDATA 'ArihantOrderBook\gcp-admin.xml'
$outputPath = Join-Path $PSScriptRoot 'LIVE_25000_RESULTS.txt'

if (-not (Test-Path -LiteralPath $node24)) {
    throw "Node.js 24 was not found at $node24"
}

if (-not (Test-Path -LiteralPath $secretPath)) {
    throw "The encrypted deployment key was not found at $secretPath"
}

$secureKey = Import-Clixml -LiteralPath $secretPath
$env:ADMIN_KEY = [Net.NetworkCredential]::new('', $secureKey).Password
$env:CLIENTS = '22727'
$env:CONCURRENCY = '256'

try {
    Write-Host 'Starting exactly 25,000 application requests...'
    Write-Host 'Target: https://34.27.255.189'
    Write-Host 'Keep this window open until PASSED or FAILED appears.'
    Write-Host ''

    & $node24 .\burst-http2.js 'https://34.27.255.189' |
        Tee-Object -FilePath $outputPath

    $testExitCode = $LASTEXITCODE
}
finally {
    Remove-Item Env:ADMIN_KEY -ErrorAction SilentlyContinue
    Remove-Item Env:CLIENTS -ErrorAction SilentlyContinue
    Remove-Item Env:CONCURRENCY -ErrorAction SilentlyContinue
}

if ($testExitCode -ne 0) {
    Write-Host "FAILED - exit code $testExitCode" -ForegroundColor Red
    exit $testExitCode
}

Write-Host ''
Write-Host 'PASSED - 25,000 application requests completed' -ForegroundColor Green
Write-Host "Results saved to $outputPath"
