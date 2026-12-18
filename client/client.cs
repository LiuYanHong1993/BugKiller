// agent-platform Windows 客户端（原生 WinForms，零外部依赖）
//  - 双击即用：未安装 → 一键安装向导（复制载荷 + 写注册表卸载项 + 快捷方式）
//  - 已安装 → 托盘常驻 + 主窗口（WebView2 内嵌 Web UI；不可用则回退浏览器打开）
//  - 内核管理：自动探测 Node、拉起 scripts/serve.js、捕获令牌 URL、崩溃自动重启 ×3
//  - C# 5 语法（系统 csc 可编译）；WebView2 仅在 WEBVIEW2 定义时参与编译
//
// 编译：
//   csc /target:winexe /platform:x64 /out:agent-platform.exe /define:WEBVIEW2
//       /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Core.dll
//       /r:webview2\Microsoft.Web.WebView2.Core.dll /r:webview2\Microsoft.Web.WebView2.WinForms.dll
//       client.cs

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AgentPlatform
{
    internal static class Program
    {
        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        /// <summary>窗体标题栏 DWM 深浅色（Win10 20H1+/Win11，DWMWA_USE_IMMERSIVE_DARK_MODE）</summary>
        internal static void ApplyDarkTitlebar(Form f, bool dark = true)
        {
            try
            {
                int on = dark ? 1 : 0;
                if (DwmSetWindowAttribute(f.Handle, 20, ref on, 4) != 0)
                {
                    DwmSetWindowAttribute(f.Handle, 19, ref on, 4);
                }
            }
            catch { }
        }

        [DllImport("user32.dll")]
        internal static extern void ReleaseCapture();

        [DllImport("user32.dll")]
        internal static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        internal static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll")]
        internal static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        [DllImport("user32.dll")]
        internal static extern bool SetForegroundWindow(IntPtr hWnd);

        internal const int WM_NCLBUTTONDOWN = 0xA1;
        internal const int HTCAPTION = 0x2;
        internal const uint MOD_CONTROL = 0x2;
        internal const uint MOD_ALT = 0x1;
        internal const uint MOD_NOREPEAT = 0x4000;

        /** 活跃 WebView2 实例（object 持有，WEBVIEW2 构建内转型使用） */
        internal static object ActiveWv;
        /// <summary>WebView2 → 宿主的「检查更新」请求标志（MainForm 定时器消费）</summary>
        internal static volatile bool CheckUpdateRequested;
        /// <summary>主窗体静态引用（WebView2Host 内回调使用）</summary>
        internal static MainForm MainWin;

        /** JS → 宿主消息（会话标题等） */
        internal static Action<string> WebMessageSink;

        /** 后台回合完成通知（turn-done → 托盘气泡，仅窗体不可见时） */
        internal static Action<string> NotifySink;

        [DllImport("shell32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

        /// <summary>Win10/11 通知（toast / 托盘气泡）需要显式 AppUserModelID，否则常被系统静默丢弃</summary>
        internal static void InitAppId()
        {
            try { SetCurrentProcessExplicitAppUserModelID("BugKiller.Desktop.Client"); } catch { }
        }

        [STAThread]
        private static void Main(string[] args)
        {
            bool hasFlag = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (string.Equals(args[i], "--uninstall", StringComparison.OrdinalIgnoreCase)) hasFlag = true;
            }
            if (hasFlag) { Uninstaller.Run(); return; }

            InitAppId(); // 通知系统身份（toast/气泡可见性前提）
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            ClientController client = new ClientController();
            client.Run(args);
        }
    }

    internal sealed class ClientController : ApplicationContext
    {
        private const string RegKey = "Software\\AgentPlatform";
        internal static ClientController _instance;
        /// <summary>通知中心：toast 落一份到内核通知历史（fire-and-forget）</summary>
        internal void PostNotification(string title, string body, string kind)
        {
            var ep = KernelEndpoint();
            if (ep == null) return;
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
                var req = (HttpWebRequest)WebRequest.Create(ep[0] + "/api/notifications");
                req.UserAgent = "BugKiller-Client";
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Headers.Add("Authorization", "Bearer " + ep[1]);
                req.Timeout = 3000;
                req.Proxy = null;
                var payload = "{\"kind\":\"" + kind + "\",\"title\":\"" + (title ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\",\"body\":\"" + (body ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
                var bytes = System.Text.Encoding.UTF8.GetBytes(payload);
                req.ContentLength = bytes.Length;
                req.GetRequestStream().Write(bytes, 0, bytes.Length);
                using (var res = (HttpWebResponse)req.GetResponse()) { /* fire-and-forget */ }
            }
            catch { /* 通知落盘失败静默 */ }
        }
        private static readonly Regex UrlRx = new Regex(
            @"http://127\.0\.0\.1:\d+/\?token=[0-9a-fA-F]+", RegexOptions.Compiled);

        private NotifyIcon _tray;
        private MainForm _form;
        private Process _kernel;
        private string _kernelUrl;
        private string _installDir;
        private string _nodePath;
        private bool _stopping;
        private int _restarts;
        private System.Windows.Forms.Timer _restartTimer;

        public ClientController()
        {
        }

        public void Run(string[] args)
        {
            bool created;
            Mutex mutex = new Mutex(true, "Local\\AgentPlatformClient", out created);
            if (!created)
            {
                MessageBox.Show("agent-platform 已在运行（托盘图标）。", "agent-platform",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            // WebView2 程序集在包内 webview2\ 子目录 → 注册解析器（否则 CLR 只找 exe 根目录）
            AppDomain.CurrentDomain.AssemblyResolve += delegate(object s, ResolveEventArgs e2)
            {
                string n = e2.Name;
                if (n == null || n.IndexOf("Microsoft.Web.WebView2", StringComparison.OrdinalIgnoreCase) < 0) return null;
                string simple = n.Split(new[] { ',' })[0];
                string[] probes = new string[]
                {
                    Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "webview2", simple + ".dll"),
                    Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "client", "webview2", simple + ".dll")
                };
                for (int i = 0; i < probes.Length; i++)
                {
                    if (File.Exists(probes[i])) return System.Reflection.Assembly.LoadFrom(probes[i]);
                }
                return null;
            };

            // ---- 解析安装目录：注册表 → 便携模式（exe 旁有 scripts/serve.js）→ 安装向导 ----
            _installDir = ReadInstallDirFromRegistry();
            if (_installDir == null && File.Exists(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "scripts", "serve.js")))
            {
                _installDir = AppDomain.CurrentDomain.BaseDirectory; // 便携/开发模式
            }
            if (_installDir == null)
            {
                SetupWizard wizard = new SetupWizard();
                if (wizard.ShowDialog() != DialogResult.OK)
                {
                    return; // 用户取消安装
                }
                _installDir = wizard.InstalledDir;
            }

            _nodePath = FindNode();
            if (_nodePath == null)
            {
                MessageBox.Show("未找到 Node.js（需要 >= 22.6）。请安装 Node 后重试。",
                    "agent-platform", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            Application.ThreadException += OnThreadException;
            Log("客户端启动（installDir=" + _installDir + "，node=" + _nodePath + "）");

            CreateTray();
            _instance = this;
            _form = new MainForm(this);
            Program.MainWin = _form;
            _form.Show();

            StartKernel();
            StartUpdateCheck(false);
            StartModelServerWatcher();
            Application.Run(this);
        }

        // ================= 推理服务托管（llama-server 隐藏后台启动） =================

        private Process _modelServer;
        private string _modelServerPath;
        private string _modelServerArgs;

        /// <summary>后台守护：端点不通时自动隐藏拉起 llama-server（60s 轮询，无 cmd 窗口）</summary>
        private void StartModelServerWatcher()
        {
            System.Threading.Thread t = new System.Threading.Thread(ModelServerLoop);
            t.IsBackground = true;
            t.Start();
        }

        private string ReadConfigString(string key)
        {
            try
            {
                string file = Path.Combine(_installDir, "data", "client-config.json");
                if (!File.Exists(file)) return null;
                string json = File.ReadAllText(file);
                Match m = Regex.Match(json, "\"" + key + "\"\\s*:\\s*\"([^\"]+)\"");
                return m.Success ? m.Groups[1].Value.Replace("\\\\", "\\") : null;
            }
            catch { return null; }
        }

        private void ModelServerLoop()
        {
            // 配置：data/client-config.json 的 modelServerPath / modelServerArgs；缺省用本机常见安装位置
            _modelServerPath = ReadConfigString("modelServerPath") ?? "D:\\AI\\llama.cpp\\llama-server.exe";
            _modelServerArgs = ReadConfigString("modelServerArgs")
                ?? "-m D:\\AI\\models\\Qwen3.8-27B-UD-IQ2_XXS.gguf --port 8081 --alias qwen-local";
            string baseUrl = ReadConfigBaseUrl() ?? "http://127.0.0.1:8081/v1";
            if (!File.Exists(_modelServerPath))
            {
                Log("[model] 未找到推理服务程序（" + _modelServerPath + "），托管已跳过（可在 data/client-config.json 配置 modelServerPath/modelServerArgs）");
                return;
            }
            Log("[model] 推理服务托管已启动： watching " + baseUrl + "（程序 " + _modelServerPath + "）");
            bool wasUp = false;
            for (;;)
            {
                bool up = ProbeEndpoint(baseUrl);
                if (up && !wasUp) Log("[model] 推理服务在线");
                if (!up)
                {
                    bool mine = _modelServer != null && !_modelServer.HasExited;
                    if (!mine)
                    {
                        try
                        {
                            ProcessStartInfo psi = new ProcessStartInfo();
                            psi.FileName = _modelServerPath;
                            psi.Arguments = _modelServerArgs;
                            psi.UseShellExecute = false;      // 不经过 shell
                            psi.CreateNoWindow = true;        // 无 cmd 黑框
                            psi.WorkingDirectory = Path.GetDirectoryName(_modelServerPath);
                            _modelServer = Process.Start(psi);
                            Log("[model] 端点不可达 → 已后台拉起推理服务（pid=" + _modelServer.Id + "，隐藏窗口，模型加载约 1-2 分钟）");
                        }
                        catch (Exception ex)
                        {
                            Log("[model] 拉起失败：" + ex.Message);
                        }
                    }
                }
                wasUp = up;
                System.Threading.Thread.Sleep(60000);
            }
        }

        /// <summary>本地端点探活：不走系统代理（127.0.0.1 直连），3 秒超时</summary>
        private static bool ProbeEndpoint(string baseUrl)
        {
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl.TrimEnd('/') + "/models");
                req.UserAgent = "BugKiller-Client";
                req.Timeout = 3000;
                req.Proxy = null;
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                {
                    return true; // 任意 HTTP 响应（含 503 模型加载中）= 服务进程存活，不重复拉起
                }
            }
            catch { return false; }
        }

        // ================= 自动更新检查 =================

        private const string AppVersion = "0.9.0";
        private const string ReleasesApi = "https://api.github.com/repos/LiuYanHong1993/BugKiller/releases/latest";

        public void StartUpdateCheck(bool force)
        {
            System.Threading.Thread t = new System.Threading.Thread(delegate() { CheckUpdateLoop(force); });
            t.IsBackground = true;
            t.Start();
        }

        /// <summary>把检查结果推给 Web UI（设置页「版本与更新」卡片内联显示）。ExecuteScriptAsync 必须在 UI 线程调用。</summary>
        private void PushUpdateResult(string status, string tag, string message)
        {
            try
            {
                string esc = (message ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", " ").Replace("\r", "");
                string payload = "{\"status\":\"" + status + "\",\"tag\":\"" + (tag ?? "") + "\",\"version\":\"" + AppVersion + "\",\"message\":\"" + esc + "\"}";
                if (_form != null && Program.ActiveWv != null)
                {
                    _form.BeginInvoke((MethodInvoker)delegate
                    {
                        try
                        {
                            var wv2 = Program.ActiveWv as Microsoft.Web.WebView2.WinForms.WebView2;
                            if (wv2 != null)
                                wv2.ExecuteScriptAsync("window.__updateResult && window.__updateResult(" + payload + ");");
                        }
                        catch { }
                    });
                }
            }
            catch { }
        }

        private void CheckUpdateLoop(bool force)
        {
            try
            {
                if (!force) System.Threading.Thread.Sleep(15000); // 启动稳定后再查，不抢启动资源
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(ReleasesApi);
                req.UserAgent = "BugKiller-Client/" + AppVersion;
                req.Timeout = 10000;
                req.Proxy = WebRequest.GetSystemWebProxy(); // 走系统代理（离线/被墙则静默跳过）
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(res.GetResponseStream()))
                {
                    string json = sr.ReadToEnd();
                    string tag = Regex.Match(json, "\"tag_name\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;
                    string url = Regex.Match(json, "\"html_url\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;
                    // 找 zip 安装包附件（browser_download_url 里挑 agent-platform-*.zip）
                    string zipUrl = "";
                    foreach (Match am in Regex.Matches(json, "\"browser_download_url\"\\s*:\\s*\"([^\"]+)\""))
                    {
                        string u = am.Groups[1].Value;
                        if (u.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) && u.IndexOf("agent-platform-", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            zipUrl = u;
                            break;
                        }
                    }
                    Log("[update] 最新=" + tag + " 当前=v" + AppVersion + (zipUrl != "" ? "（含安装包）" : ""));
                    if (string.IsNullOrEmpty(tag))
                    {
                        if (force) NotifyCheckResult("检查失败：发布信息为空", null);
                        return;
                    }
                    string remote = tag.TrimStart('v', 'V');
                    bool newer = IsNewerVersion(remote, AppVersion);
                    if (newer && zipUrl != "")
                    {
                        string zurl = zipUrl;
                        if (_form != null)
                        {
                            _form.BeginInvoke((MethodInvoker)delegate
                            {
                                NotifyToast.ShowToast("发现新版本 " + tag, "点击自动下载并安装（当前 v" + AppVersion + "）",
                                    delegate { BeginAutoUpdate(zurl, tag); });
                                Log("[update] 发现新版本，已提示自动更新：" + tag);
                            });
                        }
                        PushUpdateResult("found", tag, "发现新版本 " + tag + "，可一键下载安装");
                    }
                    else if (newer)
                    {
                        string open = string.IsNullOrEmpty(url) ? "https://github.com/LiuYanHong1993/BugKiller/releases" : url;
                        if (_form != null)
                        {
                            _form.BeginInvoke((MethodInvoker)delegate { NotifyToast.ShowToast("发现新版本 " + tag, "点此打开下载页（当前 v" + AppVersion + "）", open); });
                        }
                        PushUpdateResult("found", tag, "发现新版本 " + tag + "（无安装包附件，请到发布页手动下载）");
                    }
                    else if (force)
                    {
                        NotifyCheckResult("当前已是最新版本 v" + AppVersion, null);
                        PushUpdateResult("latest", tag, "当前已是最新版本 v" + AppVersion);
                    }
                }
            }
            catch (Exception ex)
            {
                Log("[update] 检查跳过：" + ex.Message);
                if (force) NotifyCheckResult("检查失败：" + ex.Message, null);
                PushUpdateResult("error", "", "检查失败：" + ex.Message);
            }
        }

        private void NotifyCheckResult(string msg, string clickUrl)
        {
            Log("[update] " + msg);
            if (_form != null)
            {
                _form.BeginInvoke((MethodInvoker)delegate { NotifyToast.ShowToast("检查更新", msg, clickUrl); });
            }
        }

        // ---- 自动更新：下载 → 解压 → 验签 → 确认 → 升级脚本换文件 → 重启 ----

        private void BeginAutoUpdate(string zipUrl, string tag)
        {
            System.Threading.Thread t = new System.Threading.Thread(delegate() { AutoUpdateWorker(zipUrl, tag); });
            t.IsBackground = true;
            t.Start();
        }

        private void AutoUpdateWorker(string zipUrl, string tag)
        {
            try
            {
                string work = Path.Combine(Path.GetTempPath(), "BugKiller-update");
                string zipFile = Path.Combine(work, "update.zip");
                string extDir = Path.Combine(work, "pkg");
                Directory.CreateDirectory(work);
                Log("[update] 开始下载：" + zipUrl);
                PushUpdateResult("downloading", tag, "正在下载新版本…");
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(zipUrl);
                req.UserAgent = "BugKiller-Client/" + AppVersion;
                req.Proxy = WebRequest.GetSystemWebProxy();
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                using (Stream inS = res.GetResponseStream())
                using (FileStream fs = new FileStream(zipFile, FileMode.Create, FileAccess.Write))
                {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = inS.Read(buf, 0, buf.Length)) > 0) fs.Write(buf, 0, n);
                }
                Log("[update] 下载完成 " + new FileInfo(zipFile).Length + " 字节，解压中…");
                PushUpdateResult("verifying", tag, "下载完成，正在解压并验签…");
                if (Directory.Exists(extDir)) Directory.Delete(extDir, true);
                ZipFile.ExtractToDirectory(zipFile, extDir);
                // zip 内可能带一层顶层目录（Compress-Archive 打包目录名）→ 找包根
                string root = extDir;
                string[] subs = Directory.GetDirectories(extDir);
                if (subs.Length == 1 && Directory.GetFiles(extDir).Length == 0) root = subs[0];
                if (!File.Exists(Path.Combine(root, "manifest.json")) || !File.Exists(Path.Combine(root, "scripts", "verify-package.mjs")))
                    throw new Exception("包结构不完整（缺少 manifest.json）");
                // 复用随包校验器：Ed25519 验签 + 全量 sha256
                ProcessStartInfo vp = new ProcessStartInfo();
                vp.FileName = _nodePath;
                vp.Arguments = "\"scripts\\verify-package.mjs\" \"" + root + "\"";
                vp.WorkingDirectory = root;
                vp.UseShellExecute = false;
                vp.CreateNoWindow = true;
                vp.RedirectStandardOutput = true;
                vp.RedirectStandardError = true;
                using (Process p = Process.Start(vp))
                {
                    string so = p.StandardOutput.ReadToEnd();
                    string se = p.StandardError.ReadToEnd();
                    if (!p.WaitForExit(60000)) throw new Exception("验签超时");
                    if (p.ExitCode != 0) throw new Exception("验签失败：" + (so + se).Trim());
                    Log("[update] " + so.Trim());
                }
                PushUpdateResult("ready", tag, "验签通过，等待确认安装…");
                if (_form != null)
                {
                    _form.BeginInvoke((MethodInvoker)delegate
                    {
                        try
                        {
                            DialogResult dr = UpdateDialog.Show(tag);
                            if (dr != DialogResult.OK) { Log("[update] 用户取消安装"); PushUpdateResult("cancelled", tag, "已取消安装"); return; }
                            ApplyUpdate(root);
                        }
                        catch (Exception ex2) { Log("[update] 安装失败：" + ex2.Message); PushUpdateResult("error", tag, "安装失败：" + ex2.Message); }
                    });
                }
            }
            catch (Exception ex)
            {
                Log("[update] 自动更新失败：" + ex.Message);
                PushUpdateResult("error", tag, "自动更新失败：" + ex.Message);
                if (_form != null)
                {
                    _form.BeginInvoke((MethodInvoker)delegate
                    {
                        NotifyToast.ShowToast("更新失败", ex.Message, "https://github.com/LiuYanHong1993/BugKiller/releases");
                    });
                }
            }
        }

        private void ApplyUpdate(string newDir)
        {
            string exe = Process.GetCurrentProcess().MainModule.FileName;
            int pid = Process.GetCurrentProcess().Id;
            string cmd = Path.Combine(Path.GetTempPath(), "BugKiller-update", "apply.cmd");
            StringBuilder sb = new StringBuilder();
            sb.AppendLine("@echo off");
            sb.AppendLine(":wait");
            sb.AppendLine("tasklist /FI \"PID eq " + pid + "\" 2>nul | find /I \"" + pid + "\" >nul");
            sb.AppendLine("if not errorlevel 1 (timeout /t 1 /nobreak >nul & goto wait)");
            // data/（用户数据）与 webview2-profile（缓存）原地保留，不参与覆盖
            sb.AppendLine("robocopy \"" + newDir + "\" \"" + _installDir + "\" /E /NFL /NDL /NJH /NJS /NP /XD data webview2-profile");
            sb.AppendLine("start \"\" \"" + exe + "\"");
            sb.AppendLine("del \"%~f0\"");
            File.WriteAllText(cmd, sb.ToString(), Encoding.Default); // cmd 脚本按本地代码页解析
            Log("[update] 升级脚本就绪，退出客户端：" + cmd);
            Process.Start(new ProcessStartInfo
            {
                FileName = "cmd.exe",
                Arguments = "/c \"" + cmd + "\"",
                CreateNoWindow = true,
                UseShellExecute = false
            });
            ExitApp();
        }

        private static bool IsNewerVersion(string remote, string local)
        {
            string[] a = remote.Split('.');
            string[] b = local.Split('.');
            int n = Math.Max(a.Length, b.Length);
            for (int i = 0; i < n; i++)
            {
                int x = 0, y = 0;
                if (i < a.Length) int.TryParse(a[i], out x);
                if (i < b.Length) int.TryParse(b[i], out y);
                if (x != y) return x > y;
            }
            return false;
        }

        private static void OnThreadException(object sender, ThreadExceptionEventArgs e)
        {
            Log("UI 异常: " + e.Exception.Message);
        }

        // ================= 内核管理 =================

        public void StartKernel()
        {
            if (_kernel != null && !_kernel.HasExited) return;

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = _nodePath;
            psi.Arguments = "--experimental-strip-types --no-warnings --experimental-sqlite \"scripts\\serve.js\"";
            psi.WorkingDirectory = _installDir;
            psi.UseShellExecute = false;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.CreateNoWindow = true;
            // 内核 stdout/stderr 是 UTF-8；不显式指定会被当 GBK 解码，全角标点吞掉 URL 首字母
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            string baseUrl = ReadConfigBaseUrl();
            if (baseUrl != null) psi.EnvironmentVariables["MYAGENT_BASE_URL"] = baseUrl;

            try
            {
                _kernel = Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show("内核启动失败：" + ex.Message, "agent-platform",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            _kernel.OutputDataReceived += OnKernelStdout;
            _kernel.ErrorDataReceived += OnKernelStderr;
            _kernel.BeginOutputReadLine();
            _kernel.BeginErrorReadLine();
            _kernel.Exited += OnKernelExited;
            _kernel.EnableRaisingEvents = true;
            Log("内核已启动 pid=" + _kernel.Id);
        }

        public void RestartKernel()
        {
            StopKernel();
            Thread.Sleep(300);
            StartKernel();
        }

        public void ExitApp()
        {
            _stopping = true;
            StopKernel();
            if (_tray != null) _tray.Visible = false;
            Application.Exit();
        }

        private void StopKernel()
        {
            if (_kernel != null && !_kernel.HasExited)
            {
                try { _kernel.Kill(); } catch { }
            }
            _kernel = null;
        }

        private void OnKernelStdout(object sender, DataReceivedEventArgs e)
        {
            if (e.Data == null) return;
            Log("[kernel] " + e.Data);
            Match m = UrlRx.Match(e.Data);
            if (m.Success)
            {
                _kernelUrl = m.Value;
                UiPost(delegate
                {
                    try { OnKernelUrlReady(_kernelUrl); }
                    catch (Exception ex) { Log("URL 就绪处理异常: " + ex.Message); }
                });
            }
        }

        /// <summary>把动作投递到 UI 线程；窗体未就绪时直接在线程池执行（都兜 try）</summary>
        private void UiPost(Action action)
        {
            try
            {
                if (_form != null && _form.IsHandleCreated)
                {
                    _form.BeginInvoke(action);
                    return;
                }
            }
            catch { }
            try { action(); } catch (Exception ex) { Log("UiPost 直接执行异常: " + ex.Message); }
        }

        private void OnKernelStderr(object sender, DataReceivedEventArgs e)
        {
            if (e.Data == null) return;
            Log("[kernel:err] " + e.Data);
        }

        private void OnKernelExited(object sender, EventArgs e)
        {
            UiPost(delegate
            {
                if (_stopping) return;
                _restarts++;
                if (_restarts > 3)
                {
                    NotifyToast.ShowToast("⚠ 内核连续崩溃", "已停止 —— 点此查看日志", delegate { ShowMain(); });
                    return;
                }
                NotifyToast.ShowToast("⚠ 内核退出", "2 秒后自动重启（" + _restarts + "/3）", delegate { ShowMain(); });
                if (_restartTimer == null)
                {
                    _restartTimer = new System.Windows.Forms.Timer();
                    _restartTimer.Interval = 2000;
                    _restartTimer.Tick += delegate
                    {
                        _restartTimer.Stop();
                        StartKernel();
                    };
                }
                _restartTimer.Start();
            });
        }

        private void OnKernelUrlReady(string url)
        {
            Log("URL 就绪回调: " + url);
            if (_form != null && !_form.IsDisposed) _form.LoadInto(url);
            NotifyToast.ShowToast("BugKiller 已就绪", "点此打开主窗口", delegate { ShowMain(); });
        }

                /// <summary>托盘/外部跳转到指定 URL（主窗口 WebView2 导航）</summary>
        public void NavigateUrl(string url)
        {
            if (_form != null && !_form.IsDisposed) _form.LoadInto(url);
        }

public string KernelUrl
        {
            get { return _kernelUrl; }
        }

        // ================= 主窗口承载 =================

        public void LoadInto(MainForm form) // 供重启后重新导航
        {
            if (_kernelUrl != null) form.LoadInto(_kernelUrl);
        }

        public void BeginEmbedWebView2(Control host, string url, Action<bool> done)
        {
#if WEBVIEW2
            Log("尝试内嵌 WebView2…");
            WebView2Host.BeginEmbed(host, url, Path.Combine(_installDir, "data", "webview2-profile"), done);
#else
            done(false);
#endif
        }

        // ================= 托盘 =================

        private void CreateTray()
        {
            _tray = new NotifyIcon();
            _tray.Icon = LoadAppIcon();
            _tray.Text = "BugKiller";
            _tray.Visible = true;

            // 后台回合完成 → 托盘气泡（窗口非前台激活时才打扰：隐藏/最小化/被其他窗口遮挡）
            Program.NotifySink = delegate(string json)
            {
                try
                {
                    bool isDone = json != null && json.IndexOf("turn-done", StringComparison.Ordinal) >= 0;
                    bool foreground = _form != null && _form.Visible && _form.WindowState != FormWindowState.Minimized
                        && Form.ActiveForm == _form;
                    bool away = !foreground;
                    ClientController.Log("[notify] sink json=" + (json ?? "null").Substring(0, Math.Min(120, (json ?? "").Length)) + " away=" + away + " foreground=" + foreground);
                    if (away && isDone)
                    {
                        // 只发自绘提示窗（系统气泡在 Win11 会重复成白色 toast，视觉割裂）
                        NotifyToast.ShowToast("BugKiller · 回合已完成", "点击查看结果", delegate { ShowMain(); });
                        ClientController.Log("[notify] 自绘提示已调用");
                    }
                }
                catch (Exception ex)
                {
                    ClientController.Log("[notify] 异常: " + ex.Message);
                }
            };

            ContextMenu menu = new ContextMenu();
            MenuItem miOpen = new MenuItem("打开主窗口");
            miOpen.Click += delegate { ShowMain(); };
            MenuItem miNew = new MenuItem("新建会话");
            miNew.Click += delegate { ShowMain(); TrayApiCreateSession(); };
            MenuItem miRecent = new MenuItem("最近会话");
            MenuItem miDash = new MenuItem("打开仪表盘");
            miDash.Click += delegate { ShowMain(); TrayApiOpenDashboard(); };
            MenuItem miRestart = new MenuItem("重启内核");
            miRestart.Click += delegate { RestartKernel(); };
            MenuItem miExit = new MenuItem("退出");
            miExit.Click += delegate { ExitApp(); };
            menu.MenuItems.Add(miOpen);
            menu.MenuItems.Add(miNew);
            menu.MenuItems.Add(miRecent);
            menu.MenuItems.Add(miDash);
            menu.MenuItems.Add(new MenuItem("-"));
            menu.MenuItems.Add(miRestart);
            menu.MenuItems.Add(miExit);
            _tray.ContextMenu = menu;
            // 最近会话子菜单：每次展开时动态填充（GET /api/sessions）
            miRecent.Popup += delegate
            {
                miRecent.MenuItems.Clear();
                foreach (var s in TrayApiRecentSessions(3))
                {
                    var it = new MenuItem(TrayMenuItemText(s.Title));
                    var url = s.Url;
                    it.Click += delegate { ShowMain(); NavigateUrl(url); };
                    miRecent.MenuItems.Add(it);
                }
                if (miRecent.MenuItems.Count == 0) miRecent.MenuItems.Add(new MenuItem("（无会话）"));
            };
            _tray.DoubleClick += delegate { ShowMain(); };
        }

        private string TrayMenuItemText(string title)
        {
            var t = (title ?? "").Replace("&", "&&");
            return t.Length > 36 ? t.Substring(0, 36) + "…" : t;
        }

        /// <summary>内核 base（http://127.0.0.1:port）与 token；未就绪返回 null</summary>
        private string[] KernelEndpoint()
        {
            var url = KernelUrl;
            if (string.IsNullOrEmpty(url)) return null;
            int q = url.IndexOf('?');
            if (q <= 0) return null;
            var token = url.Substring(url.IndexOf("token=") + 6);
            return new string[] { url.Substring(0, q), token };
        }

        private string TrayApiGet(string path)
        {
            var ep = KernelEndpoint();
            if (ep == null) return null;
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
                var req = (HttpWebRequest)WebRequest.Create(ep[0] + path);
                req.UserAgent = "BugKiller-Client";
                req.Headers.Add("Authorization", "Bearer " + ep[1]);
                req.Timeout = 5000;
                req.Proxy = null;
                using (var res = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(res.GetResponseStream()))
                    return sr.ReadToEnd();
            }
            catch (Exception ex) { Log("[tray] API 失败：" + ex.Message); return null; }
        }

        private void TrayApiOpenDashboard()
        {
            var ep = KernelEndpoint();
            if (ep == null) return;
            NavigateUrl(ep[0] + "/dashboard?token=" + ep[1]);
        }

        /// <summary>托盘「新建会话」：API 创建后直接跳转到该会话</summary>
        private void TrayApiCreateSession()
        {
            var ep = KernelEndpoint();
            if (ep == null) return;
            try
            {
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
                var req = (HttpWebRequest)WebRequest.Create(ep[0] + "/api/sessions");
                req.UserAgent = "BugKiller-Client";
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Headers.Add("Authorization", "Bearer " + ep[1]);
                req.Timeout = 5000;
                req.Proxy = null;
                var bytes = Encoding.UTF8.GetBytes("{\"title\":\"新会话\"}");
                req.ContentLength = bytes.Length;
                using (var rs = req.GetRequestStream()) rs.Write(bytes, 0, bytes.Length);
                using (var res = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(res.GetResponseStream()))
                {
                    var id = Regex.Match(sr.ReadToEnd(), "\"id\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;
                    if (!string.IsNullOrEmpty(id)) NavigateUrl(ep[0] + "/?token=" + ep[1] + "&session=" + id);
                }
            }
            catch (Exception ex) { Log("[tray] 新建会话失败：" + ex.Message); }
        }

        /// <summary>最近会话（最多 3 条）：返回 (标题, 跳转 URL) 列表</summary>
        private List<TrayItem> TrayApiRecentSessions(int n)
        {
            var list = new List<TrayItem>();
            var ep = KernelEndpoint();
            if (ep == null) return list;
            var json = TrayApiGet("/api/sessions");
            if (json == null) return list;
            try
            {
                // 逐条匹配 {"id":"...","title":"..."}（JSON 顺序稳定：id 在前）
                var rx = new Regex("\\{[^\\{]*?\"id\"\\s*:\\s*\"([^\"]+)\"[^\\}]*?\"title\"\\s*:\\s*\"([^\"]*)\"", RegexOptions.Singleline);
                foreach (Match m2 in rx.Matches(json))
                {
                    var id = m2.Groups[1].Value;
                    var title = Regex.Unescape(m2.Groups[2].Value);
                    if (string.IsNullOrEmpty(title) || title == "新会话") continue;
                    list.Add(new TrayItem(title, ep[0] + "/?token=" + ep[1] + "&session=" + id));
                    if (list.Count >= n) break;
                }
            }
            catch (Exception ex) { Log("[tray] 最近会话解析失败：" + ex.Message); }
            return list;
        }

        public void ShowMain()
        {
            if (_form == null || _form.IsDisposed) _form = new MainForm(this);
            _form.Show();
            _form.WindowState = FormWindowState.Normal;
            _form.Activate();
        }

        /// <summary>应用图标：取 exe 内嵌图标（csc /win32icon 注入），任务栏/托盘/窗口统一</summary>
        public static Icon LoadAppIcon()
        {
            try
            {
                Icon ic = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (ic != null) return ic;
            }
            catch { }
            return SystemIcons.Application;
        }

        // ================= 探测 / 配置 =================

        private string ReadInstallDirFromRegistry()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RegKey))
                {
                    if (k == null) return null;
                    object v = k.GetValue("InstallDir");
                    string dir = v as string;
                    if (dir != null && Directory.Exists(Path.Combine(dir, "scripts", "serve.js"))) return dir;
                }
            }
            catch { }
            return null;
        }

        private string FindNode()
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < dirs.Length; i++)
            {
                string cand = Path.Combine(dirs[i].Trim(), "node.exe");
                if (File.Exists(cand)) return cand;
            }
            // 兜底：智作平台自带的 Node 运行时
            try
            {
                string root = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    ".stratex", "runtimes", "node", "versions");
                if (Directory.Exists(root))
                {
                    string[] vers = Directory.GetDirectories(root);
                    Array.Sort(vers);
                    for (int i = vers.Length - 1; i >= 0; i--)
                    {
                        string cand = Path.Combine(vers[i], "node.exe");
                        if (File.Exists(cand)) return cand;
                    }
                }
            }
            catch { }
            return null;
        }

        private string ReadConfigBaseUrl()
        {
            try
            {
                string file = Path.Combine(_installDir, "data", "client-config.json");
                if (!File.Exists(file)) return null;
                string json = File.ReadAllText(file);
                Match m = Regex.Match(json, "\"baseUrl\"\\s*:\\s*\"([^\"]+)\"");
                return m.Success ? m.Groups[1].Value : null;
            }
            catch { return null; }
        }

        public static void Log(string line)
        {
            try
            {
                string dir = LogDir();
                if (dir == null) return;
                Directory.CreateDirectory(dir);
                File.AppendAllText(Path.Combine(dir, "client.log"),
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + line + Environment.NewLine);
            }
            catch { }
        }

        private static string LogDir()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RegKey))
                {
                    if (k != null)
                    {
                        object v = k.GetValue("InstallDir");
                        if (v != null) return Path.Combine((string)v, "data");
                    }
                }
            }
            catch { }
            // 便携/开发模式：日志落 exe 旁的 data\
            return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data");
        }
    }

    // ================= 主窗口 =================

    /// <summary>右下角自绘提示窗（不依赖系统通知设置，4.5 秒自动淡出，不抢焦点）</summary>
    internal class TrayItem
    {
        public string Title;
        public string Url;
        public TrayItem(string title, string url) { Title = title; Url = url; }
    }

    internal sealed class NotifyToast : Form
    {
        private readonly System.Windows.Forms.Timer _timer;
        private readonly string _clickUrl;
        private readonly System.Action _onClick;

        /// <summary>点击提示窗：关闭并（可选）打开链接 / 执行动作</summary>
        private void CloseAndOpen()
        {
            try { Close(); } catch { }
            if (_onClick != null) { try { _onClick(); } catch { } return; }
            if (!string.IsNullOrEmpty(_clickUrl))
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo(_clickUrl);
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                }
                catch { }
            }
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
                cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW（不占任务栏/Alt+Tab）
                return cp;
            }
        }

        private NotifyToast(string title, string text, string clickUrl, System.Action onClick = null)
        {
            _clickUrl = clickUrl;
            _onClick = onClick;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            BackColor = Color.FromArgb(28, 30, 34);
            Size = new Size(360, 92);
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            Location = new Point(wa.Right - Width - 18, wa.Bottom - Height - 18);

            Label t = new Label();
            t.Text = title;
            t.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            t.ForeColor = Color.FromArgb(232, 234, 238);
            t.AutoSize = true;
            t.Location = new Point(16, 14);
            Controls.Add(t);

            Label body = new Label();
            body.Text = text;
            body.Font = new Font("Segoe UI", 9f);
            body.ForeColor = Color.FromArgb(168, 173, 184);
            body.AutoSize = true;
            body.Location = new Point(16, 42);
            Controls.Add(body);

            Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen p = new Pen(Color.FromArgb(78, 142, 247), 3))
                {
                    e.Graphics.DrawLine(p, 0, 0, 0, Height); // 左侧强调条
                }
                using (Pen p = new Pen(Color.FromArgb(48, 50, 58), 1))
                {
                    e.Graphics.DrawRectangle(p, 0, 0, Width - 1, Height - 1);
                }
            };

            MouseClick += delegate { CloseAndOpen(); };
            t.MouseClick += delegate { CloseAndOpen(); };
            body.MouseClick += delegate { CloseAndOpen(); };

            _timer = new System.Windows.Forms.Timer();
            _timer.Interval = 4500;
            _timer.Tick += delegate
            {
                _timer.Stop();
                try { Close(); } catch { }
            };
            _timer.Start();
        }

                /// <summary>显示一条右下角提示（不依赖系统通知设置）</summary>
        internal static void ShowToast(string title, string text)
        {
            ShowToast(title, text, null, null);
        }

        /// <summary>显示提示；clickUrl 非空时点击打开（如更新下载页）</summary>
        internal static void ShowToast(string title, string text, string clickUrl)
        {
            ShowToast(title, text, clickUrl, null);
        }

        /// <summary>显示提示；onClick 自定义点击动作（如打开主窗口）</summary>
        internal static void ShowToast(string title, string text, System.Action onClick)
        {
            ShowToast(title, text, null, onClick);
        }

        private static void ShowToast(string title, string text, string clickUrl, System.Action onClick)
        {
            try
            {
                // 通知中心：toast 同步落一份到内核通知历史（fire-and-forget，失败静默）
                // C#5 无 ?. 运算符 → 显式判空
                var inst = ClientController._instance;
                if (inst != null) inst.PostNotification(title, text, "toast");
                NotifyToast toast = new NotifyToast(title, text, clickUrl, onClick);
                toast.Show();
            }
            catch { }
        }
    }

    /// <summary>深色主题更新确认框（替代系统 MessageBox 的浅蓝样式，与主界面同色系）</summary>
    internal static class UpdateDialog
    {
        internal static DialogResult Show(string tag)
        {
            Form f = new Form();
            f.Text = "BugKiller 更新";
            f.FormBorderStyle = FormBorderStyle.None;
            f.StartPosition = FormStartPosition.CenterScreen;
            f.Size = new Size(420, 210);
            f.BackColor = Color.FromArgb(20, 21, 24);
            f.TopMost = true;
            Program.ApplyDarkTitlebar(f);

            Label title = new Label();
            title.Text = "发现新版本 " + tag;
            title.ForeColor = Color.FromArgb(230, 233, 240);
            title.Font = new Font("Segoe UI", 12f, FontStyle.Bold);
            title.Location = new Point(24, 20);
            title.AutoSize = true;
            f.Controls.Add(title);

            Label body = new Label();
            body.Text = "新版本已下载并通过 Ed25519 验签。\n立即重启并安装？（会话与设置数据会保留）";
            body.ForeColor = Color.FromArgb(200, 204, 212);
            body.Font = new Font("Segoe UI", 9.5f);
            body.Location = new Point(24, 56);
            body.Size = new Size(372, 60);
            f.Controls.Add(body);

            Button ok = new Button();
            ok.Text = "立即安装";
            ok.FlatStyle = FlatStyle.Flat;
            ok.FlatAppearance.BorderSize = 0;
            ok.BackColor = Color.FromArgb(79, 142, 247);
            ok.ForeColor = Color.White;
            ok.Font = new Font("Segoe UI", 9.5f);
            ok.Size = new Size(120, 34);
            ok.Location = new Point(158, 150);
            ok.Cursor = Cursors.Hand;
            f.Controls.Add(ok);

            Button cancel = new Button();
            cancel.Text = "稍后再说";
            cancel.FlatStyle = FlatStyle.Flat;
            cancel.FlatAppearance.BorderColor = Color.FromArgb(60, 64, 72);
            cancel.BackColor = Color.FromArgb(28, 30, 34);
            cancel.ForeColor = Color.FromArgb(200, 204, 212);
            cancel.Font = new Font("Segoe UI", 9.5f);
            cancel.Size = new Size(120, 34);
            cancel.Location = new Point(288, 150);
            cancel.Cursor = Cursors.Hand;
            cancel.MouseEnter += delegate { cancel.BackColor = Color.FromArgb(38, 40, 46); };
            cancel.MouseLeave += delegate { cancel.BackColor = Color.FromArgb(28, 30, 34); };
            f.Controls.Add(cancel);

            DialogResult result = DialogResult.Cancel;
            ok.Click += delegate { result = DialogResult.OK; f.Close(); };
            cancel.Click += delegate { result = DialogResult.Cancel; f.Close(); };

            // 无边框窗口：标题区域拖动
            bool dragging = false; Point dragStart = Point.Empty;
            title.MouseDown += delegate(object s, MouseEventArgs e) { dragging = true; dragStart = e.Location; };
            title.MouseMove += delegate(object s, MouseEventArgs e)
            {
                if (dragging) { Point p = f.PointToScreen(e.Location); f.Location = new Point(p.X - dragStart.X, p.Y - dragStart.Y); }
            };
            title.MouseUp += delegate { dragging = false; };

            f.ShowDialog();
            f.Dispose();
            return result;
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly ClientController _owner;
        private Label _status;
        private Button _openBrowser;
        private bool _embedded;
        private Panel _caption;
        private Panel _content; // 标题栏之外的内容容器（WebView2/回退面板都住这里）
        private Label _capTitle;
        private Label _brandLabel;
        private Label _verLabel;
        private Button _btnToggle;
        private Button _btnMin;
        private Button _btnMax;
        private Button _btnClose;
        private const int CAP_H = 34;      // 自绘标题栏高度

        private const int WM_NCHITTEST = 0x84;
        private const int WM_HOTKEY = 0x0312;
        private const int HOTKEY_ID = 0xBEEF;

        public MainForm(ClientController owner)
        {
            _owner = owner;
            Program.WebMessageSink = delegate(string json)
            {
                try
                {
                    Match m = Regex.Match(json ?? "", "\"title\"\\s*:\\s*\"([^\"]+)\"");
                    if (m.Success) SetCaptionTitle(m.Groups[1].Value.Replace("\\u002B", "+"));
                }
                catch { }
            };
            Text = "BugKiller";
            Size = new Size(1280, 840);
            StartPosition = FormStartPosition.CenterScreen;
            Icon = ClientController.LoadAppIcon();
            FormBorderStyle = FormBorderStyle.None; // 一体化自绘标题栏

            // WebView2 → 宿主请求轮询（检查更新等，500ms）
            System.Windows.Forms.Timer msgTimer = new System.Windows.Forms.Timer();
            msgTimer.Interval = 500;
            msgTimer.Tick += delegate
            {
                if (Program.CheckUpdateRequested)
                {
                    Program.CheckUpdateRequested = false;
                    _owner.StartUpdateCheck(true);
                }
            };
            msgTimer.Start();

            // 手动布局（WebView2 是 HWND 宿主控件，Dock 叠放会被它盖住 → 标题栏与内容矩形必须不重叠）
            // 注意：窗口键字段由 BuildCaption 赋值并加入标题栏 —— 此处不得重复创建
            _caption = BuildCaption();
            _content = new Panel();
            _content.BackColor = Color.FromArgb(13, 14, 16);
            Controls.Add(_content);
            Controls.Add(_caption);
            _status = new Label();
            _status.Text = "正在启动内核…";
            _status.Dock = DockStyle.Fill;
            _status.TextAlign = ContentAlignment.MiddleCenter;
            _status.Font = new Font("Segoe UI", 11f);
            _content.Controls.Add(_status);
            LayoutChrome();

            FormClosing += delegate(object s, FormClosingEventArgs e)
            {
                if (e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    Hide(); // 关窗即缩到托盘，内核保持运行
                }
            };
        }

        /** 手动布局：标题栏 34px 在顶，内容区紧随其下（与侧栏视觉连续）；标题栏内元素动态排布 */
        private void LayoutChrome()
        {
            int w = ClientSize.Width;
            int h = ClientSize.Height;
            if (_caption != null) _caption.SetBounds(0, 0, w, CAP_H);
            if (_content != null) _content.SetBounds(0, CAP_H, w, Math.Max(1, h - CAP_H));
            // WebView2 是 HWND 宿主控件：Dock=Fill 在 DPI 变化后可能失联（控件停留在旧尺寸，右侧露出容器底色）
            // → 每次布局显式同步其 bounds（冗余 set 是无害的）
#if WEBVIEW2
            try
            {
                var wv = Program.ActiveWv as Microsoft.Web.WebView2.WinForms.WebView2;
                if (wv != null && !wv.IsDisposed)
                {
                    wv.SetBounds(0, 0, w, Math.Max(1, h - CAP_H));
                    ClientController.Log("[chrome] wv.SetBounds -> " + wv.Bounds.ToString()
                        + " | innerWidth=" + (wv.CoreWebView2 != null ? wv.CoreWebView2.Profile.ToString().Length : -1));
                }
            }
            catch (Exception ex) { ClientController.Log("[chrome] wv sync 失败: " + ex.Message); }
#endif
            const int BW = 46;
            if (_btnClose != null) _btnClose.SetBounds(w - BW, 0, BW, CAP_H);
            if (_btnMax != null) _btnMax.SetBounds(w - BW * 2, 0, BW, CAP_H);
            if (_btnMin != null) _btnMin.SetBounds(w - BW * 3, 0, BW, CAP_H);
            // 标题栏内排布：品牌 → 版本（依次排开，互不重叠）；折叠键在版本后
            if (_brandLabel != null && _verLabel != null)
            {
                _verLabel.Location = new Point(_brandLabel.Right + 10, 10);
            }
            ClientController.Log("[chrome] content=" + (_content != null ? _content.Bounds.ToString() : "null")
                + " | dock=" + (_content != null ? _content.Dock.ToString() : "?")
                + " | btnClose=" + (_btnClose != null ? _btnClose.Bounds.ToString() + "@" + (_btnClose.Parent != null ? _btnClose.Parent.GetType().Name : "null") + " dock=" + _btnClose.Dock : "null"));
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            LayoutChrome();
        }

        protected override void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            LayoutChrome();
        }

        /// <summary>标题栏配色跟随 Web 主题（浅色/深色）；同步 DWM 深色标志与窗口按钮悬停色</summary>
        public void SetCaptionTheme(bool light)
        {
            try
            {
                Color capBg = light ? Color.FromArgb(246, 247, 249) : Color.FromArgb(18, 19, 22);
                Color txt = light ? Color.FromArgb(26, 28, 32) : Color.FromArgb(220, 224, 232);
                Color dim = light ? Color.FromArgb(110, 115, 124) : Color.FromArgb(130, 135, 145);
                Color btnBg = light ? Color.FromArgb(246, 247, 249) : Color.FromArgb(18, 19, 22);
                Color btnFg = light ? Color.FromArgb(60, 64, 72) : Color.FromArgb(200, 204, 212);
                Color btnHover = light ? Color.FromArgb(224, 227, 232) : Color.FromArgb(70, 76, 86);
                if (_caption != null) _caption.BackColor = capBg;
                if (_brandLabel != null) { _brandLabel.ForeColor = txt; _brandLabel.BackColor = Color.Transparent; }
                if (_verLabel != null) { _verLabel.ForeColor = dim; _verLabel.BackColor = Color.Transparent; }
                foreach (Button b in new Button[] { _btnMin, _btnMax })
                {
                    if (b == null) continue;
                    b.BackColor = btnBg; b.ForeColor = btnFg;
                    b.MouseEnter += delegate { b.BackColor = btnHover; b.ForeColor = txt; };
                    b.MouseLeave += delegate { b.BackColor = btnBg; b.ForeColor = btnFg; };
                }
                if (_btnClose != null)
                {
                    _btnClose.BackColor = btnBg; _btnClose.ForeColor = btnFg;
                    _btnClose.MouseEnter += delegate { _btnClose.BackColor = Color.FromArgb(196, 43, 28); _btnClose.ForeColor = Color.White; };
                    _btnClose.MouseLeave += delegate { _btnClose.BackColor = btnBg; _btnClose.ForeColor = btnFg; };
                }
                if (_btnToggle != null) { _btnToggle.BackColor = btnBg; _btnToggle.ForeColor = dim; }
                // DWM 深色标题栏标志：浅色主题时关闭（attr 20 = IMMERSIVE_DARK_MODE）
                Program.ApplyDarkTitlebar(this, !light);
            }
            catch { }
        }

        private static Button CaptionButton(string txt, bool danger)
        {
            Button b = new Button();
            b.Text = txt;
            b.Size = new Size(46, 34);
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.BackColor = Color.FromArgb(18, 19, 22);   // 与顶栏同色
            b.ForeColor = Color.FromArgb(200, 204, 212);
            b.Font = new Font("Segoe MDL2 Assets", 11f);
            b.TextAlign = ContentAlignment.MiddleCenter;
            b.Cursor = Cursors.Hand;
            b.TabStop = false;
            Color hover = danger ? Color.FromArgb(196, 43, 28) : Color.FromArgb(70, 76, 86);
            b.MouseEnter += delegate { b.BackColor = hover; b.ForeColor = Color.White; };
            b.MouseLeave += delegate { b.BackColor = Color.FromArgb(18, 19, 22); b.ForeColor = Color.FromArgb(200, 204, 212); };
            return b;
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Program.ApplyDarkTitlebar(this);
            // 全局热键 Ctrl+Alt+B：任意界面唤起/隐藏主窗口（Alt+Space 被 Windows 系统菜单保留）
            try
            {
                bool ok = Program.RegisterHotKey(Handle, HOTKEY_ID, Program.MOD_CONTROL | Program.MOD_ALT | Program.MOD_NOREPEAT, 0x42);
                ClientController.Log("全局热键 Ctrl+Alt+B 注册: " + (ok ? "成功" : "失败（可能被其他程序占用）"));
            }
            catch { }
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            try { Program.UnregisterHotKey(Handle, HOTKEY_ID); } catch { }
            base.OnHandleDestroyed(e);
        }

        /** 热键行为：隐藏 → 显示聚焦；最小化 → 还原聚焦；前台 → 藏到托盘 */
        private void ToggleFromHotkey()
        {
            if (!Visible)
            {
                Show();
                if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
                Program.SetForegroundWindow(Handle);
                Activate();
            }
            else if (WindowState == FormWindowState.Minimized)
            {
                WindowState = FormWindowState.Normal;
                Program.SetForegroundWindow(Handle);
                Activate();
            }
            else
            {
                Hide(); // 前台 → 藏到托盘（内核保持运行）
            }
        }

        /// <summary>无边框窗口的边缘缩放（6px 热区）</summary>
        protected override void WndProc(ref Message m)
        {
            base.WndProc(ref m);
            if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID) { ToggleFromHotkey(); return; }
            if (m.Msg == WM_NCHITTEST && (IntPtr)1 == m.Result && WindowState != FormWindowState.Maximized)
            {
                int lp = m.LParam.ToInt32();
                Point pos = PointToClient(new Point((short)(lp & 0xFFFF), (short)((lp >> 16) & 0xFFFF)));
                const int B = 6;
                bool l = pos.X <= B, r = pos.X >= Width - B, t = pos.Y <= B, b = pos.Y >= Height - B;
                if (l && t) m.Result = (IntPtr)13;       // HTTOPLEFT
                else if (r && t) m.Result = (IntPtr)14;  // HTTOPRIGHT
                else if (l && b) m.Result = (IntPtr)16;  // HTBOTTOMLEFT
                else if (r && b) m.Result = (IntPtr)17;  // HTBOTTOMRIGHT
                else if (l) m.Result = (IntPtr)10;       // HTLEFT
                else if (r) m.Result = (IntPtr)11;       // HTRIGHT
                else if (t) m.Result = (IntPtr)12;       // HTTOP
                else if (b) m.Result = (IntPtr)15;       // HTBOTTOM
            }
        }

        private void ToggleMaximize()
        {
            bool max = WindowState == FormWindowState.Maximized;
            WindowState = max ? FormWindowState.Normal : FormWindowState.Maximized;
            if (_btnMax != null) _btnMax.Text = max ? "\uE923" : "\uE922"; // 双框 ⇄ 单框
        }

        /// <summary>自绘标题栏（对照智作：品牌+版本+侧栏折叠+会话标题+窗口控制键）；bounds 由 LayoutChrome 管理</summary>
        private Panel BuildCaption()
        {
            Panel cap = new Panel();
            cap.BackColor = Color.FromArgb(18, 19, 22);

            Label brand = new Label();
            brand.Text = "  BugKiller"; // 品牌字样在原生标题栏最左（web 顶栏不再重复显示）
            brand.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            brand.ForeColor = Color.FromArgb(220, 224, 232);
            brand.AutoSize = true;
            brand.Location = new Point(10, 8);
            brand.BackColor = Color.Transparent;
            cap.Controls.Add(brand);
            _brandLabel = brand;

            // 版本徽章（暗色小字，跟在品牌后）
            Label ver = new Label();
            ver.Text = "正式版 v0.9.0";
            ver.Font = new Font("Segoe UI", 8.5f);
            ver.ForeColor = Color.FromArgb(130, 135, 145);
            ver.AutoSize = true;
            ver.Location = new Point(126, 10);
            ver.BackColor = Color.Transparent;
            cap.Controls.Add(ver);
            _verLabel = ver;

            // 侧栏折叠键：MDL2 汉堡图标（与窗口按钮同字体；原 "_Column"/▎ 字形渲染异常）
            Button btnToggle = new Button();
            btnToggle.Text = "\uE700"; // ≡ 汉堡菜单
            btnToggle.Font = new Font("Segoe MDL2 Assets", 10f);
            btnToggle.Size = new Size(26, 24);
            btnToggle.Location = new Point(ver.Right + 10, 7);
            btnToggle.FlatStyle = FlatStyle.Flat;
            btnToggle.FlatAppearance.BorderSize = 0;
            btnToggle.BackColor = Color.FromArgb(18, 19, 22);
            btnToggle.ForeColor = Color.FromArgb(200, 204, 212);
            btnToggle.Cursor = Cursors.Hand;
            btnToggle.TabStop = false;
            btnToggle.Click += delegate
            {
#if WEBVIEW2
                try
                {
                    var wv = Program.ActiveWv as Microsoft.Web.WebView2.WinForms.WebView2;
                    if (wv != null && wv.CoreWebView2 != null)
                    {
                        wv.CoreWebView2.ExecuteScriptAsync(
                            "window.__toggleSidebar&&window.__toggleSidebar();void 0");
                    }
                }
                catch { }
#endif
            };
            cap.Controls.Add(btnToggle);
            _btnToggle = btnToggle;

            // 会话标题不再重复显示（用户要求：左侧仅保留一个标题）；通道保留备用
            _capTitle = null;

            // 双击标题栏 = 最大化/还原。注意：MouseDown 里的 WM_NCLBUTTONDOWN 会吞掉
            // WinForms 的 MouseDoubleClick 事件 → 在 MouseDown 内自行按间隔检测双击
            DateTime lastCapClick = DateTime.MinValue;
            Action<Control> bindDrag = (c) =>
            {
                c.MouseDown += delegate(object s, MouseEventArgs e)
                {
                    if (e.Button != MouseButtons.Left) return;
                    var now = DateTime.UtcNow;
                    if ((now - lastCapClick).TotalMilliseconds < 500)
                    {
                        lastCapClick = DateTime.MinValue;
                        ToggleMaximize();
                        return;
                    }
                    lastCapClick = now;
                    Program.ReleaseCapture();
                    Program.SendMessage(Handle, Program.WM_NCLBUTTONDOWN, (IntPtr)Program.HTCAPTION, IntPtr.Zero);
                };
            };
            bindDrag(cap);
            bindDrag(brand);
            bindDrag(_verLabel ?? (Control)brand);

            _btnMin = CaptionButton("\uE921", false);   // ─ 最小化
            _btnMax = CaptionButton("\uE923", false);   // ⧉ 双框（对照智作）；最大化后切 \uE922
            _btnClose = CaptionButton("\uE8BB", true);  // ✕ 关闭
            _btnMin.Click += delegate { WindowState = FormWindowState.Minimized; };
            _btnMax.Click += delegate { ToggleMaximize(); };
            _btnClose.Click += delegate { Close(); };
            cap.Controls.Add(_btnMin);   // 位置由 LayoutChrome 统一设置（右上角）
            cap.Controls.Add(_btnMax);
            cap.Controls.Add(_btnClose);
            return cap;
        }

        /// <summary>JS 会话标题上屏（WebView2 WebMessage）</summary>
        internal void SetCaptionTitle(string title)
        {
            if (_capTitle != null && !IsDisposed)
            {
                _capTitle.Text = string.IsNullOrEmpty(title) ? "agent-platform" : title;
            }
        }

        public void LoadInto(string url)
        {
            ClientController.Log("LoadInto: " + url);
            if (_embedded) return;
            _embedded = true; // 防重入；异步成败后再决定是否回退
            _owner.BeginEmbedWebView2(_content, url, delegate(bool ok)
            {
                // WebView2 会把 Chrome 窗口顶到 Z 序最上 → 嵌入完成后把标题栏提到最顶
                _caption.BringToFront();
                LayoutChrome(); // 重新断言布局
                ClientController.Log("[chrome] content=" + _content.Bounds.ToString() + " caption=" + _caption.Bounds.ToString());
                // 探针：验证 NotifySink 链路（away=false 时只落日志不出气泡）
                if (ok) { try { if (Program.NotifySink != null) Program.NotifySink("{\"type\":\"turn-done\",\"probe\":1}"); } catch { } }
                if (ok) return;
                ClientController.Log("内嵌不可用 → 浏览器回退模式");
                BuildFallback(url);
            });
            return;
        }

        private void BuildFallback(string url)
        {
            _embedded = true;
            // 回退：状态面板 + 浏览器打开（只清内容区，标题栏不动）
            _content.Controls.Clear();
            Panel p = new Panel();
            p.Dock = DockStyle.Fill;
            Label tip = new Label();
            tip.Text = "内核已就绪（未启用内嵌浏览器）";
            tip.AutoSize = true;
            tip.Location = new Point(24, 24);
            _openBrowser = new Button();
            _openBrowser.Text = "在浏览器中打开界面";
            _openBrowser.AutoSize = true;
            _openBrowser.Location = new Point(24, 64);
            _openBrowser.Click += delegate
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo(url);
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                }
                catch { }
            };
            p.Controls.Add(tip);
            p.Controls.Add(_openBrowser);
            _content.Controls.Add(p);
            _embedded = true; // 已按回退模式呈现
        }
    }

