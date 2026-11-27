[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ProjectRoot,
    [Parameter(Mandatory)][string]$StageDirectory,
    [string]$NodeExecutable,
    [string]$NpmExecutable,
    [string]$PostgresDirectory,
    [string]$FFmpegDirectory,
    [string]$VisualCppRuntimeDirectory
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-ProgramPath([string]$Command) {
    $path = (Get-Command $Command -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $shim = [IO.Path]::ChangeExtension($path, '.shim')
    if (Test-Path -LiteralPath $shim -PathType Leaf) {
        $target = Select-String -LiteralPath $shim -Pattern '^path\s*=\s*"([^"]+)"\s*$' | Select-Object -First 1
        if (-not $target) { throw "Cannot resolve the installed runtime for $Command." }
        $path = $target.Matches[0].Groups[1].Value
    }
    return (Get-Item -LiteralPath $path).FullName
}

function Get-BinaryPackage([string]$Executable) {
    $bin = Split-Path -Parent (Get-ProgramPath $Executable)
    if ((Split-Path -Leaf $bin) -eq 'bin') { return (Split-Path -Parent $bin) }
    return $bin
}

function Find-VisualCppRuntime {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
        $vsRoots = & $vswhere -products '*' -property installationPath
        foreach ($vsRoot in $vsRoots) {
            $redist = Join-Path $vsRoot 'VC\Redist\MSVC'
            if (-not (Test-Path -LiteralPath $redist -PathType Container)) { continue }
            $versions = Get-ChildItem -LiteralPath $redist -Directory |
                Where-Object Name -Match '^\d+(\.\d+)+$' | Sort-Object { [version]$_.Name } -Descending
            foreach ($version in $versions) {
                $x64 = Join-Path $version.FullName 'x64'
                if (-not (Test-Path -LiteralPath $x64 -PathType Container)) { continue }
                $crt = Get-ChildItem -LiteralPath $x64 -Directory -Filter 'Microsoft.VC*.CRT' | Select-Object -First 1
                if ($crt) { return $crt.FullName }
            }
        }
    }
    throw 'Specify -VisualCppRuntimeDirectory with the app-local x64 Microsoft Visual C++ redistributable DLLs.'
}

function Copy-PackageFile([string]$Source, [string]$Destination) {
    $file = Get-Item -LiteralPath $Source
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected an ordinary runtime file at $Source."
    }
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $Destination))
    Copy-Item -LiteralPath $file.FullName -Destination $Destination
}

function Copy-PackageTree([string]$Source, [string]$Destination, [string[]]$Extensions) {
    $directory = Get-Item -LiteralPath $Source
    if (-not $directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected an ordinary package directory at $Source."
    }
    if ($Destination.StartsWith($directory.FullName.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "Package stage must sit outside its input directory $Source."
    }
    [void][IO.Directory]::CreateDirectory($Destination)
    foreach ($item in Get-ChildItem -LiteralPath $directory.FullName -Force) {
        $target = Join-Path $Destination $item.Name
        if ($item.PSIsContainer) { Copy-PackageTree $item.FullName $target $Extensions }
        elseif (-not $Extensions -or $item.Extension -in $Extensions) { Copy-PackageFile $item.FullName $target }
    }
}

function Confirm-X64([string]$Binary) {
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($Binary))
    try {
        if ($reader.ReadUInt16() -ne 0x5a4d) { throw "Expected a Windows binary at $Binary." }
        $reader.BaseStream.Position = 0x3c
        $reader.BaseStream.Position = $reader.ReadUInt32()
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) {
            throw "Expected an x64 Windows binary at $Binary."
        }
    } finally { $reader.Dispose() }
}

$root = (Get-Item -LiteralPath $ProjectRoot).FullName
$stage = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($StageDirectory)
if (Test-Path -LiteralPath $stage) {
    $existing = Get-Item -LiteralPath $stage
    if (-not $existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-ChildItem -LiteralPath $stage -Force | Select-Object -First 1)) {
        throw 'The stage directory must be a new or empty ordinary directory.'
    }
}
if (-not $NodeExecutable) { $NodeExecutable = Get-ProgramPath 'node.exe' }
if (-not $NpmExecutable) { $NpmExecutable = Get-ProgramPath 'npm.cmd' }
if (-not $PostgresDirectory) { $PostgresDirectory = Get-BinaryPackage 'pg_ctl.exe' }
if (-not $FFmpegDirectory) { $FFmpegDirectory = Get-BinaryPackage 'ffmpeg.exe' }
if (-not $VisualCppRuntimeDirectory) { $VisualCppRuntimeDirectory = Find-VisualCppRuntime }

$nodeSource = (Get-Item -LiteralPath $NodeExecutable).FullName
$nodeHome = Split-Path -Parent $nodeSource
$pgSource = (Get-Item -LiteralPath $PostgresDirectory).FullName
$ffSource = (Get-Item -LiteralPath $FFmpegDirectory).FullName
$ffExecutable = Join-Path $ffSource 'bin\ffmpeg.exe'
if (-not (Test-Path -LiteralPath $ffExecutable -PathType Leaf)) { $ffExecutable = Join-Path $ffSource 'ffmpeg.exe' }
$crtSource = (Get-Item -LiteralPath $VisualCppRuntimeDirectory).FullName

