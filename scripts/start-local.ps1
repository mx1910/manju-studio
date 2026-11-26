[CmdletBinding()]
param([switch]$SkipBuild, [switch]$Dev, [ValidateRange(1, 65535)][int]$Port = 5173)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$previousDatabaseUrl = $env:MANJU_DATABASE_URL
$previousStudioHost = $env:MANJU_HOST
$previousStudioPort = $env:MANJU_PORT

function Invoke-LocalCommand {
    param([string]$Command, [string[]]$Arguments)
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command exited with code $LASTEXITCODE." }
}

Push-Location -LiteralPath $projectRoot
try {
    if (-not $env:MANJU_DATABASE_URL -and -not $env:MANJU_DATABASE_URL_FILE) {
        $runtimeDirectory = Join-Path $projectRoot '.local'
        $clusterDirectory = Join-Path $runtimeDirectory 'postgres'
        $passwordFile = Join-Path $runtimeDirectory 'postgres-password'
        $logFile = Join-Path $runtimeDirectory 'postgres.log'
        $databasePort = 55439
        $databaseUser = 'manju_local'
        Get-Command initdb, pg_ctl -ErrorAction Stop | Out-Null
        New-Item -ItemType Directory -Force -Path $runtimeDirectory | Out-Null
        if (-not (Test-Path -LiteralPath $passwordFile)) {
            if (Test-Path -LiteralPath (Join-Path $clusterDirectory 'PG_VERSION')) {
                throw 'The existing local database is missing its password file.'
            }
            $password = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
            Set-Content -LiteralPath $passwordFile -Value $password -Encoding ascii
        }
        $password = (Get-Content -LiteralPath $passwordFile -Raw).Trim()
        if (-not (Test-Path -LiteralPath (Join-Path $clusterDirectory 'PG_VERSION'))) {
            Invoke-LocalCommand initdb @('-D', $clusterDirectory, '-U', $databaseUser, '--encoding=UTF8', '--locale=C', '--auth=scram-sha-256', "--pwfile=$passwordFile")
        }
        & pg_ctl status -D $clusterDirectory *> $null
        if ($LASTEXITCODE -ne 0) {
            Invoke-LocalCommand pg_ctl @('start', '-D', $clusterDirectory, '-l', $logFile, '-o', "-h 127.0.0.1 -p $databasePort", '-w')
        }
        $env:MANJU_DATABASE_URL = "postgresql://${databaseUser}:${password}@127.0.0.1:${databasePort}/postgres"
    }

    $env:MANJU_HOST = '127.0.0.1'
    $env:MANJU_PORT = [string]$Port
    if (-not (Test-Path -LiteralPath 'node_modules/.bin/vite.cmd')) {
        Invoke-LocalCommand npm.cmd @('ci')
    }
    if ($Dev) {
        Invoke-LocalCommand npm.cmd @('run', 'dev')
    } else {
        if (-not $SkipBuild) { Invoke-LocalCommand npm.cmd @('run', 'build') }
        Invoke-LocalCommand npm.cmd @('start')
    }
} finally {
    $env:MANJU_DATABASE_URL = $previousDatabaseUrl
    $env:MANJU_HOST = $previousStudioHost
    $env:MANJU_PORT = $previousStudioPort
    Pop-Location
}
