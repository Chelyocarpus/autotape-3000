// Tests for SourceSelector, SessionMatch, FailedReadHold, the cover pictures and the parts of a player recording. Times are milliseconds on a made-up clock.

const string Spotify = "Spotify.exe";
const string Browser = "Chrome";

Console.OutputEncoding = System.Text.Encoding.UTF8;

var tests = new List<(string Name, Action Body)>();
void Test(string name, Action body) => tests.Add((name, body));

static PlayerView Player(long key, string app, bool playing = true, string title = "Song", string artist = "Artist",
    bool current = false, bool readable = true) => new(key, app, readable, playing, title, artist, current);

static void Equal<T>(T expected, T actual, string what)
{
    if (!EqualityComparer<T>.Default.Equals(expected, actual))
        throw new Exception($"{what}: expected {expected?.ToString() ?? "null"}, got {actual?.ToString() ?? "null"}");
}

// Does what the helper does: asks, then confirms the switch.
static Choice Step(SourceSelector s, long now, params PlayerView[] players)
{
    var choice = s.Choose(players, now);
    s.Follow(choice.Key is long key ? players.First(p => p.Key == key) : null);
    return choice;
}

Test("a playing song is never left for another player, whatever Windows says", () =>
{
    var s = new SourceSelector("", "");
    Equal(1L, Step(s, 0, Player(1, Spotify)).Key, "first pick");
    Equal(new Choice(1, null), Step(s, 1_000, Player(1, Spotify), Player(2, Browser, current: true)), "a video starts");
    Equal(new Choice(1, null), Step(s, 600_000, Player(1, Spotify), Player(2, Browser, current: true)), "ten minutes later");
});

Test("a paused player is replaced after 5 s, not before", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    var paused = Player(1, Spotify, playing: false);
    Equal(new Choice(1, 5_000), Step(s, 10_000, paused, Player(2, Browser)), "just paused");
    Equal(new Choice(1, 1), Step(s, 14_999, paused, Player(2, Browser)), "1 ms before");
    Equal(new Choice(2, null), Step(s, 15_000, paused, Player(2, Browser)), "after 5 s");
});

Test("resuming within the 5 s starts the count again", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    Step(s, 10_000, Player(1, Spotify, playing: false), Player(2, Browser));
    Step(s, 13_000, Player(1, Spotify), Player(2, Browser));
    Equal(new Choice(1, 5_000), Step(s, 16_000, Player(1, Spotify, playing: false), Player(2, Browser)), "second pause");
});

Test("a player paused long ago is replaced as soon as another one plays", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    Step(s, 1_000, Player(1, Spotify, playing: false));
    Equal(new Choice(2, null), Step(s, 60_000, Player(1, Spotify, playing: false), Player(2, Browser)), "other starts");
});

Test("a paused player stays when nothing else plays a named song", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    Step(s, 1_000, Player(1, Spotify, playing: false));
    Equal(1L, Step(s, 60_000, Player(1, Spotify, playing: false), Player(2, Browser, playing: false, current: true)).Key, "other paused");
    Equal(1L, Step(s, 61_000, Player(1, Spotify, playing: false), Player(2, Browser, title: "", current: true)).Key, "other without a title");
});

Test("the gap without a title between two songs does not lose the player", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    Equal(1L, Step(s, 1_000, Player(1, Spotify, title: ""), Player(2, Browser)).Key, "no title yet");
    Equal(new Choice(1, null), Step(s, 1_500, Player(1, Spotify, title: "Next"), Player(2, Browser)), "title arrives");
});

Test("a player that plays without ever giving a name can be replaced", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Browser, title: ""));
    Step(s, 1_000, Player(1, Browser, title: ""), Player(2, Spotify));
    Equal(2L, Step(s, 6_000, Player(1, Browser, title: ""), Player(2, Spotify)).Key, "after 5 s");
});

Test("one failed read does not lose the player", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    Equal(1L, Step(s, 1_000, Player(1, Spotify, readable: false), Player(2, Browser)).Key, "failed read");
    Equal(new Choice(1, null), Step(s, 1_100, Player(1, Spotify), Player(2, Browser)), "readable again");
});

