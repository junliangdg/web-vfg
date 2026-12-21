param(
    [Parameter(Mandatory)] [int] $HostProcessId,
    [Parameter(Mandatory)] [string] $WorkerPath,
    [long] $InputSlotBytes = 0
)

$ErrorActionPreference = 'Stop'
$counters = '\GPU Process Memory(*)\Dedicated Usage', '\GPU Process Memory(*)\Shared Usage'

if ($InputSlotBytes) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class WebVfgMappedWorkingSet {
    [StructLayout(LayoutKind.Sequential)]
    private struct Region {
        public UIntPtr address, allocationBase;
        public uint allocationProtect;
        public ushort partitionId;
        public UIntPtr bytes;
        public uint state, protect, type;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Page {
        public UIntPtr address, attributes;
    }

    [DllImport("kernel32.dll")]
    private static extern UIntPtr VirtualQueryEx(IntPtr process, UIntPtr address, out Region region, UIntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool K32QueryWorkingSetEx(IntPtr process, [In, Out] Page[] pages, uint size);

    public static Dictionary<string, long[]> Sample(IntPtr process, long inputSlotBytes) {
        const uint memCommit = 0x1000, memMapped = 0x40000;
        // frame_ipc.h reserves two input slots and two output slots, with two max-size frames per output slot.
        const long outputSlotBytes = 3840 * 2160 * 4 * 2;
        var result = new Dictionary<string, long[]>();
        var views = new List<long>();
        int granularity = 64 * 1024; // Windows x64 MapViewOfFile offsets.
        long offset = inputSlotBytes % granularity;
        var regionSize = (UIntPtr)(uint)Marshal.SizeOf<Region>();
        ulong address = 0;
        Region region;
        while (VirtualQueryEx(process, (UIntPtr)address, out region, regionSize) != UIntPtr.Zero) {
            ulong bytes = region.bytes.ToUInt64();
            ulong start = region.address.ToUInt64();
            address = start + bytes;
            if (region.state != memCommit || region.type != memMapped) continue;
            if (bytes == (ulong)(2 * inputSlotBytes)) result.Add("input", ReadSlots(process, start, inputSlotBytes, 2));
            if (bytes == (ulong)(2 * outputSlotBytes)) result.Add("output", ReadSlots(process, start, outputSlotBytes, 2));
            if (bytes == (ulong)inputSlotBytes || bytes == (ulong)(inputSlotBytes + offset)) {
                var pixels = start + bytes - (ulong)inputSlotBytes;
                views.Add(ReadSlots(process, pixels, inputSlotBytes, 1)[0]);
            }
        }
        // Equal-size views need not appear in slot order. Report their resident sizes together.
        if (!result.ContainsKey("input") && views.Count > 0) result.Add("inputViews", views.ToArray());
        return result;
    }

    private static long[] ReadSlots(IntPtr process, ulong start, long slotBytes, int count) {
        int pageBytes = Environment.SystemPageSize;
        int pagesPerSlot = checked((int)(slotBytes / pageBytes));
        var pages = new Page[count * pagesPerSlot];
        for (int page = 0; page < pages.Length; page++) pages[page].address = (UIntPtr)(start + (ulong)page * (ulong)pageBytes);
        if (!K32QueryWorkingSetEx(process, pages, checked((uint)(pages.Length * Marshal.SizeOf<Page>())))) {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        var slots = new long[count];
        for (int page = 0; page < pages.Length; page++) {
            if ((pages[page].attributes.ToUInt64() & 1) != 0) slots[page / pagesPerSlot] += pageBytes;
        }
        return slots;
    }
}
'@
}

function Get-ProcessMemory($Process, $Samples) {
    $prefix = "pid_$($Process.Id)_"
    $valid = $Samples | Where-Object { $_.Status -eq 0 -and $_.InstanceName.StartsWith($prefix) }
    $dedicated = $valid | Where-Object Path -Like '*\dedicated usage' | Measure-Object CookedValue -Sum
    $shared = $valid | Where-Object Path -Like '*\shared usage' | Measure-Object CookedValue -Sum
    return @{
        pid = $Process.Id
        workingSetBytes = $Process.WorkingSet64
        privateBytes = $Process.PrivateMemorySize64
        dedicatedGpuBytes = if ($dedicated.Count) { [long]$dedicated.Sum }
        sharedGpuBytes = if ($shared.Count) { [long]$shared.Sum }
    }
}

Get-Counter -Counter $counters -SampleInterval 1 -Continuous -ErrorAction Continue | ForEach-Object {
    $hostProcess = Get-Process -Id $HostProcessId -ErrorAction SilentlyContinue
    if (!$hostProcess) { break }
    $worker = Get-Process -Name 'vfg-frames' -ErrorAction SilentlyContinue | Where-Object Path -EQ $WorkerPath
    if ($worker) {
        if (@($worker).Count -ne 1) { throw 'Multiple Workers match this isolated trial' }
        $snapshot = @{
            epochMs = ([DateTimeOffset]$_.Timestamp).ToUnixTimeMilliseconds()
            host = Get-ProcessMemory $hostProcess $_.CounterSamples
            worker = Get-ProcessMemory $worker $_.CounterSamples
        }
        if ($InputSlotBytes -and !$hostProcess.HasExited) {
            $snapshot.host.mappedWorkingSet = [WebVfgMappedWorkingSet]::Sample($hostProcess.Handle, $InputSlotBytes)
        }
        $snapshot | ConvertTo-Json -Depth 4 -Compress
    }
}
