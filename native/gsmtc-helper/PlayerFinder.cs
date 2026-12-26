// Which running program is the player with a given app id. No Windows calls in here: the caller passes in
// what it read (PlayerSearch.cs), so every rule can be tested (native/gsmtc-helper-tests).

/// <param name="PackageId">The id of a Microsoft Store app, or "".</param>
readonly record struct ProgramInfo(int Id, int ParentId, string Exe, string PackageId = "");

/// <summary>A window that says which app it belongs to.</summary>
readonly record struct WindowInfo(int ProcessId, string AppId);

/// <summary>A program that has a sound stream open, and the sample rate of the device it plays to.</summary>
readonly record struct SoundInfo(int ProcessId, bool Active, int Rate);

/// <param name="ProcessId">The first process of the player; recording it includes all that it started.</param>
/// <param name="Rate">The rate of the device it plays to, or null when it has no sound yet.</param>
/// <param name="Problem">Why there is no process, in words for the user.</param>
readonly record struct FoundPlayer(int? ProcessId, int? Rate, string Problem = "");

static class PlayerFinder
{
    public const string NotFound =
        "Autotape can't tell which program is playing. Choose a virtual cable as the audio device in Settings.";
    public const string SeveralFound =
        "More than one program could be the player. Close the others, or choose a virtual cable as the audio device in Settings.";

    /// <summary>
    /// The rules, best evidence first: a window with this app id, a Store app with it, a program of that
    /// name, a program whose name is a part of the id ("com.squirrel.TIDAL.TIDAL"). The last one is weak:
    /// it takes a name that says something ("Player" doesn't) and a program that has sound.
    ///
    /// Every program built on Chromium that sets no id of its own gets the same one from Windows' user, not
    /// from the program: "Chromium.SQMKDU6Y...". For that id all of them are candidates, and the one with
    /// sound is taken.
    ///
    /// It never guesses: recording the wrong program would be worse than saying that it isn't known.
    /// </summary>
    /// <param name="embedsChromium">Whether a process is such a program. Only asked for that id.</param>
    public static FoundPlayer Find(string appId, IReadOnlyList<ProgramInfo> programs, IReadOnlyList<WindowInfo> windows,
        IReadOnlyList<SoundInfo> sounds, Func<int, bool> embedsChromium)
    {
        appId = appId.Trim();
        if (appId == "") return new FoundPlayer(null, null, NotFound);
        var byId = new Dictionary<int, ProgramInfo>();
        foreach (var p in programs) byId[p.Id] = p;

        var candidates = Roots(windows.Where(w => Same(w.AppId, appId)).Select(w => w.ProcessId));
        if (Same(appId, "Chromium") || appId.StartsWith("Chromium.", StringComparison.OrdinalIgnoreCase))
        {
            var others = Roots(windows.Where(w => !Same(w.AppId, appId)).Select(w => w.ProcessId));
            candidates.UnionWith(Roots(programs.Select(p => p.Id)).Where(id => !others.Contains(id) && embedsChromium(id)));
        }
        if (candidates.Count == 0) candidates = Roots(programs.Where(p => Same(p.PackageId, appId)).Select(p => p.Id));
        if (candidates.Count == 0)
        {
            var file = Path.GetFileName(appId.Replace('/', '\\').Split('\\')[^1]);
            candidates = Roots(programs.Where(p => Same(p.Exe, file) || Same(p.Exe, file + ".exe")).Select(p => p.Id));
        }
        if (candidates.Count == 0)
        {
            var parts = appId.Split('.', '\\', '/', '!', '_').Select(Letters).Where(p => p.Length >= 3 && !SaysNothing.Contains(p)).ToHashSet();
            candidates = Roots(programs.Where(p => parts.Contains(Letters(Path.GetFileNameWithoutExtension(p.Exe)))).Select(p => p.Id));
            candidates.RemoveWhere(c => !sounds.Any(s => IsWithin(s.ProcessId, c)));
        }

        if (candidates.Count == 0) return new FoundPlayer(null, null, NotFound);
        var playing = candidates.Where(c => sounds.Any(s => s.Active && IsWithin(s.ProcessId, c))).ToList();
        var open = candidates.Where(c => sounds.Any(s => IsWithin(s.ProcessId, c))).ToList();
        var player = candidates.Count == 1 ? candidates.First()
            : playing.Count == 1 ? playing[0]
            : playing.Count == 0 && open.Count == 1 ? open[0]
            : (int?)null;
        if (player is not int found) return new FoundPlayer(null, null, SeveralFound);
        var sound = sounds.Where(s => IsWithin(s.ProcessId, found)).OrderByDescending(s => s.Active).Select(s => (int?)s.Rate).FirstOrDefault();
        return new FoundPlayer(found, sound);

        // A browser has a dozen processes. The first one is the parent of the rest. The step limit is for
        // numbers that Windows gave out again, which can make a circle.
        HashSet<int> Roots(IEnumerable<int> ids)
        {
            var roots = new HashSet<int>();
            foreach (var id in ids)
            {
                if (!byId.TryGetValue(id, out var at)) continue;
                for (var steps = 0; steps < 32 && at.ParentId != at.Id && byId.TryGetValue(at.ParentId, out var parent) && Same(parent.Exe, at.Exe); steps++)
                    at = parent;
                roots.Add(at.Id);
            }
            return roots;
        }

        bool IsWithin(int id, int ancestor)
        {
            for (var steps = 0; steps < 32; steps++)
            {
                if (id == ancestor) return true;
                if (!byId.TryGetValue(id, out var at) || at.ParentId == id) return false;
                id = at.ParentId;
            }
            return false;
        }
    }

    /// <summary>Parts of an id that any program could be called.</summary>
    private static readonly HashSet<string> SaysNothing =
        ["com", "org", "net", "app", "apps", "player", "music", "media", "audio", "desktop", "client", "electron", "github", "squirrel"];

    private static bool Same(string a, string b) => a != "" && string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    private static string Letters(string s) => new(s.Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant).ToArray());
}
