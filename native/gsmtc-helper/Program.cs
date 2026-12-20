using System.Text;
using System.Text.Json;
using Windows.Foundation;
using Windows.Media.Control;

// GsmtcHelper — replaces the old gsmtc_loop.ps1 polling loop. Subscribes to real WinRT
// GSMTC events and writes one compact JSON line (matching GsmtcTrack from
// src/shared/types.ts) to stdout per change, instead of polling on an interval.
//
// Usage: GsmtcHelper.exe [sourceAppId|auto]
//
// Commands: the app can also write one JSON line per command to this process's stdin:
//   {"id":1,"cmd":"snapshot"}                                   -> the current track, read now
//   {"id":2,"cmd":"seek","positionMs":0,"title":"..","artist":".."} -> ask the player to jump
// Each command gets one reply line on stdout: {"reply":<id>,"ok":bool,"reason":"..","track":{..}}.
// Track lines have no "reply" field, so the app tells the two apart by it. When stdin closes the
// app is gone, and this process exits instead of lingering.

Console.OutputEncoding = Encoding.UTF8;
Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), Encoding.UTF8) { AutoFlush = true });

var requestedSourceArg = args.Length > 0 ? args[0].Trim() : "auto";
var requestedSource = string.Equals(requestedSourceArg, "auto", StringComparison.OrdinalIgnoreCase)
    ? ""
    : requestedSourceArg;

var manager = await GlobalSystemMediaTransportControlsSessionManager.RequestAsync();

// Serializes all resync/emit work so overlapping WinRT events (manager- and session-level
// events can fire back-to-back) can't race on `watcher` or interleave stdout writes.
var gate = new SemaphoreSlim(1, 1);
SessionWatcher? watcher = null;

async Task EmitAsync()
{
    GsmtcTrack track = GsmtcTrack.Empty;
    var session = watcher?.Session;
    if (session != null)
    {
        track = await GetSessionTrackAsync(session, requestedSource) ?? GsmtcTrack.Empty;
    }
    Console.WriteLine(JsonSerializer.Serialize(track));
}

async Task ResyncAsync()
{
    await gate.WaitAsync();
    try
    {
        var target = await SelectTargetSessionAsync(manager, requestedSource);
        var targetAppId = target?.SourceAppUserModelId ?? "";
        var currentAppId = watcher?.Session.SourceAppUserModelId ?? "";
        var sameSession = watcher != null && target != null &&
            string.Equals(targetAppId, currentAppId, StringComparison.OrdinalIgnoreCase);

        if (!sameSession)
        {
            watcher?.Dispose();
            watcher = target != null ? new SessionWatcher(target, () => _ = OnSessionChangedAsync()) : null;
        }

        await EmitAsync();
    }
    catch (Exception ex)
    {
        // Transient WinRT/COM failures (e.g. a session vanished mid-call) — stay alive,
        // the next event or manager-level change will resync. Still log it: a silent
        // swallow here is exactly what makes a real-world "GSMTC stopped updating" report
        // impossible to diagnose after the fact.
        LogError("ResyncAsync", ex);
    }
    finally
    {
        gate.Release();
    }
}

const int MaxCommandLength = 4096;
// A seek that the player never answers must not hold the gate, or every later update would stall.
var seekTimeout = TimeSpan.FromSeconds(2);

async Task ReadCommandsAsync()
{
    try
    {
        using var stdin = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        string? line;
        while ((line = await stdin.ReadLineAsync()) != null)
        {
            if (line.Length > MaxCommandLength)
            {
                LogError("ReadCommandsAsync", new InvalidDataException($"command line longer than {MaxCommandLength} characters"));
                continue;
            }
            if (line.Trim().Length == 0) continue;
            await HandleCommandAsync(line);
        }
    }
    catch (Exception ex)
    {
        LogError("ReadCommandsAsync", ex);
    }
    // stdin is closed: the app that started this process is gone (or stopped it).
    Environment.Exit(0);
}

