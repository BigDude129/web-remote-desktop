using System.Runtime.InteropServices;

namespace DeskLink.Agent;

internal static class SelfTest
{
    internal static int Run(bool skipCapture = false)
    {
        try
        {
            Check(Marshal.SizeOf<NativeDesktop.Input>() == (IntPtr.Size == 8 ? 40 : 28), "Win32 INPUT ABI");
            Check(NativeDesktop.Key("KeyA", true).Data.Keyboard.VirtualKey == 0x41, "Letter mapping");
            Check(NativeDesktop.Key("ControlRight", false).Data.Keyboard.Flags == 3, "Extended key release");
            Check(NativeDesktop.Key("Lang1", true).Data.Keyboard.VirtualKey == 0x15, "Korean language key");
            Check(NativeDesktop.Key("ShiftLeft", true).Data.Keyboard.Scan == 0x2A && NativeDesktop.Key("ShiftRight", true).Data.Keyboard.Scan == 0x36 && NativeDesktop.Key("ShiftLeft", true).Data.Keyboard.Flags == 8 && NativeDesktop.Key("ShiftRight", false).Data.Keyboard.Flags == 10, "Physical Shift press and release scan codes");
            var topLeft = NativeDesktop.AbsoluteMove(0, 0);
            var bottomRight = NativeDesktop.AbsoluteMove(1, 1);
            var center = NativeDesktop.AbsoluteMove(0.5, 0.5);
            Check(topLeft.Type == 0 && topLeft.Data.Mouse.Flags == 0x8001 && topLeft.Data.Mouse.Dx == 0 && topLeft.Data.Mouse.Dy == 0 &&
                bottomRight.Data.Mouse.Dx == 65535 && bottomRight.Data.Mouse.Dy == 65535 && center.Data.Mouse.Dx == 32768, "Primary monitor absolute mouse coordinates");
            foreach (var invalid in new[] { double.NaN, double.PositiveInfinity, -0.1, 1.1 })
            {
                var invalidMoveRejected = false;
                try { NativeDesktop.AbsoluteMove(invalid, 0); } catch (InvalidDataException) { invalidMoveRejected = true; }
                Check(invalidMoveRejected, "Reject invalid mouse coordinate");
            }
            var unicode = NativeDesktop.Unicode("한글🙂");
            Check(unicode.Length == 8 && unicode[0].Data.Keyboard.Scan == '한' && unicode[1].Data.Keyboard.Flags == 6, "UTF-16 Unicode pairs");
            Check(AgentClient.ValidateServer("http://localhost:3000").IsLoopback, "Loopback development");
            Check(AgentClient.ValidateServer("https://remote.example.com").Scheme == "https", "HTTPS server");
            var rejected = false;
            try { AgentClient.ValidateServer("http://192.0.2.1:3000"); } catch (InvalidOperationException) { rejected = true; }
            Check(rejected, "Reject remote plaintext HTTP");
            Check(ScalesLikeReference(), "Frame scaling matches plain bilinear arithmetic");
            SignInTest.Run(Check);
            if (!skipCapture && NativeDesktop.DesktopAvailable())
            {
                var frame = NativeDesktop.Capture();
                using var image = Image.FromStream(new MemoryStream(frame));
                Check(frame[0] == 0xff && frame[1] == 0xd8 && frame.Length <= 2 * 1024 * 1024 && image.Width <= 1600 && image.Height <= 900, "Live JPEG capture (memory only)");
                var duplicating = false;
                using (var screen = new ScreenStream())
                {
                    for (var i = 0; i < 4; i++)
                    {
                        // Two pictures come from GDI, the following ones from duplication if it is available.
                        using var next = Image.FromStream(new MemoryStream(screen.Next(ScreenStream.MaxFrameRate, TimeSpan.FromMilliseconds(200), CancellationToken.None)));
                        Check(next.Size == image.Size, $"Screen stream picture {i + 1} (memory only)");
                        duplicating |= screen.Duplicating;
                    }
                    if (duplicating) CompareWithGdi(screen);
                }
                if (duplicating)
                {
                    // Windows lets a process duplicate a monitor only once, so a leak shows up here.
                    using var again = DesktopDuplication.TryOpen();
                    Check(again is not null, "Desktop Duplication opens again after it was closed");
                }
                else Console.WriteLine("SKIP: Desktop Duplication is unavailable here; verified the slower GDI fallback.");
            }
            else Console.WriteLine(skipCapture ? "SKIP: live capture explicitly disabled on this CI host." : "SKIP: live capture requires an unlocked interactive desktop.");
            Console.WriteLine("Agent self-test passed. No OS input was injected.");
            return 0;
        }
        catch (Exception error) { Console.Error.WriteLine($"Self-test failed: {error.GetType().Name}: {error.Message}"); return 1; }
    }

