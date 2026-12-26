using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading.Channels;
using Windows.Foundation;
using Windows.Media.Control;
using Windows.Storage.Streams;

// GsmtcHelper — replaces the old gsmtc_loop.ps1 polling loop. Subscribes to real WinRT
// GSMTC events and writes one compact JSON line (matching GsmtcTrack from
// src/shared/types.ts) to stdout per change, instead of polling on an interval.
//
// Usage: GsmtcHelper.exe [sourceAppId|auto] [lastUsedAppId]
//
// Which player is followed is decided in SourceSelector.cs. That work runs beside the updates of the
// followed player, never in front of them: the app cuts songs by when those lines arrive.
//
// Cover pictures come in lines of their own, {"art":{"title":"..","albumArtFile":"<path>",..}}, some time
// after the line with the song. A song can get a second one, and an empty path takes the last one back.
//
// Commands: the app can also write one JSON line per command to this process's stdin:
//   {"id":1,"cmd":"snapshot"}                                   -> the current track, read now
//   {"id":2,"cmd":"seek","positionMs":0,"title":"..","artist":".."} -> ask the player to jump
//   {"id":3,"cmd":"list"}                                       -> every open player, in "sessions"
// Each command gets one reply line on stdout: {"reply":<id>,"ok":bool,"reason":"..","track":{..}}.
// Track lines have neither "reply" nor "art", so the app tells the three apart by them. When stdin closes the
// app is gone, and this process exits instead of lingering.

Console.OutputEncoding = Encoding.UTF8;
// Another job for the same program: recording a player. See PlayerCapture.cs. Before SetOut, which
// starts the output with a byte-order mark.
if (args is ["--capture", .. var captureArgs])
{
    Environment.ExitCode = PlayerCapture.Run(captureArgs);
    return;
}

Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), Encoding.UTF8) { AutoFlush = true });

var requestedSourceArg = args.Length > 0 ? args[0].Trim() : "auto";
var requestedSource = string.Equals(requestedSourceArg, "auto", StringComparison.OrdinalIgnoreCase)
    ? ""
    : requestedSourceArg;

var lastUsedSource = args.Length > 1 ? args[1].Trim() : "";

var manager = await GlobalSystemMediaTransportControlsSessionManager.RequestAsync();

// How long one player may take to answer. The followed one gets longer: giving up on it matters more.
var followedReadTimeout = TimeSpan.FromSeconds(2);
var otherReadTimeout = TimeSpan.FromSeconds(1);

// Serializes all emit work and commands, so back-to-back WinRT events can't interleave. `followed`
// and `failedReads` change only while it is held.
var gate = new SemaphoreSlim(1, 1);
TrackedSession? followed = null;
var failedReads = new FailedReadHold();
var followedWasStrong = false;

// Only SelectOnceAsync touches these, and only one of it runs at a time.
var selector = new SourceSelector(requestedSource, lastUsedSource);
var tracked = new List<TrackedSession>();
long nextKey = 1;
var unreadablePasses = 0;

// Requests that arrive while a selection runs are merged into one more run after it.
var selectionRequests = Channel.CreateBounded<bool>(new BoundedChannelOptions(1) { FullMode = BoundedChannelFullMode.DropWrite });
var emitAfterSelection = 0;
var failedSelections = 0;

// How long a picture is left alone after a song line. Players send title and picture in bursts.
const int CoverSettleMs = 150;
// Pictures to read, only the newest. Reading one takes a while and must never hold up a line, so
// CoverLoopAsync does it, without the gate. `coverSong` changes only while the gate is held.
var coverRequests = Channel.CreateBounded<CoverRequest>(new BoundedChannelOptions(1) { FullMode = BoundedChannelFullMode.DropOldest });
SongId? coverSong = null;

// Both fire once each time they are set, and setting one again replaces what it was waiting for.
Timer? retryTimer = null;
Timer? selectionTimer = null;
retryTimer = new Timer(_ => _ = OnFollowedChangedAsync());
selectionTimer = new Timer(_ => RequestSelection(emit: false));

void RequestSelection(bool emit)
{
    // Set before the request is written: whichever run picks the request up then sees it.
    if (emit) Interlocked.Exchange(ref emitAfterSelection, 1);
    selectionRequests.Writer.TryWrite(true);
}

