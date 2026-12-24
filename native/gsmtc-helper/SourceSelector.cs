// Which media player to follow. No Windows calls and no clock in here: the caller passes in what it
// read and when, so every rule can be tested (native/gsmtc-helper-tests).

/// <summary>What one media session looked like when it was read.</summary>
/// <param name="Key">Identifies the player for as long as it is open (see SessionMatch). Never reused.</param>
/// <param name="Readable">False when the player could not be asked; the other fields mean nothing then.</param>
/// <param name="IsWindowsCurrent">Windows considers this app the one to control. Only breaks ties.</param>
readonly record struct PlayerView(
    long Key, string AppId, bool Readable, bool IsPlaying, string Title, string Artist, bool IsWindowsCurrent)
{
    /// <summary>Playing something with a name: worth following, and worth staying with.</summary>
    public bool IsStrong => Readable && IsPlaying && !string.IsNullOrWhiteSpace(Title);
}

/// <param name="Key">The session to follow, or null for none.</param>
/// <param name="RecheckInMs">Ask again after this long even if no player reports anything, or null.</param>
readonly record struct Choice(long? Key, long? RecheckInMs);

/// <summary>
/// Picks a player and stays with it. A player that is playing a named song is never left for another
/// one. It can be replaced only after it has been quiet (paused, closed, unreadable, or playing
/// something without a name) for TakeoverAfterMs.
///
/// Choose() only decides. The caller confirms with Follow() once it has really switched, so a switch
/// it calls off at the last moment leaves nothing behind. Not thread-safe: one caller at a time.
/// </summary>
/// <param name="requestedApp">The only app to follow, or "" for any.</param>
/// <param name="lastUsedApp">The app that was followed before this process started, or "".</param>
sealed class SourceSelector(string requestedApp, string lastUsedApp)
{
    /// <summary>
    /// Longer than the gap between two songs and than a short pause. Songs that begin within the first
    /// 5 s of another player's silence still get their beginning from the app's background recording.
    /// </summary>
    public const long TakeoverAfterMs = 5_000;

    private long? _followedKey;
    private string _followedApp = "";
    private string _followedTitle = "";
    /// <summary>Since when the followed player has been quiet. Null while it plays, and before there was one.</summary>
    private long? _quietSince;
    /// <summary>The players that were already playing when the followed one closed.</summary>
    private HashSet<long> _playingAtClose = [];

    /// <summary>False for an app the user has not chosen. Such a player need not even be read.</summary>
    public bool Allows(string appId) => requestedApp == "" || SameApp(appId, requestedApp);

    public Choice Choose(IReadOnlyList<PlayerView> players, long nowMs)
    {
        var eligible = players.Where(p => Allows(p.AppId)).ToList();

        if (_followedKey is long key)
        {
            var at = eligible.FindIndex(p => p.Key == key);
            if (at >= 0)
            {
                var followed = eligible[at];
                if (followed.IsStrong)
                {
                    _quietSince = null;
                    _followedTitle = followed.Title;
                    return new Choice(key, null);
                }
                var quietSince = _quietSince ??= nowMs;
                var challengers = eligible.Where(p => p.Key != key && p.IsStrong).ToList();
                if (challengers.Count == 0) return new Choice(key, null);
                var left = TakeoverAfterMs - (nowMs - quietSince);
                return left > 0 ? new Choice(key, left) : new Choice(Best(challengers).Key, null);
            }

            // The session is closed.
            _followedKey = null;
            _quietSince ??= nowMs;
            _playingAtClose = eligible.Where(p => p.IsStrong).Select(p => p.Key).ToHashSet();
        }

        // The same app opened a new session in place of the one that was followed: not a change of player.
        var readable = eligible.Where(p => p.Readable).ToList();
        var replacements = readable.Where(p => _followedApp != "" && SameApp(p.AppId, _followedApp)).ToList();
        if (replacements.Count > 0) return new Choice(Best(replacements).Key, null);

        if (readable.Count == 0) return new Choice(null, null);
        // Started after the close: the user moved on. Waiting would cost the beginning of that song, as the
        // app keeps no background recording once a player is gone.
        var started = readable.Where(p => p.IsStrong && !_playingAtClose.Contains(p.Key)).ToList();
        if (started.Count > 0) return new Choice(Best(started).Key, null);
        if (_quietSince is long since && TakeoverAfterMs - (nowMs - since) is > 0 and var wait) return new Choice(null, wait);
        return new Choice(Best(readable).Key, null);
    }