#if WEBVIEW2
    // ================= WebView2 内嵌（独立类型：仅在该方法被调用时才触发程序集加载） =================
    // 注意：EnsureCoreWebView2Async 的续延必须回 UI 线程 —— 在 UI 线程上 GetResult() 阻塞会死锁，
    // 必须用 async/await 让续延自然回到消息循环。
    internal static class WebView2Host
    {
        public static void BeginEmbed(Control host, string url, string userDataFolder, Action<bool> done)
        {
            try
            {
                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string loader = FindLoader(baseDir);
                if (loader == null || !RuntimePresent())
                {
                    ClientController.Log("WebView2 前置条件不满足（loader=" + (loader != null) + "）");
                    done(false);
                    return;
                }
                EmbedAsync(host, url, userDataFolder, done);
            }
            catch (Exception ex)
            {
                ClientController.Log("WebView2 启动异常: " + ex.Message);
                done(false);
            }
        }

        private static async void EmbedAsync(Control host, string url, string userDataFolder, Action<bool> done)
        {
            try
            {
                Microsoft.Web.WebView2.Core.CoreWebView2Environment env =
                    await Microsoft.Web.WebView2.Core.CoreWebView2Environment.CreateAsync(null, userDataFolder);
                Microsoft.Web.WebView2.WinForms.WebView2 wv =
                    new Microsoft.Web.WebView2.WinForms.WebView2();
                wv.Dock = DockStyle.Fill;
                host.Controls.Clear();
                host.Controls.Add(wv);
                // 关键：HWND 宿主控件默认盖在普通控件之上 → 内容容器压到 Z 序底层，
                // 保证标题栏 Panel（普通控件）永远可见
                host.SendToBack();
                await wv.EnsureCoreWebView2Async(env);
                // JS → 宿主通道（会话标题上屏 / 后台通知 / 原生文件夹选择）
                wv.CoreWebView2.WebMessageReceived += delegate(object s2, Microsoft.Web.WebView2.Core.CoreWebView2WebMessageReceivedEventArgs e2)
                {
                    try
                    {
                        string json = e2.WebMessageAsJson;
                        // 主题切换：原生标题栏跟随 Web 明暗模式
                        // 注意：WebMessageAsJson 是转义后的 JSON（引号为 \"），匹配不能带引号
                        if (json != null && json.IndexOf("theme", StringComparison.Ordinal) >= 0)
                        {
                            bool light = json.IndexOf("light", StringComparison.Ordinal) >= 0;
                            var mw = Program.MainWin;
                            if (mw != null && !mw.IsDisposed) mw.BeginInvoke((MethodInvoker)delegate { mw.SetCaptionTheme(light); });
                        }
                        // 视口诊断（折叠排障用）
                        if (json != null && json.IndexOf("diag", StringComparison.Ordinal) >= 0)
                        {
                            ClientController.Log("[diag] " + json);
                        }
                        // 手动检查更新（设置页按钮）：通过主窗体控制器触发
                        if (json != null && json.IndexOf("check-update", StringComparison.Ordinal) >= 0)
                        {
                            ClientController.Log("[update] 收到手动检查更新请求");
                            Program.CheckUpdateRequested = true;
                            return;
                        }
                        // 原生文件夹选择器：选择结果经 ExecuteScriptAsync 回传 JS
                        if (json != null && json.IndexOf("pick-folder", StringComparison.Ordinal) >= 0)
                        {
                            try
                            {
                                ClientController.Log("[pick-folder] 打开系统文件夹选择框");
                                string picked = null;
                                using (FolderBrowserDialog fb = new FolderBrowserDialog())
                                {
                                    fb.Description = "选择会话工作区文件夹";
                                    fb.ShowNewFolderButton = true;
                                    if (fb.ShowDialog() == DialogResult.OK) picked = fb.SelectedPath;
                                }
                                string payload = picked == null ? "null" : "\"" + picked.Replace("\\", "\\\\") + "\"";
                                wv.CoreWebView2.ExecuteScriptAsync("window.__applyWsPick && window.__applyWsPick(" + payload + ");");
                                ClientController.Log("[pick-folder] 已回传: " + (picked ?? "(取消)"));
                            }
                            catch (Exception ex3) { ClientController.Log("[pick-folder] " + ex3.Message); }
                            return;
                        }
                        if (Program.WebMessageSink != null) Program.WebMessageSink(json);
                        if (Program.NotifySink != null) Program.NotifySink(json);
                    }
                    catch { }
                };
                Program.ActiveWv = wv;
                wv.Source = new Uri(url);
                ClientController.Log("WebView2 内嵌成功: " + url);
                done(true);
            }
            catch (Exception ex)
            {
                ClientController.Log("WebView2 内嵌失败: " + ex.Message);
                done(false);
            }
        }

        private static string FindLoader(string baseDir)
        {
            string[] candidates = new string[]
            {
                Path.Combine(baseDir, "webview2", "WebView2Loader.dll"),
                Path.Combine(baseDir, "client", "webview2", "WebView2Loader.dll")
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (File.Exists(candidates[i])) return candidates[i];
            }
            return null;
        }

        private static bool RuntimePresent()
        {
            try
            {
                using (RegistryKey k = Registry.LocalMachine.OpenSubKey(
                    "SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"))
                {
                    if (k != null && k.GetValue("pv") != null) return true;
                }
            }
            catch { }
            return Directory.Exists("C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application");
        }
    }