// Writes the followed player's state. Call with the gate held.
async Task EmitAsync()
{
    var target = followed;
    var track = GsmtcTrack.Empty;
    CoverRequest? cover = null;
    if (target != null)
    {
        // Taken before the read: a picture that changes while it runs raises the flag again.
        var coverChanged = target.TakeCoverChanged();
        var read = await ReadTrackAsync(target, followedReadTimeout);
        if (read == null && coverChanged) target.CoverMayHaveChanged();
        if (read == null && failedReads.Failed(Environment.TickCount64) is int retryMs)
        {
            // Writing "no song" here would end the recording over a player that is only busy.
            retryTimer?.Change(retryMs, Timeout.Infinite);
            return;
        }
        // Given up on this object. Windows may have a newer one for the same player.
        if (read == null && target.MoveToListed()) read = await ReadTrackAsync(target, followedReadTimeout);
        if (read != null)
        {
            failedReads.Reset();
            track = read;
        }
        if (read != null && !string.IsNullOrWhiteSpace(read.title) && (coverChanged || coverSong != read.Song))
        {
            coverSong = read.Song;
            cover = new CoverRequest(target, read.Song, read.Thumbnail);
        }
    }
    Console.WriteLine(JsonSerializer.Serialize(track));
    if (cover != null) coverRequests.Writer.TryWrite(cover);

    var strong = track.isPlaying && !string.IsNullOrWhiteSpace(track.title);
    if (strong != followedWasStrong)
    {
        followedWasStrong = strong;
        RequestSelection(emit: false);
    }
}

// Reads the pictures of the followed player's songs and tells the app where they are.
//
// Robustness / pitfalls guarded against:
// - Delaying a song change: this runs beside the lines, starts a moment after one, and holds no lock.
// - The picture of the song before under the new title: the request waits for the player to settle, and
//   when the picture changes later the player says so, which brings another request (see CoverPicker).
// - Reading for a song that is over: a newer request ends the waiting for an older one.
// - A picture that can't be opened yet: up to three more tries, each with what the player holds then,
//   and only while it is still the same song.
// - A player that never hands it over, or doesn't answer in between: every try has a time limit, and a
//   failed one doesn't use up the others.
// - One bad picture, or a full disk: logged, and the next song is tried again.
async Task CoverLoopAsync()
{
    var picker = new CoverPicker();
    var folder = CoverFile.Folder();
    await foreach (var first in coverRequests.Reader.ReadAllAsync())
    {
        var request = first;
        try
        {
            await Task.Delay(CoverSettleMs);
            while (coverRequests.Reader.TryRead(out var newer)) request = newer;

            var picture = request.Thumbnail;
            var bytes = await ReadPictureAsync(picture);
            foreach (var waitMs in new[] { 150, 400, 1_000 })
            {
                if (picture == null || bytes != null || coverRequests.Reader.TryPeek(out _)) break;
                await Task.Delay(waitMs);
                GlobalSystemMediaTransportControlsSessionMediaProperties? props;
                try
                {
                    props = await request.Player.Session.TryGetMediaPropertiesAsync().AsTask().WaitAsync(otherReadTimeout);
                }
                catch (Exception ex)
                {
                    LogError("CoverLoopAsync", ex);
                    continue;
                }
                if (props == null || (props.Title ?? "") != request.Song.Title || (props.Artist ?? "") != request.Song.Artist
                    || (props.AlbumTitle ?? "") != request.Song.Album) break;
                picture = props.Thumbnail;
                bytes = await ReadPictureAsync(picture);
            }
            // The player has a picture that could not be read. That says nothing about the one before.
            if (picture != null && bytes == null) continue;

            var saved = bytes != null ? CoverFile.Save(folder, bytes) : null;
            if (picker.Next(request.Song, saved?.Path ?? "", Environment.TickCount64) is not string file) continue;
            Console.WriteLine(JsonSerializer.Serialize(new ArtLine
            {
                art = new GsmtcArt
                {
                    artist = request.Song.Artist,
                    title = request.Song.Title,
                    album = request.Song.Album,
                    sourceAppId = request.Song.App,
                    albumArtFile = file,
                    albumArtMime = file != "" ? saved?.Mime ?? "" : ""
                }
            }));
        }
        catch (Exception ex)
        {
            LogError("CoverLoopAsync", ex);
        }
    }
}

