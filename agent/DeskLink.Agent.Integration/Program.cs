using System.Runtime.InteropServices;
using System.Text.Json;
using DeskLink.Agent;

Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
using var input = JsonDocument.Parse(Console.ReadLine() ?? throw new InvalidOperationException("Test input required"));
var data = input.RootElement;
var origin = AgentClient.ValidateServer(data.GetProperty("origin").GetString()!);
if (!origin.IsLoopback) throw new InvalidOperationException("Integration tests are loopback-only.");
// Tells the test how fast this PC can be. Closed again, because a process may only open one.
using (var duplication = DesktopDuplication.TryOpen()) Console.WriteLine(duplication is null ? "GDI" : "DUPLICATION");
using var client = new AgentClient();
client.Status += message => { if (message.StartsWith("온라인")) Console.WriteLine("ONLINE"); };
client.SignedOut += () => Console.WriteLine("SIGNED_OUT");
await client.LoginAsync(origin.ToString(), data.GetProperty("username").GetString()!, data.GetProperty("password").GetString()!, "Native integration fixture", CancellationToken.None);
var finished = Task.Run(() =>
{
    MovingWindow? window = null;
    while (Console.ReadLine() is "ANIMATE") window ??= MovingWindow.Open();
    window?.Stop();
});
await Task.WhenAny(finished, Task.Delay(TimeSpan.FromSeconds(60)));
await client.LogoutAsync();
Console.WriteLine("STOPPED");

// Changes a corner of the screen on every refresh, so that frame rates can be measured. It never
// takes the focus from the person using this PC.
internal sealed class MovingWindow : Form
{
    [DllImport("dwmapi.dll")] private static extern int DwmFlush();
    private volatile bool running = true;
    private int step;

    private MovingWindow()
    {
        FormBorderStyle = FormBorderStyle.None; StartPosition = FormStartPosition.Manual; ShowInTaskbar = false; DoubleBuffered = true;
        var area = Screen.PrimaryScreen!.WorkingArea;
        Bounds = new Rectangle(area.Right - 500, area.Bottom - 290, 480, 270);
    }

    internal static MovingWindow Open()
    {
        var shown = new TaskCompletionSource<MovingWindow>();
        var thread = new Thread(() =>
        {
            var window = new MovingWindow();
            window.Shown += (_, _) => shown.SetResult(window);
            Application.Run(window);
        }) { IsBackground = true };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        var result = shown.Task.Result;
        new Thread(() => { while (result.running) { DwmFlush(); result.Invoke(result.Refresh); } result.Invoke(result.Close); }) { IsBackground = true }.Start();
        return result;
    }

    internal void Stop() => running = false;
    protected override bool ShowWithoutActivation => true;
    protected override CreateParams CreateParams
    {
        get { var value = base.CreateParams; value.ExStyle |= 0x08000000 | 0x00000080 | 0x00000008; return value; } // No activation, tool window, topmost.
    }
    protected override void OnPaint(PaintEventArgs args)
    {
        step++;
        args.Graphics.Clear(Color.MidnightBlue);
        for (var i = 0; i < 8; i++) args.Graphics.FillRectangle(Brushes.MediumAquamarine, (step * (3 + i) + i * 60) % 480, i * 34, 50, 30);
    }
}