#endif

    // ================= 安装向导 =================

    internal sealed class SetupWizard : Form
    {
        private TextBox _dir;
        private Label _log;
        private Button _go;
        public string InstalledDir;

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Program.ApplyDarkTitlebar(this);
        }

        public SetupWizard()
        {
            Text = "安装 agent-platform";
            Size = new Size(600, 280);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            Icon = ClientController.LoadAppIcon();
            BackColor = Color.FromArgb(20, 21, 24);

            Label tip = new Label();
            tip.Text = "将 agent-platform 安装到本机（当前用户），并在开始菜单创建快捷方式。";
            tip.AutoSize = true;
            tip.Location = new Point(18, 20);
            tip.ForeColor = Color.FromArgb(224, 227, 232);

            Label lbl = new Label();
            lbl.Text = "安装目录：";
            lbl.AutoSize = true;
            lbl.Location = new Point(18, 62);
            lbl.ForeColor = Color.FromArgb(150, 155, 164);

            _dir = new TextBox();
            _dir.Text = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "agent-platform");
            _dir.Width = 440;
            _dir.Location = new Point(100, 58);
            _dir.BackColor = Color.FromArgb(30, 32, 37);
            _dir.ForeColor = Color.FromArgb(224, 227, 232);
            _dir.BorderStyle = BorderStyle.FixedSingle;

            _go = new Button();
            _go.Text = "开始安装";
            _go.Location = new Point(100, 96);
            _go.Size = new Size(120, 30);
            _go.FlatStyle = FlatStyle.Flat;
            _go.BackColor = Color.FromArgb(79, 142, 247);
            _go.ForeColor = Color.White;
            _go.FlatAppearance.BorderSize = 0;
            _go.Cursor = Cursors.Hand;
            _go.Click += delegate { DoInstall(); };

            _log = new Label();
            _log.Text = "";
            _log.AutoSize = false;
            _log.Size = new Size(540, 70);
            _log.Location = new Point(18, 150);
            _log.ForeColor = Color.FromArgb(150, 155, 164);

            Controls.Add(tip);
            Controls.Add(lbl);
            Controls.Add(_dir);
            Controls.Add(_go);
            Controls.Add(_log);
        }

        private void Say(string s)
        {
            _log.Text = s;
            Application.DoEvents();
        }

        private void DoInstall()
        {
            try
            {
                string src = AppDomain.CurrentDomain.BaseDirectory;
                string dest = _dir.Text.Trim();
                if (!File.Exists(Path.Combine(src, "scripts", "serve.js")))
                {
                    Say("未在程序旁找到安装载荷（scripts/serve.js）。请从完整安装包运行。");
                    return;
                }
                Say("复制文件…");
                CopyPayload(src, dest);

                Say("写入注册表（卸载入口）…");
                WriteRegistry(dest);

                Say("创建快捷方式…");
                CreateShortcut(dest);

                Say("安装完成 ✔ " + dest);
                InstalledDir = dest;
                DialogResult = DialogResult.OK;
            }
            catch (Exception ex)
            {
                MessageBox.Show("安装失败：" + ex.Message, "agent-platform",
                    MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private static void CopyPayload(string src, string dest)
        {
            Directory.CreateDirectory(dest);
            CopyDir(new DirectoryInfo(src), new DirectoryInfo(dest), true);
        }

        private static void CopyDir(DirectoryInfo src, DirectoryInfo dest, bool root)
        {
            if (!root)
            {
                string name = src.Name;
                if (name == "data" || name == "dist" || name == "keys" || name == ".git") return;
            }
            dest.Create();
            foreach (FileInfo f in src.GetFiles())
            {
                if (f.Name.EndsWith(".log")) continue;
                f.CopyTo(Path.Combine(dest.FullName, f.Name), true);
            }
            foreach (DirectoryInfo d in src.GetDirectories())
            {
                CopyDir(d, new DirectoryInfo(Path.Combine(dest.FullName, d.Name)), false);
            }
        }

        private static void WriteRegistry(string dest)
        {
            string version = "0.9.0";
            try
            {
                Match m = Regex.Match(
                    File.ReadAllText(Path.Combine(dest, "package.json")),
                    "\"version\"\\s*:\\s*\"([^\"]+)\"");
                if (m.Success) version = m.Groups[1].Value;
            }
            catch { }

            string exe = Path.Combine(dest, "agent-platform.exe");
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\agent-platform"))
            {
                k.SetValue("DisplayName", "agent-platform");
                k.SetValue("DisplayVersion", version);
                k.SetValue("UninstallString", "\"" + exe + "\" --uninstall");
                k.SetValue("DisplayIcon", exe);
                k.SetValue("InstallLocation", dest);
                k.SetValue("Publisher", "agent-platform");
                k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
            using (RegistryKey k2 = Registry.CurrentUser.CreateSubKey("Software\\AgentPlatform"))
            {
                k2.SetValue("InstallDir", dest);
            }
        }

        private static void CreateShortcut(string dest)
        {
            try
            {
                string exe = Path.Combine(dest, "agent-platform.exe");
                string lnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                    "agent-platform.lnk");
                string ps = "$ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut('" +
                    lnk.Replace("'", "''") + "'); $sc.TargetPath = '" + exe.Replace("'", "''") +
                    "'; $sc.WorkingDirectory = '" + dest.Replace("'", "''") + "'; $sc.Save()";
                ProcessStartInfo psi = new ProcessStartInfo("powershell.exe");
                psi.Arguments = "-NoProfile -NonInteractive -Command \"" + ps.Replace("\"", "\\\"") + "\"";
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                using (Process p = Process.Start(psi))
                {
                    p.WaitForExit(15000);
                }
            }
            catch { }
        }
    }

    // ================= 卸载 =================

    internal static class Uninstaller
    {
        public static void Run()
        {
            string dest = null;
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey("Software\\AgentPlatform"))
                {
                    if (k != null) dest = k.GetValue("InstallDir") as string;
                }
            }
            catch { }
            if (dest == null) dest = AppDomain.CurrentDomain.BaseDirectory;

            DialogResult dr = MessageBox.Show(
                "卸载 agent-platform？\n\n" + dest + "\n\n（会话与凭据等用户数据将被一并删除）",
                "卸载 agent-platform", MessageBoxButtons.OKCancel, MessageBoxIcon.Question);
            if (dr != DialogResult.OK) return;

            try
            {
                string lnk = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Programs), "agent-platform.lnk");
                if (File.Exists(lnk)) File.Delete(lnk);
                Registry.CurrentUser.DeleteSubKeyTree("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\agent-platform", false);
                Registry.CurrentUser.DeleteSubKeyTree("Software\\AgentPlatform", false);
            }
            catch { }

            // 运行中的 exe 无法删除自己：交给延迟命令
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("cmd.exe");
                psi.Arguments = "/c ping -n 2 127.0.0.1 > nul & rmdir /s /q \"" + dest + "\"";
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                Process.Start(psi);
            }
            catch { }

            MessageBox.Show("卸载完成。", "agent-platform", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
    }
}
