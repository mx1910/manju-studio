[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ArchivePath,
    [Parameter(Mandatory)][string]$TargetDatabase
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'backup-database.ps1') -ArchivePath $ArchivePath
Assert-ManjuDatabaseName $TargetDatabase

$archive = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ArchivePath)
$checksumFile = $archive + '.sha256'
if (-not [IO.File]::Exists($archive) -or -not [IO.File]::Exists($checksumFile)) {
    throw 'Both the backup archive and its .sha256 sidecar must exist.'
}
$expected = [IO.File]::ReadAllText($checksumFile).Trim()
if ($expected -notmatch '\A[0-9a-fA-F]{64}\z') { throw 'The backup checksum file is invalid.' }

$pg = Get-ManjuPostgresEnvironment -Database $TargetDatabase
Write-Host ('Restore target host {0}, port {1}, database {2}' -f $pg.PGHOST, $pg.PGPORT, $pg.PGDATABASE)
Write-Host ('Restore archive {0}' -f $archive)

$preflight = @'
SELECT current_database(), CASE
  WHEN EXISTS (
    SELECT 1 FROM pg_catalog.pg_stat_activity
    WHERE datid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
      AND pid <> pg_backend_pid()
  ) THEN 'BUSY'
  WHEN EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace
    WHERE nspname NOT IN ('public', 'pg_catalog', 'pg_toast', 'information_schema')
      AND nspname !~ '^pg_(temp|toast_temp)_[0-9]+$'
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend AS dependency
    JOIN pg_catalog.pg_namespace AS schema ON schema.oid = dependency.refobjid
    WHERE dependency.refclassid = 'pg_catalog.pg_namespace'::regclass AND schema.nspname = 'public'
  ) OR EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_event_trigger)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_foreign_data_wrapper)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_foreign_server)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_publication)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_largeobject_metadata)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl)
  THEN 'NOT EMPTY'
  ELSE 'EMPTY'
END;
'@

# Keep the verified file open read-only through pg_restore on Windows.
$archiveStream = [IO.File]::Open($archive, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
    $actual = (Get-FileHash -Algorithm SHA256 -InputStream $archiveStream).Hash
    if ($actual -ine $expected) { throw 'Backup SHA-256 verification failed.' }

    $output = Invoke-ManjuPostgres psql @(
        '--no-psqlrc', '--no-password', '--no-align', '--tuples-only', '--quiet',
        '--set', 'ON_ERROR_STOP=1', '--field-separator', "`t", '--command', $preflight
    ) $pg
    $status = $output.TrimEnd([char[]]"`r`n")
    if ($status -ceq "$TargetDatabase`tBUSY") { throw 'The restore target has other active connections.' }
    if ($status -ceq "$TargetDatabase`tNOT EMPTY") { throw 'The restore target is not empty.' }
    if ($status -cne "$TargetDatabase`tEMPTY") { throw 'Could not verify the exact restore target and its empty state.' }

    $null = Invoke-ManjuPostgres pg_restore @(
        '--no-password', '--exit-on-error', '--single-transaction', '--no-owner', '--no-privileges',
        '--dbname', $TargetDatabase, $archive
    ) $pg
    Write-Host 'Restore complete. Archive integrity verified, restore committed in one transaction.'
} finally {
    $archiveStream.Dispose()
}