// The bytes of a picture, or null when there is none or it can't be had. A read that takes too long is
// left to end by itself; it closes the stream when it does.
static async Task<byte[]?> ReadPictureAsync(IRandomAccessStreamReference? picture)
{
    if (picture == null) return null;
    try
    {
        return await Read(picture).WaitAsync(TimeSpan.FromSeconds(3));
    }
    catch (Exception ex)
    {
        LogError("ReadPictureAsync", ex);
        return null;
    }

    static async Task<byte[]?> Read(IRandomAccessStreamReference picture)
    {
        using var source = await picture.OpenReadAsync();
        if (source.Size > CoverFile.MaxBytes) return null;
        using var stream = source.AsStreamForRead();
        using var all = new MemoryStream();
        var buffer = new byte[64 * 1024];
        int count;
        while ((count = await stream.ReadAsync(buffer)) > 0)
        {
            // The size above is only what the player claims.
            if (all.Length + count > CoverFile.MaxBytes) return null;
            all.Write(buffer, 0, count);
        }
        return all.Length > 0 ? all.ToArray() : null;
    }
}

async Task SelectionLoopAsync()
{
    await foreach (var _ in selectionRequests.Reader.ReadAllAsync())
    {
        var emit = Interlocked.Exchange(ref emitAfterSelection, 0) == 1;
        try
        {
            await SelectOnceAsync(emit);
            failedSelections = 0;
        }
        catch (Exception ex)
        {
            // Transient WinRT/COM failures (e.g. a session vanished mid-call): stay alive and with the
            // same player. Logged, or a "GSMTC stopped updating" report can't be diagnosed.
            LogError("SelectOnceAsync", ex);
            if (emit) Interlocked.Exchange(ref emitAfterSelection, 1);
            selectionTimer?.Change(Math.Min(30_000, 1_000 << Math.Min(failedSelections++, 5)), Timeout.Infinite);
        }
    }
}

// Decides which player to follow and switches to it.
//
// Robustness / pitfalls guarded against:
// - Delaying a song change: other players are read without the gate, so a slow one can't hold up the
//   lines of the followed player.
// - Leaving a player that has just started again: it is read once more under the gate right before the
//   switch, and the switch is called off when it plays a song. The next run then waits a second
//   (or for an event), or a player whose reads disagree would be asked, and called off, without a pause.
// - Taking a slow player for a quiet one: the followed player gets as long to answer here as its lines do.
// - Two switches at once: only SelectionLoopAsync calls this, one run after the other.
// - A player that never answers: every read has a time limit, and the player counts as unreadable.
// - Watching a closed session, or losing the player when Windows renews its objects: see
//   UpdateTrackedAsync.
// - Asking forever about an unreadable player: at most three extra runs in a row, then only events
//   start another one.
async Task SelectOnceAsync(bool emit)
{
    var inDoubt = await UpdateTrackedAsync(manager.GetSessions().ToList());
    string windowsCurrent;
    try { windowsCurrent = manager.GetCurrentSession()?.SourceAppUserModelId ?? ""; }
    catch (Exception ex) { LogError("SelectOnceAsync/GetCurrentSession", ex); windowsCurrent = ""; }

    var views = await Task.WhenAll(tracked.Select(t => ReadViewAsync(t, windowsCurrent)));
    var choice = selector.Choose(views, Environment.TickCount64);
    var target = tracked.Find(t => t.Key == choice.Key);

    if (!ReferenceEquals(target, followed))
    {
        await gate.WaitAsync();
        try
        {
            var stillOpen = followed != null && tracked.Contains(followed);
            if (stillOpen && await ReadTrackAsync(followed!, followedReadTimeout) is { isPlaying: true } now &&
                !string.IsNullOrWhiteSpace(now.title))
            {
                if (emit) await EmitAsync();
                selectionTimer?.Change(1_000, Timeout.Infinite);
                return;
            }
            followed = target;
            followedWasStrong = false;
            failedReads.Reset();
            retryTimer?.Change(Timeout.Infinite, Timeout.Infinite);
            selector.Follow(target != null ? views.First(v => v.Key == target.Key) : null);
            await EmitAsync();
        }
        finally
        {
            gate.Release();
        }
        // The new player may have gone quiet since it was read, which starts its own wait. That run also
        // looks again at a player in doubt.
        RequestSelection(emit: false);
        return;
    }

    if (emit) await OnFollowedChangedAsync();

    unreadablePasses = views.Any(v => !v.Readable) ? unreadablePasses + 1 : 0;
    var recheckMs = choice.RecheckInMs ?? (unreadablePasses is > 0 and <= 3 ? 1_000 : null);
    if (inDoubt) recheckMs = Math.Min(recheckMs ?? 300, 300);
    if (recheckMs is long ms) selectionTimer?.Change(ms, Timeout.Infinite);
}