Test("a player that stays unreadable is replaced after 5 s", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    Step(s, 1_000, Player(1, Spotify, readable: false), Player(2, Browser));
    Equal(2L, Step(s, 6_000, Player(1, Spotify, readable: false), Player(2, Browser)).Key, "after 5 s");
});

Test("a new session of the same app is followed at once", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    Equal(new Choice(7, null), Step(s, 1_000, Player(7, "spotify.EXE"), Player(2, Browser, current: true)), "replaced session");
});

Test("of several sessions of that app, the one with the same song is taken", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Browser, title: "Mine"));
    Equal(9L, Step(s, 1_000, Player(8, Browser, title: "Other", current: true), Player(9, Browser, title: "Mine", artist: "")).Key, "same song");
});

Test("a closed player is replaced by another app only after 5 s", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    Equal(new Choice(null, 5_000), Step(s, 10_000, Player(2, Browser)), "closed");
    Equal(new Choice(null, 1_000), Step(s, 14_000, Player(2, Browser)), "4 s later");
    Equal(new Choice(2, null), Step(s, 15_000, Player(2, Browser)), "5 s later");
});

Test("a song started in another app after the close is followed at once", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify), Player(2, Browser), Player(3, "Other", playing: false));
    Equal(new Choice(null, 5_000), Step(s, 10_000, Player(2, Browser), Player(3, "Other", playing: false)), "closed");
    Equal(new Choice(3, null), Step(s, 11_000, Player(2, Browser), Player(3, "Other")), "a song starts");
});

Test("a player paused for long and then closed is replaced at once", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    Step(s, 1_000, Player(1, Spotify, playing: false));
    Equal(new Choice(2, null), Step(s, 60_000, Player(2, Browser)), "closed after a minute");
});

Test("the first player to appear is followed without a wait", () =>
{
    var s = new SourceSelector("", "");
    Equal(new Choice(null, null), Step(s, 0), "nothing open");
    Equal(new Choice(1, null), Step(s, 100, Player(1, Browser)), "first player");
});

Test("the first pick prefers playing, then a title, an artist, the last used app, then Windows' choice", () =>
{
    long? First(string last, params PlayerView[] players) => new SourceSelector("", last).Choose(players, 0).Key;
    Equal(2L, First("", Player(1, Spotify, playing: false, current: true), Player(2, Browser)), "playing");
    Equal(2L, First("", Player(1, Spotify, title: "", current: true), Player(2, Browser)), "title");
    Equal(2L, First("", Player(1, Spotify, artist: "", current: true), Player(2, Browser)), "artist");
    Equal(2L, First("chrome", Player(1, Spotify, current: true), Player(2, Browser)), "last used");
    Equal(2L, First("", Player(1, Spotify), Player(2, Browser, current: true)), "Windows' choice");
    Equal(1L, First("", Player(1, Spotify, playing: false, title: ""), Player(2, Browser, readable: false)), "unreadable is last");
});

Test("the app followed before is preferred when it comes back", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Browser));
    Step(s, 1_000);
    Equal(3L, Step(s, 60_000, Player(2, Spotify, current: true), Player(3, Browser)).Key, "both appear together");
});

Test("between two equal players, the app followed so far wins over the one from before the start", () =>
{
    var s = new SourceSelector("", Spotify);
    Step(s, 0, Player(1, Browser));
    var paused = Player(1, Browser, playing: false);
    Step(s, 1_000, paused, Player(2, Spotify, current: true), Player(3, Browser, title: "Second window"));
    Equal(3L, Step(s, 6_000, paused, Player(2, Spotify, current: true), Player(3, Browser, title: "Second window")).Key, "same app");
});