// Robustness / pitfalls guarded against (a "seek" asks another app to change what it is playing):
// - A song that changed between the app's decision and this call: the command names the song it
//   was meant for, and it is compared with the player's song here, under the gate, right before
//   the request. A different song gets "track-changed" and nothing is sent to the player.
// - A player that cannot jump (live radio, some browser players): checked at the same moment, so
//   a stale "can seek" from an earlier line is never trusted. Reply "not-seekable".
// - A player that never answers: the wait is bounded (seekTimeout) and the reply says "timeout",
//   so the gate is released and updates keep flowing. A timeout does NOT say the seek failed:
//   the app checks the position afterwards instead of assuming either way.
// - "ok" only means the player accepted the request, never that the position moved. The app
//   verifies by reading the position again.
// - Bad input: an unparseable line, a missing command or a negative position never reaches the
//   player; the reply is "failed" (with the id when one could be read).
// - Repeating a command (a lost reply): a seek to an absolute position is the same result when
//   run twice, and snapshot only reads.
// - Overlapping with resync/emit work: all of it runs under the same gate.
async Task HandleCommandAsync(string line)
{
    long id = -1;
    try
    {
        using var doc = JsonDocument.Parse(line);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
        {
            LogError("HandleCommandAsync", new InvalidDataException("command is not an object"));
            return;
        }
        if (root.TryGetProperty("id", out var idEl) && idEl.TryGetInt64(out var parsedId)) id = parsedId;
        var cmd = root.TryGetProperty("cmd", out var cmdEl) && cmdEl.ValueKind == JsonValueKind.String
            ? cmdEl.GetString()
            : null;

        await gate.WaitAsync();
        try
        {
            switch (cmd)
            {
                case "snapshot":
                {
                    var session = watcher?.Session;
                    var track = session != null ? await GetSessionTrackAsync(session, requestedSource) : null;
                    WriteReply(id, track != null, track != null ? null : "no-session", track);
                    break;
                }
                case "seek":
                    await SeekAsync(id, root);
                    break;
                default:
                    WriteReply(id, false, "unknown-command", null);
                    break;
            }
        }
        finally
        {
            gate.Release();
        }
    }
    catch (Exception ex)
    {
        LogError("HandleCommandAsync", ex);
        if (id >= 0) WriteReply(id, false, "failed", null);
    }
}

async Task SeekAsync(long id, JsonElement root)
{
    var session = watcher?.Session;
    if (session == null) { WriteReply(id, false, "no-session", null); return; }

    long positionMs = 0;
    if (root.TryGetProperty("positionMs", out var posEl))
    {
        if (!posEl.TryGetInt64(out positionMs) || positionMs < 0)
        {
            WriteReply(id, false, "failed", null);
            return;
        }
    }
    string? expectTitle = root.TryGetProperty("title", out var tEl) && tEl.ValueKind == JsonValueKind.String ? tEl.GetString() : null;
    string? expectArtist = root.TryGetProperty("artist", out var aEl) && aEl.ValueKind == JsonValueKind.String ? aEl.GetString() : null;

    var current = await GetSessionTrackAsync(session, requestedSource);
    if (current == null) { WriteReply(id, false, "no-session", null); return; }
    if (expectTitle != null && !string.Equals(expectTitle, current.title, StringComparison.Ordinal) ||
        expectArtist != null && !string.Equals(expectArtist, current.artist, StringComparison.Ordinal))
    {
        WriteReply(id, false, "track-changed", current);
        return;
    }
    if (!current.canSeek) { WriteReply(id, false, "not-seekable", current); return; }
    if (current.durationMs > 0 && positionMs > current.durationMs) positionMs = current.durationMs;

    try
    {
        var accepted = await RequestSeekAsync(session, positionMs * TimeSpan.TicksPerMillisecond).WaitAsync(seekTimeout);
        WriteReply(id, accepted, accepted ? null : "refused", null);
    }
    catch (TimeoutException)
    {
        WriteReply(id, false, "timeout", null);
    }
}

static async Task<bool> RequestSeekAsync(GlobalSystemMediaTransportControlsSession session, long ticks)
{
    return await session.TryChangePlaybackPositionAsync(ticks);
}

static void WriteReply(long id, bool ok, string? reason, GsmtcTrack? track)
{
    Console.WriteLine(JsonSerializer.Serialize(new CommandReply { reply = id, ok = ok, reason = reason, track = track }));
}

async Task OnSessionChangedAsync()
{
    await gate.WaitAsync();
    try
    {
        await EmitAsync();
    }
    catch (Exception ex)
    {
        // Same rationale as ResyncAsync — don't let a transient failure kill the process.
        LogError("OnSessionChangedAsync", ex);
    }
    finally
    {
        gate.Release();
    }
}

manager.CurrentSessionChanged += (s, e) => _ = ResyncAsync();
manager.SessionsChanged += (s, e) => _ = ResyncAsync();

await ResyncAsync();

_ = Task.Run(ReadCommandsAsync);

// Real async wait — no polling, no message pump needed (confirmed by the validation spike).
await Task.Delay(Timeout.Infinite);