    // The pictures a session sends must look the same whichever way the screen was read.
    private static void CompareWithGdi(ScreenStream screen)
    {
        using var dot = new Dot();
        dot.Show();
        // Looks again if something moved between the two captures. A wrong picture stays wrong.
        var difference = 255;
        for (var i = 0; i < 20 && difference > 2; i++)
        {
            dot.BackColor = i % 2 == 0 ? Color.Gray : Color.DarkGray;
            Application.DoEvents();
            var picture = screen.Next(ScreenStream.MaxFrameRate, TimeSpan.FromMilliseconds(200), CancellationToken.None);
            // Comparing two pictures from GDI would prove nothing.
            if (screen.Duplicated) difference = Difference(picture, NativeDesktop.Capture());
        }
        Check(difference <= 2, $"Desktop Duplication shows the same picture as GDI (mean difference {difference} of 255, memory only)");
    }

    private static int Difference(byte[] left, byte[] right)
    {
        using var first = Thumbnail(left);
        using var second = Thumbnail(right);
        var difference = 0;
        for (var y = 0; y < first.Height; y++)
            for (var x = 0; x < first.Width; x++)
            {
                var (a, b) = (first.GetPixel(x, y), second.GetPixel(x, y));
                difference += Math.Abs(a.R - b.R) + Math.Abs(a.G - b.G) + Math.Abs(a.B - b.B);
            }
        return difference / (first.Width * first.Height * 3);
    }

    private static Bitmap Thumbnail(byte[] jpeg)
    {
        using var image = Image.FromStream(new MemoryStream(jpeg));
        return new Bitmap(image, 32, 18);
    }

    // Four pixels in the corner of the screen. Windows only hands out a picture once something changed.
    private sealed class Dot : Form
    {
        internal Dot() { FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; StartPosition = FormStartPosition.Manual; MinimumSize = Size = new Size(4, 4); }
        protected override bool ShowWithoutActivation => true;
        protected override CreateParams CreateParams
        {
            get { var value = base.CreateParams; value.ExStyle |= 0x08000000 | 0x00000080 | 0x00000008; return value; } // No activation, tool window, topmost.
        }
    }

    // Noise shows any wrong neighbour or weight. Rows end in padding like those of a mapped GPU
    // texture, and the widths leave different remainders after the vector instructions.
    private static unsafe bool ScalesLikeReference()
    {
        var random = new Random(1);
        foreach (var (source, target) in new[] { (new Size(384, 216), new Size(320, 180)), (new Size(67, 35), new Size(40, 21)), (new Size(9, 7), new Size(9, 7)), (new Size(2, 2), new Size(1, 1)) })
        {
            var stride = source.Width + 5;
            var pixels = new uint[stride * source.Height];
            random.NextBytes(MemoryMarshal.AsBytes(pixels.AsSpan()));
            var scaled = new uint[target.Width * target.Height];
            fixed (uint* from = pixels, to = scaled)
                new FrameScaler(source, target).Scale((byte*)from, stride * 4, (byte*)to, target.Width * 4);
            for (var y = 0; y < target.Height; y++)
                for (var x = 0; x < target.Width; x++)
                {
                    var column = Math.Clamp((x + 0.5) * source.Width / target.Width - 0.5, 0, source.Width - 1);
                    var row = Math.Clamp((y + 0.5) * source.Height / target.Height - 0.5, 0, source.Height - 1);
                    int left = Math.Min((int)column, source.Width - 2), top = Math.Min((int)row, source.Height - 2);
                    double right = column - left, bottom = row - top;
                    for (var channel = 0; channel < 32; channel += 8)
                    {
                        double At(int dx, int dy) => pixels[(top + dy) * stride + left + dx] >> channel & 0xFF;
                        var expected = (At(0, 0) * (1 - right) + At(1, 0) * right) * (1 - bottom) + (At(0, 1) * (1 - right) + At(1, 1) * right) * bottom;
                        if (Math.Abs((scaled[y * target.Width + x] >> channel & 0xFF) - expected) > 2) return false;
                    }
                }
        }
        return true;
    }

    private static void Check(bool condition, string description)
    {
        if (!condition) throw new InvalidOperationException(description);
        Console.WriteLine($"PASS: {description}");
    }
}
