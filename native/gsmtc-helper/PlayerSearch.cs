// Reads from Windows what PlayerFinder needs: programs, windows and open sound streams. Read-only.

using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.Marshalling;

[GeneratedComInterface, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
internal partial interface IMMDeviceCollection
{
    void GetCount(out uint count);
    void Item(uint index, out nint device);
}

[GeneratedComInterface, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")]
internal partial interface IAudioSessionManager2
{
    void GetAudioSessionControl(nint session, uint flags, out nint control);
    void GetSimpleAudioVolume(nint session, uint flags, out nint volume);
    void GetSessionEnumerator(out nint sessions);
}

[GeneratedComInterface, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8")]
internal partial interface IAudioSessionEnumerator
{
    void GetCount(out int count);
    void GetSession(int index, out nint session);
}

[GeneratedComInterface, Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d")]
internal partial interface IAudioSessionControl2
{
    void GetState(out int state);
    void GetDisplayName(out nint name);
    void SetDisplayName(nint name, nint context);
    void GetIconPath(out nint path);
    void SetIconPath(nint path, nint context);
    void GetGroupingParam(out Guid group);
    void SetGroupingParam(in Guid group, nint context);
    void RegisterAudioSessionNotification(nint events);
    void UnregisterAudioSessionNotification(nint events);
    void GetSessionIdentifier(out nint id);
    void GetSessionInstanceIdentifier(out nint id);
    void GetProcessId(out uint processId);
}

[GeneratedComInterface, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99")]
internal unsafe partial interface IPropertyStore
{
    void GetCount(out uint count);
    void GetAt(uint index, nint key);
    void GetValue(nint key, nint value);
}

internal static unsafe partial class PlayerSearch
{
    [LibraryImport("kernel32.dll", SetLastError = true)]
    private static partial nint CreateToolhelp32Snapshot(uint flags, uint processId);
    [LibraryImport("kernel32.dll", EntryPoint = "Process32FirstW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool Process32First(nint snapshot, ProcessEntry* entry);
    [LibraryImport("kernel32.dll", EntryPoint = "Process32NextW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool Process32Next(nint snapshot, ProcessEntry* entry);
    [LibraryImport("kernel32.dll")]
    private static partial nint OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint processId);
    [LibraryImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool CloseHandle(nint handle);
    [LibraryImport("kernel32.dll")]
    private static partial int GetApplicationUserModelId(nint process, ref uint length, char* id);
    [LibraryImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool QueryFullProcessImageNameW(nint process, uint flags, char* name, ref uint length);
    [LibraryImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool EnumWindows(delegate* unmanaged<nint, nint, int> callback, nint state);
    [LibraryImport("user32.dll")]
    private static partial uint GetWindowThreadProcessId(nint window, out uint processId);
    [LibraryImport("shell32.dll")]
    private static partial int SHGetPropertyStoreForWindow(nint window, in Guid iid, out nint store);
    [LibraryImport("ole32.dll")]
    private static partial int PropVariantClear(nint value);

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessEntry
    {
        public uint Size;
        public uint Usage;
        public uint Id;
        public nint HeapId;
        public uint ModuleId;
        public uint Threads;
        public uint ParentId;
        public int Priority;
        public uint Flags;
        public fixed char Exe[260];
    }

    private const uint QueryLimitedInformation = 0x1000;

    public static FoundPlayer Find(string appId)
    {
        // Only a Store app's id has a "!", and asking every process takes a while.
        var programs = Programs(withPackages: appId.Contains('!'));
        return PlayerFinder.Find(appId, programs, Windows(), Sounds(), EmbedsChromium);
    }

    private static List<ProgramInfo> Programs(bool withPackages)
    {
        var programs = new List<ProgramInfo>();
        var snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == -1) throw new InvalidOperationException("Windows gave no list of the running programs.");
        try
        {
            var entry = new ProcessEntry { Size = (uint)sizeof(ProcessEntry) };
            for (var more = Process32First(snapshot, &entry); more; more = Process32Next(snapshot, &entry))
                programs.Add(new ProgramInfo((int)entry.Id, (int)entry.ParentId, new string(entry.Exe),
                    withPackages ? PackageId(entry.Id) : ""));
        }
        finally
        {
            CloseHandle(snapshot);
        }
        return programs;
    }

    private static string PackageId(uint processId)
    {
        var process = OpenProcess(QueryLimitedInformation, false, processId);
        if (process == 0) return "";
        try
        {
            var id = stackalloc char[512];
            uint length = 512;
            return GetApplicationUserModelId(process, ref length, id) == 0 ? new string(id) : "";
        }
        finally
        {
            CloseHandle(process);
        }
    }

    /// <summary>Programs with Chromium inside carry this library next to them.</summary>
    private static bool EmbedsChromium(int processId)
    {
        var process = OpenProcess(QueryLimitedInformation, false, (uint)processId);
        if (process == 0) return false;
        try
        {
            var name = stackalloc char[1024];
            uint length = 1024;
            return QueryFullProcessImageNameW(process, 0, name, ref length) &&
                Path.GetDirectoryName(new string(name, 0, (int)length)) is string folder &&
                File.Exists(Path.Combine(folder, "libcef.dll"));
        }
        finally
        {
            CloseHandle(process);
        }
    }

    [ThreadStatic] private static List<nint>? _handles;

    [UnmanagedCallersOnly]
    private static int CollectWindow(nint window, nint state)
    {
        _handles?.Add(window);
        return 1;
    }

    /// <summary>All windows with an app id, hidden ones too: a player can sit in the tray.</summary>
    private static List<WindowInfo> Windows()
    {
        var found = new List<WindowInfo>();
        var handles = _handles = [];
        EnumWindows(&CollectWindow, 0);
        _handles = null;
        // PKEY_AppUserModel_ID
        var key = stackalloc byte[20];
        *(Guid*)key = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
        *(uint*)(key + 16) = 5;
        var value = stackalloc byte[24];
        var iid = typeof(IPropertyStore).GUID;
        foreach (var handle in handles)
        {
            try
            {
                if (SHGetPropertyStoreForWindow(handle, in iid, out var pointer) != 0) continue;
                var store = AudioInterop.Wrap<IPropertyStore>(pointer);
                new Span<byte>(value, 24).Clear();
                store.GetValue((nint)key, (nint)value);
                var id = *(ushort*)value == 31 ? Marshal.PtrToStringUni(*(nint*)(value + 8)) : null;
                PropVariantClear((nint)value);
                if (string.IsNullOrEmpty(id)) continue;
                GetWindowThreadProcessId(handle, out var processId);
                found.Add(new WindowInfo((int)processId, id));
            }
            catch (COMException)
            {
                // A window that is closing, or one of a program that runs as administrator.
            }
        }
        return found;
    }

    /// <summary>Open sound streams on every output. An output that can't be read is left out.</summary>
    private static List<SoundInfo> Sounds()
    {
        var sounds = new List<SoundInfo>();
        try
        {
            AudioInterop.Devices().EnumAudioEndpoints(0, 1, out var pointer);
            var devices = AudioInterop.Wrap<IMMDeviceCollection>(pointer);
            devices.GetCount(out var count);
            for (uint i = 0; i < count; i++)
            {
                try
                {
                    devices.Item(i, out var device);
                    AddSounds(AudioInterop.Wrap<IMMDevice>(device), sounds);
                }
                catch (Exception ex) when (ex is COMException or InvalidCastException)
                {
                    Console.Error.WriteLine($"[capture] could not read an output: {ex.Message}");
                }
            }
        }
        catch (COMException ex)
        {
            Console.Error.WriteLine($"[capture] could not read the outputs: {ex.Message}");
        }
        return sounds;
    }

    private static void AddSounds(IMMDevice device, List<SoundInfo> sounds)
    {
        var iid = typeof(IAudioSessionManager2).GUID;
        device.Activate(in iid, 1, 0, out var manager);
        AudioInterop.Wrap<IAudioSessionManager2>(manager).GetSessionEnumerator(out var pointer);
        var sessions = AudioInterop.Wrap<IAudioSessionEnumerator>(pointer);
        sessions.GetCount(out var count);
        int? rate = null;
        for (var i = 0; i < count; i++)
        {
            sessions.GetSession(i, out var session);
            var control = AudioInterop.Wrap<IAudioSessionControl2>(session);
            control.GetState(out var state);
            control.GetProcessId(out var processId);
            // 0 is the sounds of Windows itself. State 2: the stream is closed.
            if (processId == 0 || state == 2) continue;
            sounds.Add(new SoundInfo((int)processId, state == 1, rate ??= AudioInterop.MixRate(device)));
        }
    }
}
