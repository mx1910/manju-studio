[CmdletBinding()]
param([Parameter(Mandatory)][string]$Installer)

$ErrorActionPreference = 'Stop'
$installerPath = (Resolve-Path -LiteralPath $Installer).ProviderPath

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class ManjuLifecycleCheck {
    private delegate bool WindowVisitor(IntPtr window, IntPtr argument);
    private delegate void WinEvent(IntPtr hook, uint kind, IntPtr window, int obj, int child, uint thread, uint time);
    private static readonly WinEvent OnShow = RecordShown;
    private static readonly HashSet<uint> Shown = new HashSet<uint>();
    private static uint observerThread;
    private static Thread observer;
    [StructLayout(LayoutKind.Sequential)] private struct Point { public int x, y; }
    [StructLayout(LayoutKind.Sequential)] private struct Message {
        public IntPtr window; public uint id; public UIntPtr w; public IntPtr l; public uint time; public Point point; public uint extra;
    }
    [StructLayout(LayoutKind.Sequential)] private struct IconId {
        public int size; public IntPtr owner; public uint id; public Guid guid;
    }
    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int left, top, right, bottom; }
    [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEvent callback, uint process, uint thread, uint flags);
    [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] private static extern int GetMessage(out Message message, IntPtr window, uint min, uint max);
    [DllImport("user32.dll")] private static extern bool PeekMessage(out Message message, IntPtr window, uint min, uint max, uint remove);
    [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint thread, uint message, UIntPtr w, IntPtr l);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("shell32.dll")] private static extern int Shell_NotifyIconGetRect(ref IconId identifier, out Rect bounds);

    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowVisitor visit, IntPtr argument);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, WindowVisitor visit, IntPtr argument);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint owner);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam, StringBuilder text, uint flags, uint timeout, out UIntPtr result);

    private static void RecordShown(IntPtr hook, uint kind, IntPtr window, int obj, int child, uint thread, uint time) {
        if (window == IntPtr.Zero || obj != 0 || child != 0 || GetAncestor(window, 2) != window) return;
        uint owner;
        GetWindowThreadProcessId(window, out owner);
        lock (Shown) Shown.Add(owner);
    }

    public static void StartObserver() {
        var ready = new ManualResetEvent(false);
        bool installed = false;
        lock (Shown) Shown.Clear();
        observer = new Thread(delegate() {
            Message message;
            observerThread = GetCurrentThreadId();
            PeekMessage(out message, IntPtr.Zero, 0, 0, 0);
            // EVENT_OBJECT_SHOW, out-of-context, on this desktop. Subscribe before launching.
            IntPtr hook = SetWinEventHook(0x8002, 0x8002, IntPtr.Zero, OnShow, 0, 0, 0);
            installed = hook != IntPtr.Zero;
            ready.Set();
            if (!installed) return;
            try { while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) {} }
            finally { UnhookWinEvent(hook); }
        });
        observer.IsBackground = true;
        observer.Start();
        ready.WaitOne();
        ready.Dispose();
        if (!installed) throw new InvalidOperationException("Could not observe desktop window show events.");
    }

    public static bool WasShown(int pid) { lock (Shown) return Shown.Contains((uint)pid); }

    public static void StopObserver() {
        if (observer != null && observer.IsAlive) {
            PostThreadMessage(observerThread, 0x0012, UIntPtr.Zero, IntPtr.Zero);
            observer.Join(2000);
        }
    }

    public static bool OpenFromTray(int pid) {
        bool opened = false;
        EnumWindows(delegate(IntPtr window, IntPtr ignored) {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != pid) return true;
            // The launcher creates one .NET Framework NotifyIcon: the first instance uses ID 1.
            var identifier = new IconId { size = Marshal.SizeOf(typeof(IconId)), owner = window, id = 1 };
            Rect bounds;
            // Explorer can return S_FALSE (1) for a registered icon in the collapsed notification area.
            if (Shell_NotifyIconGetRect(ref identifier, out bounds) < 0) return true;
            // Deliver Explorer's left-double-click callback to that registered icon.
            opened = PostMessage(window, 0x0800, new IntPtr(1), new IntPtr(0x0203));
            return !opened;
        }, IntPtr.Zero);
        return opened;
    }

    private static string Text(IntPtr window) {
        var text = new StringBuilder(128);
        UIntPtr size;
        if (SendMessageTimeout(window, 0x000d, (UIntPtr)text.Capacity, text, 2, 300, out size) == IntPtr.Zero)
            GetWindowText(window, text, text.Capacity);
        return text.ToString();
    }

    private static IntPtr FindButton(IntPtr controller, string title) {
        IntPtr result = IntPtr.Zero;
        EnumChildWindows(controller, delegate(IntPtr window, IntPtr ignored) {
            if (Text(window) != title) return true;
            result = window;
            return false;
        }, IntPtr.Zero);
        return result;
    }

    public static IntPtr FindController(int pid, string title, string exitButton) {
        IntPtr result = IntPtr.Zero;
        EnumWindows(delegate(IntPtr window, IntPtr ignored) {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != pid || (Text(window) != title && FindButton(window, exitButton) == IntPtr.Zero)) return true;
            result = window;
            return false;
        }, IntPtr.Zero);
        return result;
    }

    public static bool Close(IntPtr window) { return PostMessage(window, 0x0112, new IntPtr(0xf060), IntPtr.Zero); }

    public static bool Exit(IntPtr controller, string button) {
        IntPtr result = FindButton(controller, button);
        return result != IntPtr.Zero && PostMessage(result, 0x00f5, IntPtr.Zero, IntPtr.Zero);
    }
}
'@

$tempRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath.TrimEnd('\', '/')
$testName = 'ManjuStudio-window-check-' + [guid]::NewGuid().ToString('N')
$directory = New-Item -ItemType Directory -Path (Join-Path $tempRoot $testName)
$previousInstall = $env:MANJU_DESKTOP_INSTALL_DIR
$previousData = $env:MANJU_DESKTOP_DATA_DIR
$env:MANJU_DESKTOP_INSTALL_DIR = Join-Path $directory.FullName 'install'
$env:MANJU_DESKTOP_DATA_DIR = Join-Path $directory.FullName 'data'
$sessionFile = Join-Path $env:MANJU_DESKTOP_DATA_DIR 'session.json'
$profile = Join-Path $env:MANJU_DESKTOP_DATA_DIR 'edge-profile'
$process = $null
$window = [IntPtr]::Zero
$started = $null
$passed = $false

function Wait-For([int]$Seconds, [scriptblock]$Condition) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 200
    }
    return $false
}

function Ready($Address) {
    try { return (Invoke-RestMethod -Uri ($Address + 'api/health') -TimeoutSec 2).status -eq 'ok' }
    catch { return $false }
}

function Find-WorkspaceBrowser {
    # Select the primary Edge process for this test's unique profile and app URL.
    $profileArgument = '--user-data-dir="' + $profile + '"'
    $urlArgument = '--app="' + $started.url + '"'
    foreach ($edge in (Get-CimInstance Win32_Process -Filter "Name='msedge.exe'")) {
        if (!$edge.CommandLine -or !$edge.CommandLine.Contains($profileArgument) -or !$edge.CommandLine.Contains($urlArgument)) { continue }
        $instance = Get-Process -Id $edge.ProcessId -ErrorAction SilentlyContinue
        if ($instance -and $instance.MainWindowHandle -ne [IntPtr]::Zero -and $instance.MainWindowTitle -like '*片场*漫剧工作台*') { return $instance }
    }
}

function Submit-Auth($Address, $Route, $WebSession, $Body) {
    Invoke-RestMethod -Uri ($Address + 'api/auth/' + $Route) -Method Post -WebSession $WebSession -TimeoutSec 10 `
        -Headers @{ Origin = $Address.TrimEnd('/') } -ContentType 'application/json; charset=utf-8' `
        -Body (ConvertTo-Json -InputObject $Body -Compress)
}