Test("a chosen app is the only one ever followed", () =>
{
    var s = new SourceSelector(Browser, "");
    Equal(new Choice(null, null), Step(s, 0, Player(1, Spotify, current: true)), "only another app");
    Equal(2L, Step(s, 100, Player(1, Spotify, current: true), Player(2, "chrome")).Key, "the chosen app");
    Equal(2L, Step(s, 60_000, Player(1, Spotify, current: true), Player(2, "chrome", playing: false)).Key, "paused");
    Equal(null, Step(s, 120_000, Player(1, Spotify, current: true)).Key, "closed");
});

Test("of two sessions of the chosen app, the playing one is followed", () =>
{
    var s = new SourceSelector(Browser, "");
    Equal(2L, Step(s, 0, Player(1, Browser, playing: false), Player(2, Browser)).Key, "playing session");
});

Test("a switch that was called off leaves the old player followed", () =>
{
    var s = new SourceSelector("", "");
    Step(s, 0, Player(1, Spotify));
    var paused = Player(1, Spotify, playing: false);
    Step(s, 1_000, paused, Player(2, Browser));
    Equal(2L, s.Choose([paused, Player(2, Browser)], 6_000).Key, "would switch");
    Equal(new Choice(1, null), Step(s, 6_010, Player(1, Spotify), Player(2, Browser)), "resumed at the last moment");
});

static string Match((string, string, string)[] known, (string, string, string)[] open) =>
    string.Join(",", SessionMatch.Match(known, open));

Test("a player is recognised in a new list, also when its song changed or it is not read yet", () =>
{
    Equal("1,0", Match([(Spotify, "One", "X"), (Browser, "Clip", "Y")], [(Browser, "Clip", "Y"), ("SPOTIFY.exe", "Two", "X")]), "other song");
    Equal("0", Match([(Spotify, "One", "X")], [(Spotify, "", "")]), "no title yet");
});

Test("a new player is not taken for a known one", () =>
{
    Equal("-1,0", Match([(Spotify, "One", "X")], [(Browser, "One", "X"), (Spotify, "One", "X")]), "same song, other app");
    Equal("-1", Match([], [(Spotify, "One", "X")]), "nothing known");
    Equal("0,-1", Match([(Browser, "", "")], [(Browser, "", ""), (Browser, "", "")]), "a second session");
});

Test("two sessions of one app are told apart by their song, whatever their order", () =>
{
    Equal("1,0", Match([(Browser, "A", "X"), (Browser, "B", "X")], [(Browser, "B", "X"), (Browser, "A", "X")]), "swapped");
    Equal("1", Match([(Browser, "A", "X"), (Browser, "B", "X")], [(Browser, "B", "X")]), "the first one closed");
    Equal("1,0", Match([(Browser, "A", "X"), (Browser, "A", "Y")], [(Browser, "A", "Y"), (Browser, "A", "X")]), "same title, other artist");
    Equal("0,1", Match([(Browser, "A", "X"), (Browser, "B", "X")], [(Browser, "C", "X"), (Browser, "B", "X")]), "one changed its song");
});

Test("a failed read is held for 2 s with growing waits, then given up", () =>
{
    var h = new FailedReadHold();
    Equal(50, h.Failed(0), "first");
    Equal(100, h.Failed(50), "second");
    Equal(200, h.Failed(150), "third");
    Equal(400, h.Failed(350), "fourth");
    Equal(500, h.Failed(750), "capped");
    Equal(500, h.Failed(1_999), "just before 2 s");
    Equal(null, h.Failed(2_000), "at 2 s");
    Equal(null, h.Failed(9_000), "still failing");
});

Test("a read that works starts the hold again", () =>
{
    var h = new FailedReadHold();
    h.Failed(0);
    h.Failed(1_900);
    h.Reset();
    Equal(50, h.Failed(5_000), "a new failure");
});

static SongId Song(string title, string album = "Album") => new(Spotify, "Artist", title, album);

Test("a cover is told once per song, and again for the next song with the same one", () =>
{
    var p = new CoverPicker();
    Equal("a.jpg", p.Next(Song("One"), "a.jpg", 0), "first");
    Equal(null, p.Next(Song("One"), "a.jpg", 100), "unchanged");
    Equal("a.jpg", p.Next(Song("Two"), "a.jpg", 200), "next song of the album");
    Equal("a.jpg", p.Next(Song("Two", "Late album"), "a.jpg", 300), "the album came late");
});