Confirm-X64 $nodeSource
Confirm-X64 (Join-Path $pgSource 'bin\postgres.exe')
Confirm-X64 $ffExecutable
$nodeVersion = & $nodeSource --version
if ($LASTEXITCODE -ne 0 -or [version]($nodeVersion.TrimStart('v')) -lt [version]'22.18.0') {
    throw 'The bundled app requires Node.js 22.18 or newer.'
}
if (-not (Test-Path -LiteralPath (Join-Path $root 'dist\index.html') -PathType Leaf)) {
    throw 'Build the production app before staging the Windows package.'
}

$app = Join-Path $stage 'app'
$runtime = Join-Path $stage 'runtime'
$pgBin = Join-Path $runtime 'postgres\bin'
$licenseDir = Join-Path $stage 'licenses'
foreach ($file in @('package.json', 'package-lock.json', 'dist\index.html', 'scripts\grant-generation-units.mjs', 'scripts\close-agnes-job.mjs')) {
    Copy-PackageFile (Join-Path $root $file) (Join-Path $app $file)
}
Copy-PackageTree (Join-Path $root 'dist\assets') (Join-Path $app 'dist\assets') @('.js', '.css', '.png', '.webp', '.svg', '.woff', '.woff2')
Copy-PackageTree (Join-Path $root 'dist\licenses') (Join-Path $app 'dist\licenses') @('.txt')
Copy-PackageTree (Join-Path $root 'server') (Join-Path $app 'server') @('.ts', '.sql')
Copy-PackageTree (Join-Path $root 'shared') (Join-Path $app 'shared') @('.ts')

Push-Location -LiteralPath $app
try {
    & $NpmExecutable ci --omit=dev --ignore-scripts --no-audit --no-fund --prefer-offline
    if ($LASTEXITCODE -ne 0) { throw "Production dependency installation failed with code $LASTEXITCODE." }
} finally { Pop-Location }

$stagedNode = Join-Path $runtime 'node\node.exe'
$stagedFfmpeg = Join-Path $runtime 'ffmpeg\ffmpeg.exe'
Copy-PackageFile $nodeSource $stagedNode
Copy-PackageFile $ffExecutable $stagedFfmpeg
Copy-PackageFile (Join-Path $nodeHome 'LICENSE') (Join-Path $licenseDir 'Node.js-LICENSE.txt')
Copy-PackageFile (Join-Path $pgSource 'server_license.txt') (Join-Path $licenseDir 'PostgreSQL-LICENSE.txt')
Copy-PackageFile (Join-Path $pgSource 'commandlinetools_3rd_party_licenses.txt') (Join-Path $licenseDir 'PostgreSQL-third-party.txt')
Copy-PackageFile (Join-Path $ffSource 'LICENSE') (Join-Path $licenseDir 'FFmpeg-LICENSE.txt')
Copy-PackageFile (Join-Path $ffSource 'README.txt') (Join-Path $licenseDir 'FFmpeg-build-and-source.txt')

foreach ($file in @('postgres.exe', 'initdb.exe', 'pg_ctl.exe', 'pg_isready.exe', 'psql.exe', 'pg_dump.exe', 'pg_restore.exe')) {
    Copy-PackageFile (Join-Path $pgSource "bin\$file") (Join-Path $pgBin $file)
}
foreach ($dll in Get-ChildItem -LiteralPath (Join-Path $pgSource 'bin') -Filter '*.dll' -File) {
    if ($dll.Name -notmatch '^(wx|testplug\.)') { Copy-PackageFile $dll.FullName (Join-Path $pgBin $dll.Name) }
}
foreach ($dll in Get-ChildItem -LiteralPath $crtSource -Filter '*.dll' -File) {
    Confirm-X64 $dll.FullName
    Copy-PackageFile $dll.FullName (Join-Path $pgBin $dll.Name)
}
foreach ($required in @('msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll')) {
    if (-not (Test-Path -LiteralPath (Join-Path $pgBin $required) -PathType Leaf)) { throw "Missing Visual C++ runtime file $required." }
}
Copy-PackageTree (Join-Path $pgSource 'lib') (Join-Path $runtime 'postgres\lib') @('.dll')
Copy-PackageTree (Join-Path $pgSource 'share') (Join-Path $runtime 'postgres\share') @()

$postgres = Join-Path $pgBin 'postgres.exe'
$pgVersion = & $postgres --version
if ($LASTEXITCODE -ne 0) { throw 'Unable to start the bundled PostgreSQL runtime.' }
$ffVersion = (& $stagedFfmpeg -version | Select-Object -First 1)
if ($LASTEXITCODE -ne 0 -or -not $ffVersion) { throw 'Unable to start the bundled FFmpeg runtime.' }
$metadata = [ordered]@{
    architecture = 'win-x64'
    node = @{ version = $nodeVersion; sha256 = (Get-FileHash -LiteralPath $stagedNode).Hash; distribution = 'https://nodejs.org/dist/' }
    postgres = @{ version = $pgVersion; sha256 = (Get-FileHash -LiteralPath $postgres).Hash; distribution = 'https://www.postgresql.org/download/windows/' }
    ffmpeg = @{ version = $ffVersion; sha256 = (Get-FileHash -LiteralPath $stagedFfmpeg).Hash; distribution = 'https://www.gyan.dev/ffmpeg/builds/' }
    visualCpp = @{ version = (Get-Item -LiteralPath (Join-Path $pgBin 'vcruntime140.dll')).VersionInfo.FileVersion; distribution = 'https://learn.microsoft.com/cpp/windows/redistributing-visual-cpp-files' }
}
$metadata | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $stage 'runtime-manifest.json') -Encoding UTF8
Write-Output "Staged Windows runtime to $stage"