// Brings `tracked` in line with the sessions that are open now.
//
// Robustness / pitfalls guarded against:
// - Taking the same player for a new one: Windows makes new objects for every session when any player
//   opens or closes. Players are matched by app and song, and keep their key.
// - Disturbing a player that is fine: it stays on the object it has, which keeps working. Events of a
//   newer object arrive up to 25 ms later (measured), and songs are cut by them.
// - Listening to an object whose session is closed: see StillInDoubtAsync.
// - Missing an event while moving: the new object is subscribed before the old one is let go.
// - Missing a change in a new player between reading and subscribing: another run follows.
// - Leaked event handlers: a player that is gone is unsubscribed here.
// - One session that closes right now: it is skipped and the others still count.
//
// Returns true when it should run again soon, although no player reports anything.
async Task<bool> UpdateTrackedAsync(List<GlobalSystemMediaTransportControlsSession> open)
{
    var fresh = new List<TrackedSession>();
    foreach (var session in open.Where(s => !tracked.Any(t => t.Listed.Equals(s))))
    {
        try
        {
            var candidate = new TrackedSession(nextKey++, session, OnSessionEvent);
            if (selector.Allows(candidate.AppId)) fresh.Add(candidate);
        }
        catch (Exception ex) { LogError("UpdateTrackedAsync/open", ex); }
    }
    var stale = tracked.Where(t => !open.Any(s => s.Equals(t.Listed))).ToList();
    if (fresh.Count == 0 && stale.Count == 0) return await AnyInDoubtAsync(tracked.Where(t => t.DoubtedSince != null));

    await Task.WhenAll(fresh.Select(f => ReadTrackAsync(f, otherReadTimeout)));
    var match = SessionMatch.Match(
        stale.Select(t => (t.AppId, t.LastTitle, t.LastArtist)).ToList(),
        fresh.Select(t => (t.AppId, t.LastTitle, t.LastArtist)).ToList());

    for (var i = 0; i < fresh.Count; i++)
    {
        try
        {
            if (match[i] >= 0)
            {
                stale[match[i]].Listed = fresh[i].Session;
                continue;
            }
            fresh[i].Subscribe();
            tracked.Add(fresh[i]);
            RequestSelection(emit: false);
        }
        catch (Exception ex) { LogError("UpdateTrackedAsync/subscribe", ex); }
    }
    foreach (var gone in stale.Where((_, i) => !match.Contains(i)))
    {
        tracked.Remove(gone);
        gone.Dispose();
    }
    return await AnyInDoubtAsync(tracked);
}

async Task<bool> AnyInDoubtAsync(IEnumerable<TrackedSession> players)
{
    var doubts = await Task.WhenAll(players.ToList().Select(StillInDoubtAsync));
    return doubts.Contains(true);
}

// Compares the object in use with Windows' newest one for the same player, and moves on to that one when
// they have disagreed for a second. A single failed read or a song change between the two reads is no
// reason to move: both are common when another player closes.
async Task<bool> StillInDoubtAsync(TrackedSession player)
{
    if (ReferenceEquals(player.Session, player.Listed)) { player.DoubtedSince = null; return false; }
    var listed = await ReadTrackAsync(player, otherReadTimeout, fromListed: true);
    var inUse = await ReadTrackAsync(player, otherReadTimeout);
    if (listed == null || (inUse != null && inUse.title == listed.title && inUse.isPlaying == listed.isPlaying))
    {
        player.DoubtedSince = null;
        return false;
    }
    player.DoubtedSince ??= Environment.TickCount64;
    if (Environment.TickCount64 - player.DoubtedSince < 1_000) return true;
    player.DoubtedSince = null;
    // What the newest object shows was not reported yet, and it may not raise an event for it.
    if (player.MoveToListed()) RequestSelection(emit: ReferenceEquals(player, followed));
    return false;
}

