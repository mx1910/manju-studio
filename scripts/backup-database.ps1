[CmdletBinding()]
param([string]$ArchivePath)

function Assert-ManjuDatabaseName {
    param([string]$Name)
    if ([string]::IsNullOrWhiteSpace($Name) -or [Text.Encoding]::UTF8.GetByteCount($Name) -gt 63 -or
        $Name -match '[\x00-\x1f\x7f=]' -or $Name -match '^postgres(?:ql)?://') {
        throw 'Provide one explicit PostgreSQL database name.'
    }
}

function Get-ManjuPostgresEnvironment {
    param([string]$Database)

    $connection = ([string]$env:MANJU_DATABASE_URL).Trim()
    $connectionFile = ([string]$env:MANJU_DATABASE_URL_FILE).Trim()
    if ($connection -and $connectionFile) {
        throw 'Set either MANJU_DATABASE_URL or MANJU_DATABASE_URL_FILE.'
    }
    if ($connectionFile) {
        try {
            $connection = Get-Content -LiteralPath $connectionFile -Raw -Encoding UTF8 -ErrorAction Stop
        } catch {
            throw 'Unable to read the configured database credential file.'
        }
    }
    if ([string]::IsNullOrWhiteSpace($connection)) {
        throw 'Set MANJU_DATABASE_URL or MANJU_DATABASE_URL_FILE before using the database tools.'
    }

    $uri = $null
    if ($connection.Trim() -notmatch '^postgres(?:ql)?://[^/?#]+/[^/?#]+(?:\?[^#]*)?$' -or
        -not [uri]::TryCreate($connection.Trim(), [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -notin @('postgres', 'postgresql') -or
        $uri.HostNameType -notin @('Dns', 'IPv4', 'IPv6') -or $uri.Fragment -or
        $uri.AbsolutePath -notmatch '^/[^/]+$' -or $uri.Port -eq 0) {
        throw 'Provide a PostgreSQL URI with a single host and an explicit source database.'
    }

    $sourceDatabase = [uri]::UnescapeDataString($uri.AbsolutePath.Substring(1))
    Assert-ManjuDatabaseName $sourceDatabase
    if (-not $Database) { $Database = $sourceDatabase }
    Assert-ManjuDatabaseName $Database

    $pg = @{
        PGHOST = $uri.DnsSafeHost.Trim([char[]]'[]')
        PGPORT = if ($uri.Port -lt 0) { '5432' } else { [string]$uri.Port }
        PGDATABASE = $Database
        PGCLIENTENCODING = 'UTF8'
        PGCONNECT_TIMEOUT = '10'
    }
    if ($uri.UserInfo) {
        $credentials = $uri.UserInfo -split ':', 2
        $pg.PGUSER = [uri]::UnescapeDataString($credentials[0])
        if ($credentials.Count -gt 1) { $pg.PGPASSWORD = [uri]::UnescapeDataString($credentials[1]) }
        if ($pg.PGUSER.Contains([char]0) -or ([string]$pg.PGPASSWORD).Contains([char]0)) {
            throw 'The PostgreSQL URI contains an invalid credential character.'
        }
    }
    if ($uri.Query) {
        if ($uri.Query -cnotmatch '^\?sslmode=(disable|allow|prefer|require|verify-ca|verify-full)$') {
            throw 'The PostgreSQL URI may specify a single supported sslmode option.'
        }
        $pg.PGSSLMODE = $uri.Query.Substring('?sslmode='.Length)
    }
    return $pg
}

function Invoke-ManjuPostgres {
    param(
        [string]$Tool,
        [string[]]$ArgumentList,
        [hashtable]$PgEnvironment
    )
    $command = Get-Command -Name $Tool -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { throw "PostgreSQL command $Tool is missing from PATH." }

    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $command.Source
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    if ($info.PSObject.Properties['ArgumentList']) {
        foreach ($argument in $ArgumentList) { $info.ArgumentList.Add($argument) }
    } else {
        # Windows PowerShell uses .NET Framework. Quote arguments for the native Windows parser.
        $info.Arguments = ($ArgumentList | ForEach-Object {
            '"' + (($_ -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
        }) -join ' '
    }

    foreach ($key in @($info.EnvironmentVariables.Keys)) {
        if ($key -match '^PG' -or $key -in @('MANJU_DATABASE_URL', 'MANJU_DATABASE_URL_FILE')) {
            $info.EnvironmentVariables.Remove($key)
        }
    }
    foreach ($entry in $PgEnvironment.GetEnumerator()) {
        $info.EnvironmentVariables[$entry.Key] = [string]$entry.Value
    }

    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $info
    try {
        [void]$process.Start()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        $output = $stdout.GetAwaiter().GetResult()
        [void]$stderr.GetAwaiter().GetResult()
        # Raw diagnostics can contain connection details; do not emit them.
        if ($process.ExitCode -ne 0) { throw "$Tool failed (exit code $($process.ExitCode))." }
        return $output
    } finally {
        $process.Dispose()
    }
}

if ($MyInvocation.InvocationName -eq '.') { return }

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($ArchivePath)) { throw 'Supply -ArchivePath for a new backup archive.' }
$archive = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ArchivePath)
$directory = [IO.Path]::GetDirectoryName($archive)
$checksumFile = $archive + '.sha256'
if (-not [IO.Directory]::Exists($directory)) { throw 'The archive directory must already exist.' }
if ((Test-Path -LiteralPath $archive) -or (Test-Path -LiteralPath $checksumFile)) {
    throw 'The archive or its checksum file already exists. Choose a new path.'
}

$pg = Get-ManjuPostgresEnvironment
Write-Host ('Backup source host {0}, port {1}, database {2}' -f $pg.PGHOST, $pg.PGPORT, $pg.PGDATABASE)
Write-Host ('Backup archive {0}' -f $archive)
$temporary = Join-Path $directory ('.manju-backup-' + [Guid]::NewGuid().ToString('N'))
$temporaryChecksum = $temporary + '.sha256'
$publishedChecksum = $false
$publishedArchive = $false
try {
    $null = Invoke-ManjuPostgres pg_dump @(
        '--format=custom', '--no-password', '--exclude-table-data=public.sessions', '--file', $temporary
    ) $pg
    $sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $temporary).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText($temporaryChecksum, "$sha256`n", [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($temporaryChecksum, $checksumFile)
    $publishedChecksum = $true
    [IO.File]::Move($temporary, $archive)
    $publishedArchive = $true
    Write-Host ('Backup complete. SHA-256 {0}' -f $sha256)
} finally {
    [IO.File]::Delete($temporary)
    [IO.File]::Delete($temporaryChecksum)
    if ($publishedChecksum -and -not $publishedArchive) { [IO.File]::Delete($checksumFile) }
}
