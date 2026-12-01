[CmdletBinding()]
param(
    [string]$OutputDirectory,
    [string]$NodeExecutable,
    [string]$NpmExecutable,
    [string]$PostgresDirectory,
    [string]$FFmpegDirectory,
    [string]$VisualCppRuntimeDirectory,
    [switch]$WithoutModelTestSettings
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).ProviderPath
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $projectRoot 'outputs\windows' }
if (-not [Environment]::Is64BitOperatingSystem) { throw 'The Windows build requires an x64 build machine.' }
$output = New-Item -ItemType Directory -Path $OutputDirectory -Force
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The Windows .NET Framework C# compiler was not found.' }
if (-not $NpmExecutable) { $NpmExecutable = (Get-Command npm.cmd -ErrorAction Stop).Source }
$manifest = Join-Path $PSScriptRoot 'ManjuStudio.manifest'
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with code $LASTEXITCODE." }
}

$tempRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
$tempName = 'ManjuStudio-build-' + [guid]::NewGuid().ToString('N')
$temp = (New-Item -ItemType Directory -Path (Join-Path $tempRoot $tempName)).FullName
$publishTemp = Join-Path $output.FullName ('.ManjuStudio-setup-' + [guid]::NewGuid().ToString('N') + '.exe')

Push-Location -LiteralPath $projectRoot
try {
    Invoke-Checked $NpmExecutable @('run', 'build')
    $version = (Get-Content -LiteralPath (Join-Path $projectRoot 'package.json') -Raw | ConvertFrom-Json).version
    if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid package version for the Windows installer.' }
    $packageName = if ($WithoutModelTestSettings) { "ManjuStudio-$version-Windows-x64-Release-Setup.exe" }
        else { "ManjuStudio-$version-Windows-x64-Setup.exe" }
    $finalPath = Join-Path $output.FullName $packageName
    $stage = Join-Path $temp 'payload'
    $runtimeOptions = @{ ProjectRoot = $projectRoot; StageDirectory = $stage; NpmExecutable = $NpmExecutable }
    if ($NodeExecutable) { $runtimeOptions.NodeExecutable = $NodeExecutable }
    if ($PostgresDirectory) { $runtimeOptions.PostgresDirectory = $PostgresDirectory }
    if ($FFmpegDirectory) { $runtimeOptions.FFmpegDirectory = $FFmpegDirectory }
    if ($VisualCppRuntimeDirectory) { $runtimeOptions.VisualCppRuntimeDirectory = $VisualCppRuntimeDirectory }
    & (Join-Path $PSScriptRoot 'Stage-ManjuRuntime.ps1') @runtimeOptions

    $versionSource = Join-Path $temp 'ProductVersion.cs'
    [IO.File]::WriteAllLines($versionSource, @(
        'using System.Reflection;',
        ('[assembly: AssemblyVersion("{0}.0")]' -f $version),
        ('[assembly: AssemblyFileVersion("{0}.0")]' -f $version),
        ('[assembly: AssemblyInformationalVersion("{0}")]' -f $version)
    ))
    $common = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
        '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', "/win32manifest:$manifest")
    $launcher = Join-Path $stage 'ManjuStudio.exe'
    $launcherOptions = $common + @("/out:$launcher")
    if (-not $WithoutModelTestSettings) { $launcherOptions += '/define:MANJU_MODEL_TEST_SETTINGS' }
    Invoke-Checked $compiler ($launcherOptions + @($versionSource, (Join-Path $PSScriptRoot 'ManjuStudioLauncher.cs')))

    $zip = Join-Path $temp 'payload.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
    $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    $hashFile = Join-Path $temp 'payload.sha256'
    [IO.File]::WriteAllText($hashFile, $hash, [Text.Encoding]::ASCII)
    Invoke-Checked $compiler ($common + @('/r:System.IO.Compression.dll',
        "/resource:$zip,ManjuStudio.Payload.zip", "/resource:$hashFile,ManjuStudio.Payload.sha256",
        "/out:$publishTemp", $versionSource, (Join-Path $PSScriptRoot 'ManjuStudioSetup.cs')))

    if ([IO.File]::Exists($finalPath)) { [IO.File]::Replace($publishTemp, $finalPath, [NullString]::Value) }
    else { [IO.File]::Move($publishTemp, $finalPath) }
    $installer = Get-Item -LiteralPath $finalPath
    [pscustomobject]@{
        Path = $installer.FullName
        Bytes = $installer.Length
        SHA256 = (Get-FileHash -LiteralPath $finalPath -Algorithm SHA256).Hash
    }
} finally {
    Pop-Location
    if (Test-Path -LiteralPath $publishTemp -PathType Leaf) { Remove-Item -LiteralPath $publishTemp -Force }
    if (Test-Path -LiteralPath $temp -PathType Container) {
        $tempItem = Get-Item -LiteralPath $temp -Force
        if ($tempItem.Parent.FullName -eq $tempRoot -and $tempItem.Name -eq $tempName -and
            -not ($tempItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Remove-Item -LiteralPath $tempItem.FullName -Recurse -Force
        }
    }
}
