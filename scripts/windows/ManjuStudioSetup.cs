using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("片场漫剧工作台安装程序")]
[assembly: AssemblyDescription("片场漫剧工作台 Windows 本地版")]

internal static class ManjuStudioSetup
{
    private const string AppName = "片场漫剧工作台";
    private const string PayloadName = "ManjuStudio.Payload.zip";
    private const string HashName = "ManjuStudio.Payload.sha256";
    private const string InstalledMarker = ".installed-sha256";
    private const string StagingPrefix = ".stage-";
    private const string LauncherName = "ManjuStudio.exe";
    private const long MaxUnpackedBytes = 3L * 1024 * 1024 * 1024;
    private static readonly Assembly SetupAssembly = typeof(ManjuStudioSetup).Assembly;
    private static readonly string[] RequiredFiles = {
        LauncherName, "app/dist/index.html", "app/server/index.ts", "app/package.json",
        "runtime/node/node.exe", "runtime/postgres/bin/initdb.exe", "runtime/postgres/bin/pg_ctl.exe",
        "runtime/postgres/bin/postgres.exe"
    };

    [STAThread]
    private static int Main(string[] args)
    {
        AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
        AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        bool installOnly = args.Length == 1 && args[0] == "--install-only";
        if (installOnly)
        {
            try
            {
                Console.WriteLine(Install());
                return 0;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error.Message);
                return 1;
            }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (args.Length != 0)
        {
            MessageBox.Show("无法识别启动参数。", AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        using (var dialog = new SetupWindow())
        {
            return dialog.ShowDialog() == DialogResult.OK ? 0 : 1;
        }
    }

    private static string Install()
    {
        string installRoot = GetInstallRoot();
        string versionsRoot = Path.Combine(installRoot, "versions");
        Directory.CreateDirectory(FileSystemPath(installRoot));
        RequireRealDirectory(installRoot);
        Directory.CreateDirectory(FileSystemPath(versionsRoot));
        RequireRealDirectory(versionsRoot);

        string payloadHash = ReadPayloadHash();
        string destination = Path.Combine(versionsRoot, payloadHash.Substring(0, 24));
        string mutexName;
        using (var sha = SHA256.Create())
        {
            mutexName = @"Local\ManjuStudio-Setup-" + Hex(sha.ComputeHash(System.Text.Encoding.UTF8.GetBytes(destination.ToUpperInvariant())));
        }
        using (var installMutex = new Mutex(false, mutexName))
        {
            try
            {
                if (!installMutex.WaitOne(TimeSpan.FromMinutes(2)))
                    throw new IOException("另一个片场安装程序仍在运行。请稍后再打开。");
            }
            catch (AbandonedMutexException) { /* Ownership transfers to this install process. */ }

            try
            {
                if (Directory.Exists(FileSystemPath(destination))) return FindInstalledLauncher(destination, payloadHash);

                string stagingPath = Path.Combine(versionsRoot, StagingPrefix + Guid.NewGuid().ToString("N").Substring(0, 16));
                Directory.CreateDirectory(FileSystemPath(stagingPath));
                try
                {
                    using (Stream payload = SetupAssembly.GetManifestResourceStream(PayloadName))
                    using (var sha = SHA256.Create())
                    {
                        if (payload == null || !payload.CanSeek || Hex(sha.ComputeHash(payload)) != payloadHash)
                            throw new InvalidDataException("安装包校验失败，请重新获取安装包。");
                        payload.Position = 0;
                        using (var archive = new ZipArchive(payload, ZipArchiveMode.Read, true)) Extract(archive, stagingPath);
                    }
                    RequirePayloadFiles(stagingPath);
                    File.WriteAllText(FileSystemPath(Path.Combine(stagingPath, InstalledMarker)), payloadHash);
                    try { Directory.Move(FileSystemPath(stagingPath), FileSystemPath(destination)); }
                    catch (IOException) { if (!Directory.Exists(FileSystemPath(destination))) throw; }
                    return FindInstalledLauncher(destination, payloadHash);
                }
                finally { RemoveStagingDirectory(versionsRoot, stagingPath); }
            }
            finally { installMutex.ReleaseMutex(); }
        }
    }

    private static string GetInstallRoot()
    {
        string configured = Environment.GetEnvironmentVariable("MANJU_DESKTOP_INSTALL_DIR");
        string localData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string path = String.IsNullOrWhiteSpace(configured) ? Path.Combine(localData, "ManjuStudio") : configured;
        if (path.Length < 4 || !Char.IsLetter(path[0]) || path[1] != ':' || (path[2] != '\\' && path[2] != '/'))
            throw new IOException("片场安装目录必须使用本机磁盘的绝对路径。");
        string fullPath = Path.GetFullPath(path).TrimEnd('\\', '/');
        if (fullPath.Length < 4) throw new IOException("请选择本机磁盘上的安装文件夹。");
        return fullPath;
    }

    private static void RequireRealDirectory(string directory)
    {
        var attributes = File.GetAttributes(FileSystemPath(directory));
        if ((attributes & FileAttributes.Directory) == 0 || (attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("片场安装目录不是普通文件夹。");
    }

    // All storage paths have already been expanded and checked. The extended Windows form
    // allows long dependency paths independently of system policy and the common app manifest.
    private static string FileSystemPath(string path)
    {
        return @"\\?\" + path;
    }

    private static string FindInstalledLauncher(string directory, string payloadHash)
    {
        RequireRealDirectory(directory);
        string marker = FileSystemPath(Path.Combine(directory, InstalledMarker));
        var info = new FileInfo(marker);
        if (!info.Exists || info.Length != 64 || File.ReadAllText(marker) != payloadHash)
            throw new IOException("这个版本的安装目录不完整。请移走该版本文件夹，再重新安装。\n" + directory);
        RequirePayloadFiles(directory);
        return Path.Combine(directory, LauncherName);
    }

    private static void RequirePayloadFiles(string directory)
    {
        foreach (string file in RequiredFiles)
        {
            string path = FileSystemPath(Path.Combine(directory, file.Replace('/', Path.DirectorySeparatorChar)));
            if (!File.Exists(path) || new FileInfo(path).Length == 0)
                throw new InvalidDataException("安装文件不完整。请重新获取安装包。\n" + file);
        }
    }

    private static string ReadPayloadHash()
    {
        using (Stream stream = SetupAssembly.GetManifestResourceStream(HashName))
        {
            if (stream == null || stream.Length > 128)
                throw new InvalidDataException("安装包缺少校验信息。请重新获取安装包。");
            using (var reader = new StreamReader(stream))
            {
                string value = reader.ReadToEnd().Trim();
                if (value.Length != 64) throw new InvalidDataException("安装包校验信息无效。");
                foreach (char digit in value)
                    if (!(digit >= '0' && digit <= '9') && !(digit >= 'a' && digit <= 'f'))
                        throw new InvalidDataException("安装包校验信息无效。");
                return value;
            }
        }
    }

    private static string Hex(byte[] bytes)
    {
        return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }

    private static void Extract(ZipArchive archive, string stagingPath)
    {
        if (archive.Entries.Count > 60000) throw new InvalidDataException("安装包中的文件数量异常。");
        string safeRoot = stagingPath + Path.DirectorySeparatorChar;
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var buffer = new byte[128 * 1024];
        long totalBytes = 0;
        foreach (ZipArchiveEntry entry in archive.Entries)
        {
            string name = entry.FullName.Replace('\\', '/');
            bool isDirectory = name.EndsWith("/", StringComparison.Ordinal);
            if (isDirectory) name = name.Substring(0, name.Length - 1);
            ValidateArchivePath(entry, name, isDirectory);
            string output = Path.GetFullPath(Path.Combine(stagingPath, name.Replace('/', Path.DirectorySeparatorChar)));
            if (!output.StartsWith(safeRoot, StringComparison.OrdinalIgnoreCase) || !paths.Add(output))
                throw new InvalidDataException("安装包包含不安全或重复的路径。");

            if (isDirectory)
            {
                Directory.CreateDirectory(FileSystemPath(output));
                continue;
            }
            long size = entry.Length;
            if (size < 0 || size > MaxUnpackedBytes - totalBytes)
                throw new InvalidDataException("安装包的解压大小超过限制。");
            totalBytes += size;
            Directory.CreateDirectory(FileSystemPath(Path.GetDirectoryName(output)));
            using (Stream input = entry.Open())
            using (FileStream file = new FileStream(FileSystemPath(output), FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                long remaining = size;
                int count;
                while ((count = input.Read(buffer, 0, buffer.Length)) != 0)
                {
                    if (count > remaining) throw new InvalidDataException("安装包中文件长度异常。");
                    file.Write(buffer, 0, count);
                    remaining -= count;
                }
                if (remaining != 0) throw new InvalidDataException("安装包中的文件不完整。");
            }
        }
    }

    private static void ValidateArchivePath(ZipArchiveEntry entry, string name, bool isDirectory)
    {
        int unixType = (entry.ExternalAttributes >> 16) & 0xf000;
        if ((entry.ExternalAttributes & (int)FileAttributes.ReparsePoint) != 0
            || (unixType != 0 && unixType != (isDirectory ? 0x4000 : 0x8000))
            || (isDirectory && entry.Length != 0) || name.Equals(InstalledMarker, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("安装包包含无效的文件类型。");

        foreach (string part in name.Split('/'))
        {
            if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(".", StringComparison.Ordinal)
                || part.EndsWith(" ", StringComparison.Ordinal) || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
                || IsDeviceName(part))
                throw new InvalidDataException("安装包包含不安全的路径。");
        }
    }

    private static bool IsDeviceName(string part)
    {
        int dot = part.IndexOf('.');
        string stem = (dot < 0 ? part : part.Substring(0, dot)).TrimEnd(' ').ToUpperInvariant();
        if (stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL") return true;
        return stem.Length == 4 && (stem.StartsWith("COM", StringComparison.Ordinal) || stem.StartsWith("LPT", StringComparison.Ordinal))
            && "123456789¹²³".IndexOf(stem[3]) >= 0;
    }

    private static void RemoveStagingDirectory(string versionsRoot, string stagingPath)
    {
        if (!String.Equals(Path.GetDirectoryName(stagingPath), versionsRoot, StringComparison.OrdinalIgnoreCase)
            || !Path.GetFileName(stagingPath).StartsWith(StagingPrefix, StringComparison.Ordinal)
            || !Directory.Exists(FileSystemPath(stagingPath))) return;
        try
        {
            RequireRealDirectory(stagingPath);
            Directory.Delete(FileSystemPath(stagingPath), true);
        }
        catch (IOException) { /* A leftover staging directory cannot be mistaken for an installed version. */ }
        catch (UnauthorizedAccessException) { }
    }

    private static void CreateStartMenuShortcut(string launcher)
    {
        string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
        if (String.IsNullOrEmpty(programs)) throw new IOException("无法打开开始菜单目录。");
        string linkPath = Path.Combine(programs, AppName + ".lnk");
        Type shellType = Type.GetTypeFromProgID("WScript.Shell", true);
        object shell = Activator.CreateInstance(shellType);
        object shortcut = null;
        try
        {
            shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { linkPath });
            Type shortcutType = shortcut.GetType();
            shortcutType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { launcher });
            shortcutType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { Path.GetDirectoryName(launcher) });
            shortcutType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { AppName });
            shortcutType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
        }
        finally
        {
            if (shortcut != null) Marshal.FinalReleaseComObject(shortcut);
            Marshal.FinalReleaseComObject(shell);
        }
    }

    private sealed class SetupWindow : Form
    {
        private readonly Label status;
        private bool finishing;

        public SetupWindow()
        {
            Text = AppName + "安装";
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MinimizeBox = false;
            MaximizeBox = false;
            ControlBox = false;
            ClientSize = new System.Drawing.Size(396, 92);
            status = new Label { AutoSize = true, Left = 16, Top = 16, Text = "正在安装片场漫剧工作台，请稍候。" };
            Controls.Add(status);
            Controls.Add(new ProgressBar { Left = 16, Top = 46, Width = 364, Height = 18, Style = ProgressBarStyle.Marquee });
            Shown += RunInstall;
            FormClosing += (sender, e) => { if (!finishing && e.CloseReason == CloseReason.UserClosing) e.Cancel = true; };
        }

        private async void RunInstall(object sender, EventArgs args)
        {
            try
            {
                string launcher = await Task.Run((Func<string>)Install);
                status.Text = "正在启动片场漫剧工作台。";
                if (String.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("MANJU_DESKTOP_INSTALL_DIR")))
                {
                    try { CreateStartMenuShortcut(launcher); }
                    catch (Exception)
                    {
                        MessageBox.Show(this, "安装完成。开始菜单快捷方式未能创建，可以从安装程序再次打开。",
                            AppName, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                }
                using (Process process = Process.Start(new ProcessStartInfo(launcher) {
                    UseShellExecute = true, WorkingDirectory = Path.GetDirectoryName(launcher)
                })) { }
                finishing = true;
                DialogResult = DialogResult.OK;
            }
            catch (Exception error)
            {
                MessageBox.Show(this, "无法安装或启动片场漫剧工作台。\n\n" + error.Message,
                    AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
                finishing = true;
                DialogResult = DialogResult.Cancel;
            }
        }
    }
}
