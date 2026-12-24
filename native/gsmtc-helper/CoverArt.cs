// Cover pictures: which one belongs to the song, and the files they are kept in. No Windows media calls
// in here, so all of it can be tested (native/gsmtc-helper-tests).

using System.Security.Cryptography;

/// <summary>The song a picture is for. All four count: the app compares them the same way.</summary>
readonly record struct SongId(string App, string Artist, string Title, string Album);

/// <summary>
/// Decides which pictures are worth telling the app about. Not thread-safe: one caller at a time.
///
/// Players often report a new title while they still hold the picture of the song before, and send the
/// right one a moment later. So a song can get a second picture, and one that turns out to be only a
/// leftover is taken back.
/// </summary>
sealed class CoverPicker
{
    /// <summary>
    /// How long after a song's first picture request a leftover is taken back. Later on, a player that has
    /// no picture any more is more likely getting ready for the next song.
    /// </summary>
    public const long TakeBackWithinMs = 10_000;

    private SongId? _song;
    private long _songSince;
    private string _file = "";
    private string _previousFile = "";

    /// <summary>
    /// What to tell the app after reading the picture of `song` (`file` is "" when the player has none):
    /// the file, "" to take the last one back, or null for nothing new.
    /// </summary>
    public string? Next(SongId song, string file, long nowMs)
    {
        if (_song != song)
        {
            _song = song;
            _songSince = nowMs;
            if (_file != "") _previousFile = _file;
            _file = "";
        }
        if (file == _file) return null;
        // No picture any more. Some players drop it while the song goes on, and then the one it had is
        // still right. Only the picture of the song before was never this song's.
        if (file == "" && (_file != _previousFile || nowMs - _songSince > TakeBackWithinMs)) return null;
        _file = file;
        return file;
    }
}

/// <summary>Cover files in the temp folder, named after their content.</summary>
static class CoverFile
{
    public const int MaxBytes = 20 * 1024 * 1024;

    /// <summary>
    /// The folder the app reads covers from and clears them out of. The app asks Node for it
    /// (os.tmpdir()), which looks at TEMP before TMP; .NET's own GetTempPath() does it the other way round.
    /// </summary>
    public static string Folder()
    {
        foreach (var name in new[] { "TEMP", "TMP" })
        {
            var dir = Environment.GetEnvironmentVariable(name);
            if (!string.IsNullOrWhiteSpace(dir) && Path.IsPathFullyQualified(dir)) return dir;
        }
        return Path.GetTempPath();
    }

    /// <summary>File ending and type by the first bytes, or null for something that is no known picture.</summary>
    public static (string Ext, string Mime)? Kind(ReadOnlySpan<byte> bytes)
    {
        if (bytes.StartsWith((ReadOnlySpan<byte>)[0xFF, 0xD8, 0xFF])) return ("jpg", "image/jpeg");
        if (bytes.StartsWith((ReadOnlySpan<byte>)[0x89, 0x50, 0x4E, 0x47])) return ("png", "image/png");
        if (bytes.StartsWith("GIF8"u8)) return ("gif", "image/gif");
        if (bytes.Length >= 12 && bytes.StartsWith("RIFF"u8) && bytes[8..].StartsWith("WEBP"u8)) return ("webp", "image/webp");
        return null;
    }

    /// <summary>
    /// Keeps a picture as a file and returns its path and type, or null when it is no usable picture.
    ///
    /// Robustness / pitfalls guarded against:
    /// - Piling up files: the name is made from the content, so the same picture is one file however often
    ///   it is saved. The app clears old ones away (src/main/services/ArtworkTempCleanup.ts); keep the
    ///   name pattern in step with it.
    /// - A cover in use being cleared away: reusing a file renews its time, which that clean-up goes by.
    /// - The app reading half a picture: it is written under another name and moved into place.
    /// - A damaged or foreign file under that name: it is reused only when its content is the same.
    /// - A full disk, a missing folder or no permission: throws, and no unfinished file is left behind.
    ///   The caller goes on without a cover.
    /// - Anything that is not a picture, is empty or is over MaxBytes: not saved.
    /// </summary>
    public static (string Path, string Mime)? Save(string folder, byte[] bytes)
    {
        if (bytes.Length == 0 || bytes.Length > MaxBytes || Kind(bytes) is not var (ext, mime)) return null;
        var hash = Convert.ToHexStringLower(SHA256.HashData(bytes))[..16];
        var path = Path.Combine(folder, $"autotape_art_{hash}.{ext}");

        if (HasContent(path, bytes))
        {
            try { File.SetLastWriteTimeUtc(path, DateTime.UtcNow); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { /* only its age */ }
            return (path, mime);
        }

        var part = $"{path}.{Guid.NewGuid().ToString("N")[..8]}.part";
        try
        {
            File.WriteAllBytes(part, bytes);
            File.Move(part, path, overwrite: true);
        }
        catch
        {
            try { File.Delete(part); } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { /* swept later */ }
            // Another helper may have put the same picture there in the meantime.
            if (!HasContent(path, bytes)) throw;
        }
        return (path, mime);
    }

    private static bool HasContent(string path, byte[] bytes)
    {
        try
        {
            var file = new FileInfo(path);
            return file.Exists && file.Length == bytes.Length && File.ReadAllBytes(path).AsSpan().SequenceEqual(bytes);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return false;
        }
    }
}