Test("a song without a picture is not mentioned until it gets one", () =>
{
    var p = new CoverPicker();
    Equal(null, p.Next(Song("One"), "", 0), "none yet");
    Equal("a.jpg", p.Next(Song("One"), "a.jpg", 900), "late");
});

Test("the picture of the song before is replaced, or taken back when there is no other", () =>
{
    var p = new CoverPicker();
    p.Next(Song("One"), "a.jpg", 0);
    Equal("a.jpg", p.Next(Song("Two"), "a.jpg", 1_000), "leftover");
    Equal("b.jpg", p.Next(Song("Two"), "b.jpg", 1_500), "the right one");
    Equal("b.jpg", p.Next(Song("Three"), "b.jpg", 5_000), "leftover again");
    Equal("", p.Next(Song("Three"), "", 5_500), "no picture after all");
    Equal(null, p.Next(Song("Three"), "", 5_600), "told once");
    Equal("c.jpg", p.Next(Song("Three"), "c.jpg", 6_000), "and then one");
});

Test("a song keeps its cover when the player drops the picture later", () =>
{
    var p = new CoverPicker();
    p.Next(Song("One"), "a.jpg", 0);
    Equal(null, p.Next(Song("One"), "", 500), "never another song's");
    p.Next(Song("Two"), "a.jpg", 1_000);
    Equal(null, p.Next(Song("Two"), "", 1_000 + CoverPicker.TakeBackWithinMs + 1), "same album, near its end");
});

byte[] jpg = [0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4];

static void InFolder(Action<string> body)
{
    var dir = Directory.CreateTempSubdirectory("autotape-helper-test-").FullName;
    try { body(dir); }
    finally { Directory.Delete(dir, recursive: true); }
}

Test("a picture's type is told by its content", () =>
{
    Equal("jpg", CoverFile.Kind(jpg)?.Ext, "jpeg");
    Equal("png", CoverFile.Kind([0x89, 0x50, 0x4E, 0x47, 0, 0])?.Ext, "png");
    Equal("gif", CoverFile.Kind("GIF89a"u8)?.Ext, "gif");
    Equal("webp", CoverFile.Kind("RIFF1234WEBPVP8 "u8)?.Ext, "webp");
    Equal(null, CoverFile.Kind("RIFF1234WAVEfmt "u8)?.Ext, "a sound file");
    Equal(null, CoverFile.Kind("<html>"u8)?.Ext, "a web page");
    Equal(null, CoverFile.Kind([])?.Ext, "nothing");
});

Test("the same picture is one file with a name the app clears away, and its time is renewed", () => InFolder(dir =>
{
    var first = CoverFile.Save(dir, jpg)!.Value;
    Equal("image/jpeg", first.Mime, "type");
    Equal(true, System.Text.RegularExpressions.Regex.IsMatch(Path.GetFileName(first.Path), @"^autotape_art_[0-9a-f]{16}\.jpg$"), "name");
    File.SetLastWriteTimeUtc(first.Path, DateTime.UtcNow.AddDays(-2));
    Equal(first.Path, CoverFile.Save(dir, jpg)!.Value.Path, "path");
    Equal(1, Directory.GetFiles(dir).Length, "files");
    Equal(true, DateTime.UtcNow - File.GetLastWriteTimeUtc(first.Path) < TimeSpan.FromMinutes(1), "renewed");
}));

Test("a damaged file is replaced", () => InFolder(dir =>
{
    var path = CoverFile.Save(dir, jpg)!.Value.Path;
    File.WriteAllBytes(path, new byte[jpg.Length]);
    CoverFile.Save(dir, jpg);
    Equal(true, File.ReadAllBytes(path).AsSpan().SequenceEqual(jpg), "content");
}));

