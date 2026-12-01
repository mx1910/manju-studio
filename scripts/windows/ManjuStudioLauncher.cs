using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

internal static class ManjuStudioLauncher
{
    private const string ProductName = "片场漫剧工作台";

    [STAThread]
    private static int Main(string[] args)
    {
        bool headless = args.Contains("--headless");
        bool openBrowser = !headless && !args.Contains("--no-browser");
        string dataDirectory = null;
        try
        {
            if (args.Any(arg => arg != "--headless" && arg != "--no-browser"))
                throw new InvalidOperationException("启动参数无效。");
            dataDirectory = ResolveDataDirectory();
            Directory.CreateDirectory(dataDirectory);
            FileStream lease;
            try
            {
                lease = new FileStream(Path.Combine(dataDirectory, "launcher.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException error)
            {
                if ((error.HResult & 0xffff) != 32) throw;
                if (headless) return 5;
                // A second click during startup can rely on the first launch to open the workspace.
                if (openBrowser && (!File.Exists(Path.Combine(dataDirectory, "session.json")) || OpenRunningSession(dataDirectory)))
                    return 0;
                MessageBox.Show("片场已在运行或正在启动。请查看已打开的片场窗口。", ProductName,
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 0;
            }

            using (lease)
            using (var session = new StudioSession(AppDomain.CurrentDomain.BaseDirectory, dataDirectory))
            {
                if (headless)
                {
                    session.Start(CancellationToken.None, session.WriteLog);
                    while (!File.Exists(session.StopRequest) && session.ServerIsRunning) Thread.Sleep(200);
                    bool requested = File.Exists(session.StopRequest);
                    session.WriteLog(requested ? "收到本地测试停止请求。" : "片场工作台服务意外退出。");
                    return requested ? 0 : 1;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (var window = new StudioWindow(session, openBrowser)) window.Run();
                return 0;
            }
        }
        catch (Exception error)
        {
            if (dataDirectory != null) StudioSession.AppendLog(dataDirectory, error.Message);
            if (!headless) MessageBox.Show(error.Message, ProductName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static string ResolveDataDirectory()
    {
        string configured = Environment.GetEnvironmentVariable("MANJU_DESKTOP_DATA_DIR");
        if (String.IsNullOrWhiteSpace(configured))
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ManjuStudio", "data");
        if (!Regex.IsMatch(configured, @"^[A-Za-z]:[\\/]"))
            throw new InvalidOperationException("MANJU_DESKTOP_DATA_DIR 需使用本机绝对路径。");
        return Path.GetFullPath(configured);
    }

    private static bool OpenRunningSession(string dataDirectory)
    {
        try
        {
            string status = File.ReadAllText(Path.Combine(dataDirectory, "session.json"));
            Match pid = Regex.Match(status, "\"pid\"\\s*:\\s*([0-9]+)");
            Match nodePid = Regex.Match(status, "\"nodePid\"\\s*:\\s*([0-9]+)");
            Match url = Regex.Match(status, "\"url\"\\s*:\\s*\"(http://127\\.0\\.0\\.1:[0-9]{1,5}/)\"");
            int processId;
            int backendId;
            Uri address;
            if (!pid.Success || !url.Success || !Int32.TryParse(pid.Groups[1].Value, out processId)
                || !nodePid.Success || !Int32.TryParse(nodePid.Groups[1].Value, out backendId)
                || !Uri.TryCreate(url.Groups[1].Value, UriKind.Absolute, out address)) return false;
            using (Process running = Process.GetProcessById(processId))
            using (Process backend = Process.GetProcessById(backendId))
            {
                if (running.HasExited || backend.HasExited || !StudioSession.CheckHealth(address.AbsoluteUri)) return false;
            }
            OpenWorkspace(address.AbsoluteUri, dataDirectory);
            return true;
        }
        catch (Exception) { return false; }
    }

    internal static void OpenWorkspace(string url, string dataDirectory)
    {
        foreach (Environment.SpecialFolder kind in new[] { Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.LocalApplicationData })
        {
            string folder = Environment.GetFolderPath(kind);
            if (String.IsNullOrEmpty(folder)) continue;
            string edge = Path.Combine(folder, "Microsoft", "Edge", "Application", "msedge.exe");
            if (!File.Exists(edge)) continue;
            try
            {
                string profile = Path.Combine(dataDirectory, "edge-profile");
                using (Process.Start(new ProcessStartInfo(edge,
                    "--no-first-run --user-data-dir=" + StudioSession.Quote(profile) + " --app=" + StudioSession.Quote(url))
                    { UseShellExecute = true })) { }
                return;
            }
            catch (System.ComponentModel.Win32Exception) { }
        }
        using (Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })) { }
    }

    private sealed class StudioWindow : Form
    {
        private readonly StudioSession session;
        private readonly bool openBrowser;
        private readonly CancellationTokenSource startupCancellation = new CancellationTokenSource();
        private readonly Label status;
        private readonly Button open;
        private readonly Button exit;
        private readonly ToolStripMenuItem trayOpen;
        private readonly ContextMenuStrip trayMenu;
        private readonly NotifyIcon tray;
        private readonly System.Windows.Forms.Timer monitor;
        private Task startup;
        private Task shutdown;
        private bool stopping;
        private bool closeAllowed;

        internal StudioWindow(StudioSession session, bool openBrowser)
        {
            this.session = session;
            this.openBrowser = openBrowser;
            Text = ProductName;
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            ClientSize = new Size(480, 172);
            AutoScaleMode = AutoScaleMode.Font;
            Font = new Font("Microsoft YaHei UI", 10);
            Icon applicationIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            if (applicationIcon != null) Icon = applicationIcon;

            var heading = new Label { Text = ProductName, AutoSize = true, Location = new Point(22, 18), Font = new Font(Font, FontStyle.Bold) };
            status = new Label { Text = "正在启动…", Location = new Point(22, 50), Size = new Size(435, 62), AutoEllipsis = true };
            open = new Button { Text = "打开工作台", Location = new Point(22, 122), Size = new Size(122, 32), Enabled = false };
            exit = new Button { Text = "退出片场", Location = new Point(334, 122), Size = new Size(122, 32) };
            var logs = new Button { Text = "打开数据目录", Location = new Point(156, 122), Size = new Size(137, 32) };
            open.Click += delegate { OpenBrowser(); };
            exit.Click += delegate { ExitStudio(); };
            logs.Click += delegate
            {
                try { using (Process.Start(new ProcessStartInfo(session.DataDirectory) { UseShellExecute = true })) { } }
                catch (Exception) { status.Text = "暂时无法打开数据目录。"; }
            };
            Controls.AddRange(new Control[] { heading, status, open, logs, exit });

            trayOpen = new ToolStripMenuItem("打开工作台", null, delegate { OpenBrowser(); }) { Enabled = false };
            trayMenu = new ContextMenuStrip();
            trayMenu.Items.Add(trayOpen);
            trayMenu.Items.Add("显示片场控制窗口", null, delegate { ShowController(); });
            trayMenu.Items.Add("退出片场", null, delegate { ExitStudio(); });
            tray = new NotifyIcon
            {
                Text = ProductName,
                Icon = applicationIcon ?? SystemIcons.Application,
                ContextMenuStrip = trayMenu,
                Visible = true
            };
            tray.DoubleClick += delegate { ShowController(); };

            monitor = new System.Windows.Forms.Timer { Interval = 2000 };
            monitor.Tick += delegate
            {
                if (session.ServerIsRunning) return;
                monitor.Stop();
                open.Enabled = trayOpen.Enabled = false;
                session.WriteLog("片场工作台服务意外退出。");
                status.Text = "工作台服务已退出。请查看数据目录中的 studio.log，然后重启片场。";
                ShowController();
            };
            FormClosing += OnControllerClosing;
            FormClosed += delegate { Application.ExitThread(); };
        }

        internal void Run()
        {
            // Pump the tray and service callbacks without showing the controller at startup.
            CreateHandle();
            BeginInvoke((Action)StartStudio);
            Application.Run();
        }

        private async void StartStudio()
        {
            if (stopping) return;
            if (!openBrowser) ShowController();
            startup = Task.Run(() => session.Start(startupCancellation.Token, Report));
            try
            {
                await startup;
                if (stopping) return;
                open.Enabled = trayOpen.Enabled = true;
                status.Text = "工作台已启动。关闭此窗口后，片场会在通知区域继续运行。";
                monitor.Start();
                if (openBrowser) OpenBrowser();
            }
            catch (OperationCanceledException) { }
            catch (Exception error)
            {
                session.WriteLog(error.Message);
                if (!stopping)
                {
                    status.Text = error.Message;
                    ShowController();
                }
            }
        }

        private void Report(string text)
        {
            if (!IsDisposed && IsHandleCreated)
                BeginInvoke((Action)(() => { if (!stopping) status.Text = text; }));
        }

        private void OpenBrowser()
        {
            try { OpenWorkspace(session.Url, session.DataDirectory); }
            catch (Exception)
            {
                status.Text = "未能打开浏览器。可在浏览器打开 " + session.Url;
                ShowController();
            }
        }

        private void ShowController()
        {
            if (stopping) return;
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
        }

        private void OnControllerClosing(object sender, FormClosingEventArgs args)
        {
            if (closeAllowed) return;
            if (args.CloseReason == CloseReason.UserClosing)
            {
                args.Cancel = true;
                if (stopping) return;
                Hide();
                return;
            }

            BeginShutdown(args.CloseReason == CloseReason.WindowsShutDown
                ? "Windows 正在关闭，停止片场。" : "Windows 请求关闭片场进程。").GetAwaiter().GetResult();
        }

        private async void ExitStudio()
        {
            if (stopping) return;
            await BeginShutdown("用户选择退出片场。");
            closeAllowed = true;
            Close();
        }

        private Task BeginShutdown(string reason)
        {
            if (shutdown != null) return shutdown;
            stopping = true;
            open.Enabled = trayOpen.Enabled = exit.Enabled = false;
            monitor.Stop();
            tray.Visible = false;
            startupCancellation.Cancel();
            session.WriteLog(reason);
            status.Text = "正在保存并停止工作台…";
            shutdown = Task.Run(async () =>
            {
                if (startup != null)
                {
                    try { await startup.ConfigureAwait(false); }
                    catch (Exception) { }
                }
                session.Stop();
            });
            return shutdown;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                tray.Dispose();
                trayMenu.Dispose();
                monitor.Dispose();
                startupCancellation.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    private sealed class StudioSession : IDisposable
    {
#if MANJU_MODEL_TEST_SETTINGS
        private static readonly bool AllowModelTestSettings = true;
#else
        private static readonly bool AllowModelTestSettings = false;
#endif
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
        private static readonly object LogGate = new object();
        private static readonly HashSet<string> DesktopConfigKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "MANJU_AGNES_API_KEY", "MANJU_AGNES_API_KEY_FILE", "MANJU_AGNES_IMAGE_UNITS",
            "MANJU_AGNES_VIDEO_UNITS_PER_SECOND", "MANJU_AGNES_VIDEO_FLASH_UNITS_PER_SECOND",
            "DEEPSEEK_API_KEY", "DEEPSEEK_API_KEY_FILE", "DEEPSEEK_MODEL",
            "MANJU_TEXT_BASE_URL", "MANJU_TEXT_KEY", "MANJU_TEXT_MODEL",
            "MANJU_IMAGE_BASE_URL", "MANJU_IMAGE_KEY", "MANJU_IMAGE_MODEL",
            "MANJU_VIDEO_BASE_URL", "MANJU_VIDEO_KEY", "MANJU_VIDEO_MODEL"
        };

        private readonly string appDirectory;
        private readonly string nodeExecutable;
        private readonly string postgresBin;
        private readonly string ffmpegExecutable;
        private readonly string clusterDirectory;
        private readonly string sessionFile;
        private readonly string preferredPortFile;
        private readonly string nodeLog;
        private Process node;
        private bool databaseRunning;
        private int postgresPort;

        internal readonly string DataDirectory;
        internal readonly string StopRequest;
        internal string Url { get; private set; }
        internal bool ServerIsRunning { get { return node != null && !node.HasExited; } }

        internal StudioSession(string baseDirectory, string dataDirectory)
        {
            DataDirectory = dataDirectory;
            StopRequest = Path.Combine(dataDirectory, "stop.request");
            sessionFile = Path.Combine(dataDirectory, "session.json");
            preferredPortFile = Path.Combine(dataDirectory, "workspace-port");
            nodeLog = Path.Combine(dataDirectory, "studio.log");
            clusterDirectory = Path.Combine(dataDirectory, "postgres");
            appDirectory = Path.Combine(baseDirectory, "app");
            nodeExecutable = Path.Combine(baseDirectory, "runtime", "node", "node.exe");
            postgresBin = Path.Combine(baseDirectory, "runtime", "postgres", "bin");
            ffmpegExecutable = Path.Combine(baseDirectory, "runtime", "ffmpeg", "ffmpeg.exe");
        }

        internal void Start(CancellationToken cancellation, Action<string> report)
        {
            File.Delete(sessionFile);
            File.Delete(StopRequest);
            RotateLog(nodeLog);
            RequireFiles();
            var providerConfig = AllowModelTestSettings ? ReadDesktopConfig() : new Dictionary<string, string>();
            try
            {
                report("正在准备本地数据库，首次启动需要多等一会儿…");
                string password = PrepareDatabase(cancellation);
                report("正在启动本地数据库…");
                StartDatabase(cancellation);
                report("正在启动片场工作台…");
                StartNode(password, providerConfig, cancellation);
            }
            catch
            {
                Stop();
                throw;
            }
        }

        private void RequireFiles()
        {
            foreach (string file in new[] { nodeExecutable, Path.Combine(postgresBin, "pg_ctl.exe"),
                Path.Combine(postgresBin, "postgres.exe"), Path.Combine(postgresBin, "initdb.exe"),
                Path.Combine(appDirectory, "server", "index.ts"), Path.Combine(appDirectory, "dist", "index.html") })
            {
                if (!File.Exists(file)) throw new InvalidOperationException("安装文件不完整，请重新安装片场工作台。\n缺少 " + Path.GetFileName(file));
            }
        }

        private Dictionary<string, string> ReadDesktopConfig()
        {
            string path = Path.Combine(DataDirectory, "studio.env");
            var config = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!File.Exists(path)) return config;
            if (new FileInfo(path).Length > 65536) throw new InvalidOperationException("studio.env 文件过大。");
            foreach (string line in File.ReadLines(path, Utf8))
            {
                string item = line.Trim();
                if (item.Length == 0 || item.StartsWith("#", StringComparison.Ordinal)) continue;
                int delimiter = item.IndexOf('=');
                string key = delimiter > 0 ? item.Substring(0, delimiter).Trim() : "";
                if (!DesktopConfigKeys.Contains(key)) throw new InvalidOperationException("studio.env 包含不支持的设置，请核对模型配置。");
                string value = item.Substring(delimiter + 1).Trim();
                if (value.Length >= 2 && ((value[0] == '\'' && value[value.Length - 1] == '\'')
                    || (value[0] == '"' && value[value.Length - 1] == '"')))
                    value = value.Substring(1, value.Length - 2);
                if (key.EndsWith("_FILE", StringComparison.OrdinalIgnoreCase) && value.Length != 0)
                    value = Path.GetFullPath(Path.Combine(DataDirectory, value));
                if (config.ContainsKey(key)) throw new InvalidOperationException("studio.env 存在重复设置，请核对模型配置。");
                if (value.IndexOf('\0') >= 0) throw new InvalidOperationException("studio.env 包含无效字符。");
                config[key] = value;
            }
            return config;
        }

        private string PrepareDatabase(CancellationToken cancellation)
        {
            string passwordFile = Path.Combine(DataDirectory, "database-password");
            bool initialized = File.Exists(Path.Combine(clusterDirectory, "PG_VERSION"));
            if (!File.Exists(passwordFile))
            {
                if (initialized) throw new InvalidOperationException("本地数据库凭据丢失，请从之前的数据备份恢复 database-password。");
                var random = new byte[32];
                using (var generator = RandomNumberGenerator.Create()) generator.GetBytes(random);
                WriteNewFile(passwordFile, BitConverter.ToString(random).Replace("-", "").ToLowerInvariant() + "\n");
            }
            string password = File.ReadAllText(passwordFile, Utf8).Trim();
            if (!Regex.IsMatch(password, @"\A[a-f0-9]{64}\z")) throw new InvalidOperationException("本地数据库凭据文件损坏，请从数据备份恢复。");
            if (initialized) return password;
            if (Directory.Exists(clusterDirectory)) throw new InvalidOperationException("本地数据库目录不完整，请备份数据目录并核对 postgres 文件夹。");
            cancellation.ThrowIfCancellationRequested();
            string staging = Path.Combine(DataDirectory, "postgres-init-" + Guid.NewGuid().ToString("N"));
            int code;
            string share = Path.Combine(Path.GetDirectoryName(postgresBin), "share");
            using (var sharePath = WindowsSharePath.Open(share))
            {
                code = RunChild(Path.Combine(postgresBin, "initdb.exe"), 120000, true,
                    "-D", staging, "-L", sharePath.Path, "-U", "manju_local",
                    "--encoding=UTF8", "--locale=C", "--auth=scram-sha-256", "--pwfile=" + passwordFile);
            }
            if (code != 0 || !File.Exists(Path.Combine(staging, "PG_VERSION")))
                throw new InvalidOperationException("无法创建本地数据库。请查看数据目录中的 launcher.log。");
            Directory.Move(staging, clusterDirectory);
            cancellation.ThrowIfCancellationRequested();
            return password;
        }

        private void StartDatabase(CancellationToken cancellation)
        {
            int status = RunChild(Path.Combine(postgresBin, "pg_ctl.exe"), 6000, false, "status", "-D", clusterDirectory);
            if (status == 0)
            {
                // The data-directory lock is ours. A database using this packaged cluster is left by an earlier run.
                databaseRunning = true;
                StopDatabase();
            }
            string logPath = Path.Combine(DataDirectory, "postgres.log");
            RotateLog(logPath);
            for (int attempt = 0; attempt < 3; attempt++)
            {
                cancellation.ThrowIfCancellationRequested();
                postgresPort = AllocatePort();
                int code = RunChild(Path.Combine(postgresBin, "pg_ctl.exe"), 30000, true,
                    "start", "-D", clusterDirectory, "-l", logPath, "-o", "-h 127.0.0.1 -p " + postgresPort,
                    "-w", "-t", "20");
                if (code == 0)
                {
                    databaseRunning = true;
                    return;
                }
                int running = RunChild(Path.Combine(postgresBin, "pg_ctl.exe"), 6000, false, "status", "-D", clusterDirectory);
                if (running == 0)
                {
                    databaseRunning = true;
                    StopDatabase();
                }
            }
            throw new InvalidOperationException("本地数据库启动失败。请查看数据目录中的 postgres.log。");
        }

        private void StartNode(string password, Dictionary<string, string> providerConfig, CancellationToken cancellation)
        {
            for (int attempt = 0; attempt < 3; attempt++)
            {
                cancellation.ThrowIfCancellationRequested();
                int port = AllocatePort(attempt == 0 ? ReadPreferredPort() : 0);
                string address = "http://127.0.0.1:" + port + "/";
                readyMessage = "片场工作台已启动 " + address.TrimEnd('/');
                var options = StartInfo(nodeExecutable, appDirectory, new[] { Path.Combine(appDirectory, "server", "index.ts") });
                options.RedirectStandardInput = true;
                foreach (var entry in providerConfig) options.EnvironmentVariables[entry.Key] = entry.Value;
                options.EnvironmentVariables["MANJU_DATABASE_URL"] = "postgresql://manju_local:" + password + "@127.0.0.1:" + postgresPort + "/postgres";
                options.EnvironmentVariables["MANJU_HOST"] = "127.0.0.1";
                options.EnvironmentVariables["MANJU_PORT"] = port.ToString();
                options.EnvironmentVariables["MANJU_DESKTOP_CONTROL"] = "1";
                if (AllowModelTestSettings) options.EnvironmentVariables["MANJU_DESKTOP_SETTINGS_DIR"] = DataDirectory;
                if (File.Exists(ffmpegExecutable)) options.EnvironmentVariables["MANJU_FFMPEG_PATH"] = ffmpegExecutable;

                Volatile.Write(ref portInUse, 0);
                Volatile.Write(ref nodeListening, 0);
                node = new Process { StartInfo = options };
                node.OutputDataReceived += OnNodeOutput;
                node.ErrorDataReceived += OnNodeOutput;
                if (!node.Start()) throw new InvalidOperationException("无法启动工作台服务，请重新安装片场工作台。");
                node.BeginOutputReadLine();
                node.BeginErrorReadLine();
                var elapsed = Stopwatch.StartNew();
                while (!node.HasExited && elapsed.ElapsedMilliseconds < 80000)
                {
                    cancellation.ThrowIfCancellationRequested();
                    if (Volatile.Read(ref nodeListening) == 1 && CheckHealth(address) && !node.HasExited)
                    {
                        Url = address;
                        int launcherPid;
                        using (Process launcher = Process.GetCurrentProcess()) launcherPid = launcher.Id;
                        WriteNewFile(sessionFile, "{\"pid\":" + launcherPid + ",\"nodePid\":" + node.Id + ",\"url\":\"" + address
                            + "\",\"databasePort\":" + postgresPort + "}\n");
                        RememberPort(port);
                        return;
                    }
                    if (cancellation.WaitHandle.WaitOne(180)) cancellation.ThrowIfCancellationRequested();
                }
                if (!node.HasExited) break;
                node.WaitForExit();
                node.Dispose();
                node = null;
                if (Volatile.Read(ref portInUse) == 0) break;
            }
            throw new InvalidOperationException("工作台启动失败。请查看数据目录中的 studio.log。");
        }

        private int portInUse;
        private int nodeListening;
        private string readyMessage;

        private void OnNodeOutput(object sender, DataReceivedEventArgs args)
        {
            if (args.Data == null) return;
            if (args.Data.IndexOf("EADDRINUSE", StringComparison.Ordinal) >= 0) Volatile.Write(ref portInUse, 1);
            if (String.Equals(args.Data, readyMessage, StringComparison.Ordinal)) Volatile.Write(ref nodeListening, 1);
            AppendLine(nodeLog, args.Data);
        }

        private int ReadPreferredPort()
        {
            try
            {
                var file = new FileInfo(preferredPortFile);
                int port;
                return file.Exists && file.Length <= 10 && Int32.TryParse(File.ReadAllText(file.FullName, Utf8), out port)
                    && port >= 1024 && port <= IPEndPoint.MaxPort ? port : 0;
            }
            catch (IOException) { return 0; }
            catch (UnauthorizedAccessException) { return 0; }
        }

        private void RememberPort(int port)
        {
            try { File.WriteAllText(preferredPortFile, port.ToString(), Utf8); }
            catch (IOException) { WriteLog("无法保存工作台的本机地址。"); }
            catch (UnauthorizedAccessException) { WriteLog("无法保存工作台的本机地址。"); }
        }

        internal static bool CheckHealth(string address)
        {
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(address + "api/health");
                request.Proxy = null;
                request.AllowAutoRedirect = false;
                request.Timeout = request.ReadWriteTimeout = 1200;
                using (var response = (HttpWebResponse)request.GetResponse())
                using (Stream body = response.GetResponseStream())
                {
                    if (body == null || response.StatusCode != HttpStatusCode.OK) return false;
                    using (var reader = new StreamReader(body, Utf8))
                    {
                        var buffer = new char[32];
                        int read = reader.ReadBlock(buffer, 0, buffer.Length);
                        return new string(buffer, 0, read) == "{\"status\":\"ok\"}";
                    }
                }
            }
            catch (WebException) { return false; }
            catch (IOException) { return false; }
        }

        private static int AllocatePort(int preferred = 0)
        {
            if (preferred != 0)
            {
                var preferredListener = new TcpListener(IPAddress.Loopback, preferred);
                try
                {
                    preferredListener.Start();
                    return preferred;
                }
                catch (SocketException) { }
                finally { preferredListener.Stop(); }
            }
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            try { return ((IPEndPoint)listener.LocalEndpoint).Port; }
            finally { listener.Stop(); }
        }

        internal void Stop()
        {
            try { File.Delete(sessionFile); }
            catch (Exception error) { WriteLog("清除启动记录失败。" + error.GetType().Name); }
            if (node != null)
            {
                try
                {
                    if (!node.HasExited)
                    {
                        try { node.StandardInput.Close(); }
                        catch (IOException) { }
                        if (!node.WaitForExit(12000))
                        {
                            node.Kill();
                            node.WaitForExit(4000);
                        }
                    }
                }
                catch (Exception error) { WriteLog("停止工作台服务时遇到问题。" + error.GetType().Name); }
                finally { node.Dispose(); node = null; }
            }
            if (databaseRunning)
            {
                try { StopDatabase(); }
                catch (Exception error) { WriteLog(error.Message); }
            }
        }

        private void StopDatabase()
        {
            int result = RunChild(Path.Combine(postgresBin, "pg_ctl.exe"), 27000, true,
                "stop", "-D", clusterDirectory, "-m", "fast", "-w", "-t", "20");
            if (result != 0 && RunChild(Path.Combine(postgresBin, "pg_ctl.exe"), 6000, false, "status", "-D", clusterDirectory) == 0)
                throw new InvalidOperationException("片场的本地数据库仍在停止中。请稍后重启工作台，或查看 postgres.log。");
            databaseRunning = false;
        }

        public void Dispose()
        {
            Stop();
            try { File.Delete(StopRequest); }
            catch (IOException) { }
        }

        private int RunChild(string executable, int timeout, bool log, params string[] args)
        {
            using (var process = new Process { StartInfo = StartInfo(executable, DataDirectory, args) })
            {
                if (log)
                {
                    process.OutputDataReceived += (sender, e) => { if (e.Data != null) WriteLog(e.Data); };
                    process.ErrorDataReceived += (sender, e) => { if (e.Data != null) WriteLog(e.Data); };
                }
                if (!process.Start()) return -1;
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                // pg_ctl starts PostgreSQL detached, which can keep the utility's output handles open.
                // Wait for the utility process itself, without waiting for inherited pipes to close.
                if (process.WaitForExit(timeout)) return process.ExitCode;
                try { process.Kill(); process.WaitForExit(4000); }
                catch (InvalidOperationException) { }
                if (log) WriteLog(Path.GetFileName(executable) + " 超时。");
                return -1;
            }
        }

        private static ProcessStartInfo StartInfo(string executable, string workingDirectory, IEnumerable<string> args)
        {
            var info = new ProcessStartInfo(executable, String.Join(" ", args.Select(Quote)))
            {
                WorkingDirectory = workingDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Utf8,
                StandardErrorEncoding = Utf8
            };
            foreach (string name in info.EnvironmentVariables.Keys.Cast<string>().ToArray())
            {
                if (name.StartsWith("MANJU_", StringComparison.OrdinalIgnoreCase) || name.StartsWith("DEEPSEEK_", StringComparison.OrdinalIgnoreCase)
                    || name.StartsWith("NODE_", StringComparison.OrdinalIgnoreCase) || name.StartsWith("PG", StringComparison.OrdinalIgnoreCase))
                    info.EnvironmentVariables.Remove(name);
            }
            return info;
        }

        internal static string Quote(string value)
        {
            var quoted = new StringBuilder("\"");
            int slashes = 0;
            foreach (char letter in value)
            {
                if (letter == '\\') { slashes++; continue; }
                quoted.Append('\\', letter == '"' ? slashes * 2 + 1 : slashes).Append(letter);
                slashes = 0;
            }
            return quoted.Append('\\', slashes * 2).Append('"').ToString();
        }

        private static void WriteNewFile(string path, string contents)
        {
            string tempFile = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(tempFile, contents, Utf8);
                File.Move(tempFile, path);
            }
            finally { File.Delete(tempFile); }
        }

        private static void RotateLog(string path)
        {
            var file = new FileInfo(path);
            if (!file.Exists || file.Length < 4 * 1024 * 1024) return;
            File.Delete(path + ".previous");
            File.Move(path, path + ".previous");
        }

        internal void WriteLog(string message) { AppendLog(DataDirectory, message); }

        internal static void AppendLog(string dataDirectory, string message)
        {
            AppendLine(Path.Combine(dataDirectory, "launcher.log"), message);
        }

        private static void AppendLine(string path, string message)
        {
            lock (LogGate)
            {
                try { File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + message + Environment.NewLine, Utf8); }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }
    }

    // PostgreSQL's bootstrap SQL requires an ASCII spelling for its installed share path on Windows.
    private sealed class WindowsSharePath : IDisposable
    {
        private const uint RawTargetPath = 1;
        private const uint RemoveDefinition = 2;
        private const uint ExactMatchOnRemove = 4;
        private const uint NoBroadcast = 8;
        private readonly string device;
        private readonly string target;
        private readonly Mutex aliasLock;
        internal readonly string Path;

        private WindowsSharePath(string path, string device = null, string target = null, Mutex aliasLock = null)
        {
            Path = path;
            this.device = device;
            this.target = target;
            this.aliasLock = aliasLock;
        }

        internal static WindowsSharePath Open(string share)
        {
            if (!Directory.Exists(share)) throw new InvalidOperationException("安装文件不完整，缺少 PostgreSQL 初始化文件。");
            if (IsAscii(share)) return new WindowsSharePath(share);

            var shortName = new StringBuilder(32768);
            uint size = GetShortPathName(share, shortName, (uint)shortName.Capacity);
            if (size > 0 && size < shortName.Capacity && IsAscii(shortName.ToString()))
                return new WindowsSharePath(shortName.ToString());

            var aliasLock = new Mutex(false, @"Local\ManjuStudio.PostgresBootstrapPath");
            bool held = false;
            try
            {
                try { held = aliasLock.WaitOne(TimeSpan.FromMinutes(2)); }
                catch (AbandonedMutexException) { held = true; }
                if (!held) throw new InvalidOperationException("另一片场实例正在初始化数据库，请稍后重试。");

                string target = "\\??\\" + share;
                var currentTarget = new StringBuilder(4096);
                for (char drive = 'Z'; drive >= 'D'; drive--)
                {
                    string name = drive + ":";
                    if (QueryDosDevice(name, currentTarget, (uint)currentTarget.Capacity) != 0
                        || Marshal.GetLastWin32Error() != 2) continue;
                    if (DefineDosDevice(RawTargetPath | NoBroadcast, name, target))
                        return new WindowsSharePath(name + "\\", name, target, aliasLock);
                }
                throw new InvalidOperationException("Windows 无法为本地数据库创建临时路径。请改用全英文的安装路径。");
            }
            catch
            {
                if (held) aliasLock.ReleaseMutex();
                aliasLock.Dispose();
                throw;
            }
        }

        private static bool IsAscii(string path) { return path.All(letter => letter <= 0x7f); }

        public void Dispose()
        {
            if (aliasLock == null) return;
            try { DefineDosDevice(RawTargetPath | RemoveDefinition | ExactMatchOnRemove | NoBroadcast, device, target); }
            finally
            {
                aliasLock.ReleaseMutex();
                aliasLock.Dispose();
            }
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetShortPathName(string path, StringBuilder shortPath, uint capacity);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint QueryDosDevice(string device, StringBuilder target, uint capacity);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool DefineDosDevice(uint flags, string device, string target);
    }
}