try {
    $setup = Start-Process -FilePath $installerPath -ArgumentList '--install-only' -WindowStyle Hidden -PassThru
    if (!$setup.WaitForExit(180000) -or $setup.ExitCode -ne 0) { throw 'The installer did not finish successfully.' }
    $versions = @(Get-ChildItem -LiteralPath (Join-Path $env:MANJU_DESKTOP_INSTALL_DIR 'versions') -Directory)
    if ($versions.Count -ne 1) { throw 'Expected a single isolated version.' }
    $launcher = Join-Path $versions[0].FullName 'ManjuStudio.exe'
    [ManjuLifecycleCheck]::StartObserver()
    # Exercise the interactive launcher exactly as its shortcut does: allow it to open the workspace normally.
    $process = [Diagnostics.Process]::Start($launcher)
    if (!(Wait-For 120 {
        if ($process.HasExited) { throw 'The controller exited before reaching readiness.' }
        if (!(Test-Path -LiteralPath $sessionFile -PathType Leaf)) { return $false }
        $script:started = Get-Content -LiteralPath $sessionFile -Raw -Encoding UTF8 | ConvertFrom-Json
        return $started.pid -eq $process.Id -and (Ready $started.url)
    })) { throw 'The installed desktop controller did not become ready.' }

    if (!(Wait-For 40 { Find-WorkspaceBrowser })) { throw 'The isolated Edge workspace did not open the application page.' }
    if ([ManjuLifecycleCheck]::WasShown($process.Id)) { throw 'The launcher showed a top-level window during normal startup.' }
    if (!(Wait-For 12 { [ManjuLifecycleCheck]::OpenFromTray($process.Id) })) { throw 'The controller did not register a system tray icon.' }
    if (!(Wait-For 5 {
        $script:window = [ManjuLifecycleCheck]::FindController($process.Id, '片场漫剧工作台', '退出片场')
        return $window -ne [IntPtr]::Zero -and [ManjuLifecycleCheck]::IsWindowVisible($window) -and [ManjuLifecycleCheck]::WasShown($process.Id)
    })) { throw 'Double-clicking the registered tray icon did not open the controller.' }

    if (![ManjuLifecycleCheck]::Close($window)) { throw 'Could not click the controller window close button.' }
    if (!(Wait-For 5 { ![ManjuLifecycleCheck]::IsWindowVisible($window) })) { throw 'The controller did not hide.' }
    Start-Sleep -Seconds 3
    if ($process.HasExited -or !(Ready $started.url)) { throw 'Closing the controller stopped the login service.' }

    $register = New-Object Microsoft.PowerShell.Commands.WebRequestSession
    $login = New-Object Microsoft.PowerShell.Commands.WebRequestSession
    $displayName = '片场托盘验证'
    $synthetic = @{ email = 'windows-check-' + [guid]::NewGuid().ToString('N') + '@example.com'; password = [guid]::NewGuid().ToString('N') }
    $created = Submit-Auth $started.url 'register' $register ($synthetic + @{ displayName = $displayName })
    $signedIn = Submit-Auth $started.url 'login' $login $synthetic
    if (!$created.user.id -or $created.user.id -ne $signedIn.user.id -or $signedIn.user.displayName -ne $displayName) {
        throw 'The same account could not register and log in after the controller was hidden.'
    }

    if (!(Wait-For 12 { [ManjuLifecycleCheck]::OpenFromTray($process.Id) }) -or !(Wait-For 5 { [ManjuLifecycleCheck]::IsWindowVisible($window) })) {
        throw 'The tray could not reopen the hidden controller.'
    }
    if (![ManjuLifecycleCheck]::Exit($window, '退出片场')) { throw 'Could not select the explicit Exit button.' }
    if (!$process.WaitForExit(40000) -or $process.ExitCode -ne 0 -or (Ready $started.url)) {
        throw 'The explicit Exit button did not shut down the application.'
    }
    $probe = Join-Path $versions[0].FullName 'runtime\postgres\bin\pg_isready.exe'
    & $probe -q -h 127.0.0.1 -p $started.databasePort
    if ($LASTEXITCODE -ne 2) { throw 'The bundled PostgreSQL server did not stop.' }
    $passed = $true
    Write-Output 'PASS: Normal startup opened the Edge workspace with no visible controller. Tray double-click opened and reopened the controller; hiding it preserved login. Explicit Exit stopped the app and database.'
} finally {
    [ManjuLifecycleCheck]::StopObserver()
    if ($process -and !$process.HasExited) {
        if ($window -eq [IntPtr]::Zero) {
            [void][ManjuLifecycleCheck]::OpenFromTray($process.Id)
            [void](Wait-For 3 {
                $script:window = [ManjuLifecycleCheck]::FindController($process.Id, '片场漫剧工作台', '退出片场')
                return $window -ne [IntPtr]::Zero
            })
        }
        if ($window -ne [IntPtr]::Zero) {
            [void][ManjuLifecycleCheck]::Exit($window, '退出片场')
            [void]$process.WaitForExit(40000)
        }
    }
    if ($started) {
        $browser = Find-WorkspaceBrowser
        if ($browser -and $browser.CloseMainWindow()) { [void]$browser.WaitForExit(10000) }
    }
    $env:MANJU_DESKTOP_INSTALL_DIR = $previousInstall
    $env:MANJU_DESKTOP_DATA_DIR = $previousData
    if ($passed -and $directory.Parent.FullName -eq $tempRoot -and $directory.Name -eq $testName -and
        !($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        Remove-Item -LiteralPath $directory.FullName -Recurse -Force
    } else { Write-Warning "Isolated diagnostic directory kept at $($directory.FullName)" }
}