async Task<PlayerView> ReadViewAsync(TrackedSession session, string windowsCurrent)
{
    var track = await ReadTrackAsync(session, ReferenceEquals(session, followed) ? followedReadTimeout : otherReadTimeout);
    return new PlayerView(session.Key, session.AppId, track != null, track?.isPlaying ?? false,
        track?.title ?? "", track?.artist ?? "",
        string.Equals(session.AppId, windowsCurrent, StringComparison.OrdinalIgnoreCase));
}

void OnSessionEvent(TrackedSession session, bool timelineOnly)
{
    if (ReferenceEquals(session, followed)) _ = OnFollowedChangedAsync();
    // While the followed player plays a song it is never left, so nothing another one does matters. When it
    // goes quiet a selection starts anyway and reads them all. Where another player is in its song says
    // nothing about which one to follow.
    else if (!timelineOnly && !Volatile.Read(ref followedWasStrong)) RequestSelection(emit: false);
}

const int MaxCommandLength = 4096;
// A seek that the player never answers must not hold the gate, or every later update would stall.
var seekTimeout = TimeSpan.FromSeconds(2);
var listing = 0;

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
// - Overlapping with emit work or a change of player: all of it runs under the same gate.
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

        if (cmd == "list")
        {
            // Not awaited and without the gate: a slow player must not hold up a snapshot or a seek.
            _ = ListAsync(id);
            return;
        }

        await gate.WaitAsync();
        try
        {
            switch (cmd)
            {
                case "snapshot":
                {
                    var track = followed != null ? await ReadTrackAsync(followed, followedReadTimeout) : null;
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
    var session = followed;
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

    var current = await ReadTrackAsync(session, followedReadTimeout);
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
        var accepted = await RequestSeekAsync(session.Session, positionMs * TimeSpan.TicksPerMillisecond).WaitAsync(seekTimeout);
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

static void WriteReply(long id, bool ok, string? reason, GsmtcTrack? track, List<GsmtcTrack>? sessions = null)
{
    Console.WriteLine(JsonSerializer.Serialize(new CommandReply { reply = id, ok = ok, reason = reason, track = track, sessions = sessions }));
}

// Answers with every open player, the one that would be picked first on top. Read-only.
async Task ListAsync(long id)
{
    if (Interlocked.Exchange(ref listing, 1) == 1) { WriteReply(id, false, "busy", null); return; }
    try
    {
        var current = manager.GetCurrentSession()?.SourceAppUserModelId ?? "";
        var sessions = manager.GetSessions().Select((s, i) => new TrackedSession(i, s, null)).ToList();
        var tracks = await Task.WhenAll(sessions.Select(s => ReadTrackAsync(s, otherReadTimeout)));
        var views = tracks.Select((t, i) => new PlayerView(i, sessions[i].AppId, t != null, t?.isPlaying ?? false,
            t?.title ?? "", t?.artist ?? "", string.Equals(sessions[i].AppId, current, StringComparison.OrdinalIgnoreCase)));
        var ranked = SourceSelector.Ranked(views).Where(v => v.Readable).Select(v => tracks[v.Key]!).ToList();
        foreach (var track in ranked) track.hasArtwork = track.Thumbnail != null;
        WriteReply(id, true, null, null, ranked);
    }
    catch (Exception ex)
    {
        LogError("ListAsync", ex);
        WriteReply(id, false, "failed", null);
    }
    finally
    {
        Interlocked.Exchange(ref listing, 0);
    }
}

async Task OnFollowedChangedAsync()
{
    await gate.WaitAsync();
    try
    {
        await EmitAsync();
    }
    catch (Exception ex)
    {
        // Same rationale as SelectionLoopAsync: don't let a transient failure kill the process.
        LogError("OnFollowedChangedAsync", ex);
    }
    finally
    {
        gate.Release();
    }
}

manager.CurrentSessionChanged += (s, e) => RequestSelection(emit: true);
manager.SessionsChanged += (s, e) => RequestSelection(emit: true);

// The first line says what is playing now, or that nothing is.
RequestSelection(emit: true);
_ = SelectionLoopAsync();
_ = CoverLoopAsync();

_ = Task.Run(ReadCommandsAsync);

// Real async wait — no polling, no message pump needed (confirmed by the validation spike).
await Task.Delay(Timeout.Infinite);

static void LogError(string context, Exception ex)
{
    Console.Error.WriteLine($"[GsmtcHelper] {context}: {ex.GetType().Name}: {ex.Message}");
}

// Reads what a player shows right now, or null when it can't be asked.
static async Task<GsmtcTrack?> ReadTrackAsync(TrackedSession source, TimeSpan timeout, bool fromListed = false)
{
    var session = fromListed ? source.Listed : source.Session;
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
        LogError("ReadTrackAsync/GetPlaybackInfo", ex);
        return null;
    }

    long positionMs = 0;
    long durationMs = 0;
    try
    {
        var timeline = session.GetTimelineProperties();
        var now = DateTimeOffset.UtcNow;
        durationMs = TimelineMath.DurationMs(timeline.StartTime, timeline.EndTime);
        positionMs = TimelineMath.PositionMs(
            timeline.Position, timeline.LastUpdatedTime, now, isPlaying, rate, durationMs);
        source.TimelineWorked = true;
    }
    catch (Exception ex)
    {
        LogError("ReadTrackAsync/GetTimelineProperties", ex);
        // Position 0 from a player that had one before would look like the song starting over.
        if (source.TimelineWorked) return null;
    }

    try
    {
        // The fields are read inside the try too: each of them asks the player, which may be closing.
        var props = await session.TryGetMediaPropertiesAsync().AsTask().WaitAsync(timeout);
        if (props == null) return null;
        var track = new GsmtcTrack
        {
            artist = props.Artist ?? "",
            title = props.Title ?? "",
            album = props.AlbumTitle ?? "",
            sourceAppId = source.AppId,
            positionMs = positionMs,
            durationMs = durationMs,
            canSeek = canSeek,
            isPlaying = isPlaying,
            Thumbnail = props.Thumbnail
        };
        source.LastTitle = track.title;
        source.LastArtist = track.artist;
        return track;
    }
    catch (Exception ex)
    {
        LogError("ReadTrackAsync/TryGetMediaPropertiesAsync", ex);
        return null;
    }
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
    public long durationMs { get; set; }
    public bool canSeek { get; set; }
    public bool isPlaying { get; set; }
    [JsonIgnore]
    public IRandomAccessStreamReference? Thumbnail { get; set; }
    [JsonIgnore]
    public SongId Song => new(sourceAppId, artist, title, album);
    /// <summary>Only in the reply to "list"; the lines about the followed player leave it out.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public bool? hasArtwork { get; set; }

    public static GsmtcTrack Empty => new();
}

/// <summary>A picture to read: the player, its song, and what it held when that song was reported.</summary>
sealed record CoverRequest(TrackedSession Player, SongId Song, IRandomAccessStreamReference? Thumbnail);

/// <summary>The line that says where a song's cover is. An empty path means it has none after all.</summary>
sealed class ArtLine
{
    public GsmtcArt art { get; set; } = new();
}

sealed class GsmtcArt
{
    public string artist { get; set; } = "";
    public string title { get; set; } = "";
    public string album { get; set; } = "";
    public string sourceAppId { get; set; } = "";
    public string albumArtFile { get; set; } = "";
    public string albumArtMime { get; set; } = "";
}

/// <summary>One reply line to a command. Track lines have no "reply" field; this has.</summary>
sealed class CommandReply
{
    public long reply { get; set; }
    public bool ok { get; set; }
    public string? reason { get; set; }
    public GsmtcTrack? track { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public List<GsmtcTrack>? sessions { get; set; }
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
/// One open player: its current session object and the handlers on it. C# can only unsubscribe the exact
/// delegate instance that was subscribed, so they are kept: leaving them behind would leak on this
/// long-running process.
/// </summary>
sealed class TrackedSession : IDisposable
{
    public long Key { get; }
    public string AppId { get; }
    public GlobalSystemMediaTransportControlsSession Session => _session;
    /// <summary>The player has given a position before, so a failure to read it is a failure, not "has none".</summary>
    public volatile bool TimelineWorked;
    /// <summary>What it played when it was last read. Tells two sessions of one app apart.</summary>
    public volatile string LastTitle = "";
    public volatile string LastArtist = "";

    /// <summary>Windows' newest object for this player. Not in use as long as the older one works.</summary>
    public volatile GlobalSystemMediaTransportControlsSession Listed;

    /// <summary>Since when `Session` and `Listed` have disagreed. Only the selection loop uses it.</summary>
    public long? DoubtedSince;

    private volatile GlobalSystemMediaTransportControlsSession _session;
    private readonly object _moving = new();
    private bool _subscribed;
    private readonly TypedEventHandler<GlobalSystemMediaTransportControlsSession, MediaPropertiesChangedEventArgs> _mediaHandler;
    private readonly TypedEventHandler<GlobalSystemMediaTransportControlsSession, PlaybackInfoChangedEventArgs> _playbackHandler;
    private readonly TypedEventHandler<GlobalSystemMediaTransportControlsSession, TimelinePropertiesChangedEventArgs> _timelineHandler;

    /// <param name="onEvent">Gets this player and whether only its position changed. Called after Subscribe().</param>
    public TrackedSession(long key, GlobalSystemMediaTransportControlsSession session, Action<TrackedSession, bool>? onEvent)
    {
        Key = key;
        _session = session;
        Listed = session;
        AppId = session.SourceAppUserModelId ?? "";
        _mediaHandler = (s, e) =>
        {
            CoverMayHaveChanged();
            onEvent?.Invoke(this, false);
        };
        _playbackHandler = (s, e) => onEvent?.Invoke(this, false);
        _timelineHandler = (s, e) => onEvent?.Invoke(this, true);
    }

    private int _coverChanged;

    /// <summary>The player reported new song details, and the picture is one of them.</summary>
    public void CoverMayHaveChanged() => Interlocked.Exchange(ref _coverChanged, 1);

    /// <summary>True once after each CoverMayHaveChanged().</summary>
    public bool TakeCoverChanged() => Interlocked.Exchange(ref _coverChanged, 0) == 1;

    public void Subscribe()
    {
        Add(_session);
        _subscribed = true;
    }

    /// <summary>
    /// Go on with the newest object. False when it is in use already, or when subscribing to it fails: the
    /// old one stays in use then. Never throws, because the caller still has a line to write. Two threads
    /// can get here, so the move is made under a lock.
    /// </summary>
    public bool MoveToListed()
    {
        lock (_moving)
        {
            var listed = Listed;
            var old = _session;
            if (!_subscribed || ReferenceEquals(listed, old)) return false;
            try { Add(listed); }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[GsmtcHelper] TrackedSession.MoveToListed: {ex.GetType().Name}: {ex.Message}");
                return false;
            }
            _session = listed;
            Remove(old);
            return true;
        }
    }

    public void Dispose()
    {
        lock (_moving)
        {
            if (_subscribed) Remove(_session);
            _subscribed = false;
        }
    }

    private void Add(GlobalSystemMediaTransportControlsSession session)
    {
        try
        {
            session.MediaPropertiesChanged += _mediaHandler;
            session.PlaybackInfoChanged += _playbackHandler;
            session.TimelinePropertiesChanged += _timelineHandler;
        }
        catch
        {
            Remove(session);
            throw;
        }
    }

    private void Remove(GlobalSystemMediaTransportControlsSession session)
    {
        try
        {
            session.MediaPropertiesChanged -= _mediaHandler;
            session.PlaybackInfoChanged -= _playbackHandler;
            session.TimelinePropertiesChanged -= _timelineHandler;
        }
        catch (Exception ex)
        {
            // Its player is gone, and the handlers with it.
            Console.Error.WriteLine($"[GsmtcHelper] TrackedSession.Remove: {ex.GetType().Name}: {ex.Message}");
        }
    }
}
