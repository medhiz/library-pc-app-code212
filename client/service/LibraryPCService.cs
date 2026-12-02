// Library PC – Windows service host and native helpers.
// Compiled with the C# compiler that ships with .NET Framework 4.x (present on every Windows 10/11):
//   powershell -File build-service.ps1
//
// Modes:
//   (started by the Service Control Manager)  run as the "LibraryPC" service under LocalSystem:
//                                             starts the Node agent (Electron in Node mode) and restarts it if it exits.
//   --console                                 same, in a console window (debugging).
//   --session                                 print the active console session as JSON: {"id":1,"user":"Patron","domain":"PC-047"}
//   --launch <sessionId> <exe> [args…]        start <exe> on that session's interactive desktop as the signed-in user
//                                             (needs LocalSystem), print "pid <n>", wait for it, return its exit code.
//   --logoff <sessionId>                      log that Windows session off.
//   --keyblock [--parent <pid>]               block Win keys, Alt+Tab, Alt+Esc, Ctrl+Esc, Alt+F4, Ctrl+Shift+Esc
//                                             until the parent process exits or stdin closes.
//   --input [--parent <pid>]                  remote control from the dashboard: reads one command per line on stdin and
//                                             replays it with SendInput on this desktop (started by the lock UI, as the patron):
//                                               M <x> <y>   move to x,y (0..1 of the primary screen)
//                                               D <b> / U <b>   button down/up (0 left, 1 middle, 2 right)
//                                               W <delta>   wheel (120 = one notch up)
//                                               K <vk> <1|0>    virtual key down/up
//                                               T <hex> …   type Unicode characters (code points in hex)
//   --devices                                 print the connected peripherals of the watched kinds as JSON
//                                             [{"cls":"Keyboard","name":"…","id":"USB\\VID_…"}] (read-only)
//   --apps                                    print the programs with a visible window on this desktop as JSON
//                                             [{"exe":"WINWORD.EXE","name":"Microsoft Word","front":true}] – names only,
//                                             never window titles (run by the lock UI, as the patron, when the library turned it on)
//   --accounts                                local accounts as JSON [{"name","sid","enabled","admin"}] (service, as SYSTEM)
//   --account-events <unixMs>                 account changes since then from the Security log as JSON:
//                                             4720 created, 4722 enabled, 4723 password changed, 4724 password reset,
//                                             4725 disabled, 4726 deleted, 4732 added to a group – with who did it
//   --set-password <account>                  set that local account's password, read from stdin (never on the command line)
// Options for the service modes: --node "<path to Library PC.exe>" --agent "<path to agent.js>"

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Library PC Service")]
[assembly: System.Reflection.AssemblyProduct("Library PC")]
[assembly: System.Reflection.AssemblyDescription("Library PC session service")]
[assembly: System.Reflection.AssemblyVersion("1.16.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("1.16.0.0")]

namespace LibraryPC
{
    static class Program
    {
        public static string NodeExe;
        public static string AgentScript;

        static int Main(string[] args)
        {
            var rest = new List<string>();
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--node" && i + 1 < args.Length) { NodeExe = args[++i]; continue; }
                if (args[i] == "--agent" && i + 1 < args.Length) { AgentScript = args[++i]; continue; }
                rest.Add(args[i]);
            }
            ResolveDefaults();
            try
            {
                if (rest.Count > 0)
                {
                    switch (rest[0])
                    {
                        case "--session": return Win.PrintSession();
                        case "--launch": return Win.Launch(int.Parse(rest[1]), rest[2], JoinArgs(rest, 3));
                        case "--logoff": return Win.Logoff(int.Parse(rest[1]));
                        case "--keyblock": return KeyBlocker.Run(rest);
                        case "--input": return InputInjector.Run(rest);
                        case "--devices": return Devices.Print();
                        case "--device-watch": return Devices.Watch();
                        case "--apps": return Apps.Print();
                        case "--accounts": return Accounts.List();
                        case "--account-events": return Accounts.Events(rest.Count > 1 ? long.Parse(rest[1]) : 0);
                        case "--set-password": return Accounts.SetPassword(rest[1]);
                        case "--protect": return Protector.Run(rest);
                        case "--tcp-pid": return TcpOwner.PrintPid(int.Parse(rest[1]), int.Parse(rest[2]));
                        case "--verify-windows": return WindowsAuth.Verify(rest);
                        case "--file-info": return FileInspector.Print(rest[1]);
                        case "--run-elevated": return Win.RunElevated(int.Parse(rest[1]), rest[2], rest[3], JoinArgs(rest, 4));
                        case "--console":
                            var host = new AgentHost();
                            host.Start();
                            Console.WriteLine("Agent running. Press Enter to stop.");
                            Console.ReadLine();
                            host.Stop();
                            return 0;
                    }
                }
                ServiceBase.Run(new LibraryPCService());
                return 0;
            }
            catch (Exception e)
            {
                Console.Error.WriteLine(e.ToString());
                return 1;
            }
        }

        static void ResolveDefaults()
        {
            // Installed layout (electron-builder):  <dir>\Library PC.exe,  <dir>\resources\LibraryPCService.exe,  <dir>\resources\app\src\service\agent.js
            string here = AppDomain.CurrentDomain.BaseDirectory;
            if (NodeExe == null)
            {
                foreach (var c in new[] { Path.Combine(here, "..", "Library PC.exe"), Path.Combine(here, "Library PC.exe") })
                    if (File.Exists(c)) { NodeExe = Path.GetFullPath(c); break; }
            }
            if (AgentScript == null)
            {
                // electron-builder layout (resources\LibraryPCService.exe), MSI layout (service\LibraryPCService.exe), dev checkout
                foreach (var c in new[] { Path.Combine(here, "app", "src", "service", "agent.js"), Path.Combine(here, "..", "resources", "app", "src", "service", "agent.js"), Path.Combine(here, "..", "src", "service", "agent.js") })
                    if (File.Exists(c)) { AgentScript = Path.GetFullPath(c); break; }
            }
        }

        public static string Quote(string s)
        {
            if (s.Length > 0 && s.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return s;
            return "\"" + s.Replace("\"", "\\\"") + "\"";
        }

        static string JoinArgs(List<string> a, int from)
        {
            var sb = new StringBuilder();
            for (int i = from; i < a.Count; i++) { if (sb.Length > 0) sb.Append(' '); sb.Append(Quote(a[i])); }
            return sb.ToString();
        }
    }

    // ------------------------------------------------------------------ service
    class LibraryPCService : ServiceBase
    {
        AgentHost host;
        public LibraryPCService()
        {
            ServiceName = "LibraryPC";
            CanStop = true;
            CanShutdown = true;
            AutoLog = true;
        }
        protected override void OnStart(string[] args) { host = new AgentHost(); host.Start(); }
        protected override void OnStop() { if (host != null) host.Stop(); }
        protected override void OnShutdown() { OnStop(); }
    }

    /// Runs the Node agent and restarts it whenever it exits.
    class AgentHost
    {
        volatile bool stopping;
        Thread thread;
        Process child;
        readonly object logLock = new object();
        string logFile;

        public void Start()
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "LibraryPC", "logs");
            Directory.CreateDirectory(dir);
            logFile = Path.Combine(dir, "agent.log");
            thread = new Thread(Loop) { IsBackground = true, Name = "agent-supervisor" };
            thread.Start();
        }

        public void Stop()
        {
            stopping = true;
            try { if (child != null && !child.HasExited) child.Kill(); } catch { }
            if (thread != null) thread.Join(5000);
        }

        void Loop()
        {
            var starts = new Queue<DateTime>();
            while (!stopping)
            {
                if (Program.NodeExe == null || Program.AgentScript == null)
                {
                    Log("Cannot find Library PC.exe or agent.js next to the service. Retrying in 10 s.");
                    Sleep(10000);
                    continue;
                }
                starts.Enqueue(DateTime.UtcNow);
                while (starts.Count > 0 && (DateTime.UtcNow - starts.Peek()).TotalSeconds > 60) starts.Dequeue();
                try
                {
                    var psi = new ProcessStartInfo(Program.NodeExe, Program.Quote(Program.AgentScript))
                    {
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true,
                        WorkingDirectory = Path.GetDirectoryName(Program.NodeExe),
                    };
                    psi.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
                    psi.EnvironmentVariables["LIBRARYPC_SERVICE_EXE"] = System.Reflection.Assembly.GetExecutingAssembly().Location;
                    child = new Process { StartInfo = psi };
                    child.OutputDataReceived += (s, e) => { if (e.Data != null) Log(e.Data); };
                    child.ErrorDataReceived += (s, e) => { if (e.Data != null) Log("ERR " + e.Data); };
                    child.Start();
                    child.BeginOutputReadLine();
                    child.BeginErrorReadLine();
                    Log("agent started, pid " + child.Id);
                    child.WaitForExit();
                    Log("agent exited with code " + child.ExitCode);
                }
                catch (Exception e)
                {
                    Log("agent start failed: " + e.Message);
                }
                if (stopping) break;
                // Restart right away; back off only in a crash loop.
                Sleep(starts.Count > 5 ? 10000 : 500);
            }
        }

        void Sleep(int ms) { for (int t = 0; t < ms && !stopping; t += 100) Thread.Sleep(100); }

        void Log(string line)
        {
            lock (logLock)
            {
                try
                {
                    var fi = new FileInfo(logFile);
                    if (fi.Exists && fi.Length > 5 * 1024 * 1024)
                    {
                        string old = logFile + ".1";
                        if (File.Exists(old)) File.Delete(old);
                        File.Move(logFile, old);
                    }
                    File.AppendAllText(logFile, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine);
                }
                catch { }
            }
        }
    }

    // ------------------------------------------------------------------ Windows sessions
    static class Win
    {
        const uint INVALID_SESSION = 0xFFFFFFFF;
        const int WTSUserName = 5, WTSDomainName = 7;
        const uint MAXIMUM_ALLOWED = 0x02000000;
        const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400, NORMAL_PRIORITY_CLASS = 0x00000020;
        const uint INFINITE = 0xFFFFFFFF;

        [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
        [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQueryUserToken(uint sessionId, out IntPtr token);
        [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool WTSQuerySessionInformation(IntPtr server, uint sessionId, int infoClass, out IntPtr buffer, out int bytes);
        [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
        [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSLogoffSession(IntPtr server, uint sessionId, bool wait);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool DuplicateTokenEx(IntPtr existing, uint access, IntPtr attrs, int impersonationLevel, int tokenType, out IntPtr newToken);
        [DllImport("userenv.dll", SetLastError = true)] static extern bool CreateEnvironmentBlock(out IntPtr env, IntPtr token, bool inherit);
        [DllImport("userenv.dll", SetLastError = true)] static extern bool DestroyEnvironmentBlock(IntPtr env);
        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool CreateProcessAsUser(IntPtr token, string app, StringBuilder cmd, IntPtr pAttrs, IntPtr tAttrs, bool inherit,
            uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct STARTUPINFO
        {
            public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

        static string QueryString(uint session, int cls)
        {
            IntPtr buf; int bytes;
            if (!WTSQuerySessionInformation(IntPtr.Zero, session, cls, out buf, out bytes)) return "";
            try { return Marshal.PtrToStringUni(buf) ?? ""; } finally { WTSFreeMemory(buf); }
        }

        static string Json(string s) { return "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

        public static int PrintSession()
        {
            uint id = WTSGetActiveConsoleSessionId();
            if (id == INVALID_SESSION) { Console.WriteLine("{\"id\":-1,\"user\":\"\",\"domain\":\"\"}"); return 0; }
            Console.WriteLine("{\"id\":" + id + ",\"user\":" + Json(QueryString(id, WTSUserName)) + ",\"domain\":" + Json(QueryString(id, WTSDomainName)) + "}");
            return 0;
        }

        public static int Launch(int sessionId, string exe, string args)
        {
            IntPtr userToken, primary = IntPtr.Zero, env = IntPtr.Zero;
            if (!WTSQueryUserToken((uint)sessionId, out userToken)) throw new Win32Exception(Marshal.GetLastWin32Error(), "WTSQueryUserToken (must run as LocalSystem)");
            try
            {
                if (!DuplicateTokenEx(userToken, MAXIMUM_ALLOWED, IntPtr.Zero, 2 /*SecurityImpersonation*/, 1 /*TokenPrimary*/, out primary))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "DuplicateTokenEx");
                if (!CreateEnvironmentBlock(out env, primary, false)) env = IntPtr.Zero;
                var si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                si.lpDesktop = "winsta0\\default";
                PROCESS_INFORMATION pi;
                var cmd = new StringBuilder(Program.Quote(exe) + (string.IsNullOrEmpty(args) ? "" : " " + args));
                if (!CreateProcessAsUser(primary, null, cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_UNICODE_ENVIRONMENT | NORMAL_PRIORITY_CLASS,
                        env, Path.GetDirectoryName(exe), ref si, out pi))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessAsUser");
                Console.WriteLine("pid " + pi.dwProcessId);
                Console.Out.Flush();
                WaitForSingleObject(pi.hProcess, INFINITE);
                uint code; GetExitCodeProcess(pi.hProcess, out code);
                CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
                return (int)code;
            }
            finally
            {
                if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
                if (primary != IntPtr.Zero) CloseHandle(primary);
                CloseHandle(userToken);
            }
        }

        public static int Logoff(int sessionId)
        {
            if (!WTSLogoffSession(IntPtr.Zero, (uint)sessionId, false)) throw new Win32Exception(Marshal.GetLastWin32Error(), "WTSLogoffSession");
            return 0;
        }

        const uint LOGON32_LOGON_INTERACTIVE = 2, LOGON32_PROVIDER_DEFAULT = 0;
        const int TokenSessionId = 12, TokenElevationType = 18, TokenLinkedToken = 19;

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool LogonUser(string user, string domain, string password, uint logonType, uint logonProvider, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int len, out int retLen);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool SetTokenInformation(IntPtr token, int infoClass, ref uint value, int len);

        public static void ParseAccount(string raw, out string domain, out string user)
        {
            raw = (raw ?? "").Trim();
            int slash = raw.IndexOf('\\');
            if (slash > 0) { domain = raw.Substring(0, slash); user = raw.Substring(slash + 1); return; }
            domain = null; user = raw;
        }

        static IntPtr GetElevatedPrimaryToken(IntPtr userToken)
        {
            IntPtr primary = IntPtr.Zero, linked = IntPtr.Zero;
            int retLen;
            IntPtr buf = Marshal.AllocHGlobal(IntPtr.Size);
            try
            {
                int elevType = 0;
                if (GetTokenInformation(userToken, TokenElevationType, buf, 4, out retLen)) elevType = Marshal.ReadInt32(buf);
                if (elevType == 3 && GetTokenInformation(userToken, TokenLinkedToken, buf, IntPtr.Size, out retLen)) linked = Marshal.ReadIntPtr(buf);
            }
            finally { Marshal.FreeHGlobal(buf); }
            IntPtr source = linked != IntPtr.Zero ? linked : userToken;
            try
            {
                if (!DuplicateTokenEx(source, MAXIMUM_ALLOWED, IntPtr.Zero, 2, 1, out primary))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "DuplicateTokenEx");
                return primary;
            }
            finally { if (linked != IntPtr.Zero) CloseHandle(linked); }
        }

        public static int RunElevated(int sessionId, string account, string exe, string args)
        {
            string pw = Console.In.ReadLine() ?? "";
            if (string.IsNullOrEmpty(pw) || string.IsNullOrEmpty(account) || !File.Exists(exe))
            {
                Console.Error.WriteLine("invalid parameters");
                return 2;
            }
            string domain, user;
            ParseAccount(account, out domain, out user);
            IntPtr userToken;
            if (!LogonUser(user, domain, pw, LOGON32_LOGON_INTERACTIVE, LOGON32_PROVIDER_DEFAULT, out userToken))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "LogonUser failed");
            IntPtr primary = IntPtr.Zero, env = IntPtr.Zero;
            try
            {
                using (var id = new System.Security.Principal.WindowsIdentity(userToken))
                {
                    var pr = new System.Security.Principal.WindowsPrincipal(id);
                    if (!pr.IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator))
                        throw new UnauthorizedAccessException("Account is not an administrator");
                }
                primary = GetElevatedPrimaryToken(userToken);
                uint sid = (uint)sessionId;
                if (!SetTokenInformation(primary, TokenSessionId, ref sid, 4))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "SetTokenInformation(TokenSessionId)");
                if (!CreateEnvironmentBlock(out env, primary, false)) env = IntPtr.Zero;
                var si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                si.lpDesktop = "winsta0\\default";
                PROCESS_INFORMATION pi;
                var cmd = new StringBuilder(Program.Quote(exe) + (string.IsNullOrEmpty(args) ? "" : " " + args));
                if (!CreateProcessAsUser(primary, null, cmd, IntPtr.Zero, IntPtr.Zero, false,
                        CREATE_UNICODE_ENVIRONMENT | NORMAL_PRIORITY_CLASS, env, Path.GetDirectoryName(exe), ref si, out pi))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessAsUser");
                Console.WriteLine("pid " + pi.dwProcessId);
                Console.Out.Flush();
                CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
                return 0;
            }
            finally
            {
                if (env != IntPtr.Zero) DestroyEnvironmentBlock(env);
                if (primary != IntPtr.Zero) CloseHandle(primary);
                CloseHandle(userToken);
            }
        }
    }

    // ------------------------------------------------------------------ keyboard blocker
    static class KeyBlocker
    {
        const int WH_KEYBOARD_LL = 13;
        const int VK_TAB = 0x09, VK_ESCAPE = 0x1B, VK_F4 = 0x73, VK_LWIN = 0x5B, VK_RWIN = 0x5C, VK_CONTROL = 0x11, VK_SHIFT = 0x10;
        const int LLKHF_ALTDOWN = 0x20;

        delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
        [StructLayout(LayoutKind.Sequential)] struct KBDLLHOOKSTRUCT { public int vkCode, scanCode, flags, time; public IntPtr extra; }
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc fn, IntPtr mod, uint thread);
        [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
        [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
        [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);

        static HookProc proc; // keep a reference so the GC doesn't collect the delegate
        static IntPtr hook;

        public static int Run(List<string> args)
        {
            int parent = -1;
            int i = args.IndexOf("--parent");
            if (i >= 0 && i + 1 < args.Count) parent = int.Parse(args[i + 1]);
            proc = Hook;
            hook = SetWindowsHookEx(WH_KEYBOARD_LL, proc, GetModuleHandle(null), 0);
            if (hook == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "SetWindowsHookEx");
            if (parent > 0)
            {
                new Thread(() =>
                {
                    try { Process.GetProcessById(parent).WaitForExit(); } catch { }
                    Application.Exit();
                }) { IsBackground = true }.Start();
            }
            new Thread(() => { try { while (Console.In.Read() >= 0) { } } catch { } Application.Exit(); }) { IsBackground = true }.Start();
            Console.WriteLine("keyblock on");
            Console.Out.Flush();
            Application.Run();
            UnhookWindowsHookEx(hook);
            return 0;
        }

        static bool Down(int vk) { return (GetAsyncKeyState(vk) & 0x8000) != 0; }

        static IntPtr Hook(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0)
            {
                var k = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                bool alt = (k.flags & LLKHF_ALTDOWN) != 0;
                bool ctrl = Down(VK_CONTROL);
                bool block =
                    k.vkCode == VK_LWIN || k.vkCode == VK_RWIN ||           // Start menu, Win+R, Win+D, Win+Tab …
                    (alt && k.vkCode == VK_TAB) ||                          // Alt+Tab
                    (alt && k.vkCode == VK_ESCAPE) ||                       // Alt+Esc
                    (alt && k.vkCode == VK_F4) ||                           // Alt+F4
                    (ctrl && k.vkCode == VK_ESCAPE);                        // Ctrl+Esc, Ctrl+Shift+Esc (Task Manager)
                if (block) return (IntPtr)1;
            }
            return CallNextHookEx(hook, nCode, wParam, lParam);
        }
    }

    // ------------------------------------------------------------------ peripherals (read-only)
    static class Devices
    {
        // Kinds of devices a library typically owns. Storage (USB sticks), phones etc. are deliberately not listed.
        static readonly HashSet<string> Classes = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "Keyboard", "Mouse", "Monitor", "Camera", "Image", "Media", "AudioEndpoint", "Printer", "Biometric", "SmartCardReader"
        };

        public static int Print()
        {
            var sb = new StringBuilder("[");
            bool first = true;
            using (var s = new System.Management.ManagementObjectSearcher("SELECT Name, PNPClass, PNPDeviceID, ConfigManagerErrorCode FROM Win32_PnPEntity"))
            {
                foreach (System.Management.ManagementObject o in s.Get())
                {
                    string cls = o["PNPClass"] as string;
                    if (cls == null || !Classes.Contains(cls)) continue;
                    object err = o["ConfigManagerErrorCode"];
                    if (err != null && Convert.ToUInt32(err) == 45) continue; // 45 = not connected right now
                    string id = o["PNPDeviceID"] as string ?? "";
                    if (id.StartsWith("ROOT\\", StringComparison.OrdinalIgnoreCase)) continue; // virtual devices
                    if (!first) sb.Append(',');
                    first = false;
                    sb.Append("{\"cls\":").Append(Json(cls)).Append(",\"name\":").Append(Json(o["Name"] as string ?? cls)).Append(",\"id\":").Append(Json(id)).Append('}');
                }
            }
            sb.Append(']');
            Console.OutputEncoding = Encoding.UTF8;
            Console.WriteLine(sb.ToString());
            return 0;
        }

        /// <summary>
        /// Prints "change" the moment Windows reports a device plugged in or out (WMI Win32_DeviceChangeEvent), so
        /// the agent checks at once instead of waiting for its next round. Ends when the parent closes stdin.
        /// </summary>
        public static int Watch()
        {
            Console.OutputEncoding = Encoding.UTF8;
            using (var w = new System.Management.ManagementEventWatcher(new System.Management.WqlEventQuery("SELECT * FROM Win32_DeviceChangeEvent")))
            {
                w.EventArrived += (s, e) => { try { Console.Out.WriteLine("change"); Console.Out.Flush(); } catch { Environment.Exit(0); } };
                w.Start();
                Console.Out.WriteLine("ready");
                Console.Out.Flush();
                while (Console.In.Read() != -1) { }
                w.Stop();
            }
            return 0;
        }

        static string Json(string s)
        {
            var b = new StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') b.Append('\\').Append(c);
                else if (c < 0x20) b.Append("\\u").Append(((int)c).ToString("x4"));
                else b.Append(c);
            }
            return b.Append('"').ToString();
        }
    }

    // ------------------------------------------------------------------ local accounts (guest + admin only)
    static class Accounts
    {
        static string J(string s)
        {
            var b = new StringBuilder("\"");
            foreach (char c in s ?? "")
            {
                if (c == '"' || c == '\\') b.Append('\\').Append(c);
                else if (c < 0x20) b.Append("\\u").Append(((int)c).ToString("x4"));
                else b.Append(c);
            }
            return b.Append('"').ToString();
        }

        public static int List()
        {
            using (var ctx = new System.DirectoryServices.AccountManagement.PrincipalContext(System.DirectoryServices.AccountManagement.ContextType.Machine))
            {
                var admins = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                using (var g = System.DirectoryServices.AccountManagement.GroupPrincipal.FindByIdentity(ctx, System.DirectoryServices.AccountManagement.IdentityType.Sid, "S-1-5-32-544"))
                {
                    if (g != null) foreach (var m in g.GetMembers()) { if (m.Sid != null) admins.Add(m.Sid.Value); m.Dispose(); }
                }
                var sb = new StringBuilder("[");
                bool first = true;
                using (var searcher = new System.DirectoryServices.AccountManagement.PrincipalSearcher(new System.DirectoryServices.AccountManagement.UserPrincipal(ctx)))
                {
                    foreach (System.DirectoryServices.AccountManagement.UserPrincipal u in searcher.FindAll())
                    {
                        string sid = u.Sid != null ? u.Sid.Value : "";
                        if (!first) sb.Append(',');
                        first = false;
                        sb.Append("{\"name\":").Append(J(u.SamAccountName)).Append(",\"sid\":").Append(J(sid))
                          .Append(",\"enabled\":").Append(u.Enabled == true ? "true" : "false")
                          .Append(",\"admin\":").Append(admins.Contains(sid) ? "true" : "false").Append('}');
                        u.Dispose();
                    }
                }
                Console.WriteLine(sb.Append(']').ToString());
            }
            return 0;
        }

        public static int Events(long sinceMs)
        {
            var since = DateTimeOffset.FromUnixTimeMilliseconds(Math.Max(0, sinceMs)).UtcDateTime.ToString("o");
            string q = "*[System[(EventID=4720 or EventID=4722 or EventID=4723 or EventID=4724 or EventID=4725 or EventID=4726 or EventID=4732) and TimeCreated[@SystemTime>='" + since + "']]]";
            var sb = new StringBuilder("[");
            bool first = true;
            var query = new System.Diagnostics.Eventing.Reader.EventLogQuery("Security", System.Diagnostics.Eventing.Reader.PathType.LogName, q);
            using (var reader = new System.Diagnostics.Eventing.Reader.EventLogReader(query))
            {
                for (var e = reader.ReadEvent(); e != null; e = reader.ReadEvent())
                {
                    using (e)
                    {
                        var data = new Dictionary<string, string>();
                        var xml = new System.Xml.XmlDocument();
                        xml.LoadXml(e.ToXml());
                        foreach (System.Xml.XmlNode n in xml.GetElementsByTagName("Data"))
                        {
                            var name = n.Attributes != null && n.Attributes["Name"] != null ? n.Attributes["Name"].Value : null;
                            if (name != null) data[name] = n.InnerText;
                        }
                        Func<string, string> d = (k) => data.ContainsKey(k) ? data[k] : "";
                        long at = e.TimeCreated.HasValue ? new DateTimeOffset(e.TimeCreated.Value.ToUniversalTime()).ToUnixTimeMilliseconds() : 0;
                        if (!first) sb.Append(',');
                        first = false;
                        sb.Append("{\"id\":").Append(e.Id).Append(",\"at\":").Append(at)
                          .Append(",\"target\":").Append(J(e.Id == 4732 ? d("MemberName") : d("TargetUserName")))
                          .Append(",\"targetSid\":").Append(J(e.Id == 4732 ? d("MemberSid") : d("TargetSid")))
                          .Append(",\"groupSid\":").Append(J(e.Id == 4732 ? d("TargetSid") : ""))
                          .Append(",\"by\":").Append(J((d("SubjectDomainName") != "" ? d("SubjectDomainName") + "\\" : "") + d("SubjectUserName")))
                          .Append(",\"bySid\":").Append(J(d("SubjectUserSid"))).Append('}');
                    }
                }
            }
            Console.WriteLine(sb.Append(']').ToString());
            return 0;
        }

        public static int SetPassword(string account)
        {
            string pw = Console.In.ReadLine() ?? "";
            using (var ctx = new System.DirectoryServices.AccountManagement.PrincipalContext(System.DirectoryServices.AccountManagement.ContextType.Machine))
            using (var u = System.DirectoryServices.AccountManagement.UserPrincipal.FindByIdentity(ctx, System.DirectoryServices.AccountManagement.IdentityType.SamAccountName, account))
            {
                if (u == null) { Console.Error.WriteLine("no such account"); return 2; }
                u.SetPassword(pw);
            }
            Console.WriteLine("ok");
            return 0;
        }
    }

    // ------------------------------------------------------------------ process protection
    /// <summary>
    /// Gives the Library PC processes in the patron's session a security descriptor that lets the patron see them
    /// (Task Manager shows them) but not end, suspend or change them: "End task" answers "Access is denied".
    /// SYSTEM and Administrators keep full access, so staff can still end them from an elevated Task Manager.
    /// The OWNER RIGHTS entry removes the owner's implicit right to change the descriptor back.
    /// Usage: --protect "Library PC.exe" [LibraryPCService.exe ...] [--pid N ...]   (names: processes outside session 0)
    /// </summary>
    static class Protector
    {
        // 0x1FFFFF = PROCESS_ALL_ACCESS; 0x101000 = SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION (name, path, CPU in Task Manager)
        const string Sddl = "D:P(A;;0x1FFFFF;;;SY)(A;;0x1FFFFF;;;BA)(A;;0x101000;;;OW)(A;;0x101000;;;WD)";
        const uint WRITE_DAC = 0x00040000;
        const int SE_KERNEL_OBJECT = 6;
        const uint DACL_SECURITY_INFORMATION = 0x4, PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr sd, out uint size);
        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr dacl, out bool defaulted);
        [DllImport("advapi32.dll")]
        static extern uint SetSecurityInfo(IntPtr handle, int objectType, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);

        public static int Run(List<string> args)
        {
            var pids = new List<int>();
            for (int i = 1; i < args.Count; i++)
            {
                if (args[i] == "--pid" && i + 1 < args.Count) { pids.Add(int.Parse(args[++i])); continue; }
                string name = Path.GetFileNameWithoutExtension(args[i]);
                foreach (var p in Process.GetProcessesByName(name))
                {
                    try { if (p.SessionId != 0) pids.Add(p.Id); } catch { }
                    p.Dispose();
                }
            }
            IntPtr sd; uint size;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(Sddl, 1, out sd, out size)) throw new Win32Exception();
            int ok = 0, failed = 0;
            try
            {
                bool present, defaulted; IntPtr dacl;
                if (!GetSecurityDescriptorDacl(sd, out present, out dacl, out defaulted)) throw new Win32Exception();
                foreach (int pid in pids)
                {
                    IntPtr h = OpenProcess(WRITE_DAC, false, pid);
                    if (h == IntPtr.Zero) { failed++; continue; }
                    uint r = SetSecurityInfo(h, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
                    CloseHandle(h);
                    if (r == 0) ok++; else failed++;
                }
            }
            finally { LocalFree(sd); }
            Console.WriteLine("{\"protected\":" + ok + ",\"failed\":" + failed + "}");
            return 0;
        }
    }

    // ------------------------------------------------------------------ apps in use (names only)
    static class Apps
    {
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

        public static int Print()
        {
            uint frontPid = 0;
            try { GetWindowThreadProcessId(GetForegroundWindow(), out frontPid); } catch { }
            int me = Process.GetCurrentProcess().SessionId;
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var sb = new StringBuilder("[");
            bool first = true;
            foreach (var p in Process.GetProcesses())
            {
                try
                {
                    if (p.SessionId != me || p.MainWindowHandle == IntPtr.Zero) continue;
                    bool front = p.Id == frontPid;
                    string exe = p.ProcessName + ".exe";
                    string name = null;
                    try { name = p.MainModule.FileVersionInfo.FileDescription; } catch { } // the program's own name, e.g. "Microsoft Word"
                    if (string.IsNullOrWhiteSpace(name)) name = p.ProcessName;
                    string key = exe + "|" + front;
                    if (!seen.Add(key)) continue;
                    if (!first) sb.Append(',');
                    first = false;
                    sb.Append("{\"exe\":").Append(Json(exe)).Append(",\"name\":").Append(Json(name.Trim())).Append(",\"front\":").Append(front ? "true" : "false").Append('}');
                }
                catch { }
                finally { p.Dispose(); }
            }
            sb.Append(']');
            Console.OutputEncoding = Encoding.UTF8;
            Console.WriteLine(sb.ToString());
            return 0;
        }

        static string Json(string s)
        {
            var b = new StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') b.Append('\\').Append(c);
                else if (c < 0x20) b.Append("\\u").Append(((int)c).ToString("x4"));
                else b.Append(c);
            }
            return b.Append('"').ToString();
        }
    }

    // ------------------------------------------------------------------ remote control input
    static class InputInjector
    {
        const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
        const uint MOVE = 0x0001, LEFTDOWN = 0x0002, LEFTUP = 0x0004, RIGHTDOWN = 0x0008, RIGHTUP = 0x0010,
                   MIDDLEDOWN = 0x0020, MIDDLEUP = 0x0040, WHEEL = 0x0800, VIRTUALDESK = 0x4000, ABSOLUTE = 0x8000;
        const uint KEYUP = 0x0002, UNICODE = 0x0004, EXTENDED = 0x0001;
        const int SM_CXSCREEN = 0, SM_CYSCREEN = 1, SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77, SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;

        [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr extra; }
        [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr extra; }
        [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
        [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }

        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

        public static int Run(List<string> args)
        {
            SetProcessDPIAware(); // real pixels, so clicks land where the patron's screen shows them
            int parent = -1;
            int i = args.IndexOf("--parent");
            if (i >= 0 && i + 1 < args.Count) parent = int.Parse(args[i + 1]);
            if (parent > 0)
            {
                new Thread(() => { try { Process.GetProcessById(parent).WaitForExit(); } catch { } Environment.Exit(0); }) { IsBackground = true }.Start();
            }
            Console.WriteLine("input ready");
            Console.Out.Flush();
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                try { Handle(line.Trim().Split(' ')); } catch { /* ignore malformed commands */ }
            }
            return 0;
        }

        static double Clamp01(string s)
        {
            double v = double.Parse(s, System.Globalization.CultureInfo.InvariantCulture);
            return v < 0 ? 0 : v > 1 ? 1 : v;
        }

        static void Handle(string[] p)
        {
            switch (p[0])
            {
                case "M":
                {
                    // Primary screen is at (0,0) of the virtual desktop; absolute coordinates span the whole virtual desktop.
                    double px = Clamp01(p[1]) * (GetSystemMetrics(SM_CXSCREEN) - 1);
                    double py = Clamp01(p[2]) * (GetSystemMetrics(SM_CYSCREEN) - 1);
                    int vx = GetSystemMetrics(SM_XVIRTUALSCREEN), vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
                    int vw = Math.Max(2, GetSystemMetrics(SM_CXVIRTUALSCREEN)), vh = Math.Max(2, GetSystemMetrics(SM_CYVIRTUALSCREEN));
                    int ax = (int)Math.Round((px - vx) * 65535.0 / (vw - 1));
                    int ay = (int)Math.Round((py - vy) * 65535.0 / (vh - 1));
                    Mouse(ax, ay, 0, MOVE | ABSOLUTE | VIRTUALDESK);
                    break;
                }
                case "D":
                case "U":
                {
                    int b = int.Parse(p[1]);
                    bool down = p[0] == "D";
                    uint f = b == 2 ? (down ? RIGHTDOWN : RIGHTUP) : b == 1 ? (down ? MIDDLEDOWN : MIDDLEUP) : (down ? LEFTDOWN : LEFTUP);
                    Mouse(0, 0, 0, f);
                    break;
                }
                case "W":
                {
                    int d = Math.Max(-1200, Math.Min(1200, int.Parse(p[1])));
                    Mouse(0, 0, unchecked((uint)d), WHEEL);
                    break;
                }
                case "K":
                {
                    int vk = int.Parse(p[1]);
                    if (vk <= 0 || vk > 254) return;
                    bool ext = (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0x6F || vk == 0x90;
                    Key((ushort)vk, '\0', (p[2] == "1" ? 0u : KEYUP) | (ext ? EXTENDED : 0u));
                    break;
                }
                case "T":
                    for (int k = 1; k < p.Length && k <= 200; k++)
                    {
                        int cp = Convert.ToInt32(p[k], 16);
                        foreach (char ch in char.ConvertFromUtf32(cp))
                        {
                            Key(0, ch, UNICODE);
                            Key(0, ch, UNICODE | KEYUP);
                        }
                    }
                    break;
            }
        }

        static void Mouse(int dx, int dy, uint data, uint flags)
        {
            var inp = new INPUT[1];
            inp[0].type = INPUT_MOUSE;
            inp[0].u.mi = new MOUSEINPUT { dx = dx, dy = dy, mouseData = data, dwFlags = flags };
            SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        }

        static void Key(ushort vk, char scan, uint flags)
        {
            var inp = new INPUT[1];
            inp[0].type = INPUT_KEYBOARD;
            inp[0].u.ki = new KEYBDINPUT { wVk = vk, wScan = scan, dwFlags = flags };
            SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        }
    }

    // ------------------------------------------------------------------ local TCP owner PID
    static class TcpOwner
    {
        const int AF_INET = 2;
        const int TCP_TABLE_OWNER_PID_ALL = 5;

        [StructLayout(LayoutKind.Sequential)]
        struct MIB_TCPROW_OWNER_PID { public uint dwState, dwLocalAddr, dwLocalPort, dwRemoteAddr, dwRemotePort, dwOwningPid; }

        [DllImport("iphlpapi.dll", SetLastError = true)]
        static extern uint GetExtendedTcpTable(IntPtr pTcpTable, ref int dwOutBufLen, bool sort, int ipVersion, int tblClass, uint reserved);

        static int Port(uint raw) { int p = (int)(raw & 0xFFFF); return ((p & 0xFF) << 8) | ((p >> 8) & 0xFF); }

        public static int PrintPid(int localPort, int remotePort)
        {
            int size = 0;
            GetExtendedTcpTable(IntPtr.Zero, ref size, false, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0);
            IntPtr buf = Marshal.AllocHGlobal(size);
            try
            {
                if (GetExtendedTcpTable(buf, ref size, false, AF_INET, TCP_TABLE_OWNER_PID_ALL, 0) != 0) { Console.WriteLine("-1"); return 0; }
                int count = Marshal.ReadInt32(buf);
                IntPtr rowPtr = IntPtr.Add(buf, 4);
                int rowSize = Marshal.SizeOf(typeof(MIB_TCPROW_OWNER_PID));
                for (int i = 0; i < count; i++)
                {
                    var row = (MIB_TCPROW_OWNER_PID)Marshal.PtrToStructure(rowPtr, typeof(MIB_TCPROW_OWNER_PID));
                    if (row.dwLocalAddr == 0x0100007F && row.dwRemoteAddr == 0x0100007F
                        && Port(row.dwLocalPort) == localPort && Port(row.dwRemotePort) == remotePort)
                    {
                        Console.WriteLine(row.dwOwningPid);
                        return 0;
                    }
                    rowPtr = IntPtr.Add(rowPtr, rowSize);
                }
            }
            finally { Marshal.FreeHGlobal(buf); }
            Console.WriteLine("-1");
            return 0;
        }
    }

    // ------------------------------------------------------------------ Windows / AD / LAPS credential check
    static class WindowsAuth
    {
        const uint LOGON32_LOGON_INTERACTIVE = 2, LOGON32_PROVIDER_DEFAULT = 0;
        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool LogonUser(string user, string domain, string password, uint logonType, uint logonProvider, out IntPtr token);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
        static string J(string s) { return "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

        public static int Verify(List<string> args)
        {
            if (args.Count < 2) { Console.WriteLine("{\"ok\":false,\"error\":\"Username required.\"}"); return 0; }
            string rawUser = args[1], adGroup = "";
            int g = args.IndexOf("--ad-group");
            if (g >= 0 && g + 1 < args.Count) adGroup = args[g + 1];
            string pw = Console.In.ReadLine() ?? "";
            if (string.IsNullOrEmpty(pw)) { Console.WriteLine("{\"ok\":false,\"error\":\"Password required.\"}"); return 0; }
            string domain, user;
            Win.ParseAccount(rawUser, out domain, out user);
            IntPtr token;
            if (!LogonUser(user, domain, pw, LOGON32_LOGON_INTERACTIVE, LOGON32_PROVIDER_DEFAULT, out token))
            {
                Console.WriteLine("{\"ok\":false,\"error\":\"Invalid Windows username or password.\"}");
                return 0;
            }
            try
            {
                using (var id = new System.Security.Principal.WindowsIdentity(token))
                {
                    var pr = new System.Security.Principal.WindowsPrincipal(id);
                    bool isAdmin = pr.IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
                    bool inGroup = !string.IsNullOrEmpty(adGroup) && pr.IsInRole(adGroup);
                    if (!isAdmin && !inGroup)
                    {
                        Console.WriteLine("{\"ok\":false,\"error\":\"This account does not have administrator rights.\"}");
                        return 0;
                    }
                    Console.WriteLine("{\"ok\":true,\"user\":" + J(id.Name) + ",\"admin\":" + (isAdmin ? "true" : "false") + "}");
                    return 0;
                }
            }
            finally { CloseHandle(token); }
        }
    }

    // ------------------------------------------------------------------ File info (SHA-256 + Authenticode)
    static class FileInspector
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WINTRUST_FILE_INFO { public uint cbStruct; public string pcwszFilePath; public IntPtr hFile, pgKnownSubject; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WINTRUST_DATA
        {
            public uint cbStruct; public IntPtr pPolicyCallbackData, pSIPClientData;
            public uint dwUIChoice, fdwRevocationChecks, dwUnionChoice; public IntPtr pFile;
            public uint dwStateAction; public IntPtr hWVTStateData; public string pwszURLReference; public uint dwProvFlags, dwUIContext;
        }
        [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]
        static extern uint WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid pgActionID, IntPtr pWVTData);

        static bool IsSignatureTrusted(string file)
        {
            var action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
            var fi = new WINTRUST_FILE_INFO { cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)), pcwszFilePath = file };
            IntPtr pFi = Marshal.AllocHGlobal(Marshal.SizeOf(fi));
            IntPtr pWd = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WINTRUST_DATA)));
            try
            {
                Marshal.StructureToPtr(fi, pFi, false);
                var wd = new WINTRUST_DATA { cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA)), dwUIChoice = 2, fdwRevocationChecks = 0, dwUnionChoice = 1, pFile = pFi, dwStateAction = 0 };
                Marshal.StructureToPtr(wd, pWd, false);
                return WinVerifyTrust(IntPtr.Zero, action, pWd) == 0;
            }
            finally { Marshal.FreeHGlobal(pWd); Marshal.FreeHGlobal(pFi); }
        }
        static string J(string s) { return "\"" + (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\""; }

        public static int Print(string file)
        {
            if (!File.Exists(file)) { Console.WriteLine("{\"ok\":false}"); return 0; }
            var fi = new FileInfo(file);
            string sha256;
            using (var sha = System.Security.Cryptography.SHA256.Create())
            using (var fs = File.OpenRead(file)) sha256 = BitConverter.ToString(sha.ComputeHash(fs)).Replace("-", "").ToLowerInvariant();
            string publisher = ""; bool signed = false, trusted = false;
            try
            {
                var cert = System.Security.Cryptography.X509Certificates.X509Certificate.CreateFromSignedFile(file);
                signed = true; publisher = cert.Subject ?? ""; trusted = IsSignatureTrusted(file);
            }
            catch { }
            Console.WriteLine("{\"ok\":true,\"name\":" + J(fi.Name) + ",\"size\":" + fi.Length + ",\"sha256\":" + J(sha256)
                + ",\"signed\":" + (signed ? "true" : "false") + ",\"trusted\":" + (trusted ? "true" : "false") + ",\"publisher\":" + J(publisher) + "}");
            return 0;
        }
    }
}
