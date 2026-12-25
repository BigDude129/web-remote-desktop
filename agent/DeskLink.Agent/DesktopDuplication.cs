using System.Runtime.InteropServices;

namespace DeskLink.Agent;

internal enum ScreenUpdate { Changed, Unchanged, Lost }

// Reads the primary monitor through DXGI Desktop Duplication. It reports when the picture changed
// and takes about 2 ms per frame, where copying the screen through GDI takes 20 to 35 ms.
// Methods are called through their vtable slot in dxgi.h, dxgi1_2.h and d3d11.h, which keeps the
// agent free of additional packages.
internal sealed unsafe class DesktopDuplication : IDisposable
{
    internal delegate void PixelReader(byte* pixels, int stride);

    [StructLayout(LayoutKind.Sequential)]
    private struct OutputDescription
    {
        public fixed char DeviceName[32];
        public int Left, Top, Right, Bottom, Attached, Rotation;
        public IntPtr Monitor;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct FrameInfo
    {
        public long LastPresentTime, LastMouseUpdateTime;
        public uint AccumulatedFrames;
        public int RectsCoalesced, ProtectedContentMaskedOut, PointerX, PointerY, PointerVisible;
        public uint TotalMetadataBufferSize, PointerShapeBufferSize;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct TextureDescription
    {
        public uint Width, Height, MipLevels, ArraySize, Format, SampleCount, SampleQuality, Usage, BindFlags, CpuAccessFlags, MiscFlags;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct MappedTexture { public byte* Pixels; public uint RowPitch, DepthPitch; }

    private static readonly Guid FactoryId = new("770aae78-f26f-4dba-a829-253c83d1b387");
    private static readonly Guid Output1Id = new("00cddea8-939b-4b83-a340-a685226666cc");
    private static readonly Guid Texture2DId = new("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
    private const int EnumAdapters1 = 12, EnumOutputs = 7, GetOutputDescription = 7, DuplicateOutput = 22;
    private const int AcquireNextFrame = 8, ReleaseFrame = 14;
    private const int CreateTexture2D = 5, GetTextureDescription = 10, Map = 14, Unmap = 15, CopyResource = 47;
    private const int WaitTimeout = unchecked((int)0x887A0027);
    private const uint Bgra = 87, Staging = 3, CpuRead = 0x20000;

    // The agent runs from an ordinary folder, so never load a DLL that was placed next to it.
    [DllImport("dxgi.dll"), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int CreateDXGIFactory1(in Guid id, out IntPtr factory);
    [DllImport("d3d11.dll"), DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
    private static extern int D3D11CreateDevice(IntPtr adapter, int driverType, IntPtr software, uint flags, IntPtr featureLevels, uint featureLevelCount, uint sdkVersion, out IntPtr device, IntPtr featureLevel, out IntPtr context);
    [DllImport("user32.dll")] private static extern IntPtr MonitorFromPoint(Point point, uint flags);

    private IntPtr device, context, duplication, staging, monitor;

    // Known after the first change.
    internal Size Size { get; private set; }

    // Null where duplication is not available, for example on a rotated monitor or in some VMs.
    // Takes about a quarter of a second, nearly all of it to create the device.
    internal static DesktopDuplication? TryOpen()
    {
        if (CreateDXGIFactory1(in FactoryId, out var factory) < 0) return null;
        try
        {
            for (uint adapterIndex = 0; ; adapterIndex++)
            {
                IntPtr adapter;
                if (((delegate* unmanaged<IntPtr, uint, IntPtr*, int>)Slot(factory, EnumAdapters1))(factory, adapterIndex, &adapter) < 0) return null;
                try
                {
                    for (uint outputIndex = 0; ; outputIndex++)
                    {
                        IntPtr output;
                        if (((delegate* unmanaged<IntPtr, uint, IntPtr*, int>)Slot(adapter, EnumOutputs))(adapter, outputIndex, &output) < 0) break;
                        try { if (IsUprightPrimary(output, out var monitor)) return Open(adapter, output, monitor); }
                        finally { Marshal.Release(output); }
                    }
                }
                finally { Marshal.Release(adapter); }
            }
        }
        finally { Marshal.Release(factory); }
    }

    // Windows always places the primary monitor at the origin of the desktop.
    private static bool IsUprightPrimary(IntPtr output, out IntPtr monitor)
    {
        OutputDescription description;
        var known = ((delegate* unmanaged<IntPtr, OutputDescription*, int>)Slot(output, GetOutputDescription))(output, &description) >= 0;
        monitor = description.Monitor;
        return known && description is { Attached: not 0, Left: 0, Top: 0, Rotation: <= 1 };
    }

    private static DesktopDuplication? Open(IntPtr adapter, IntPtr output, IntPtr monitor)
    {
        var result = new DesktopDuplication { monitor = monitor };
        if (D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, 7, out result.device, IntPtr.Zero, out result.context) >= 0 &&
            Marshal.QueryInterface(output, in Output1Id, out var output1) >= 0)
        {
            IntPtr duplication;
            var status = ((delegate* unmanaged<IntPtr, IntPtr, IntPtr*, int>)Slot(output1, DuplicateOutput))(output1, result.device, &duplication);
            Marshal.Release(output1);
            if (status >= 0)
            {
                result.duplication = duplication;
                return result;
            }
        }
        result.Dispose();
        return null;
    }

    // Changes made between two calls accumulate: a slow caller still gets the newest picture.
    internal ScreenUpdate Wait(int milliseconds)
    {
        // Input goes to the primary monitor, so never show another one after the user switched them.
        if (MonitorFromPoint(Point.Empty, 1) != monitor) return ScreenUpdate.Lost;
        FrameInfo info;
        IntPtr resource;
        var status = ((delegate* unmanaged<IntPtr, uint, FrameInfo*, IntPtr*, int>)Slot(duplication, AcquireNextFrame))(duplication, (uint)milliseconds, &info, &resource);
        if (status == WaitTimeout) return ScreenUpdate.Unchanged;
        if (status < 0) return ScreenUpdate.Lost;
        try
        {
            if (info.LastPresentTime == 0) return ScreenUpdate.Unchanged; // Only the pointer moved.
            return Copy(resource) ? ScreenUpdate.Changed : ScreenUpdate.Lost;
        }
        finally
        {
            Marshal.Release(resource);
            ((delegate* unmanaged<IntPtr, int>)Slot(duplication, ReleaseFrame))(duplication);
        }
    }

    private bool Copy(IntPtr resource)
    {
        if (Marshal.QueryInterface(resource, in Texture2DId, out var texture) < 0) return false;
        try
        {
            if (staging == IntPtr.Zero)
            {
                TextureDescription description;
                ((delegate* unmanaged<IntPtr, TextureDescription*, void>)Slot(texture, GetTextureDescription))(texture, &description);
                if (description.Format != Bgra) return false;
                Size = new Size((int)description.Width, (int)description.Height);
                description = new TextureDescription { Width = description.Width, Height = description.Height, MipLevels = 1, ArraySize = 1, Format = Bgra, SampleCount = 1, Usage = Staging, CpuAccessFlags = CpuRead };
                IntPtr created;
                if (((delegate* unmanaged<IntPtr, TextureDescription*, IntPtr, IntPtr*, int>)Slot(device, CreateTexture2D))(device, &description, IntPtr.Zero, &created) < 0) return false;
                staging = created;
            }
            ((delegate* unmanaged<IntPtr, IntPtr, IntPtr, void>)Slot(context, CopyResource))(context, staging, texture);
            return true;
        }
        finally { Marshal.Release(texture); }
    }

    // Lends the 32-bit BGRA pixels of the last change to the reader. False if the GPU was lost.
    internal bool Read(PixelReader reader)
    {
        MappedTexture mapped;
        if (((delegate* unmanaged<IntPtr, IntPtr, uint, int, uint, MappedTexture*, int>)Slot(context, Map))(context, staging, 0, 1, 0, &mapped) < 0) return false;
        try { reader(mapped.Pixels, (int)mapped.RowPitch); }
        finally { ((delegate* unmanaged<IntPtr, IntPtr, uint, void>)Slot(context, Unmap))(context, staging, 0); }
        return true;
    }

    private static void* Slot(IntPtr instance, int index) => (*(void***)instance)[index];

    private static void Release(ref IntPtr instance)
    {
        if (instance != IntPtr.Zero) Marshal.Release(instance);
        instance = IntPtr.Zero;
    }

    public void Dispose()
    {
        Release(ref staging);
        Release(ref duplication);
        Release(ref context);
        Release(ref device);
    }
}
