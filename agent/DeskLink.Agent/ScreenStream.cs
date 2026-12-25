using System.ComponentModel;
using System.Diagnostics;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace DeskLink.Agent;

// Produces the pictures of one remote session, for one caller at a time.
internal sealed unsafe class ScreenStream : IDisposable
{
    internal const int MaxFrameRate = 60;
    private const int GdiFrameRate = 15;
    private static readonly TimeSpan MinOpenDelay = TimeSpan.FromSeconds(2), MaxOpenDelay = TimeSpan.FromSeconds(32);
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private readonly FrameTimer timer = new();
    private DesktopDuplication? duplication;
    private FrameScaler? scaler;
    private Bitmap? scaled;
    private byte[] last = [];
    private TimeSpan nextOpen, nextFrame, lastFrame, openDelay = MinOpenDelay;

    internal bool Duplicating => duplication is not null;

    // Whether the last picture was read that way. The one taken right after opening is not.
    internal bool Duplicated { get; private set; }

    // Blocks until there is a picture to send, at most framesPerSecond times a second: a changed one,
    // or the last one again after repeatAfter, because it may have been lost on its way.
    internal byte[] Next(int framesPerSecond, TimeSpan repeatAfter, CancellationToken cancellation)
    {
        while (true)
        {
            timer.Wait(nextFrame - clock.Elapsed, cancellation);
            cancellation.ThrowIfCancellationRequested();
            if (!NativeDesktop.DesktopAvailable()) throw new InvalidOperationException("desktop_unavailable");
            var untilRepeat = Math.Ceiling((lastFrame + repeatAfter - clock.Elapsed).TotalMilliseconds);
            var frame = Capture((int)Math.Clamp(untilRepeat, 0, 100), out var capturedAt);
            // GDI cannot tell whether anything changed, but equal pictures make equal files.
            var changed = frame is not null && !frame.AsSpan().SequenceEqual(last);
            var repeat = clock.Elapsed - lastFrame >= repeatAfter;
            if (frame is null && !repeat) continue;
            // Counting on from the previous deadline keeps the average rate when a frame is late.
            nextFrame += TimeSpan.FromSeconds(1.0 / (Duplicating ? framesPerSecond : Math.Min(framesPerSecond, GdiFrameRate)));
            if (nextFrame < capturedAt) nextFrame = capturedAt;
            if (!changed && !repeat) continue;
            if (changed) last = frame!;
            lastFrame = clock.Elapsed;
            return last;
        }
    }

    // GDI supplies the first picture, the one after a display change and, where duplication is
    // unavailable, all of them. A session therefore never waits for the next change to start.
    private byte[]? Capture(int milliseconds, out TimeSpan capturedAt)
    {
        capturedAt = clock.Elapsed;
        if (duplication is null)
        {
            Duplicated = false;
            // Opening is slow: the first picture does not wait for it, and where it keeps failing it
            // is tried less and less often.
            if (last.Length > 0 && capturedAt >= nextOpen)
            {
                duplication = DesktopDuplication.TryOpen();
                capturedAt = clock.Elapsed;
                nextOpen = capturedAt + openDelay;
                openDelay = openDelay * 2 < MaxOpenDelay ? openDelay * 2 : MaxOpenDelay;
            }
            // Taken after opening, so that no change falls between this picture and duplication.
            return NativeDesktop.Capture();
        }
        var update = duplication.Wait(milliseconds);
        capturedAt = clock.Elapsed;
        if (update == ScreenUpdate.Unchanged) return null;
        byte[]? frame = null;
        if (update == ScreenUpdate.Changed && duplication.Read((pixels, stride) => frame = Encode(pixels, stride)))
        {
            openDelay = MinOpenDelay;
            Duplicated = true;
            return frame;
        }
        Duplicated = false;
        CloseDuplication();
        return NativeDesktop.Capture();
    }

    private byte[] Encode(byte* pixels, int stride)
    {
        var size = NativeDesktop.FrameSize(duplication!.Size);
        scaler ??= new FrameScaler(duplication.Size, size);
        scaled ??= new Bitmap(size.Width, size.Height, PixelFormat.Format32bppRgb);
        var data = scaled.LockBits(new Rectangle(Point.Empty, size), ImageLockMode.WriteOnly, scaled.PixelFormat);
        try { scaler.Scale(pixels, stride, (byte*)data.Scan0, data.Stride); }
        finally { scaled.UnlockBits(data); }
        return NativeDesktop.EncodeJpeg(scaled);
    }

    private void CloseDuplication()
    {
        duplication?.Dispose(); duplication = null;
        scaled?.Dispose(); scaled = null;
        scaler = null;
    }

    public void Dispose()
    {
        CloseDuplication();
        timer.Dispose();
    }
}

// Ordinary Windows waits end on a 15.6 ms tick, which is nearly a whole frame at 60 per second.
internal sealed class FrameTimer : WaitHandle
{
    private const uint HighResolution = 0x2, AllAccess = 0x1F0003;
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeWaitHandle CreateWaitableTimerEx(IntPtr attributes, string? name, uint flags, uint access);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetWaitableTimer(SafeWaitHandle timer, in long dueTime, int period, IntPtr routine, IntPtr argument, [MarshalAs(UnmanagedType.Bool)] bool resume);

    internal FrameTimer()
    {
        var handle = CreateWaitableTimerEx(IntPtr.Zero, null, HighResolution, AllAccess);
        // Windows 10 before version 1803 only offers the ordinary resolution.
        if (handle.IsInvalid) handle = CreateWaitableTimerEx(IntPtr.Zero, null, 0, AllAccess);
        if (handle.IsInvalid) throw new Win32Exception();
        SafeWaitHandle = handle;
    }

    // Returns early on cancellation.
    internal void Wait(TimeSpan time, CancellationToken cancellation)
    {
        if (time <= TimeSpan.Zero) return;
        // A negative due time is relative, in the 100 ns units TimeSpan uses as well.
        if (!SetWaitableTimer(SafeWaitHandle, -time.Ticks, 0, IntPtr.Zero, IntPtr.Zero, false)) throw new Win32Exception();
        WaitAny([this, cancellation.WaitHandle]);
    }
}
