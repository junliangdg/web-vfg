param([Parameter(Mandatory)][int]$ChromeProcessId, [switch]$BringToFront)

$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BenchmarkFocus {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr order, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint source, uint target, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}
'@
if ($BringToFront) {
    $window = (Get-Process -Id $ChromeProcessId).MainWindowHandle
    if (!$window -or ![BenchmarkFocus]::SetWindowPos($window, [IntPtr](-1), 0, 0, 0, 0, 3)) {
        throw 'Could not make the Chrome test window topmost.'
    }
    $shell = New-Object -ComObject WScript.Shell
    [void]$shell.AppActivate($ChromeProcessId)
    if (![BenchmarkFocus]::SetForegroundWindow($window)) {
        [uint32]$activeProcess = 0
        $activeThread = [BenchmarkFocus]::GetWindowThreadProcessId([BenchmarkFocus]::GetForegroundWindow(), [ref]$activeProcess)
        $currentThread = [BenchmarkFocus]::GetCurrentThreadId()
        if ($activeThread -ne $currentThread -and [BenchmarkFocus]::AttachThreadInput($currentThread, $activeThread, $true)) {
            try { [void][BenchmarkFocus]::SetForegroundWindow($window) }
            finally { [void][BenchmarkFocus]::AttachThreadInput($currentThread, $activeThread, $false) }
        }
    }
    Start-Sleep -Milliseconds 200
}
[uint32]$foregroundProcessId = 0
[void][BenchmarkFocus]::GetWindowThreadProcessId([BenchmarkFocus]::GetForegroundWindow(), [ref]$foregroundProcessId)
if ($foregroundProcessId -ne $ChromeProcessId) { throw "Expected foreground Chrome PID $ChromeProcessId, got $foregroundProcessId." }
