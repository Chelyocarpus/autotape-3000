// The Windows audio interfaces the player recording uses (audioclient.h, mmdeviceapi.h). Source-generated,
// because the published helper is trimmed and .NET's built-in COM support is not there then.
// The order of the methods is the interface: never sort them or leave one out.

using System.Runtime.InteropServices;
using System.Runtime.InteropServices.Marshalling;

[GeneratedComInterface, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")]
internal partial interface IAudioClient
{
    void Initialize(int shareMode, uint flags, long bufferDuration, long period, nint format, nint session);
    void GetBufferSize(out uint frames);
    void GetStreamLatency(out long latency);
    void GetCurrentPadding(out uint frames);
    void IsFormatSupported(int shareMode, nint format, nint closest);
    void GetMixFormat(out nint format);
    void GetDevicePeriod(out long normal, out long shortest);
    void Start();
    void Stop();
    void Reset();
    void SetEventHandle(nint handle);
    void GetService(in Guid iid, out nint service);
}

[GeneratedComInterface, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")]
internal partial interface IAudioCaptureClient
{
    void GetBuffer(out nint data, out uint frames, out uint flags, out ulong position, out ulong time);
    void ReleaseBuffer(uint frames);
    void GetNextPacketSize(out uint frames);
}

[GeneratedComInterface, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
internal partial interface IMMDeviceEnumerator
{
    void EnumAudioEndpoints(int flow, uint states, out nint devices);
    void GetDefaultAudioEndpoint(int flow, int role, out nint device);
}

[GeneratedComInterface, Guid("D666063F-1587-4E43-81F1-B948E807363F")]
internal partial interface IMMDevice
{
    void Activate(in Guid iid, uint context, nint activationParams, out nint instance);
}

[GeneratedComInterface, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D")]
internal partial interface IActivateAudioInterfaceAsyncOperation
{
    void GetActivateResult(out int result, out nint instance);
}

[GeneratedComInterface, Guid("41D949AB-9862-444A-80F6-C261334DA5EB")]
internal partial interface IActivateAudioInterfaceCompletionHandler
{
    void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation);
}

/// <summary>Says that an object may be called from any thread. Windows refuses a handler without it.</summary>
[GeneratedComInterface, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90")]
internal partial interface IAgileObject;

[GeneratedComClass]
internal sealed partial class ActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
{
    private readonly TaskCompletionSource<nint> _done = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public Task<nint> Result => _done.Task;

    public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
    {
        try
        {
            operation.GetActivateResult(out var result, out var instance);
            Marshal.ThrowExceptionForHR(result);
            _done.TrySetResult(instance);
        }
        catch (Exception ex)
        {
            _done.TrySetException(ex);
        }
    }
}

internal static unsafe partial class AudioInterop
{
    private const string ProcessLoopbackDevice = @"VAD\Process_Loopback";
    private static readonly StrategyBasedComWrappers Wrappers = new();

    [LibraryImport("mmdevapi.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial int ActivateAudioInterfaceAsync(string path, in Guid iid, nint activationParams,
        IActivateAudioInterfaceCompletionHandler handler, out IActivateAudioInterfaceAsyncOperation operation);

    [LibraryImport("ole32.dll")]
    private static partial int CoCreateInstance(in Guid clsid, nint outer, uint context, in Guid iid, out nint instance);

    [LibraryImport("avrt.dll", StringMarshalling = StringMarshalling.Utf16)]
    private static partial nint AvSetMmThreadCharacteristicsW(string task, ref uint index);

    /// <summary>Asks Windows to run this thread in time for audio. Recording also works without it.</summary>
    public static void PrioritizeThread()
    {
        uint index = 0;
        AvSetMmThreadCharacteristicsW("Pro Audio", ref index);
    }

    /// <summary>An audio client that hears one process and every process it started, and nothing else.</summary>
    public static IAudioClient ActivateProcessLoopback(uint processId)
    {
        // AUDIOCLIENT_ACTIVATION_PARAMS: process loopback, the process, include its tree.
        var activation = stackalloc uint[3] { 1, processId, 0 };
        // PROPVARIANT with a VT_BLOB, 64-bit layout.
        var variant = stackalloc byte[24];
        new Span<byte>(variant, 24).Clear();
        *(ushort*)variant = 65;
        *(uint*)(variant + 8) = 3 * sizeof(uint);
        *(nint*)(variant + 16) = (nint)activation;

        var handler = new ActivationHandler();
        var iid = typeof(IAudioClient).GUID;
        Marshal.ThrowExceptionForHR(
            ActivateAudioInterfaceAsync(ProcessLoopbackDevice, in iid, (nint)variant, handler, out var operation));
        var client = handler.Result.WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult();
        GC.KeepAlive(operation);
        return Wrap<IAudioClient>(client);
    }

    public static T GetService<T>(IAudioClient client)
    {
        var iid = typeof(T).GUID;
        client.GetService(in iid, out var service);
        return Wrap<T>(service);
    }

    public static IMMDeviceEnumerator Devices()
    {
        var clsid = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
        var iid = typeof(IMMDeviceEnumerator).GUID;
        Marshal.ThrowExceptionForHR(CoCreateInstance(in clsid, 0, 1, in iid, out var instance));
        return Wrap<IMMDeviceEnumerator>(instance);
    }

    /// <summary>The sample rate Windows mixes at for this output.</summary>
    public static int MixRate(IMMDevice device)
    {
        var iid = typeof(IAudioClient).GUID;
        device.Activate(in iid, 1, 0, out var client);
        Wrap<IAudioClient>(client).GetMixFormat(out var format);
        var rate = *(int*)(format + 4);
        Marshal.FreeCoTaskMem(format);
        return rate;
    }

    /// <summary>The rate of the default output, or null when that can't be read.</summary>
    public static int? DefaultOutputRate()
    {
        try
        {
            Devices().GetDefaultAudioEndpoint(0, 0, out var device);
            return MixRate(Wrap<IMMDevice>(device));
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[capture] could not read the output's sample rate: {ex.Message}");
            return null;
        }
    }

    /// <summary>
    /// Takes over a pointer that Windows handed out. Asks for the interface T, so a pointer to another
    /// interface of the same object is fine.
    /// </summary>
    public static T Wrap<T>(nint instance)
    {
        try
        {
            return (T)Wrappers.GetOrCreateObjectForComInstance(instance, CreateObjectFlags.None);
        }
        finally
        {
            Marshal.Release(instance);
        }
    }
}