    /// <summary>The caller now follows this session (or none).</summary>
    public void Follow(PlayerView? player)
    {
        if (player is not PlayerView p)
        {
            _followedKey = null;
            return;
        }
        if (_followedKey == p.Key) return;
        _followedKey = p.Key;
        _followedApp = p.AppId;
        _followedTitle = p.Title;
        _quietSince = null;
    }

    /// <summary>Order for a list shown to the user: the player that would be picked first comes first.</summary>
    public static IEnumerable<PlayerView> Ranked(IEnumerable<PlayerView> players, string lastUsedApp = "") =>
        players
            .OrderByDescending(p => p.IsStrong)
            .ThenByDescending(p => p.Readable && p.IsPlaying)
            .ThenByDescending(p => p.Readable && !string.IsNullOrWhiteSpace(p.Title))
            .ThenByDescending(p => p.Readable && !string.IsNullOrWhiteSpace(p.Artist))
            .ThenByDescending(p => lastUsedApp != "" && SameApp(p.AppId, lastUsedApp))
            .ThenByDescending(p => p.IsWindowsCurrent);

    private PlayerView Best(List<PlayerView> players)
    {
        // Several sessions of the app that was followed: the one with the same song is the same player.
        var sameSong = players.FindIndex(p =>
            p.IsStrong && _followedTitle != "" && SameApp(p.AppId, _followedApp) && p.Title == _followedTitle);
        return sameSong >= 0 ? players[sameSong] : Ranked(players, _followedApp != "" ? _followedApp : lastUsedApp).First();
    }

    private static bool SameApp(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
}

/// <summary>
/// Finds the players from before in a new list of sessions. Windows makes new objects for all sessions
/// whenever any player opens or closes, so the objects themselves don't say which player is which.
/// </summary>
static class SessionMatch
{
    /// <summary>For each session in `open`, the index in `known` of the player it is, or -1 for a new one.</summary>
    public static int[] Match(
        IReadOnlyList<(string App, string Title, string Artist)> known,
        IReadOnlyList<(string App, string Title, string Artist)> open)
    {
        var result = Enumerable.Repeat(-1, open.Count).ToArray();
        var left = Enumerable.Range(0, known.Count).ToList();

        // The same song in the same app first, then whatever is left of an app in the order Windows lists
        // it: usually an app has one session, and its song may have changed since.
        foreach (var sameSong in new[] { true, false })
        {
            for (var i = 0; i < open.Count; i++)
            {
                if (result[i] >= 0) continue;
                var (app, title, artist) = open[i];
                if (sameSong && title == "") continue;
                var at = left.FindIndex(k => string.Equals(known[k].App, app, StringComparison.OrdinalIgnoreCase) &&
                    (!sameSong || (known[k].Title == title && known[k].Artist == artist)));
                if (at < 0) continue;
                result[i] = left[at];
                left.RemoveAt(at);
            }
        }
        return result;
    }
}

/// <summary>
/// A player that can't be read for a moment has not stopped. This says how long to keep quiet about it
/// (the app then goes on with the last song it knows) and when to try again.
/// </summary>
sealed class FailedReadHold
{
    public const long HoldMs = 2_000;
    private const int FirstRetryMs = 50;
    private const int LongestRetryMs = 500;

    private long? _failingSince;
    private int _nextRetryMs = FirstRetryMs;

    /// <summary>How long to wait before the next try, or null when the player has failed for too long.</summary>
    public int? Failed(long nowMs)
    {
        var since = _failingSince ??= nowMs;
        if (nowMs - since >= HoldMs) return null;
        var retry = _nextRetryMs;
        _nextRetryMs = Math.Min(LongestRetryMs, _nextRetryMs * 2);
        return retry;
    }

    /// <summary>The player answered, or another one is followed now.</summary>
    public void Reset()
    {
        _failingSince = null;
        _nextRetryMs = FirstRetryMs;
    }
}