Test("what is no usable picture is not saved, and a failed save leaves nothing behind", () => InFolder(dir =>
{
    Equal(null, CoverFile.Save(dir, [])?.Path, "empty");
    Equal(null, CoverFile.Save(dir, "<html>"u8.ToArray())?.Path, "not a picture");
    var big = new byte[CoverFile.MaxBytes + 1];
    jpg.CopyTo(big, 0);
    Equal(null, CoverFile.Save(dir, big)?.Path, "too big");
    var name = Path.GetFileName(CoverFile.Save(dir, jpg)!.Value.Path);
    File.Delete(Path.Combine(dir, name));
    Directory.CreateDirectory(Path.Combine(dir, name));
    var threw = false;
    try { CoverFile.Save(dir, jpg); } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { threw = true; }
    Equal(true, threw, "says so");
    Equal(0, Directory.GetFiles(dir).Length, "files");
}));

// Recording a player: 480 frames are 10 ms at 48 kHz, and times are in 100 ns.
const int Packet = 480;
const long PacketTime = 100_000;

Test("lost sound is found by the time stamps, to the frame", () =>
{
    var gaps = new GapFinder(48_000);
    Equal(0L, gaps.MissingBefore(5_000_000), "nothing before the first packet");
    gaps.Kept(5_000_000, Packet);
    Equal(0L, gaps.MissingBefore(5_000_000 + PacketTime), "the next packet");
    Equal(0L, gaps.MissingBefore(5_000_000 + PacketTime + 9_000), "a time stamp 0.9 ms late");
    Equal(0L, gaps.MissingBefore(5_000_000 + PacketTime - 9_000), "a time stamp 0.9 ms early");
    Equal(960L, gaps.MissingBefore(5_000_000 + 3 * PacketTime), "two packets lost");
});

Test("a packet that was not stored is missing before the next one", () =>
{
    var gaps = new GapFinder(48_000);
    gaps.Kept(0, Packet);
    gaps.MissingBefore(PacketTime);
    Equal((long)Packet, gaps.MissingBefore(2 * PacketTime), "one dropped");
});

Test("the ring gives back what was stored, in order, across its end", () =>
{
    var ring = new SampleRing(8);
    var into = new float[8];
    for (var round = 0; round < 5; round++)
    {
        Equal(true, ring.TryWrite(2, [1, 2, 3]), "stored");
        Equal(5, ring.Read(into), "count");
        Equal("0 0 1 2 3", string.Join(' ', into.Take(5)), $"round {round}");
    }
    Equal(0, ring.Read(into), "empty");
});

Test("a full ring stores all of a packet or nothing", () =>
{
    var ring = new SampleRing(4);
    Equal(true, ring.TryWrite(0, [1, 2, 3]), "fits");
    Equal(false, ring.TryWrite(0, [4, 5]), "one too many");
    Equal(false, ring.TryWrite(int.MaxValue, [4]), "far too much silence");
    Equal(true, ring.TryWrite(0, [4]), "exactly full");
    var into = new float[2];
    Equal(2, ring.Read(into), "a small reader gets a part");
    Equal(2, ring.Free, "and makes room");
    Equal(2, ring.Read(into), "the rest");
    Equal("3 4", string.Join(' ', into), "in order");
});

Test("a writer and a reader at the same time lose and mix up nothing", () =>
{
    const int total = 2_000_000;
    var ring = new SampleRing(1_000);
    var writer = new Thread(() =>
    {
        var packet = new float[96];
        for (var next = 0; next < total;)
        {
            var count = Math.Min(packet.Length, total - next);
            for (var i = 0; i < count; i++) packet[i] = next + i;
            if (ring.TryWrite(0, packet.AsSpan(0, count))) next += count;
            else Thread.Yield();
        }
    }) { IsBackground = true };
    writer.Start();
    var into = new float[130];
    var deadline = Environment.TickCount64 + 20_000;
    for (var expected = 0; expected < total;)
    {
        var count = ring.Read(into);
        for (var i = 0; i < count; i++) if (into[i] != expected++) throw new Exception($"got {into[i]}, expected {expected - 1}");
        if (Environment.TickCount64 > deadline) throw new Exception($"stuck at {expected}");
    }
});

