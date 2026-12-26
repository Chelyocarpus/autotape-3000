// Records one player, without a virtual cable and without the sound of any other program.
//
// Usage: GsmtcHelper.exe --capture <app id of the player | pid:process id> <new wav file> [sample rate]
//
// It hears the player's process and every process it started. Write "q" to stdin, or close it, to stop.
// One JSON line on stdout per event:
//   {"capture":"started","rate":48000,"processId":1,"firstAudioAt":<unix ms>}   when the first frame in the file was heard
//   {"capture":"silence"} / {"capture":"sound"}                   nothing heard for 5 s / sound again
//   {"capture":"playerClosed"}                                    from here on the file only gets silence
//   {"capture":"stopped","reason":"asked|notFound|failed","frames":n,"lostFrames":n,"message":".."}
// The exit code is 0, 1 when it failed (what was recorded is in the file), or 2 for a wrong command line.
//
// The volume of the player, in the player or in the Windows mixer, is also the volume of the recording.

using System.Diagnostics;
using System.Runtime;
using System.Runtime.InteropServices;
using System.Text.Json;

static unsafe class PlayerCapture
{
    private const int Channels = 2;
    /// <summary>How long the disk may be stuck before sound is lost.</summary>
    private const int RingSeconds = 10;
    /// <summary>Longest gap that is filled. A longer one is the PC sleeping, not a late thread.</summary>
    private const int LongestFillSeconds = 5;
    /// <summary>Windows sends a packet every 10 ms, also when the player is silent.</summary>
    private const int NoPacketsMs = 3_000;
    private const uint SilentPacket = 2;
    // Loopback, event-driven, and let Windows convert to our format.
    private const uint StreamFlags = 0x00020000 | 0x00040000 | 0x80000000 | 0x08000000;

    /// <summary>How long to look for a player: one that has just started to play may have no sound yet.</summary>
    private const int SearchMs = 3_000;
    private const int SearchEveryMs = 250;

    public static int Run(string[] args)
    {
        if (args.Length is < 2 or > 3 || args[0].Trim() == "" ||
            (args.Length == 3 && !(int.TryParse(args[2], out var asked) && asked is >= 8_000 and <= 384_000)))
        {
            Console.Error.WriteLine("usage: GsmtcHelper --capture <app id | pid:process id> <new wav file> [sample rate]");
            return 2;
        }
        using var stop = new ManualResetEventSlim();
        using var ready = new AutoResetEvent(false);
        new Thread(() => { WaitForStop(); stop.Set(); ready.Set(); }) { IsBackground = true }.Start();
        try
        {
            var player = Search(args[0].Trim(), stop);
            if (stop.IsSet)
            {
                Say(new CaptureLine { capture = "stopped", reason = "asked", frames = 0 });
                return 0;
            }
            if (player.ProcessId is not int processId)
            {
                Say(new CaptureLine { capture = "stopped", reason = "notFound", message = player.Problem });
                return 1;
            }
            // Another rate than the one Windows mixes at costs quality (measured: 57 dB instead of 119 dB).
            var rate = args.Length == 3 ? int.Parse(args[2]) : player.Rate ?? AudioInterop.DefaultOutputRate() ?? 48_000;
            return Record(processId, args[1], rate, stop, ready);
        }
        catch (Exception ex)
        {
            Say(new CaptureLine { capture = "stopped", reason = "failed", message = ex.Message });
            return 1;
        }
    }

    private static FoundPlayer Search(string player, ManualResetEventSlim stop)
    {
        if (player.StartsWith("pid:", StringComparison.Ordinal))
            return int.TryParse(player[4..], out var id) && id > 0 ? new FoundPlayer(id, null) : new FoundPlayer(null, null, PlayerFinder.NotFound);
        var until = Environment.TickCount64 + SearchMs;
        while (true)
        {
            var found = PlayerSearch.Find(player);
            if (found.ProcessId != null || Environment.TickCount64 >= until || stop.Wait(SearchEveryMs)) return found;
        }
    }

