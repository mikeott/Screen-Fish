$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct DxgiOutputDesc {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
    public int L, T, R, B;
    public int AttachedToDesktop;
    public int Rotation;
    public IntPtr Monitor;
}

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct DxgiAdapterDesc1 {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Description;
    public uint VendorId, DeviceId, SubSysId, Revision;
    public UIntPtr DedicatedVideoMemory, DedicatedSystemMemory, SharedSystemMemory;
    public uint LuidLow;
    public int LuidHigh;
    public uint Flags;
}

[ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDxgiFactory1 {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    [PreserveSig] int EnumAdapters(uint index, out IntPtr adapter);
    void MakeWindowAssociation(); void GetWindowAssociation(); void CreateSwapChain(); void CreateSoftwareAdapter();
    [PreserveSig] int EnumAdapters1(uint index, [MarshalAs(UnmanagedType.Interface)] out IDxgiAdapter1 adapter);
    [PreserveSig] int IsCurrent();
}

[ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDxgiAdapter1 {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    [PreserveSig] int EnumOutputs(uint index, [MarshalAs(UnmanagedType.Interface)] out IDxgiOutput output);
    void GetDesc(); void CheckInterfaceSupport();
    [PreserveSig] int GetDesc1(out DxgiAdapterDesc1 desc);
}

[ComImport, Guid("ae02eedb-c735-4690-8d52-5a8dc20213aa"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IDxgiOutput {
    void SetPrivateData(); void SetPrivateDataInterface(); void GetPrivateData(); void GetParent();
    [PreserveSig] int GetDesc(out DxgiOutputDesc desc);
}

public static class RRWin {
    public delegate bool EnumProc(IntPtr h, IntPtr l);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int L, T, R, B; }

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr h, int i);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);
    [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IDxgiFactory1 factory);

    const int DXGI_ERROR_NOT_FOUND = unchecked((int)0x887A0002);

    static readonly HashSet<string> SkipClasses = new HashSet<string> {
        "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd"
    };

    // Physical pixel coordinates on every display
    public static void InitDpi() {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (Exception) { }
        try { SetProcessDPIAware(); } catch (Exception) { }
    }

    static string Esc(string s) {
        var sb = new StringBuilder("\"");
        foreach (char c in s ?? "") {
            if (c == '"') sb.Append("\\\"");
            else if (c == '\\') sb.Append("\\\\");
            else if (c < 0x20) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    static string Title(IntPtr h) {
        var sb = new StringBuilder(512);
        GetWindowTextW(h, sb, sb.Capacity);
        return sb.ToString();
    }

    static string ClassName(IntPtr h) {
        var sb = new StringBuilder(256);
        GetClassNameW(h, sb, sb.Capacity);
        return sb.ToString();
    }

    // Visible frame bounds without the invisible resize border
    static bool Bounds(IntPtr h, out RECT r) {
        if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0) return true;
        return GetWindowRect(h, out r);
    }

    static string AppName(uint pid, Dictionary<uint, string> cache) {
        string name;
        if (cache.TryGetValue(pid, out name)) return name;
        name = "";
        try {
            using (var p = Process.GetProcessById((int)pid)) {
                name = p.ProcessName;
                try {
                    var d = p.MainModule.FileVersionInfo.FileDescription;
                    if (!string.IsNullOrWhiteSpace(d)) name = d.Trim();
                } catch (Exception) { }
            }
        } catch (Exception) { }
        cache[pid] = name;
        return name;
    }

    static string Virtual() {
        return "{\"x\":" + GetSystemMetrics(76) + ",\"y\":" + GetSystemMetrics(77) +
               ",\"width\":" + GetSystemMetrics(78) + ",\"height\":" + GetSystemMetrics(79) + "}";
    }

    public static string List() {
        var sb = new StringBuilder("[");
        var cache = new Dictionary<uint, string>();
        bool first = true;

        EnumWindows((h, l) => {
            if (!IsWindowVisible(h) || IsIconic(h)) return true;
            if ((GetWindowLongW(h, -20) & 0x80) != 0) return true;

            int cloaked;
            if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;

            string title = Title(h);
            if (title.Length == 0 || SkipClasses.Contains(ClassName(h))) return true;

            RECT r;
            if (!Bounds(h, out r) || r.R - r.L < 40 || r.B - r.T < 40) return true;

            uint pid;
            GetWindowThreadProcessId(h, out pid);

            if (!first) sb.Append(',');
            first = false;
            sb.Append("{\"hwnd\":").Append(h.ToInt64())
              .Append(",\"pid\":").Append(pid)
              .Append(",\"title\":").Append(Esc(title))
              .Append(",\"app\":").Append(Esc(AppName(pid, cache)))
              .Append(",\"x\":").Append(r.L).Append(",\"y\":").Append(r.T)
              .Append(",\"width\":").Append(r.R - r.L).Append(",\"height\":").Append(r.B - r.T)
              .Append('}');
            return true;
        }, IntPtr.Zero);

        return "{\"windows\":" + sb.Append(']') + ",\"virtual\":" + Virtual() + "}";
    }

    public static string Rect(long id) {
        var h = new IntPtr(id);
        if (!IsWindow(h)) return "{\"exists\":false}";
        RECT r;
        Bounds(h, out r);
        return "{\"exists\":true,\"minimized\":" + (IsIconic(h) ? "true" : "false") +
               ",\"x\":" + r.L + ",\"y\":" + r.T + ",\"width\":" + (r.R - r.L) + ",\"height\":" + (r.B - r.T) +
               ",\"virtual\":" + Virtual() + "}";
    }

    // Display outputs per graphics adapter, in the order Desktop Duplication numbers them
    public static string Outputs() {
        var sb = new StringBuilder("[");
        bool first = true;
        Guid iid = typeof(IDxgiFactory1).GUID;
        IDxgiFactory1 factory;
        if (CreateDXGIFactory1(ref iid, out factory) != 0 || factory == null) return "{\"outputs\":[]}";

        try {
            for (uint a = 0; a < 16; a++) {
                IDxgiAdapter1 adapter;
                int hr = factory.EnumAdapters1(a, out adapter);
                if (hr == DXGI_ERROR_NOT_FOUND || adapter == null) break;
                if (hr != 0) continue;

                try {
                    DxgiAdapterDesc1 ad;
                    string gpu = adapter.GetDesc1(out ad) == 0 ? ad.Description : "";
                    bool software = (ad.Flags & 2) != 0;

                    for (uint o = 0; o < 16 && !software; o++) {
                        IDxgiOutput output;
                        int ohr = adapter.EnumOutputs(o, out output);
                        if (ohr == DXGI_ERROR_NOT_FOUND || output == null) break;
                        if (ohr != 0) continue;

                        try {
                            DxgiOutputDesc d;
                            if (output.GetDesc(out d) != 0) continue;
                            if (!first) sb.Append(',');
                            first = false;
                            sb.Append("{\"adapter\":").Append(a)
                              .Append(",\"output\":").Append(o)
                              .Append(",\"name\":").Append(Esc(d.DeviceName))
                              .Append(",\"gpu\":").Append(Esc(gpu))
                              .Append(",\"attached\":").Append(d.AttachedToDesktop != 0 ? "true" : "false")
                              .Append(",\"rotation\":").Append(d.Rotation)
                              .Append(",\"x\":").Append(d.L).Append(",\"y\":").Append(d.T)
                              .Append(",\"width\":").Append(d.R - d.L).Append(",\"height\":").Append(d.B - d.T)
                              .Append('}');
                        } finally {
                            Marshal.ReleaseComObject(output);
                        }
                    }
                } finally {
                    Marshal.ReleaseComObject(adapter);
                }
            }
        } finally {
            Marshal.ReleaseComObject(factory);
        }

        return "{\"outputs\":" + sb.Append(']') + "}";
    }

    public static string Front(long id) {
        var h = new IntPtr(id);
        if (!IsWindow(h)) return "{\"exists\":false}";
        if (IsIconic(h)) ShowWindow(h, 9);
        if (!SetForegroundWindow(h)) {
            keybd_event(0x12, 0, 0, UIntPtr.Zero);
            keybd_event(0x12, 0, 2, UIntPtr.Zero);
            SetForegroundWindow(h);
        }
        return "{\"exists\":true}";
    }
}
'@

[RRWin]::InitDpi()
[Console]::Out.WriteLine('{"id":0,"ok":true,"ready":true}')
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $p = $line.Trim().Split(' ')
    if ($p.Length -lt 2) { continue }
    $id = [int]$p[0]
    try {
        switch ($p[1]) {
            'list'  { $json = [RRWin]::List() }
            'rect'  { $json = [RRWin]::Rect([Int64]$p[2]) }
            'front' { $json = [RRWin]::Front([Int64]$p[2]) }
            'outputs' { $json = [RRWin]::Outputs() }
            default { $json = 'null' }
        }
        [Console]::Out.WriteLine('{"id":' + $id + ',"ok":true,"data":' + $json + '}')
    } catch {
        [Console]::Out.WriteLine('{"id":' + $id + ',"ok":false}')
    }
    [Console]::Out.Flush()
}
