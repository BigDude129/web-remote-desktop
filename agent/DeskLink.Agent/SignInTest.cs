using Microsoft.Win32;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Text;

namespace DeskLink.Agent;

// Locking Windows or closing the window must win over a sign-in that is still under way. The window
// is never shown, and the server is a stand-in on this PC that answers the sign-in when told to.
internal static class SignInTest
{
    private const uint QueryEndSession = 0x11;

    [DllImport("user32.dll", EntryPoint = "SendMessageW")]
    private static extern nint SendMessage(nint window, uint message, nint wParam, nint lParam);

    internal static void Run(Action<bool, string> check)
    {
        using (var test = new Attempt())
        {
            test.Answer();
            test.Pump(() => test.Online);
            check(test.Online, "Sign-in goes online when nothing interrupts it");
            // Asks this window only; Windows itself is not told to do anything.
            check(SendMessage(test.Form.Handle, QueryEndSession, 0, 0) != 0, "The agent does not hold up a Windows shutdown");
            test.Pump(() => test.LoggedOut > 0 && test.Ended);
            check(test.LoggedOut > 0 && test.Ended && !test.Form.IsDisposed, "The agent is signed out if the shutdown is called off");
        }
        using (var test = new Attempt())
        {
            test.Lock();
            test.Pump(() => test.Ended);
            test.Answer();
            test.Pump(() => test.Connections > 0, 500);
            check(test.Ended && test.Connections == 0, "Locking Windows cancels a sign-in that is waiting for the server");
        }
        using (var test = new Attempt())
        {
            test.Answer();
            test.Pump(() => test.Online);
            test.Lock();
            test.Pump(() => test.LoggedOut > 0 && test.Ended);
            check(test.LoggedOut > 0 && test.Ended, "Locking Windows signs out an agent that is online");
        }
        using (var test = new Attempt())
        {
            test.Form.Close();
            test.Pump(() => test.Form.IsDisposed);
            test.Answer();
            test.Pump(() => test.Connections > 0, 500);
            check(test.Form.IsDisposed && test.Connections == 0, "Closing the window during a sign-in cancels it and closes");
        }
        using (var test = new Attempt())
        {
            test.Answer();
            // The answer is here, but the window has not handled it yet when it is closed.
            Thread.Sleep(300);
            test.Form.Close();
            test.Pump(() => test.Form.IsDisposed);
            check(test.Form.IsDisposed && test.Connections == 0, "A sign-in cancelled after the server's answer never connects");
        }
        foreach (var version in new[] { "2", "99999999999" })
        {
            using var test = new Attempt(version: version);
            test.Answer();
            test.Pump(() => test.Connections > 0 && test.Ended);
            // A second attempt would follow after one second.
            test.Pump(() => test.Connections > 1, 1500);
            check(test.Connections == 1 && test.Ended, $"Protocol version {version} ends the sign-in instead of trying again");
        }
        using (var test = new Attempt(version: "1,\"type\":\"start\",\"sessionId\":\"x\""))
        {
            test.Answer();
            test.Pump(() => test.Connections > 0 && test.Ended);
            test.Pump(() => test.Connections > 1, 1500);
            check(test.Connections == 1 && test.Ended, "A malformed server message ends the sign-in instead of trying again");
        }
        foreach (var login in new[] { "{\"token\":null}", "[]", "<html></html>" })
        {
            using var test = new Attempt(login);
            test.Answer();
            test.Pump(() => test.Ended);
            check(test.Ended && test.Connections == 0 && test.Status.Contains("DeskLink 서버"), $"Reject {login} as a sign-in answer");
        }
    }

    private sealed class Attempt : IDisposable
    {
        private readonly HttpListener server = new();
        private readonly TaskCompletionSource answer = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly string login, version;
        private int connections, loggedOut, asked;

        internal AgentForm Form { get; } = new();
        internal int Connections => Volatile.Read(ref connections);
        internal int LoggedOut => Volatile.Read(ref loggedOut);
        internal bool Ended => Field("AllowRemote").Enabled;
        internal string Status => Field("ConnectionStatus").Text;
        internal bool Online => Status.StartsWith("온라인");

        internal Attempt(string login = "{\"token\":\"self-test\"}", string version = "1")
        {
            (this.login, this.version) = (login, version);
            using (var probe = new TcpListener(IPAddress.Loopback, 0))
            {
                probe.Start();
                server.Prefixes.Add($"http://localhost:{((IPEndPoint)probe.LocalEndpoint).Port}/");
            }
            server.Start();
            _ = Task.Run(ServeAsync);
            _ = Form.Handle;
            Field("ServerAddress").Text = server.Prefixes.First();
            Field("Username").Text = "self-test"; Field("Password").Text = "self-test";
            Form.LoginClicked(null, EventArgs.Empty);
            Pump(() => Volatile.Read(ref asked) > 0);
            if (asked == 0) throw new InvalidOperationException("The sign-in did not reach the stand-in server");
        }

        internal void Answer() => answer.TrySetResult();

        internal void Lock() => Form.SessionSwitched(this, new SessionSwitchEventArgs(SessionSwitchReason.SessionLock));

        internal void Pump(Func<bool> done, int milliseconds = 10_000)
        {
            for (var clock = Stopwatch.StartNew(); !done() && clock.ElapsedMilliseconds < milliseconds; Thread.Sleep(5)) Application.DoEvents();
        }

        private Control Field(string name) => Form.Controls.Find(name, true)[0];

        private async Task ServeAsync()
        {
            try
            {
                while (true) _ = RespondAsync(await server.GetContextAsync());
            }
            catch (Exception error) when (error is HttpListenerException or ObjectDisposedException) { }
        }

        private async Task RespondAsync(HttpListenerContext context)
        {
            try
            {
                var path = context.Request.Url!.AbsolutePath;
                if (path == "/ws/agent")
                {
                    Interlocked.Increment(ref connections);
                    var socket = (await context.AcceptWebSocketAsync(null)).WebSocket;
                    await socket.SendAsync(Encoding.UTF8.GetBytes($"{{\"type\":\"welcome\",\"protocolVersion\":{version}}}"), WebSocketMessageType.Text, true, default);
                    await socket.ReceiveAsync(new byte[16], default);
                    return;
                }
                if (path == "/api/agent/logout") Interlocked.Increment(ref loggedOut);
                if (path == "/api/agent/login")
                {
                    Interlocked.Increment(ref asked);
                    await answer.Task;
                }
                context.Response.OutputStream.Write(Encoding.UTF8.GetBytes(path == "/api/agent/login" ? login : "{\"available\":false}"));
                context.Response.Close();
            }
            // The agent has gone away, as it should when the sign-in is cancelled.
            catch (Exception error) when (error is HttpListenerException or ObjectDisposedException or InvalidOperationException or WebSocketException) { }
        }

        public void Dispose()
        {
            answer.TrySetResult();
            if (!Form.IsDisposed) { Form.Close(); Pump(() => Form.IsDisposed); }
            server.Close();
        }
    }
}