    /// <summary>
    /// Robustness / pitfalls guarded against:
    /// - Lost sound: Windows ignores the buffer size it is asked for and keeps only about 30 ms. The capture
    ///   thread therefore only copies to memory; converting, writing and reporting happen here.
    /// - Sound that is lost anyway: found by the time stamps, replaced by as much silence so that later songs
    ///   are still cut in the right place, and counted in `lostFrames`.
    /// - Recording silence for good after the player was closed: Windows goes on sending it without a word, so
    ///   the process itself is watched. It is opened first, so its number can't pass to another program. The
    ///   recording goes on until the app ends it: ending here would look like a crash and cost the song.
    /// - A process that may not be watched (it runs as administrator): recorded all the same.
    /// - An app that is gone: stdin closes, and the recording ends.
    /// - A full disk: what fits stays in the file, and the reason is reported.
    /// - A capture thread that fails or hears nothing: it ends the recording, never the process.
    /// </summary>
    private static int Record(int processId, string path, int rate, ManualResetEventSlim stop, AutoResetEvent ready)
    {
        using var player = Process.GetProcessById(processId);
        var closed = 0;

        try
        {
            // In this order: a player that has just closed reports it as soon as events are on.
            player.Exited += (_, _) => { Interlocked.CompareExchange(ref closed, 1, 0); ready.Set(); };
            player.EnableRaisingEvents = true;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[capture] can't tell when the player closes: {ex.Message}");
        }

        var ring = new SampleRing(rate * Channels * RingSeconds);
        using var wav = new WavWriter(path, rate, Channels);
        var state = new CaptureState();
        GCSettings.LatencyMode = GCLatencyMode.SustainedLowLatency;
        var capture = new Thread(() =>
        {
            try
            {
                CaptureLoop((uint)processId, rate, ring, state, stop, ready);
            }
            catch (Exception ex)
            {
                state.Error = ex.Message;
                stop.Set();
                ready.Set();
            }
        }) { IsBackground = true, Priority = ThreadPriority.Highest };
        capture.Start();

        var silence = new SilenceWatch(rate, Channels);
        var samples = new float[rate * Channels / 10];
        long frames = 0;
        var started = false;
        string? error = null;
        try
        {
            while (true)
            {
                // First, so that everything the capture thread stored before it ended is still written.
                var ended = stop.IsSet;
                if (ended) capture.Join();
                int count;
                while ((count = ring.Read(samples)) > 0)
                {
                    if (!started) Say(new CaptureLine { capture = "started", rate = rate, processId = processId, firstAudioAt = state.FirstAudioAt });
                    started = true;
                    wav.Write(samples.AsSpan(0, count));
                    frames += count / Channels;
                    if (silence.Add(samples.AsSpan(0, count)) is bool quiet) Say(new CaptureLine { capture = quiet ? "silence" : "sound" });
                }
                if (ended) break;
                if (Interlocked.CompareExchange(ref closed, 2, 1) == 1) Say(new CaptureLine { capture = "playerClosed" });
                ready.WaitOne(100);
            }
            wav.Finish();
        }
        catch (IOException ex)
        {
            error = ex.Message;
            stop.Set();
        }
        error ??= state.Error;
        Say(new CaptureLine
        {
            capture = "stopped", reason = error != null ? "failed" : "asked", frames = frames,
            lostFrames = Interlocked.Read(ref state.LostFrames), message = error
        });
        return error != null ? 1 : 0;
    }

    private static void WaitForStop()
    {
        try
        {
            while (Console.In.Read() is var c && c != -1 && c != 'q') { }
        }
        catch (IOException)
        {
            // The app is gone.
        }
    }

    /// <summary>Nothing in the loop may wait for anything but Windows, or allocate: 30 ms late is lost sound.</summary>
    private static void CaptureLoop(uint processId, int rate, SampleRing ring, CaptureState state, ManualResetEventSlim stop, AutoResetEvent ready)
    {
        AudioInterop.PrioritizeThread();
        using var packetReady = new AutoResetEvent(false);
        var client = AudioInterop.ActivateProcessLoopback(processId);
        var format = stackalloc byte[18];
        new Span<byte>(format, 18).Clear();
        *(ushort*)format = 3; // 32-bit float
        *(ushort*)(format + 2) = Channels;
        *(int*)(format + 4) = rate;
        *(int*)(format + 8) = rate * Channels * sizeof(float);
        *(ushort*)(format + 12) = Channels * sizeof(float);
        *(ushort*)(format + 14) = 8 * sizeof(float);
        client.Initialize(0, StreamFlags, 0, 0, (nint)format, 0);
        client.SetEventHandle(packetReady.SafeWaitHandle.DangerousGetHandle());
        var packets = AudioInterop.GetService<IAudioCaptureClient>(client);
        var gaps = new GapFinder(rate);
        var silent = new float[rate * Channels / 10];
        client.Start();
        try
        {
            while (!stop.IsSet)
            {
                if (!packetReady.WaitOne(NoPacketsMs)) throw new TimeoutException("Windows stopped sending sound.");
                // All of them: after a late wake-up more than one is waiting, and Windows signals only new ones.
                while (true)
                {
                    packets.GetNextPacketSize(out var next);
                    if (next == 0) break;
                    packets.GetBuffer(out var data, out var frames, out var flags, out _, out var time);
                    var count = (int)frames * Channels;
                    if (silent.Length < count) silent = new float[count];
                    var samples = (flags & SilentPacket) != 0 ? silent.AsSpan(0, count) : new ReadOnlySpan<float>((void*)data, count);
                    var missing = gaps.MissingBefore((long)time);
                    var fill = (int)Math.Min(missing, (long)LongestFillSeconds * rate);
                    if (state.FirstAudioAt == 0) state.FirstAudioAt = ToUnixMs((long)time);
                    // A packet that doesn't fit is missing before the next one, and counted there.
                    if (ring.TryWrite(fill * Channels, samples))
                    {
                        gaps.Kept((long)time, (int)frames);
                        if (missing > 0) Interlocked.Add(ref state.LostFrames, missing);
                    }
                    packets.ReleaseBuffer(frames);
                }
                ready.Set();
            }
        }
        finally
        {
            client.Stop();
            ready.Set();
        }
    }

    /// <summary>Audio time stamps are the performance counter in 100 ns.</summary>
    private static long ToUnixMs(long time)
    {
        var now = (long)(Stopwatch.GetTimestamp() * (10_000_000.0 / Stopwatch.Frequency));
        return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - (now - time) / 10_000;
    }

    private static void Say(CaptureLine line) => Console.WriteLine(JsonSerializer.Serialize(line, Options));

    private static readonly JsonSerializerOptions Options = new()
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull
    };

    private sealed class CaptureState
    {
        public long FirstAudioAt;
        public long LostFrames;
        public volatile string? Error;
    }
}

sealed class CaptureLine
{
    public string capture { get; set; } = "";
    public string? reason { get; set; }
    public int? rate { get; set; }
    public int? processId { get; set; }
    public long? firstAudioAt { get; set; }
    public long? frames { get; set; }
    public long? lostFrames { get; set; }
    public string? message { get; set; }
}