static bool IsSpotify(GlobalSystemMediaTransportControlsSession session)
{
    var appId = session.SourceAppUserModelId ?? "";
    return appId.Contains("spotify", StringComparison.OrdinalIgnoreCase);
}

static void LogError(string context, Exception ex)
{
    Console.Error.WriteLine($"[GsmtcHelper] {context}: {ex.GetType().Name}: {ex.Message}");
}

static bool IsPlayingSafe(GlobalSystemMediaTransportControlsSession session)
{
    try
    {
        return session.GetPlaybackInfo().PlaybackStatus ==
            GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
    }
    catch (Exception ex)
    {
        LogError("IsPlayingSafe", ex);
        return false;
    }
}

static async Task<GsmtcTrack?> GetSessionTrackAsync(
    GlobalSystemMediaTransportControlsSession? session, string requestedSource)
{
    if (session == null) return null;

    var appId = session.SourceAppUserModelId ?? "";
    if (requestedSource != "" && !string.Equals(appId, requestedSource, StringComparison.OrdinalIgnoreCase))
    {
        return null;
    }

    bool isPlaying;
    bool canSeek = false;
    double rate = 1.0;
    try
    {
        var playback = session.GetPlaybackInfo();
        isPlaying = playback.PlaybackStatus ==
            GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
        canSeek = playback.Controls.IsPlaybackPositionEnabled;
        if (playback.PlaybackRate is double r && r > 0) rate = r;
    }
    catch (Exception ex)
    {
        LogError("GetSessionTrackAsync/GetPlaybackInfo", ex);
        return null;
    }

    long positionMs = 0;
    long rawPositionMs = 0;
    long durationMs = 0;
    try
    {
        var timeline = session.GetTimelineProperties();
        // As the player reported it, as of its last update, with no time added. The start trim of a
        // recording uses this one; positionMs below is the estimate of where the song is now.
        rawPositionMs = Math.Max(0, (long)timeline.Position.TotalMilliseconds);
        var now = DateTimeOffset.UtcNow;
        durationMs = TimelineMath.DurationMs(timeline.StartTime, timeline.EndTime);
        positionMs = TimelineMath.PositionMs(
            timeline.Position, timeline.LastUpdatedTime, now, isPlaying, rate, durationMs);
    }
    catch (Exception ex)
    {
        // Position is best-effort — leave at 0 if unavailable, but still log why.
        LogError("GetSessionTrackAsync/GetTimelineProperties", ex);
    }

    GlobalSystemMediaTransportControlsSessionMediaProperties props;
    try
    {
        props = await session.TryGetMediaPropertiesAsync();
    }
    catch (Exception ex)
    {
        LogError("GetSessionTrackAsync/TryGetMediaPropertiesAsync", ex);
        return null;
    }
    if (props == null) return null;

    return new GsmtcTrack
    {
        artist = props.Artist ?? "",
        title = props.Title ?? "",
        album = props.AlbumTitle ?? "",
        albumArtFile = "",
        albumArtMime = "",
        sourceAppId = appId,
        positionMs = positionMs,
        rawPositionMs = rawPositionMs,
        durationMs = durationMs,
        canSeek = canSeek,
        isPlaying = isPlaying
    };
}

static async Task<GlobalSystemMediaTransportControlsSession?> SelectTargetSessionAsync(
    GlobalSystemMediaTransportControlsSessionManager manager, string requestedSource)
{
    if (requestedSource != "")
    {
        IReadOnlyList<GlobalSystemMediaTransportControlsSession> sessions;
        try { sessions = manager.GetSessions(); }
        catch (Exception ex) { LogError("SelectTargetSessionAsync/GetSessions(filtered)", ex); return null; }

        foreach (var s in sessions)
        {
            if (await GetSessionTrackAsync(s, requestedSource) != null) return s;
        }
        return null;
    }

    GlobalSystemMediaTransportControlsSession? current = null;
    try { current = manager.GetCurrentSession(); }
    catch (Exception ex) { LogError("SelectTargetSessionAsync/GetCurrentSession", ex); /* fall through to session scan */ }
    if (current != null && await GetSessionTrackAsync(current, "") != null) return current;

    IReadOnlyList<GlobalSystemMediaTransportControlsSession> all;
    try { all = manager.GetSessions(); }
    catch (Exception ex) { LogError("SelectTargetSessionAsync/GetSessions(auto)", ex); return null; }

    foreach (var s in all)
    {
        if (IsSpotify(s) && IsPlayingSafe(s) && await GetSessionTrackAsync(s, "") != null) return s;
    }
    foreach (var s in all)
    {
        if (IsPlayingSafe(s) && await GetSessionTrackAsync(s, "") != null) return s;
    }
    return null;
}

