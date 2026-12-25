using System.Runtime.CompilerServices;
using System.Runtime.Intrinsics;

namespace DeskLink.Agent;

// Bilinear scaling of 32-bit pixels, about 2 ms from 1920x1080 to 1600x900. GDI+ takes 12 ms.
internal sealed unsafe class FrameScaler
{
    private readonly Size source, target;
    private readonly int[] columns;
    private readonly uint[] weights;
    private readonly uint[][] rows;

    internal FrameScaler(Size source, Size target)
    {
        if (source.Width < 2 || source.Height < 2) throw new InvalidOperationException("capture_failed");
        this.source = source;
        this.target = target;
        columns = new int[target.Width];
        weights = new uint[target.Width];
        for (var x = 0; x < target.Width; x++) (columns[x], weights[x]) = Sample(x, source.Width, target.Width);
        rows = new uint[Math.Clamp(Environment.ProcessorCount, 1, 4)][];
        for (var slice = 0; slice < rows.Length; slice++) rows[slice] = new uint[source.Width];
    }

    // The first of two neighbouring source pixels and the weight of the second, out of 256.
    private static (int First, uint Weight) Sample(int index, int source, int target)
    {
        var position = Math.Clamp((index + 0.5) * source / target - 0.5, 0, source - 1);
        var first = Math.Min((int)position, source - 2);
        return (first, (uint)Math.Round((position - first) * 256));
    }

    internal void Scale(byte* from, int fromStride, byte* to, int toStride) =>
        Parallel.For(0, rows.Length, slice => ScaleSlice(from, fromStride, to, toStride, slice));

    [MethodImpl(MethodImplOptions.AggressiveOptimization)]
    private void ScaleSlice(byte* from, int fromStride, byte* to, int toStride, int slice)
    {
        var end = target.Height * (slice + 1) / rows.Length;
        fixed (uint* row = rows[slice], weight = weights)
        fixed (int* column = columns)
            for (var y = target.Height * slice / rows.Length; y < end; y++)
            {
                var (top, bottomWeight) = Sample(y, source.Height, target.Height);
                var line = from + (long)top * fromStride;
                Blend(line, line + fromStride, bottomWeight, (byte*)row, source.Width * 4);
                var output = (uint*)(to + (long)y * toStride);
                for (var x = 0; x < target.Width; x++)
                {
                    // Two channels per multiplication; no product leaves its 16 bits.
                    uint left = row[column[x]], right = row[column[x] + 1], b = weight[x], a = 256 - b;
                    output[x] = (((left & 0xFF00FF) * a + (right & 0xFF00FF) * b + 0x800080) >> 8 & 0xFF00FF) |
                        (((left >> 8 & 0xFF00FF) * a + (right >> 8 & 0xFF00FF) * b + 0x800080) & 0xFF00FF00);
                }
            }
    }

    [MethodImpl(MethodImplOptions.AggressiveOptimization)]
    private static void Blend(byte* top, byte* bottom, uint weight, byte* output, int length)
    {
        var a = Vector256.Create((ushort)(256 - weight));
        var b = Vector256.Create((ushort)weight);
        var half = Vector256.Create((ushort)128);
        var i = 0;
        for (; i <= length - Vector256<byte>.Count; i += Vector256<byte>.Count)
        {
            var (topLow, topHigh) = Vector256.Widen(Vector256.Load(top + i));
            var (bottomLow, bottomHigh) = Vector256.Widen(Vector256.Load(bottom + i));
            Vector256.Narrow((topLow * a + bottomLow * b + half) >>> 8, (topHigh * a + bottomHigh * b + half) >>> 8).Store(output + i);
        }
        for (; i < length; i++) output[i] = (byte)((top[i] * (256 - weight) + bottom[i] * weight + 128) >> 8);
    }
}
