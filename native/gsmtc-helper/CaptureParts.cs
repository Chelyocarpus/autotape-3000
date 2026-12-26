// The parts of the player recording that need no Windows audio: what is lost, what is silent, how it gets
// from the capture thread to the disk. Tested in native/gsmtc-helper-tests.

using System.Buffers.Binary;

/// <summary>
/// Finds sound that Windows dropped. It keeps only about 30 ms for a reader that is late and doesn't say
/// when it threw something away: no flag, and the position it reports is always 0. Only the time
/// stamps of the packets show it (measured: exact to the frame).
/// </summary>
sealed class GapFinder(int rate)
{
    private const double TicksPerSecond = 10_000_000;
    private long? _lastTime;
    private int _lastFrames;

    /// <summary>Frames missing between the last kept packet and this one.</summary>
    /// <param name="time">When its first frame was recorded, in 100 ns.</param>
    public long MissingBefore(long time)
    {
        if (_lastTime is not long last) return 0;
        var missing = (long)Math.Round((time - last) / TicksPerSecond * rate) - _lastFrames;
        // Time stamps wobble a little. Windows drops whole packets.
        return missing > _lastFrames / 2 ? missing : 0;
    }

    /// <summary>This packet is stored. One that is not stored shows up as missing before the next.</summary>
    public void Kept(long time, int frames)
    {
        _lastTime = time;
        _lastFrames = frames;
    }
}

/// <summary>
/// Hands samples from one thread to another without locks or allocations, so that a slow disk or a
/// garbage collection in the writer can't hold up the capture. Exactly one thread writes and one reads.
/// </summary>
sealed class SampleRing(int capacity)
{
    private readonly float[] _samples = new float[capacity];
    private long _written;
    private long _read;

    public int Free => _samples.Length - (int)(Volatile.Read(ref _written) - Volatile.Read(ref _read));

    /// <summary>Stores `silence` zeros and then `samples`: all of it, or nothing when it doesn't fit.</summary>
    public bool TryWrite(int silence, ReadOnlySpan<float> samples)
    {
        if ((long)silence + samples.Length > Free) return false;
        var at = _written;
        for (var left = silence; left > 0;)
        {
            var part = Part(at, left);
            part.Clear();
            at += part.Length;
            left -= part.Length;
        }
        while (samples.Length > 0)
        {
            var part = Part(at, samples.Length);
            samples[..part.Length].CopyTo(part);
            at += part.Length;
            samples = samples[part.Length..];
        }
        // Last, so the reader never sees samples that are not there yet.
        Volatile.Write(ref _written, at);
        return true;
    }

    public int Read(Span<float> into)
    {
        var count = (int)Math.Min(into.Length, Volatile.Read(ref _written) - _read);
        var at = _read;
        for (var done = 0; done < count;)
        {
            var part = Part(at, count - done);
            part.CopyTo(into[done..]);
            done += part.Length;
            at += part.Length;
        }
        Volatile.Write(ref _read, at);
        return count;
    }

    private Span<float> Part(long at, int length)
    {
        var start = (int)(at % _samples.Length);
        return _samples.AsSpan(start, Math.Min(length, _samples.Length - start));
    }
}

/// <summary>Says when nothing has been heard for 5 s, and when there is sound again. Same limits as the ffmpeg recorder.</summary>
sealed class SilenceWatch(int rate, int channels)
{
    private const float QuietBelow = 0.001f; // -60 dB
    private readonly long _limit = 5L * rate * channels;
    private long _quiet;

    /// <summary>True: silence has begun. False: it has ended. Null: nothing new.</summary>
    public bool? Add(ReadOnlySpan<float> samples)
    {
        var was = _quiet >= _limit;
        foreach (var sample in samples) _quiet = Math.Abs(sample) < QuietBelow ? _quiet + 1 : 0;
        var now = _quiet >= _limit;
        return was == now ? null : now;
    }
}

/// <summary>
/// Writes a 16-bit WAV file, like the ffmpeg recorder does.
///
/// Robustness / pitfalls guarded against:
/// - A process that is killed: the sizes in the header say "unknown" until Finish, and readers (ffmpeg)
///   then take the length of the file.
/// - Replacing a file: an existing one is never opened.
/// - Loud sound wrapping around into noise: samples outside the 16-bit range are clipped.
/// - A file over 4 GB, which the header can't express (about 6 hours): the sizes stay "unknown".
/// </summary>
sealed class WavWriter : IDisposable
{
    private const int HeaderBytes = 44;
    private const uint Unknown = uint.MaxValue;
    private readonly FileStream _file;
    private readonly int _rate;
    private readonly int _channels;
    private byte[] _bytes = [];
    private long _dataBytes;

    public WavWriter(string path, int rate, int channels)
    {
        _rate = rate;
        _channels = channels;
        _file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read | FileShare.Delete, bufferSize: 0);
        _file.Write(Header(Unknown, Unknown));
    }

    public void Write(ReadOnlySpan<float> samples)
    {
        if (_bytes.Length < samples.Length * 2) _bytes = new byte[samples.Length * 2];
        for (var i = 0; i < samples.Length; i++) BinaryPrimitives.WriteInt16LittleEndian(_bytes.AsSpan(i * 2), ToInt16(samples[i]));
        _file.Write(_bytes, 0, samples.Length * 2);
        _dataBytes += samples.Length * 2;
    }

    /// <summary>16-bit sound comes out exactly as it went in. Not-a-number counts as silence.</summary>
    public static short ToInt16(float sample) =>
        float.IsNaN(sample) ? (short)0 : (short)Math.Clamp(MathF.Round(sample * 32768f), short.MinValue, short.MaxValue);

    public void Finish()
    {
        if (_dataBytes > Unknown - HeaderBytes) return;
        _file.Position = 0;
        _file.Write(Header((uint)(_dataBytes + HeaderBytes - 8), (uint)_dataBytes));
    }

    private byte[] Header(uint riffSize, uint dataSize)
    {
        var h = new byte[HeaderBytes];
        "RIFF"u8.CopyTo(h);
        BinaryPrimitives.WriteUInt32LittleEndian(h.AsSpan(4), riffSize);
        "WAVEfmt "u8.CopyTo(h.AsSpan(8));
        BinaryPrimitives.WriteInt32LittleEndian(h.AsSpan(16), 16);
        BinaryPrimitives.WriteInt16LittleEndian(h.AsSpan(20), 1); // PCM
        BinaryPrimitives.WriteInt16LittleEndian(h.AsSpan(22), (short)_channels);
        BinaryPrimitives.WriteInt32LittleEndian(h.AsSpan(24), _rate);
        BinaryPrimitives.WriteInt32LittleEndian(h.AsSpan(28), _rate * _channels * 2);
        BinaryPrimitives.WriteInt16LittleEndian(h.AsSpan(32), (short)(_channels * 2));
        BinaryPrimitives.WriteInt16LittleEndian(h.AsSpan(34), 16);
        "data"u8.CopyTo(h.AsSpan(36));
        BinaryPrimitives.WriteUInt32LittleEndian(h.AsSpan(40), dataSize);
        return h;
    }

    public void Dispose() => _file.Dispose();
}