sealed class GsmtcTrack
{
    public string artist { get; set; } = "";
    public string title { get; set; } = "";
    public string album { get; set; } = "";
    public string albumArtFile { get; set; } = "";
    public string albumArtMime { get; set; } = "";
    public string sourceAppId { get; set; } = "";
    public long positionMs { get; set; }
    public long rawPositionMs { get; set; }
    public long durationMs { get; set; }
    public bool canSeek { get; set; }
    public bool isPlaying { get; set; }

    public static GsmtcTrack Empty => new();
}

/// <summary>One reply line to a command. Track lines have no "reply" field; this has.</summary>
sealed class CommandReply
{
    public long reply { get; set; }
    public bool ok { get; set; }
    public string? reason { get; set; }
    public GsmtcTrack? track { get; set; }
}

static class TimelineMath
{
    /// <summary>Players that never refresh their timeline report a time near the year 1 or 1970.</summary>
    private static readonly DateTimeOffset EarliestPlausibleUpdate = new(2000, 1, 1, 0, 0, 0, TimeSpan.Zero);

    /// <summary>The longest gap this will extend a reported position across. Longer than any song.</summary>
    public static readonly TimeSpan MaxExtrapolation = TimeSpan.FromHours(6);

    public static long DurationMs(TimeSpan start, TimeSpan end)
    {
        var span = end - start;
        return span > TimeSpan.Zero ? (long)span.TotalMilliseconds : 0;
    }

    /// <summary>
    /// The player's position right now. GSMTC reports the position as of `lastUpdated`, not as of
    /// the moment it is read: a song that has been playing for 90 s can still say 0:00 if the player
    /// last reported when it started. While playing, the time since then is added (times the
    /// playback rate).
    ///
    /// Robustness / pitfalls guarded against:
    /// - A paused song: nothing is added, the position is where it stopped.
    /// - A player that never sets the update time (year 1, or a clock in the future): no guess is
    ///   made, the reported position is used as is.
    /// - A very old update time: capped at MaxExtrapolation so a stuck player can't produce an
    ///   absurd position.
    /// - Running past the end: the result is held at the song length when that is known.
    /// - Negative or unusable values: never below 0.
    /// </summary>
    public static long PositionMs(
        TimeSpan reported, DateTimeOffset lastUpdated, DateTimeOffset now,
        bool isPlaying, double rate, long durationMs)
    {
        var pos = reported.TotalMilliseconds;
        if (double.IsNaN(pos) || pos < 0) pos = 0;

        if (isPlaying && lastUpdated >= EarliestPlausibleUpdate && now > lastUpdated)
        {
            var age = now - lastUpdated;
            if (age > MaxExtrapolation) age = MaxExtrapolation;
            var safeRate = rate > 0 && rate < 16 ? rate : 1.0;
            pos += age.TotalMilliseconds * safeRate;
        }

        if (durationMs > 0 && pos > durationMs) pos = durationMs;
        return (long)pos;
    }
}

/// <summary>
/// Holds one session plus its three subscribed handler delegates. C# can only unsubscribe
/// the exact delegate instance that was subscribed, so these must be kept — re-registering
/// on every session switch without unsubscribing the old handlers would leak registrations
/// on this long-running process.
/// </summary>
sealed class SessionWatcher : IDisposable
{
    public GlobalSystemMediaTransportControlsSession Session { get; }

    private readonly TypedEventHandler<GlobalSystemMediaTransportControlsSession, MediaPropertiesChangedEventArgs> _mediaHandler;
    private readonly TypedEventHandler<GlobalSystemMediaTransportControlsSession, PlaybackInfoChangedEventArgs> _playbackHandler;
    private readonly TypedEventHandler<GlobalSystemMediaTransportControlsSession, TimelinePropertiesChangedEventArgs> _timelineHandler;

    public SessionWatcher(GlobalSystemMediaTransportControlsSession session, Action onChanged)
    {
        Session = session;
        _mediaHandler = (s, e) => onChanged();
        _playbackHandler = (s, e) => onChanged();
        _timelineHandler = (s, e) => onChanged();

        session.MediaPropertiesChanged += _mediaHandler;
        session.PlaybackInfoChanged += _playbackHandler;
        session.TimelinePropertiesChanged += _timelineHandler;
    }

    public void Dispose()
    {
        Session.MediaPropertiesChanged -= _mediaHandler;
        Session.PlaybackInfoChanged -= _playbackHandler;
        Session.TimelinePropertiesChanged -= _timelineHandler;
    }
}