Test("silence is reported once after 5 s, and its end once", () =>
{
    var watch = new SilenceWatch(100, 2);
    var second = new float[200];
    for (var i = 1; i < 5; i++) Equal(null, watch.Add(second), $"second {i}");
    Equal(true, watch.Add(second), "after 5 s");
    Equal(null, watch.Add(second), "still silent");
    Equal(false, watch.Add([0, 0.5f]), "sound");
    Equal(null, watch.Add([0.5f, 0]), "still sound");
});

Test("samples become 16-bit without wrapping around", () =>
{
    foreach (var v in new short[] { short.MinValue, -1, 0, 1, 12_345, short.MaxValue }) Equal(v, WavWriter.ToInt16(v / 32768f), "16-bit sound");
    Equal(short.MaxValue, WavWriter.ToInt16(1f), "full scale");
    Equal(short.MaxValue, WavWriter.ToInt16(float.PositiveInfinity), "too loud");
    Equal(short.MinValue, WavWriter.ToInt16(-3f), "too loud, negative");
    Equal((short)0, WavWriter.ToInt16(float.NaN), "not a number");
});

Test("a WAV file has its sizes once finished, and 'unknown' before", () => InFolder(dir =>
{
    var path = Path.Combine(dir, "a.wav");
    using (var wav = new WavWriter(path, 48_000, 2))
    {
        wav.Write([0.5f, -0.5f, 0, 1]);
        using (var open = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        {
            var early = new byte[52];
            open.ReadExactly(early);
            Equal(uint.MaxValue, BitConverter.ToUInt32(early, 40), "size while recording");
            Equal((short)16_384, BitConverter.ToInt16(early, 44), "sound is on disk at once");
        }
        wav.Finish();
    }
    var bytes = File.ReadAllBytes(path);
    Equal(52, bytes.Length, "length");
    Equal(44u, BitConverter.ToUInt32(bytes, 4), "RIFF size");
    Equal(8u, BitConverter.ToUInt32(bytes, 40), "data size");
    Equal(192_000, BitConverter.ToInt32(bytes, 28), "bytes per second");
}));

Test("an existing file is never replaced by a recording", () => InFolder(dir =>
{
    var path = Path.Combine(dir, "a.wav");
    File.WriteAllText(path, "mine");
    var threw = false;
    try { using var wav = new WavWriter(path, 48_000, 2); } catch (IOException) { threw = true; }
    Equal(true, threw, "says so");
    Equal("mine", File.ReadAllText(path), "content");
}));

// Finding the program of a player. Spotify's id is the one every Chromium program without its own id has.
const string ChromiumId = "Chromium.SQMKDU6YP47IOPXUYE7XS6SN3I";
ProgramInfo[] running =
[
    new(4, 0, "System"), new(10, 4, "explorer.exe"),
    new(100, 10, "Spotify.exe"), new(101, 100, "Spotify.exe"), new(102, 100, "Spotify.exe"),
    new(200, 10, "firefox.exe"), new(201, 200, "firefox.exe"),
    new(300, 10, "steam.exe"), new(301, 300, "steamwebhelper.exe"), new(302, 301, "steamwebhelper.exe"),
    new(400, 10, "SyncTrayzor.exe"),
    new(500, 10, "Player.exe", "Some.Player_abc!App"), new(501, 500, "msedgewebview2.exe"),
    new(600, 10, "TIDAL.exe"), new(601, 600, "TIDAL.exe"), new(700, 10, "YouTube Music.exe"),
    new(800, 10, "vlc.exe"), new(801, 10, "vlc.exe")
];
WindowInfo[] openWindows = [new(200, "308046B0AF4A39CB"), new(302, "Valve.Steam.Client")];
bool Embeds(int id) => id is 100 or 301 or 400;
FoundPlayer Find(string id, params SoundInfo[] sounds) => PlayerFinder.Find(id, running, openWindows, sounds, Embeds);

Test("a player is found by its window, Store id, program name, path or a part of its id", () =>
{
    Equal(200, Find("308046b0af4a39cb").ProcessId, "window");
    Equal(500, Find("Some.Player_abc!App").ProcessId, "Store app");
    Equal(100, Find("spotify.EXE").ProcessId, "program name, first process");
    Equal(200, Find("Firefox").ProcessId, "name without .exe");
    Equal(200, Find(@"{6D809377-6AF0-444B-8957-A3773F02200E}\Mozilla\firefox.exe").ProcessId, "path");
    Equal(600, Find("com.squirrel.TIDAL.TIDAL", new SoundInfo(601, false, 48_000)).ProcessId, "part of the id");
    Equal(700, Find("com.github.th-ch.youtube-music", new SoundInfo(700, true, 48_000)).ProcessId, "part with other spelling");
});

Test("among Chromium programs with the shared id, the one with sound is the player", () =>
{
    Equal(new FoundPlayer(100, 48_000), Find(ChromiumId, new SoundInfo(102, true, 48_000)), "it plays");
    Equal(100, Find(ChromiumId, new SoundInfo(102, false, 48_000)).ProcessId, "it is paused");
    Equal(400, Find(ChromiumId, new SoundInfo(102, false, 48_000), new SoundInfo(400, true, 48_000)).ProcessId, "playing beats paused");
    Equal(100, Find(ChromiumId, new SoundInfo(102, true, 48_000), new SoundInfo(302, true, 48_000)).ProcessId, "a program with its own id is no candidate");
});

Test("what can't be told apart is not guessed", () =>
{
    Equal(new FoundPlayer(null, null, PlayerFinder.SeveralFound), Find(ChromiumId), "no sound yet");
    Equal(null, Find(ChromiumId, new SoundInfo(102, true, 48_000), new SoundInfo(400, true, 48_000)).ProcessId, "both play");
    Equal(null, Find("vlc.exe").ProcessId, "two of the same program");
    Equal(801, Find("vlc.exe", new SoundInfo(801, true, 48_000)).ProcessId, "one of them plays");
    Equal(new FoundPlayer(null, null, PlayerFinder.NotFound), Find("Closed.exe", new SoundInfo(200, true, 48_000)), "not running, another plays");
    Equal(null, Find("").ProcessId, "no id");
    Equal(null, Find("com.foo.Player", new SoundInfo(500, true, 48_000)).ProcessId, "a part that any program could be called");
    Equal(null, Find("com.squirrel.TIDAL.TIDAL").ProcessId, "a part of the id, but the program has no sound");
    Equal(null, Find("a.b").ProcessId, "parts too short to mean anything");
});

Test("the sample rate is that of the device the player uses, also for a process it started", () =>
{
    Equal(96_000, Find("Some.Player_abc!App", new SoundInfo(200, true, 48_000), new SoundInfo(501, true, 96_000)).Rate, "its own");
    Equal(44_100, Find("firefox.exe", new SoundInfo(201, false, 48_000), new SoundInfo(201, true, 44_100)).Rate, "the one in use");
    Equal(null, Find("firefox.exe").Rate, "no sound");
});

Test("process numbers that Windows gave out again don't make it run in circles", () =>
{
    ProgramInfo[] circle = [new(1, 2, "a.exe"), new(2, 1, "a.exe"), new(3, 3, "b.exe")];
    PlayerFinder.Find("a.exe", circle, [], [new SoundInfo(3, true, 48_000)], _ => false);
    Equal(3, PlayerFinder.Find("b.exe", circle, [], [new SoundInfo(1, true, 48_000)], _ => false).ProcessId, "its own parent");
});

var failed = 0;
foreach (var (name, body) in tests)
{
    try { body(); }
    catch (Exception ex)
    {
        failed++;
        Console.WriteLine($" × {name}\n   {ex.Message}");
    }
}
Console.WriteLine(failed > 0
    ? $"\n Tests  {failed} failed | {tests.Count - failed} passed ({tests.Count})"
    : $"\n Tests  {tests.Count} passed ({tests.Count})");
return failed > 0 ? 1 : 0;
