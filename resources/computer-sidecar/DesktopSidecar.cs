// DesktopSidecar —— CyberSlots computer use 的 Windows 桌面侧车。
//
// 打包期由 scripts/build-sidecar.mjs 预编译随包分发（带版本资源/清单/图标，
// 全用户同哈希，便于杀软误报提交）；用户机上 ComputerHost 校验
// sidecar.dist.json 源码指纹，匹配则直接拷贝，否则回退 .NET Framework 4.x
// 自带 csc.exe 运行时编译（无 NuGet 依赖），产物落在
// userData/computer-sidecar/sidecar.exe。
//
// 协议：stdio JSON Lines —— 每行一个 {"id",method,params} 请求，
// 回一行 {"id",result} 或 {"id",error}。所有 UIA / Clipboard / 键鼠注入
// 调用固定在本进程唯一线程（[STAThread]）上，天然满足 STA 要求。
//
// 方法：
//   get_tree（别名 tree） 枚举可见顶层窗口的交互/信息元素（CacheRequest
//                    一次批取 ~40 属性，禁止逐属性 COM 调用），输出管道行文本；
//                    内部维护 id → {runtimeId, hwnd} 映射供后续动作回指。
//                    可选 {includeShell:true}：额外枚举 shell 窗口 —— 任务栏
//                    （Shell_TrayWnd，含二级 Notify/Tray 子树）与开始菜单等
//                    XAML 顶层窗口（Windows.UI.Core.CoreWindow）；这些元素的
//                    windowTitle 为空时回退宿主窗口类名，id 与普通元素连续分配。
//   click            {id} 或 {x,y}：优先 InvokePattern.Invoke()（不走坐标、
//                    不抢焦点），不支持则 SetCursorPos+SendInput 点到元素中心。
//   double_click     {id} 或 {x,y}
//   right_click      {id} 或 {x,y}
//   type             {text, id} 或 {text, x, y} 或 {text}（无目标 = 输入到当前
//                    焦点，如 Ctrl+L 进地址栏后直接输入，不点任何坐标）：
//                    优先 ValuePattern.SetValue，否则聚焦后写剪贴板 + Ctrl+V
//                    （保存/还原剪贴板）。
//   scroll           {x, y, delta}：MOUSEEVENTF_WHEEL。
//   hotkey           {keys}：SendInput（KEYBDINPUT）注入，支持 Win 键；
//                    时序：修饰键按下 → 主键按下 → 主键抬起 → 修饰键逆序抬起。
//                    友好语法：'+' 分隔 token，修饰键 ctrl/control/^、alt/%、
//                    shift（连续 '+' 产生的空 token 视为 shift）、win/meta/#；
//                    末位键名 a-z、0-9、f1-f24、enter、esc/escape、tab、space、
//                    backspace、delete/del、insert/ins、home、end、
//                    pageup/pgup、pagedown/pgdn、up/down/left/right、
//                    capslock、printscreen/prtsc。如 "win+r"、"ctrl+shift+esc"。
//                    兼容 SendKeys 旧语法（"^c"、"%{F4}"、"+{TAB}"、"{ENTER}"
//                    原样交 SendKeys），并新增 {WIN} 令牌（含 {WIN} 的整串改由
//                    内置子集解析器走 SendInput）。非法键名/空串返回 error——
//                    不含 SendKeys 记号（^ % + ~ { } ( ) [ ]）的裸词一律拒绝，
//                    绝不原样交 SendKeys（否则 "Return" 之类会被当字面文本
//                    逐字打进前台窗口，实测事故）。
//   list_windows     → {windows:[{handle,pid,title,x,y,w,h,minimized}]}：
//                    EnumWindows 可见顶层窗口，按 z 序；取不到标题给空串。
//   activate         {handle|pid|title} + 可选 {bg:true}：前台（默认）最小化先
//                    SW_RESTORE 再 SetForegroundWindow（AttachThreadInput 重试）；
//                    bg=true 只 SW_SHOWNOACTIVATE 恢复最小化窗口，绝不抢焦点、
//                    不改 z 序。→ {ok:true, window, mode:"no-activate"|"restored"}。
//   capture_window   {handle}：PrintWindow(PW_RENDERFULLCONTENT) 单窗口截图
//                    （被遮挡可截、最小化不可），等比缩到 ≤1568px、JPEG q75、
//                    base64 返回 {image, handle, w, h, imgW, imgH}（w/h = 窗口
//                    侧车空间尺寸，imgW/imgH = 送出图尺寸）。失败回退 flag 0，
//                    仍失败报错（DirectX/UWP 目标可能不支持）。
//   click/double_click/right_click {id|x,y} + 可选 {bg:true, handle, wx, wy}：
//                    bg 模式 = 不移动鼠标不抢焦点：id 走 UIA 模式级联
//                    （Invoke→Toggle→SelectionItem→ExpandCollapse），不支持则
//                    PostMessage 投递到元素 hwnd；handle+wx,wy（窗口矩形空间
//                    坐标）先 DeepestChildAt 下钻到最深子窗口再投递
//                    （WM_LBUTTONDOWN/UP、WM_LBUTTONDBLCLK、WM_CONTEXTMENU）。
//   type             {text, id|x,y} + 可选 {bg:true, handle, wx, wy}：bg 模式
//                    id 优先 ValuePattern.SetValue，失败逐字符 WM_CHAR 投递
//                    （只追加不清空，不碰剪贴板不聚焦）；handle 路径同样 WM_CHAR。
//   scroll           {x, y, delta} + 可选 {bg:true, id|handle, wx, wy}：bg 模式
//                    WM_MOUSEWHEEL 投递到最深子窗口。
//   hotkey           {keys} + 可选 {bg:true, handle|id}：bg 模式键击经
//                    PostMessage WM_KEYDOWN/UP 投递到目标窗口（绝不全局注入）；
//                    仅支持友好语法 / {WIN} 子集。
//
// 隐私：type 的文本内容只用于 SetValue/剪贴板，回执只带字符数；
// get_tree 对 password 元素剥离 value。
//
// 管道行格式（get_tree）：
//   id|windowTitle|controlType|name|x,y,w,h|metadata
//   转义：\\ = 反斜杠，\p = 竖线，\n = 换行（单行化）。
//   metadata 为 k=v; 串：value / toggle_state / is_password / shortcut。

using Microsoft.Win32;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Forms;
using System.Drawing;
using System.Drawing.Imaging;

// 程序集元数据：无版本资源/公司名的裸 PE 是杀软启发式误报的重要扣分项。
// 保持纯 ASCII（旧版 csc 对无 BOM 源文件按 ANSI 解读字符串字面量）。
// 版本号与 package.json 同步。
[assembly: AssemblyTitle("CyberSlots Desktop Sidecar")]
[assembly: AssemblyDescription("CyberSlots computer use desktop sidecar (UIA tree, input injection, screenshot), driven by the main process over stdio JSON lines.")]
[assembly: AssemblyCompany("CyberSlots")]
[assembly: AssemblyProduct("CyberSlots")]
[assembly: AssemblyCopyright("Copyright (c) CyberSlots contributors")]
[assembly: AssemblyVersion("0.1.0.0")]
[assembly: AssemblyFileVersion("0.1.0.0")]

internal static class DesktopSidecar
{
    // ------------------------------------------------------------ 协议主循环

    [STAThread]
    private static int Main()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            line = line.Trim();
            if (line.Length == 0) continue;
            Dictionary<string, object> req;
            try { req = MiniJson.Parse(line) as Dictionary<string, object>; }
            catch { continue; }
            if (req == null) continue;
            object idObj;
            if (!req.TryGetValue("id", out idObj) || idObj == null) continue; // 通知忽略
            string id = Convert.ToString(idObj, CultureInfo.InvariantCulture);
            string method = GetStr(req, "method") ?? string.Empty;
            Dictionary<string, object> p;
            object pObj;
            p = req.TryGetValue("params", out pObj) ? pObj as Dictionary<string, object> : null;
            try
            {
                object result = Dispatch(method, p ?? new Dictionary<string, object>());
                Console.Out.Write(MiniJson.Write(new Dictionary<string, object> { { "id", id }, { "result", result } }) + "\n");
                Console.Out.Flush();
            }
            catch (Exception ex)
            {
                Console.Out.Write(MiniJson.Write(new Dictionary<string, object> { { "id", id }, { "error", ex.Message } }) + "\n");
                Console.Out.Flush();
            }
        }
        return 0;
    }

    private static object Dispatch(string method, Dictionary<string, object> p)
    {
        switch (method)
        {
            case "capture_screen": return CaptureScreen(p);
            case "capture_window": return CaptureWindow(p);
            case "get_tree":
            case "tree": return GetTree(p);
            case "click": return Click(p, 1, false);
            case "double_click": return Click(p, 2, false);
            case "right_click": return Click(p, 1, true);
            case "type": return TypeText(p);
            case "scroll": return Scroll(p);
            case "hotkey": return Hotkey(p);
            case "list_windows": return ListWindows();
            case "activate": return Activate(p);
            case "launch": return Launch(p);
            case "get_screen_size": return GetScreenSize();
            default: throw new Exception("unknown method: " + method);
        }
    }

    // ------------------------------------------------------------ get_tree

    private const int MaxElements = 600;

    // 交互型（可 Invoke/输入/选择）+ 信息型（只读文本/图像/状态栏）。
    private static readonly ControlType[] InteractiveTypes =
    {
        ControlType.Button, ControlType.Edit, ControlType.ListItem, ControlType.MenuItem,
        ControlType.ComboBox, ControlType.TabItem, ControlType.CheckBox, ControlType.RadioButton,
        ControlType.Hyperlink, ControlType.Slider, ControlType.Document, ControlType.Spinner,
        ControlType.SplitButton, ControlType.Menu, ControlType.ToolBar, ControlType.TreeItem,
        ControlType.DataItem,
    };

    private static readonly ControlType[] InformativeTypes =
    {
        ControlType.Text, ControlType.Image, ControlType.StatusBar,
    };

    private sealed class Entry
    {
        public int[] RuntimeId;
        public int Hwnd;
    }

    private static readonly Dictionary<int, Entry> IdMap = new Dictionary<int, Entry>();

    /// <summary>元素缓存请求：一次批取 ~40 属性（性能关键 —— 逐属性 COM 调用
    /// 在数百元素规模下会慢一个数量级）。</summary>
    private static CacheRequest BuildElementCache()
    {
        var cr = new CacheRequest();
        cr.TreeScope = TreeScope.Element;
        // 基础属性
        cr.Add(AutomationElement.NameProperty);
        cr.Add(AutomationElement.ControlTypeProperty);
        cr.Add(AutomationElement.BoundingRectangleProperty);
        cr.Add(AutomationElement.IsOffscreenProperty);
        cr.Add(AutomationElement.IsEnabledProperty);
        cr.Add(AutomationElement.AutomationIdProperty);
        cr.Add(AutomationElement.ClassNameProperty);
        cr.Add(AutomationElement.RuntimeIdProperty);
        cr.Add(AutomationElement.NativeWindowHandleProperty);
        cr.Add(AutomationElement.IsPasswordProperty);
        cr.Add(AutomationElement.AccessKeyProperty);
        cr.Add(AutomationElement.AcceleratorKeyProperty);
        cr.Add(AutomationElement.HelpTextProperty);
        cr.Add(AutomationElement.ItemTypeProperty);
        cr.Add(AutomationElement.IsKeyboardFocusableProperty);
        cr.Add(AutomationElement.HasKeyboardFocusProperty);
        cr.Add(AutomationElement.ProcessIdProperty);
        cr.Add(AutomationElement.FrameworkIdProperty);
        cr.Add(AutomationElement.IsControlElementProperty);
        cr.Add(AutomationElement.IsContentElementProperty);
        // 模式属性（只取摘要需要的；模式对象本身在动作时按 id 重取 live 元素再拿）
        cr.Add(ValuePattern.ValueProperty);
        cr.Add(ValuePattern.IsReadOnlyProperty);
        cr.Add(TogglePattern.ToggleStateProperty);
        cr.Add(SelectionItemPattern.IsSelectedProperty);
        cr.Add(ExpandCollapsePattern.ExpandCollapseStateProperty);
        cr.Add(RangeValuePattern.ValueProperty);
        cr.Add(RangeValuePattern.MinimumProperty);
        cr.Add(RangeValuePattern.MaximumProperty);
        cr.Add(WindowPattern.WindowVisualStateProperty);
        cr.Add(WindowPattern.IsModalProperty);
        cr.Add(ScrollPattern.HorizontalScrollPercentProperty);
        cr.Add(ScrollPattern.VerticalScrollPercentProperty);
        cr.Add(DockPattern.DockPositionProperty);
        // 模式可用性（供 metadata/将来扩展）
        cr.Add(InvokePattern.Pattern);
        cr.Add(ValuePattern.Pattern);
        cr.Add(TogglePattern.Pattern);
        cr.Add(TextPattern.Pattern);
        cr.Add(ScrollPattern.Pattern);
        cr.Add(SelectionItemPattern.Pattern);
        cr.Add(WindowPattern.Pattern);
        cr.Add(ExpandCollapsePattern.Pattern);
        cr.Add(TransformPattern.Pattern);
        return cr;
    }

    private static string GetTree(Dictionary<string, object> p)
    {
        bool includeShell = GetBool(p, "includeShell", false);
        IdMap.Clear();
        int nextId = 1;
        var sb = new StringBuilder();
        var root = AutomationElement.RootElement;
        var winCond = new AndCondition(
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Window),
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false));
        // 顶层窗口数量少（~十来个），live 枚举逐窗读 2~3 个属性可接受；
        // 性能关键路径是每个窗口数百后代元素的批量属性读取（下方 CacheRequest）。
        AutomationElementCollection windows = root.FindAll(TreeScope.Children, winCond);

        var typeConds = new List<Condition>();
        foreach (var ct in InteractiveTypes) typeConds.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, ct));
        foreach (var ct in InformativeTypes) typeConds.Add(new PropertyCondition(AutomationElement.ControlTypeProperty, ct));
        var elemCond = new AndCondition(
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false),
            typeConds.Count == 1 ? typeConds[0] : new OrCondition(typeConds.ToArray()));

        int total = 0;
        var seenHwnd = new HashSet<int>();
        List<IntPtr> shellWindows = null;
        var shellHwnds = new HashSet<int>();
        if (includeShell)
        {
            shellWindows = FindShellWindows();
            foreach (IntPtr h in shellWindows) shellHwnds.Add((int)h);
        }
        foreach (AutomationElement w in windows)
        {
            if (total >= MaxElements) break;
            int hwnd;
            try { hwnd = w.Current.NativeWindowHandle; } catch { continue; }
            seenHwnd.Add(hwnd);
            AppendWindowElements(w, shellHwnds.Contains(hwnd) ? new IntPtr(hwnd) : IntPtr.Zero, elemCond, sb, ref nextId, ref total);
        }

        // includeShell：常规枚举按 IsOffscreen=false 过滤，可能漏掉任务栏/开始菜单
        // 等 shell 窗口，这里按 hwnd 补枚举（已枚举过的去重，id 连续分配）。
        if (includeShell)
        {
            foreach (IntPtr h in shellWindows)
            {
                if (total >= MaxElements) break;
                if (seenHwnd.Contains((int)h)) continue;
                if (!IsWindowVisible(h)) continue;
                AutomationElement w;
                try { w = AutomationElement.FromHandle(h); } catch { continue; }
                if (w == null) continue;
                seenHwnd.Add((int)h);
                try { AppendWindowElements(w, h, elemCond, sb, ref nextId, ref total); }
                catch { /* shell 窗口随时可能销毁，跳过 */ }
            }
        }
        return sb.ToString();
    }

    /// <summary>shell 窗口：任务栏（Shell_TrayWnd，UIA 子树自带二级 Notify/Tray
    /// 子窗口）+ 开始菜单等 XAML 顶层窗口（Windows.UI.Core.CoreWindow）。</summary>
    private static List<IntPtr> FindShellWindows()
    {
        var list = new List<IntPtr>();
        IntPtr tray = FindWindow("Shell_TrayWnd", null);
        if (tray != IntPtr.Zero) list.Add(tray);
        EnumWindowsProc proc = delegate(IntPtr h, IntPtr l)
        {
            if (GetClassNameString(h) == "Windows.UI.Core.CoreWindow") list.Add(h);
            return true;
        };
        EnumWindows(proc, IntPtr.Zero);
        return list;
    }

    /// <summary>枚举单个窗口后代的交互/信息元素并追加管道行（CacheRequest 批取，
    /// 全读 Cached 零额外 COM 往返）。shellHwnd 非零时视为 shell 窗口：windowTitle
    /// 为空回退宿主窗口类名（UIA ClassName → Win32 类名）。</summary>
    private static void AppendWindowElements(AutomationElement w, IntPtr shellHwnd, Condition elemCond, StringBuilder sb, ref int nextId, ref int total)
    {
        Rect wr;
        try { wr = w.Current.BoundingRectangle; } catch { return; }
        if (wr.IsEmpty || wr.Width < 1 || wr.Height < 1) return;
        string title;
        try { title = w.Current.Name ?? string.Empty; } catch { title = string.Empty; }
        if (title.Length == 0 && shellHwnd != IntPtr.Zero)
        {
            try { title = w.Current.ClassName ?? string.Empty; } catch { /* 忽略 */ }
            if (title.Length == 0) title = GetClassNameString(shellHwnd);
        }
        title = Cap(title, 80);
        int hwnd = w.Current.NativeWindowHandle;

        AutomationElementCollection found;
        using (BuildElementCache().Activate())
        {
            found = w.FindAll(TreeScope.Descendants, elemCond);
        }
        foreach (AutomationElement el in found)
        {
            if (total >= MaxElements) break;
            // 全部读 Cached —— 零额外 COM 往返。
            object rectObj = el.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty);
            if (!(rectObj is Rect)) continue;
            Rect r = (Rect)rectObj;
            if (r.IsEmpty || r.Width < 1 || r.Height < 1) continue;
            object enabledObj = el.GetCachedPropertyValue(AutomationElement.IsEnabledProperty);
            if (enabledObj is bool && !(bool)enabledObj) continue;
            int[] runtimeId = el.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty) as int[];
            if (runtimeId == null || runtimeId.Length == 0) continue;

            object ctObj = el.GetCachedPropertyValue(AutomationElement.ControlTypeProperty);
            string ctName = ctObj is ControlType
                ? ((ControlType)ctObj).ProgrammaticName.Replace("ControlType.", string.Empty)
                : "Unknown";
            string name = Cap(Convert.ToString(el.GetCachedPropertyValue(AutomationElement.NameProperty), CultureInfo.InvariantCulture) ?? string.Empty, 120);

            var meta = new StringBuilder();
            object pwObj = el.GetCachedPropertyValue(AutomationElement.IsPasswordProperty);
            bool password = pwObj is bool && (bool)pwObj;
            if (password) meta.Append("is_password=true;");
            if (!password)
            {
                object valueObj = el.GetCachedPropertyValue(ValuePattern.ValueProperty);
                string value = valueObj as string;
                if (!string.IsNullOrEmpty(value)) meta.Append("value=").Append(Esc(Cap(value, 80))).Append(';');
            }
            object toggleObj = el.GetCachedPropertyValue(TogglePattern.ToggleStateProperty);
            if (toggleObj is ToggleState) meta.Append("toggle_state=").Append(((ToggleState)toggleObj).ToString()).Append(';');
            string shortcut = (el.GetCachedPropertyValue(AutomationElement.AcceleratorKeyProperty) as string)
                ?? (el.GetCachedPropertyValue(AutomationElement.AccessKeyProperty) as string);
            if (!string.IsNullOrEmpty(shortcut)) meta.Append("shortcut=").Append(Esc(shortcut)).Append(';');

            int id = nextId++;
            IdMap[id] = new Entry { RuntimeId = runtimeId, Hwnd = hwnd };
            sb.Append(id).Append('|')
              .Append(Esc(title)).Append('|')
              .Append(ctName).Append('|')
              .Append(Esc(name)).Append('|')
              .Append((int)r.X).Append(',').Append((int)r.Y).Append(',')
              .Append((int)r.Width).Append(',').Append((int)r.Height).Append('|')
              .Append(meta)
              .Append('\n');
            total++;
        }
    }

    // ------------------------------------------------------------ 元素回指

    private static AutomationElement ResolveElement(int id)
    {
        Entry e;
        if (!IdMap.TryGetValue(id, out e)) throw new Exception("unknown element id: " + id + "（需先调用 get_tree）");
        var root = AutomationElement.RootElement;
        var win = root.FindFirst(TreeScope.Children,
            new PropertyCondition(AutomationElement.NativeWindowHandleProperty, e.Hwnd));
        if (win == null) throw new Exception("目标窗口已关闭（id=" + id + "）");
        var el = win.FindFirst(TreeScope.Descendants,
            new PropertyCondition(AutomationElement.RuntimeIdProperty, e.RuntimeId));
        if (el == null) throw new Exception("元素已失效（id=" + id + "），请重新 get_tree");
        return el;
    }

    // ------------------------------------------------------------ 后台模式（bg）基建

    /// <summary>后台截图：PrintWindow(PW_RENDERFULLCONTENT) 抓单窗口（被遮挡
    /// 可截、最小化不可），失败回退 flag 0。等比缩到 ≤1568px、JPEG q75、b64。</summary>
    private static object CaptureWindow(Dictionary<string, object> p)
    {
        int? handleOpt = GetIntOpt(p, "handle");
        if (!handleOpt.HasValue) throw new Exception("capture_window 需要 handle 参数");
        IntPtr hwnd = new IntPtr(handleOpt.Value);
        if (!IsWindow(hwnd)) throw new Exception("无效的窗口 handle：" + handleOpt.Value);
        if (IsIconic(hwnd)) throw new Exception("窗口已最小化，无法后台截图；可先 activate 恢复（后台模式只恢复不抢焦点）");

        RECT wr;
        if (!GetWindowRect(hwnd, out wr) || wr.Right <= wr.Left || wr.Bottom <= wr.Top)
            throw new Exception("无法获取窗口矩形（handle=" + handleOpt.Value + "）");
        int w = wr.Right - wr.Left;
        int h = wr.Bottom - wr.Top;

        bool ok;
        using (var bmp = new Bitmap(w, h))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                IntPtr hdc = g.GetHdc();
                try
                {
                    ok = PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT);
                    if (!ok) ok = PrintWindow(hwnd, hdc, 0);
                }
                finally
                {
                    g.ReleaseHdc(hdc);
                }
            }
            if (!ok) throw new Exception("后台截图失败（目标窗口可能不支持：DirectX/UWP）");

            // 空图检测：PrintWindow 对 GPU 直出/被遮挡的窗口会"成功"返回纯色灰图
            // （实测 Firefox 被遮挡时拿到全灰），调用方若不知情会拿废图操作。
            // 16x16 网格采样，通道极差 ≤4 判定为近纯色，打 blank 标记由主进程告警。
            bool blank = IsNearlySolid(bmp);

            int imgW, imgH;
            byte[] bytes = EncodeScaledJpeg(bmp, w, h, 1568, out imgW, out imgH);
            return new Dictionary<string, object>
            {
                { "image", Convert.ToBase64String(bytes) },
                { "handle", handleOpt.Value },
                { "w", w },
                { "h", h },
                { "imgW", imgW },
                { "imgH", imgH },
                { "blank", blank },
            };
        }
    }

    /// <summary>主屏 GDI CopyFromScreen 截图：desktopCapturer 在部分驱动/会话下返回空源时兜底。</summary>
    private static object CaptureScreen(Dictionary<string, object> p)
    {
        int maxDim = Math.Max(64, Math.Min(4096, GetIntOpt(p, "maxDim") ?? 1568));
        var primary = Screen.PrimaryScreen;
        var bounds = primary != null
            ? primary.Bounds
            : new Rectangle(0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
        if (bounds.Width <= 0 || bounds.Height <= 0)
            throw new Exception("primary screen size invalid");
        using (var bmp = new Bitmap(bounds.Width, bounds.Height))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(
                    bounds.X,
                    bounds.Y,
                    0,
                    0,
                    new System.Drawing.Size(bounds.Width, bounds.Height),
                    CopyPixelOperation.SourceCopy);
            }
            int imgW, imgH;
            byte[] bytes = EncodeScaledJpeg(bmp, bounds.Width, bounds.Height, maxDim, out imgW, out imgH);
            bool blank = IsNearlySolid(bmp);
            return new Dictionary<string, object>
            {
                { "image", Convert.ToBase64String(bytes) },
                { "w", bounds.Width },
                { "h", bounds.Height },
                { "imgW", imgW },
                { "imgH", imgH },
                { "blank", blank },
            };
        }
    }

    private static byte[] EncodeScaledJpeg(Bitmap bmp, int w, int h, int maxDim, out int imgW, out int imgH)
    {
        double scale = Math.Min(1.0, (double)maxDim / Math.Max(w, h));
        imgW = Math.Max(1, (int)Math.Round(w * scale));
        imgH = Math.Max(1, (int)Math.Round(h * scale));
        if (scale >= 1.0) return JpegBytes(bmp);
        using (var small = new Bitmap(imgW, imgH))
        {
            using (Graphics g2 = Graphics.FromImage(small))
            {
                g2.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                g2.DrawImage(bmp, new Rectangle(0, 0, imgW, imgH));
            }
            return JpegBytes(small);
        }
    }

    /// <summary>近纯色判定：16x16 网格采样 RGB，全通道极差 ≤4 视为空图
    /// （真实窗口内容几乎不可能整幅单一色；纯色灰正是 PrintWindow 空图特征）。</summary>
    private static bool IsNearlySolid(Bitmap bmp)
    {
        int minR = 255, minG = 255, minB = 255, maxR = 0, maxG = 0, maxB = 0;
        for (int gy = 0; gy < 16; gy++)
        {
            int y = Math.Min(bmp.Height - 1, gy * bmp.Height / 16);
            for (int gx = 0; gx < 16; gx++)
            {
                int x = Math.Min(bmp.Width - 1, gx * bmp.Width / 16);
                Color c = bmp.GetPixel(x, y);
                if (c.R < minR) minR = c.R; if (c.R > maxR) maxR = c.R;
                if (c.G < minG) minG = c.G; if (c.G > maxG) maxG = c.G;
                if (c.B < minB) minB = c.B; if (c.B > maxB) maxB = c.B;
            }
        }
        return (maxR - minR) <= 4 && (maxG - minG) <= 4 && (maxB - minB) <= 4;
    }

    /// <summary>Bitmap → JPEG q75 字节（GDI+ Encoder 显式质量）。</summary>
    private static byte[] JpegBytes(Bitmap bmp)
    {
        var codec = FindJpegCodec();
        var eps = new EncoderParameters(1);
        eps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 75L);
        using (var ms = new MemoryStream())
        {
            if (codec != null) bmp.Save(ms, codec, eps);
            else bmp.Save(ms, ImageFormat.Jpeg);
            return ms.ToArray();
        }
    }

    private static ImageCodecInfo FindJpegCodec()
    {
        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
            if (string.Compare(c.MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase) == 0)
                return c;
        return null;
    }

    /// <summary>取元素所属子窗口（元素自身 NativeWindowHandle；0 则回退所属
    /// 顶层窗口 Entry.Hwnd）。返回 Zero 表示连顶层窗口都拿不到。</summary>
    private static IntPtr ElementHwnd(AutomationElement el, int id)
    {
        try
        {
            int h = el.Current.NativeWindowHandle;
            if (h != 0) return new IntPtr(h);
        }
        catch { /* 元素失效等异常走回退 */ }
        Entry e;
        if (IdMap.TryGetValue(id, out e) && e.Hwnd != 0) return new IntPtr(e.Hwnd);
        return IntPtr.Zero;
    }

    /// <summary>handle+窗口矩形坐标 → 最深子窗口 + 该子窗口客户区坐标。
    /// 坐标越界客户区 → child=top 但标记 outside；调用方校验。</summary>
    private static void ResolveWindowPoint(int handle, int wx, int wy, out IntPtr child, out POINT client, out bool outside)
    {
        IntPtr top = new IntPtr(handle);
        if (!IsWindow(top)) throw new Exception("无效的窗口 handle：" + handle);
        RECT wr;
        if (!GetWindowRect(top, out wr)) throw new Exception("无法获取窗口矩形（handle=" + handle + "）");
        int cw, ch;
        if (!TryGetClientSize(top, out cw, out ch)) { cw = 0; ch = 0; }
        POINT origin = new POINT { X = 0, Y = 0 };
        ClientToScreen(top, ref origin);
        // 窗口矩形空间 → 顶层客户区空间
        client = new POINT { X = wx - (origin.X - wr.Left), Y = wy - (origin.Y - wr.Top) };
        outside = client.X < 0 || client.Y < 0 || client.X >= Math.Max(1, cw) || client.Y >= Math.Max(1, ch);
        child = top;
        if (outside) return;
        // 下钻：ChildWindowFromPointEx 要求父窗口客户区坐标（严禁传屏幕坐标）。
        POINT cur = client;
        for (int depth = 0; depth < 32; depth++)
        {
            IntPtr next = ChildWindowFromPointEx(child, cur, CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT);
            if (next == IntPtr.Zero || next == child) break;
            POINT pt = cur;
            if (!ClientToScreen(child, ref pt) || !ScreenToClient(next, ref pt)) break;
            child = next;
            cur = pt;
        }
        client = cur;
    }

    /// <summary>坐标点是否在窗口客户区内（bg 坐标动作前置校验）。</summary>
    private static void EnsureClientPoint(IntPtr hwnd, POINT client)
    {
        int cw, ch;
        if (!TryGetClientSize(hwnd, out cw, out ch)) return;
        if (client.X < 0 || client.Y < 0 || client.X >= Math.Max(1, cw) || client.Y >= Math.Max(1, ch))
            throw new Exception("坐标在窗口客户区外");
    }

    /// <summary>PostMessage 投递鼠标动作到 hwnd（客户区坐标）：
    /// 单击 = WM_LBUTTONDOWN/UP；双击 = down/up/DBLCLK/up；右键 = WM_CONTEXTMENU。
    /// 全部同步 SendMessage（PostMessage 排队语义对跨进程目标更安全，
    /// 但 Send 保证消息处理完再返回 —— 用 Post 避免侧车被目标进程卡死，
    /// 时序由系统消息队列保证）。</summary>
    private static void PostClick(IntPtr hwnd, POINT client, int count, bool right)
    {
        IntPtr lParam = (IntPtr)((client.Y << 16) | (client.X & 0xFFFF));
        if (right)
        {
            // WM_CONTEXTMENU 的 lParam 是屏幕坐标（wParam = 客户区窗口）
            POINT screen = client;
            ClientToScreen(hwnd, ref screen);
            IntPtr lParamScreen = (IntPtr)((screen.Y << 16) | (screen.X & 0xFFFF));
            PostMessage(hwnd, WM_CONTEXTMENU, hwnd, lParamScreen);
            return;
        }
        if (count >= 2)
        {
            // 标准 Win32 双击序列：DOWN → UP → DBLCLK → UP（不多发前置单击）。
            PostMessage(hwnd, WM_LBUTTONDOWN, (IntPtr)MK_LBUTTON, lParam);
            PostMessage(hwnd, WM_LBUTTONUP, IntPtr.Zero, lParam);
            PostMessage(hwnd, WM_LBUTTONDBLCLK, (IntPtr)MK_LBUTTON, lParam);
            PostMessage(hwnd, WM_LBUTTONUP, IntPtr.Zero, lParam);
            return;
        }
        PostMessage(hwnd, WM_LBUTTONDOWN, (IntPtr)MK_LBUTTON, lParam);
        PostMessage(hwnd, WM_LBUTTONUP, IntPtr.Zero, lParam);
    }

    /// <summary>后台键击：WM_KEYDOWN/UP PostMessage 投递到目标窗口。
    /// lParam 构造：高位 = 扩展键标志，低位 = 重复计数（DOWN=0 / UP=1）。</summary>
    private static void PostKey(IntPtr hwnd, ushort vk)
    {
        PostKeyDown(hwnd, vk);
        PostKeyUp(hwnd, vk);
    }

    private static void PostKeyDown(IntPtr hwnd, ushort vk)
    {
        uint ext = IsExtendedKey(vk) ? KEYEVENTF_EXTENDEDKEY : 0;
        PostMessage(hwnd, WM_KEYDOWN, (IntPtr)vk, (IntPtr)((int)(ext << 16)));
    }

    private static void PostKeyUp(IntPtr hwnd, ushort vk)
    {
        uint ext = IsExtendedKey(vk) ? KEYEVENTF_EXTENDEDKEY : 0;
        PostMessage(hwnd, WM_KEYUP, (IntPtr)vk, (IntPtr)(((int)((ext | KC_UP) << 16)) | 1));
    }

    // ------------------------------------------------------------ click 族

    /// <summary>语义级 UIA 单击级联（Invoke → Toggle → SelectionItem → ExpandCollapse）：
    /// 不移动鼠标、不抢焦点，前后台共用同一真源。</summary>
    private static string TryUiaClickPattern(AutomationElement el, int id, string prefix)
    {
        try
        {
            var inv = el.GetCurrentPattern(InvokePattern.Pattern) as InvokePattern;
            if (inv != null) { inv.Invoke(); return prefix + "invoked id=" + id; }
        }
        catch { /* 逐模式尝试 */ }
        try
        {
            var tog = el.GetCurrentPattern(TogglePattern.Pattern) as TogglePattern;
            if (tog != null) { tog.Toggle(); return prefix + "toggled id=" + id; }
        }
        catch { /* 逐模式尝试 */ }
        try
        {
            var sel = el.GetCurrentPattern(SelectionItemPattern.Pattern) as SelectionItemPattern;
            if (sel != null) { sel.Select(); return prefix + "selected id=" + id; }
        }
        catch { /* 逐模式尝试 */ }
        try
        {
            var exp = el.GetCurrentPattern(ExpandCollapsePattern.Pattern) as ExpandCollapsePattern;
            if (exp != null)
            {
                var st = exp.Current.ExpandCollapseState;
                if (st == ExpandCollapseState.Collapsed) { exp.Expand(); return prefix + "expanded id=" + id; }
                if (st == ExpandCollapseState.Expanded) { exp.Collapse(); return prefix + "collapsed id=" + id; }
            }
        }
        catch { /* 逐模式尝试 */ }
        return null;
    }

    private static object Click(Dictionary<string, object> p, int count, bool right)
    {
        int? id = GetIntOpt(p, "id");
        bool bg = GetBool(p, "bg", false);
        string label = right ? "right_click" : count == 2 ? "double_click" : "click";
        if (bg) return ClickBg(p, id, count, right, label);
        if (id.HasValue)
        {
            var el = ResolveElement(id.Value);
            // 左键单击优先 UIA 语义级联：不走坐标、不移动鼠标、不抢焦点。
            if (!right && count == 1)
            {
                string uiaReceipt = TryUiaClickPattern(el, id.Value, string.Empty);
                if (uiaReceipt != null) return uiaReceipt;
            }
            Rect r = el.Current.BoundingRectangle;
            if (r.IsEmpty || r.Width < 1 || r.Height < 1) throw new Exception("元素无可见区域（id=" + id.Value + "）");
            int cx = (int)(r.X + r.Width / 2);
            int cy = (int)(r.Y + r.Height / 2);
            ClickAt(cx, cy, count, right);
            return label + " id=" + id.Value + " (" + cx + "," + cy + ")";
        }
        int x = GetInt(p, "x");
        int y = GetInt(p, "y");
        ClickAt(x, y, count, right);
        return label + " (" + x + "," + y + ")";
    }

    /// <summary>后台点击：id 走 UIA 模式级联（Invoke→Toggle→SelectionItem→
    /// ExpandCollapse，任一成功即返回；右键/双击不走级联——无对应模式），
    /// 不支持则/坐标路径（handle+wx,wy）PostMessage 投递。绝不移动鼠标、
    /// 绝不抢焦点。</summary>
    private static object ClickBg(Dictionary<string, object> p, int? id, int count, bool right, string label)
    {
        string title = null;
        if (id.HasValue)
        {
            var el = ResolveElement(id.Value);
            // 左键单击：UIA 模式级联（比 PostMessage 可靠——语义级触发）。
            if (!right && count == 1)
            {
                string uiaReceipt = TryUiaClickPattern(el, id.Value, "bg ");
                if (uiaReceipt != null) return uiaReceipt;
            }
            // 级联不支持（或右键/双击）→ 元素中心点投递到元素 hwnd。
            Rect r = el.Current.BoundingRectangle;
            if (r.IsEmpty || r.Width < 1 || r.Height < 1) throw new Exception("元素无可见区域（id=" + id.Value + "）");
            IntPtr hwnd = ElementHwnd(el, id.Value);
            if (hwnd == IntPtr.Zero) throw new Exception("后台模式：元素 " + id.Value + " 无所属窗口，无法投递消息");
            title = WindowTitleOf(hwnd);
            POINT centerClient;
            ScreenToClientAny(hwnd, (int)(r.X + r.Width / 2), (int)(r.Y + r.Height / 2), out centerClient);
            PostClick(hwnd, centerClient, count, right);
            return "bg posted " + label + " → " + Quote(title) + " client(" + centerClient.X + "," + centerClient.Y + ")";
        }
        int? handle = GetIntOpt(p, "handle");
        if (!handle.HasValue) throw new Exception("后台模式：click 需要 id 或 handle+wx,wy（先 tree 或 screenshot(handle) 取图）");
        IntPtr child;
        POINT client;
        bool outside;
        ResolveWindowPoint(handle.Value, GetInt(p, "wx"), GetInt(p, "wy"), out child, out client, out outside);
        if (outside) throw new Exception("坐标在窗口客户区外");
        title = WindowTitleOf(child);
        PostClick(child, client, count, right);
        return "bg posted " + label + " → " + Quote(title) + " client(" + client.X + "," + client.Y + ")";
    }

    /// <summary>屏幕坐标 → hwnd 客户区坐标。</summary>
    private static void ScreenToClientAny(IntPtr hwnd, int screenX, int screenY, out POINT client)
    {
        POINT pt = new POINT { X = screenX, Y = screenY };
        ScreenToClient(hwnd, ref pt);
        client = pt;
    }

    /// <summary>窗口标题（空安全）。</summary>
    private static string WindowTitleOf(IntPtr hwnd)
    {
        var sb = new StringBuilder(256);
        return GetWindowText(hwnd, sb, sb.Capacity) > 0 ? sb.ToString() : string.Empty;
    }

    /// <summary>回执标题引用（空给占位）。</summary>
    private static string Quote(string title)
    {
        return string.IsNullOrEmpty(title) ? "(无标题)" : "「" + title + "」";
    }

    private static void ClickAt(int x, int y, int count, bool right)
    {
        SetCursorPos(x, y);
        Thread.Sleep(30);
        uint down = right ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
        uint up = right ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
        var inputs = new List<INPUT>();
        for (int i = 0; i < count; i++)
        {
            inputs.Add(MouseInput(0, 0, 0, down));
            inputs.Add(MouseInput(0, 0, 0, up));
            if (count > 1) inputs.Add(MouseInput(0, 0, 0, 0)); // 双击间隔由系统判定，占位空事件拉开时序
        }
        SendInputs(inputs.ToArray());
    }

    // ------------------------------------------------------------ type
    private static object TypeText(Dictionary<string, object> p)
    {
        string text = GetStr(p, "text");
        if (text == null) throw new Exception("type 需要 text 参数");
        int? id = GetIntOpt(p, "id");
        if (GetBool(p, "bg", false))
        {
            IntPtr hwnd;
            if (id.HasValue)
            {
                var el = ResolveElement(id.Value);
                // 优先 ValuePattern.SetValue：不经键盘、不经过剪贴板。
                try
                {
                    var vp = el.GetCurrentPattern(ValuePattern.Pattern) as ValuePattern;
                    if (vp != null) { vp.SetValue(text); return "bg value set id=" + id.Value + "（" + text.Length + " 字符）"; }
                }
                catch { /* 只读/不支持 → 逐字符投递 */ }
                hwnd = ElementHwnd(el, id.Value);
                if (hwnd == IntPtr.Zero) throw new Exception("后台模式：元素 " + id.Value + " 无所属窗口，无法投递消息");
            }
            else
            {
                int? handle = GetIntOpt(p, "handle");
                if (!handle.HasValue) throw new Exception("后台模式：type 需要 id 或 handle+wx,wy");
                IntPtr child;
                POINT client;
                bool outside;
                ResolveWindowPoint(handle.Value, GetInt(p, "wx"), GetInt(p, "wy"), out child, out client, out outside);
                if (outside) throw new Exception("坐标在窗口客户区外");
                hwnd = child;
            }
            // WM_SETTEXT 整段写入（跨进程安全、不依赖键盘状态机——Chromium 除外）；
            // 失败再逐字符 WM_CHAR（只追加，仅对维护完整键盘状态机的 Win32 EDIT 可靠）。
            // 不碰剪贴板、不聚焦。SendMessageTimeout 防目标进程卡死拖垮侧车。
            IntPtr res;
            IntPtr buf = Marshal.StringToHGlobalUni(text);
            try
            {
                if (SendMessageTimeout(hwnd, WM_SETTEXT, IntPtr.Zero, buf, SMTO_ABORTIFHUNG, 2000, out res) && res != IntPtr.Zero)
                    return "bg settext → " + Quote(WindowTitleOf(hwnd)) + "（" + text.Length + " 字符）";
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
            foreach (char c in text) PostMessage(hwnd, WM_CHAR, (IntPtr)c, IntPtr.Zero);
            return "bg posted " + text.Length + " chars → " + Quote(WindowTitleOf(hwnd));
        }
        if (id.HasValue)
        {
            var el = ResolveElement(id.Value);
            // 优先 ValuePattern.SetValue：不经键盘、不经过剪贴板。
            try
            {
                var vp = el.GetCurrentPattern(ValuePattern.Pattern) as ValuePattern;
                if (vp != null) { vp.SetValue(text); return "value set id=" + id.Value + "（" + text.Length + " 字符）"; }
            }
            catch { /* 只读/不支持 → 回退聚焦 + 粘贴 */ }
            try { el.SetFocus(); }
            catch
            {
                Rect r = el.Current.BoundingRectangle;
                ClickAt((int)(r.X + r.Width / 2), (int)(r.Y + r.Height / 2), 1, false);
            }
            Thread.Sleep(80);
            PasteText(text);
            return "typed id=" + id.Value + "（" + text.Length + " 字符）";
        }
        // focused=true：无目标 type（模型省略 id/x,y = 「输入到当前焦点」，常见于
        // Ctrl+L 进地址栏后直接输入）——不点任何坐标，直接粘贴到现有焦点元素；
        // 缺坐标兜底成 (0,0) 会点中屏幕左上角什么都输不进（实测事故）。
        if (GetBool(p, "focused", false))
        {
            PasteText(text);
            return "typed → 当前焦点（" + text.Length + " 字符）";
        }
        int x = GetInt(p, "x");
        int y = GetInt(p, "y");
        ClickAt(x, y, 1, false);
        Thread.Sleep(80);
        PasteText(text);
        return "typed (" + x + "," + y + ")（" + text.Length + " 字符）";
    }

    /// <summary>剪贴板粘贴输入：保存/还原剪贴板，文本内容绝不进回执。</summary>
    private static void PasteText(string text)
    {
        IDataObject backup = null;
        try { backup = Clipboard.GetDataObject(); } catch { /* 剪贴板被占用则放弃备份 */ }
        bool set = false;
        for (int i = 0; i < 5 && !set; i++)
        {
            try { Clipboard.SetText(text); set = true; }
            catch { Thread.Sleep(60); }
        }
        if (!set) throw new Exception("剪贴板不可用，输入失败");
        SendKeys.SendWait("^v");
        Thread.Sleep(150); // 给目标应用消费粘贴的时间再还原
        if (backup != null)
        {
            try { Clipboard.SetDataObject(backup, true); } catch { /* 还原失败不影响输入结果 */ }
        }
    }

    // ------------------------------------------------------------ scroll / hotkey

    private static object Scroll(Dictionary<string, object> p)
    {
        int delta = GetInt(p, "delta");
        if (GetBool(p, "bg", false))
        {
            if (delta == 0) return "bg scroll delta=0 (no-op)";
            IntPtr hwnd;
            POINT screenPt;
            int? id = GetIntOpt(p, "id");
            if (id.HasValue)
            {
                var el = ResolveElement(id.Value);
                // 优先 UIA ScrollPattern：语义级后台滚动，不依赖窗口坐标。
                try
                {
                    var sp = el.GetCurrentPattern(ScrollPattern.Pattern) as ScrollPattern;
                    if (sp != null && sp.Current.VerticallyScrollable)
                    {
                        int steps = Math.Max(1, Math.Min(10, (int)Math.Round(Math.Abs((double)delta) / 120.0)));
                        ScrollAmount amt = delta > 0 ? ScrollAmount.SmallDecrement : ScrollAmount.SmallIncrement;
                        for (int s = 0; s < steps; s++) sp.ScrollVertical(amt);
                        return "bg scrolled id=" + id.Value + " delta=" + delta;
                    }
                }
                catch { /* ScrollPattern 不可用 → 回退 WM_MOUSEWHEEL */ }
                hwnd = ElementHwnd(el, id.Value);
                if (hwnd == IntPtr.Zero) throw new Exception("后台模式：元素 " + id.Value + " 无所属窗口，无法投递消息");
                Rect r = el.Current.BoundingRectangle;
                if (!r.IsEmpty && r.Width >= 1 && r.Height >= 1)
                {
                    screenPt = new POINT { X = (int)(r.X + r.Width / 2), Y = (int)(r.Y + r.Height / 2) };
                }
                else
                {
                    screenPt = new POINT { X = 0, Y = 0 };
                    ClientToScreen(hwnd, ref screenPt);
                }
            }
            else
            {
                int? handle = GetIntOpt(p, "handle");
                if (!handle.HasValue) throw new Exception("后台模式：scroll 需要 id 或 handle+wx,wy（screenshot(handle) 先取图）");
                IntPtr child;
                POINT client;
                bool outside;
                ResolveWindowPoint(handle.Value, GetInt(p, "wx"), GetInt(p, "wy"), out child, out client, out outside);
                if (outside) throw new Exception("坐标在窗口客户区外");
                hwnd = child;
                screenPt = client;
                ClientToScreen(hwnd, ref screenPt);
            }
            // WM_MOUSEWHEEL：wParam 高字 = delta，lParam = 目标点屏幕坐标。
            IntPtr wParam = (IntPtr)(((delta & 0xFFFF) << 16));
            IntPtr lParam = (IntPtr)((screenPt.Y << 16) | (screenPt.X & 0xFFFF));
            PostMessage(hwnd, WM_MOUSEWHEEL, wParam, lParam);
            return "bg posted wheel delta=" + delta + " → " + Quote(WindowTitleOf(hwnd));
        }
        int x = GetInt(p, "x");
        int y = GetInt(p, "y");
        SetCursorPos(x, y);
        Thread.Sleep(20);
        SendInputs(new[] { MouseInput(0, 0, delta, MOUSEEVENTF_WHEEL) });
        return "scroll (" + x + "," + y + ") delta=" + delta;
    }

    /// <summary>hotkey：SendInput（KEYBDINPUT）注入，支持 Win 键。
    /// 友好语法（"win+r"）优先；含 '{' 或不符友好语法的按 SendKeys 兼容处理：
    /// 含 {WIN} 的整串走内置子集解析（SendKeys 不支持 Win 键），其余原样 SendKeys。</summary>
    private static object Hotkey(Dictionary<string, object> p)
    {
        string keys = GetStr(p, "keys");
        if (string.IsNullOrWhiteSpace(keys))
            throw new Exception("hotkey 需要 keys 参数（如 \"win+r\"、\"ctrl+shift+esc\"、\"^c\"、\"%{F4}\"）");
        string text = keys.Trim();
        if (GetBool(p, "bg", false)) return HotkeyBg(p, text, keys);

        // 友好语法：'+' 分隔 token；多 token 且首 token 是修饰键别名，或单 token 本身就是键名。
        KeyStroke friendlyStroke = TryParseFriendlyStroke(text);
        if (friendlyStroke != null)
        {
            SendStrokes(new List<KeyStroke> { friendlyStroke });
            return "hotkey " + keys;
        }

        // SendKeys 兼容：含 {WIN} → 子集解析器走 SendInput；其余原样 SendKeys（与旧版一致）。
        if (text.IndexOf("{win}", StringComparison.OrdinalIgnoreCase) >= 0)
        {
            List<KeyStroke> strokes = new LegacyKeysParser(text).Parse();
            if (strokes.Count == 0) throw new Exception("hotkey 语法错误（无按键）：" + keys);
            SendStrokes(strokes);
            return "hotkey " + keys;
        }
        // 未识别键名闸口：不含任何 SendKeys 记号的裸词（模型把 "Return"/"Enter" 之类当
        // 键名发来）原样交 SendKeys 会被当字面文本逐字打进前台窗口（实测事故），拒绝并
        // 报可用语法，绝不把键名打进页面。
        if (text.IndexOfAny(SendKeysMarks) < 0)
            throw new Exception("hotkey 无法识别的键名：" + keys + "（单键用友好键名 enter/esc/tab/delete/backspace/home/end/pageup/pagedown/方向键/f1..f24，组合用 ctrl+a 友好语法，SendKeys 旧语法需带 ^ % + ~ { } 记号）");
        SendKeys.SendWait(text);
        return "hotkey " + keys;
    }

    /// <summary>SendKeys 语法记号字符：裸词不含这些字符时不可能是合法 SendKeys 串。</summary>
    private static readonly char[] SendKeysMarks = new[] { '^', '%', '+', '~', '{', '}', '(', ')', '[', ']' };

    /// <summary>后台 hotkey：键击 PostMessage 投递到目标窗口（handle 或元素
    /// id 解析出的 hwnd），绝不全局注入。仅支持友好语法 / {WIN} 子集——
    /// SendKeys 串在后台无法定向投递。</summary>
    private static object HotkeyBg(Dictionary<string, object> p, string text, string keys)
    {
        IntPtr hwnd;
        int? handle = GetIntOpt(p, "handle");
        int? id = GetIntOpt(p, "id");
        if (handle.HasValue)
        {
            hwnd = new IntPtr(handle.Value);
            if (!IsWindow(hwnd)) throw new Exception("无效的窗口 handle：" + handle.Value);
        }
        else if (id.HasValue)
        {
            var el = ResolveElement(id.Value);
            hwnd = ElementHwnd(el, id.Value);
            if (hwnd == IntPtr.Zero) throw new Exception("后台模式：元素 " + id.Value + " 无所属窗口，无法投递消息");
        }
        else throw new Exception("后台模式：hotkey 需要目标窗口（handle 或元素 id）");

        // 解析为笔画序列（友好语法或 {WIN} 子集），再逐键 WM_KEYDOWN/UP 投递。
        List<KeyStroke> strokes = null;
        KeyStroke friendlyStroke = TryParseFriendlyStroke(text);
        if (friendlyStroke != null) strokes = new List<KeyStroke> { friendlyStroke };
        if (strokes == null && text.IndexOf("{win}", StringComparison.OrdinalIgnoreCase) >= 0)
            strokes = new LegacyKeysParser(text).Parse();
        if (strokes == null || strokes.Count == 0)
            throw new Exception("后台模式 hotkey 仅支持友好语法（如 ctrl+a）或 {WIN} 子集：" + keys);

        foreach (KeyStroke st in strokes)
        {
            if (st.Ctrl) PostKeyDown(hwnd, VK_LCONTROL);
            if (st.Alt) PostKeyDown(hwnd, VK_LMENU);
            if (st.Shift) PostKeyDown(hwnd, VK_LSHIFT);
            if (st.Win) PostKeyDown(hwnd, VK_LWIN);
            for (int n = 0; n < st.Count; n++) PostKey(hwnd, st.Vk);
            if (st.Win) PostKeyUp(hwnd, VK_LWIN);
            if (st.Shift) PostKeyUp(hwnd, VK_LSHIFT);
            if (st.Alt) PostKeyUp(hwnd, VK_LMENU);
            if (st.Ctrl) PostKeyUp(hwnd, VK_LCONTROL);
        }
        return "bg posted hotkey " + keys + " → " + Quote(WindowTitleOf(hwnd));
    }

    private const int ModCtrl = 1;
    private const int ModAlt = 2;
    private const int ModShift = 4;
    private const int ModWin = 8;

    /// <summary>一次按键：修饰键 + 虚拟键码 + 重复次数。</summary>
    private sealed class KeyStroke
    {
        public bool Ctrl;
        public bool Alt;
        public bool Shift;
        public bool Win;
        public ushort Vk;
        public int Count;
    }

    /// <summary>按 '+' 拆分友好组合键；末尾连续 '++'（如 "ctrl++"、"ctrl+shift++"）
    /// 归一为末尾 'plus'，同时保留 "ctrl+"（空键报非法）与 "ctrl++a"（中间空 = shift）。</summary>
    private static string[] SplitFriendlyTokens(string text)
    {
        string[] tokens = text.Split('+');
        int len = tokens.Length;
        if (len >= 3 && tokens[0].Trim().Length > 0
            && tokens[len - 1].Trim().Length == 0 && tokens[len - 2].Trim().Length == 0)
        {
            var normalized = new string[len - 1];
            Array.Copy(tokens, 0, normalized, 0, len - 2);
            normalized[len - 2] = "plus";
            return normalized;
        }
        return tokens;
    }

    private static KeyStroke TryParseFriendlyStroke(string text)
    {
        if (text.IndexOf('{') >= 0) return null;
        string[] tokens = SplitFriendlyTokens(text);
        bool friendly = tokens.Length == 1
            ? LookupFriendlyKey(tokens[0]) != 0
            : ModifierAliasBits(tokens[0]) != 0;
        return friendly ? ParseFriendlyStroke(tokens) : null;
    }

    /// <summary>友好语法严格解析：除末位键名外每个 token 必须是修饰键别名
    /// （连续 '+' 产生的空 token 视为 shift）；非法键名/空键 → 抛错。</summary>
    private static KeyStroke ParseFriendlyStroke(string[] tokens)
    {
        var st = new KeyStroke { Count = 1 };
        for (int i = 0; i < tokens.Length - 1; i++)
        {
            int bits = tokens[i].Trim().Length == 0 ? ModShift : ModifierAliasBits(tokens[i]);
            if (bits == 0) throw new Exception("hotkey 非法修饰键：" + tokens[i]);
            st.Ctrl |= (bits & ModCtrl) != 0;
            st.Alt |= (bits & ModAlt) != 0;
            st.Shift |= (bits & ModShift) != 0;
            st.Win |= (bits & ModWin) != 0;
        }
        string name = tokens[tokens.Length - 1];
        st.Vk = LookupFriendlyKey(name);
        if (st.Vk == 0)
            throw new Exception("hotkey 非法键名：" + (name.Trim().Length == 0 ? "（空）" : name));
        return st;
    }

    /// <summary>修饰键别名 → 位标记（0 = 非修饰键）。</summary>
    private static int ModifierAliasBits(string token)
    {
        switch (token.Trim().ToLowerInvariant())
        {
            case "ctrl":
            case "control":
            case "^": return ModCtrl;
            case "alt":
            case "%": return ModAlt;
            case "shift": return ModShift;
            case "win":
            case "meta":
            case "#": return ModWin;
            default: return 0;
        }
    }

    /// <summary>友好语法键名 → 虚拟键码（0 = 未识别）。覆盖模型最常发的编辑/导航键
    /// 全名与常见别名（enter/return、esc/escape、delete/del…）——键名表太窄时未识别
    /// 输入会落到 SendKeys 兼容层被当字面文本打进页面（实测 "Return"/"Escape" 事故）。</summary>
    private static ushort LookupFriendlyKey(string name)
    {
        string k = (name ?? string.Empty).Trim().ToLowerInvariant();
        if (k.Length > 1) k = k.Replace("_", "");
        if (k.Length == 1)
        {
            char c = k[0];
            if (c >= 'a' && c <= 'z') return (ushort)(0x41 + (c - 'a'));
            if (c >= '0' && c <= '9') return (ushort)(0x30 + (c - '0'));
        }
        if (k.Length >= 2 && k.Length <= 3 && k[0] == 'f')
        {
            int fn;
            if (int.TryParse(k.Substring(1), NumberStyles.Integer, CultureInfo.InvariantCulture, out fn) && fn >= 1 && fn <= 24)
                return (ushort)(0x70 + fn - 1); // VK_F1..VK_F24
        }
        switch (k)
        {
            case "enter":
            case "return": return 0x0D;
            case "esc":
            case "escape": return 0x1B;
            case "tab": return 0x09;
            case "space":
            case "spacebar": return 0x20;
            case "backspace":
            case "bs":
            case "bksp": return 0x08;
            case "delete":
            case "del": return 0x2E;
            case "insert":
            case "ins": return 0x2D;
            case "home": return 0x24;
            case "end": return 0x23;
            case "pageup":
            case "pgup": return 0x21;
            case "pagedown":
            case "pgdn": return 0x22;
            case "up":
            case "arrowup": return 0x26;
            case "down":
            case "arrowdown": return 0x28;
            case "left":
            case "arrowleft": return 0x25;
            case "right":
            case "arrowright": return 0x27;
            case "capslock": return 0x14;
            case "numlock": return 0x90;
            case "scrolllock": return 0x91;
            case "pause":
            case "break": return 0x13;
            case "printscreen":
            case "prtsc": return 0x2C;
            case "apps":
            case "menu": return 0x5D;
            case "add": return 0x6B;
            case "subtract": return 0x6D;
            case "multiply": return 0x6A;
            case "divide": return 0x6F;
            case "decimal": return 0x6E;
            case "-":
            case "minus":
            case "hyphen": return 0xBD;
            case "=":
            case "equal":
            case "equals":
            case "plus": return 0xBB;
            case ",":
            case "comma": return 0xBC;
            case ".":
            case "period":
            case "dot": return 0xBE;
            case "/":
            case "slash": return 0xBF;
            case ";":
            case "semicolon": return 0xBA;
            case "'":
            case "quote":
            case "apostrophe": return 0xDE;
            case "[":
            case "bracketleft":
            case "lbracket": return 0xDB;
            case "]":
            case "bracketright":
            case "rbracket": return 0xDD;
            case "\\":
            case "backslash": return 0xDC;
            case "`":
            case "grave":
            case "backquote":
            case "backtick": return 0xC0;
            default: return 0;
        }
    }

    /// <summary>SendKeys 旧语法键名 → 虚拟键码（0 = 未识别），供 {WIN} 子集解析器。</summary>
    private static ushort LookupLegacyKeyName(string name)
    {
        string k = name.Trim().ToUpperInvariant();
        switch (k)
        {
            case "BACKSPACE":
            case "BS":
            case "BKSP": return 0x08;
            case "BREAK": return 0x13;
            case "CAPSLOCK": return 0x14;
            case "DEL":
            case "DELETE": return 0x2E;
            case "DOWN": return 0x28;
            case "END": return 0x23;
            case "ENTER": return 0x0D;
            case "ESC": return 0x1B;
            case "HELP": return 0x2F;
            case "HOME": return 0x24;
            case "INS":
            case "INSERT": return 0x2D;
            case "LEFT": return 0x25;
            case "NUMLOCK": return 0x90;
            case "PGDN": return 0x22;
            case "PGUP": return 0x21;
            case "PRTSC": return 0x2C;
            case "RIGHT": return 0x27;
            case "SCROLLLOCK": return 0x91;
            case "TAB": return 0x09;
            case "UP": return 0x26;
            case "ADD": return 0x6B;
            case "SUBTRACT": return 0x6D;
            case "MULTIPLY": return 0x6A;
            case "DIVIDE": return 0x6F;
            case "WIN":
            case "LWIN": return 0x5B;
            case "RWIN": return 0x5C;
        }
        if (k.Length >= 2 && k.Length <= 3 && k[0] == 'F')
        {
            int fn;
            if (int.TryParse(k.Substring(1), NumberStyles.Integer, CultureInfo.InvariantCulture, out fn) && fn >= 1 && fn <= 16)
                return (ushort)(0x70 + fn - 1); // SendKeys 支持 F1..F16
        }
        return 0;
    }

    /// <summary>执行按键序列：每笔画 = 修饰键按下 → 主键按下/抬起（可重复）
    /// → 修饰键逆序抬起；全部事件一次 SendInput 提交，保证时序不被抢占。</summary>
    private static void SendStrokes(List<KeyStroke> strokes)
    {
        var inputs = new List<INPUT>();
        foreach (KeyStroke st in strokes)
        {
            var mods = new List<ushort>(4);
            if (st.Ctrl) mods.Add(VK_LCONTROL);
            if (st.Alt) mods.Add(VK_LMENU);
            if (st.Shift) mods.Add(VK_LSHIFT);
            if (st.Win) mods.Add(VK_LWIN);
            foreach (ushort m in mods) inputs.Add(KeyInput(m, 0));
            for (int n = 0; n < st.Count; n++)
            {
                inputs.Add(KeyInput(st.Vk, 0));
                inputs.Add(KeyInput(st.Vk, KEYEVENTF_KEYUP));
            }
            for (int k = mods.Count - 1; k >= 0; k--) inputs.Add(KeyInput(mods[k], KEYEVENTF_KEYUP));
        }
        if (inputs.Count > 0) SendInputs(inputs.ToArray());
    }

    private static INPUT KeyInput(ushort vk, uint flags)
    {
        if (IsExtendedKey(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
        return new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new InputUnion { ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero } },
        };
    }

    /// <summary>增强键盘扩展键（编辑簇/方向键/PrtSc），需置 KEYEVENTF_EXTENDEDKEY
    /// 以区别于小键盘同码键。</summary>
    private static bool IsExtendedKey(ushort vk)
    {
        switch (vk)
        {
            case 0x21:
            case 0x22:
            case 0x23:
            case 0x24:   // PGUP/PGDN/END/HOME
            case 0x25:
            case 0x26:
            case 0x27:
            case 0x28:   // 方向键
            case 0x2C:
            case 0x2D:
            case 0x2E:   // PRTSC/INS/DEL
                return true;
            default:
                return false;
        }
    }

    /// <summary>SendKeys 兼容语法（含 {WIN} 的整串）子集解析器：修饰键前缀
    /// ^ % + {WIN}、{键名 [重复次数]}、() 分组、普通字符经 VkKeyScan 映射、~ = Enter。</summary>
    private sealed class LegacyKeysParser
    {
        private readonly string s;
        private int i;
        private readonly List<KeyStroke> strokes = new List<KeyStroke>();

        public LegacyKeysParser(string text) { s = text; }

        public List<KeyStroke> Parse()
        {
            ParseSequence(0, false);
            return strokes;
        }

        private void ParseSequence(int inheritedMods, bool inGroup)
        {
            while (i < s.Length)
            {
                if (inGroup && s[i] == ')') { i++; return; }
                int own = 0;
                // 修饰键前缀：作用于紧随其后的一个键或一组键
                for (;;)
                {
                    if (i >= s.Length) break;
                    char c = s[i];
                    if (c == '^') { own |= ModCtrl; i++; }
                    else if (c == '%') { own |= ModAlt; i++; }
                    else if (c == '+') { own |= ModShift; i++; }
                    else if (c == '{' && MatchWinToken()) { own |= ModWin; }
                    else break;
                }
                int mods = inheritedMods | own;
                if (i >= s.Length || (inGroup && s[i] == ')'))
                {
                    // 末尾/组尾的修饰键 = 按修饰键本身（SendKeys 行为，如 "+" 按 Shift）
                    EmitModPresses(own);
                    if (i < s.Length) i++;
                    return;
                }
                char u = s[i];
                if (u == '(')
                {
                    i++;
                    ParseSequence(mods, true);
                }
                else if (u == '{')
                {
                    string name;
                    int count;
                    ParseBraceToken(out name, out count);
                    EmitToken(name, count, mods);
                }
                else
                {
                    i++;
                    EmitChar(u, mods, 1);
                }
            }
            if (inGroup) throw new Exception("hotkey 语法错误：缺少 ')'");
        }

        /// <summary>s[i] == '{' 时尝试消费 "{WIN}"（大小写不敏感）。</summary>
        private bool MatchWinToken()
        {
            if (i + 5 > s.Length) return false;
            if (string.Compare(s, i, "{win}", 0, 5, StringComparison.OrdinalIgnoreCase) != 0) return false;
            i += 5;
            return true;
        }

        /// <summary>解析 "{NAME}" 或 "{NAME 重复次数}"。</summary>
        private void ParseBraceToken(out string name, out int count)
        {
            int close = s.IndexOf('}', i + 1);
            if (close < 0) throw new Exception("hotkey 语法错误：缺少 '}'");
            string content = s.Substring(i + 1, close - i - 1);
            i = close + 1;
            name = content;
            count = 1;
            int sp = content.IndexOf(' ');
            if (sp > 0)
            {
                name = content.Substring(0, sp);
                int n;
                if (!int.TryParse(content.Substring(sp + 1).Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out n) || n < 1)
                    throw new Exception("hotkey 语法错误：非法重复次数 {" + content + "}");
                count = n;
            }
            if (name.Length == 0) throw new Exception("hotkey 语法错误：空 {} 令牌");
        }

        private void EmitToken(string name, int count, int mods)
        {
            // 单字符令牌（{+} {^} {%} {~} {(} {)} {{} {}} 等）按字符映射
            if (name.Length == 1) { EmitChar(name[0], mods, count); return; }
            ushort vk = LookupLegacyKeyName(name);
            if (vk == 0) throw new Exception("hotkey 无法识别的键名：{" + name + "}");
            AddStroke(mods, vk, count);
        }

        private void EmitChar(char c, int mods, int count)
        {
            if (c == '~') { AddStroke(mods, 0x0D, count); return; } // SendKeys：~ = Enter
            short ks = VkKeyScanW(c);
            if (ks < 0) throw new Exception("hotkey 当前键盘布局无法映射字符：" + c);
            int em = 0;
            if ((ks & 0x100) != 0) em |= ModShift;
            if ((ks & 0x200) != 0) em |= ModCtrl;
            if ((ks & 0x400) != 0) em |= ModAlt;
            AddStroke(mods | em, (ushort)(ks & 0xFF), count);
        }

        private void EmitModPresses(int mods)
        {
            if ((mods & ModCtrl) != 0) AddStroke(0, VK_LCONTROL, 1);
            if ((mods & ModAlt) != 0) AddStroke(0, VK_LMENU, 1);
            if ((mods & ModShift) != 0) AddStroke(0, VK_LSHIFT, 1);
            if ((mods & ModWin) != 0) AddStroke(0, VK_LWIN, 1);
        }

        private void AddStroke(int mods, ushort vk, int count)
        {
            strokes.Add(new KeyStroke
            {
                Ctrl = (mods & ModCtrl) != 0,
                Alt = (mods & ModAlt) != 0,
                Shift = (mods & ModShift) != 0,
                Win = (mods & ModWin) != 0,
                Vk = vk,
                Count = count,
            });
        }
    }

    // ------------------------------------------------------------ list_windows / activate

    private sealed class WinInfo
    {
        public IntPtr Handle;
        public int Pid;
        public string Title;
        public int X;
        public int Y;
        public int W;
        public int H;
        public bool Minimized;
    }

    private static object ListWindows()
    {
        var list = new List<object>();
        foreach (WinInfo w in EnumVisibleWindows()) list.Add(WinInfoToJson(w, true));
        return new Dictionary<string, object> { { "windows", list } };
    }

    /// <summary>EnumWindows 枚举可见顶层窗口（回调顺序即 z 序）。</summary>
    private static List<WinInfo> EnumVisibleWindows()
    {
        var list = new List<WinInfo>();
        EnumWindowsProc proc = delegate(IntPtr h, IntPtr l)
        {
            if (IsWindowVisible(h)) list.Add(BuildWinInfo(h));
            return true;
        };
        EnumWindows(proc, IntPtr.Zero);
        return list;
    }

    private static WinInfo BuildWinInfo(IntPtr h)
    {
        var info = new WinInfo { Handle = h, Title = string.Empty };
        uint pid;
        GetWindowThreadProcessId(h, out pid);
        info.Pid = (int)pid;
        int len = GetWindowTextLength(h);
        if (len > 0)
        {
            var sb = new StringBuilder(len + 1);
            if (GetWindowText(h, sb, sb.Capacity) > 0) info.Title = sb.ToString();
        }
        RECT rc;
        if (GetWindowRect(h, out rc))
        {
            info.X = rc.Left;
            info.Y = rc.Top;
            info.W = rc.Right - rc.Left;
            info.H = rc.Bottom - rc.Top;
        }
        info.Minimized = IsIconic(h);
        return info;
    }

    private static Dictionary<string, object> WinInfoToJson(WinInfo w, bool withMinimized)
    {
        var d = new Dictionary<string, object>
        {
            { "handle", w.Handle.ToInt64() },
            { "pid", w.Pid },
            { "title", w.Title },
            { "x", w.X },
            { "y", w.Y },
            { "w", w.W },
            { "h", w.H },
        };
        if (withMinimized) d["minimized"] = w.Minimized;
        return d;
    }

    private static object Activate(Dictionary<string, object> p)
    {
        int? handle = GetIntOpt(p, "handle");
        int? pid = GetIntOpt(p, "pid");
        string title = GetStr(p, "title");
        IntPtr hwnd = IntPtr.Zero;
        if (handle.HasValue)
        {
            hwnd = new IntPtr(handle.Value);
            if (!IsWindow(hwnd)) throw new Exception("activate：无效窗口句柄 " + handle.Value);
        }
        else if (pid.HasValue)
        {
            foreach (WinInfo w in EnumVisibleWindows())
                if (w.Pid == pid.Value) { hwnd = w.Handle; break; }
            if (hwnd == IntPtr.Zero) throw new Exception("activate：找不到 pid=" + pid.Value + " 的可见顶层窗口");
        }
        else if (!string.IsNullOrEmpty(title))
        {
            foreach (WinInfo w in EnumVisibleWindows())
                if (w.Title.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0) { hwnd = w.Handle; break; }
            if (hwnd == IntPtr.Zero) throw new Exception("activate：没有标题包含 \"" + title + "\" 的可见顶层窗口");
        }
        else throw new Exception("activate 需要 handle / pid / title 参数之一");

        // 后台模式：只恢复最小化（SW_SHOWNOACTIVATE 不抢焦点），不改 z 序、
        // 绝不 SetForegroundWindow；未最小化时什么都不做。
        if (GetBool(p, "bg", false))
        {
            string mode = "no-activate";
            if (IsIconic(hwnd))
            {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                Thread.Sleep(60); // 等还原后再取窗口信息
                mode = "restored";
            }
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "mode", mode },
                { "window", WinInfoToJson(BuildWinInfo(hwnd), false) },
            };
        }
        if (IsIconic(hwnd))
        {
            ShowWindow(hwnd, SW_RESTORE);
            Thread.Sleep(60); // 等窗口还原后再抢前台
        }
        if (!SetForegroundWindow(hwnd))
        {
            // 经典做法：附加到前台线程的输入队列后重试，绕过 foreground lock。
            uint forePid;
            uint foreThread = GetWindowThreadProcessId(GetForegroundWindow(), out forePid);
            uint curThread = GetCurrentThreadId();
            bool attached = foreThread != 0 && foreThread != curThread && AttachThreadInput(curThread, foreThread, true);
            try
            {
                BringWindowToTop(hwnd);
                SetForegroundWindow(hwnd);
            }
            finally
            {
                if (attached) AttachThreadInput(curThread, foreThread, false);
            }
        }
        return new Dictionary<string, object>
        {
            { "ok", true },
            { "window", WinInfoToJson(BuildWinInfo(hwnd), false) },
        };
    }

    // ------------------------------------------------------------ launch / screen

    private static object Launch(Dictionary<string, object> p)
    {
        string name = GetStr(p, "name");
        string path = GetStr(p, "path");
        string command = GetStr(p, "command");
        string extraArgs = JoinArgs(GetStrList(p, "args"));

        string file;
        string args;
        string resolved;
        if (!string.IsNullOrWhiteSpace(name))
        {
            // 按名解析：App Paths 注册表 → 开始菜单快捷方式 → System32/PATH（找不到抛错，含已尝试路径）
            file = ResolveAppByName(name.Trim());
            resolved = file;
            args = extraArgs;
        }
        else if (!string.IsNullOrWhiteSpace(path))
        {
            file = path.Trim();
            if (!File.Exists(file)) throw new Exception("launch：找不到可执行文件 " + file);
            resolved = Path.GetFullPath(file);
            args = extraArgs;
        }
        else if (!string.IsNullOrWhiteSpace(command))
        {
            SplitCommand(command, out file, out args);
            resolved = ResolveAbsolutePath(file) ?? file;
            if (extraArgs.Length > 0) args = args.Length == 0 ? extraArgs : args + " " + extraArgs;
        }
        else throw new Exception("launch 需要 name / path / command 参数之一");

        bool bg = GetBool(p, "bg", false);
        var result = new Dictionary<string, object>
        {
            { "ok", true },
            { "resolvedPath", resolved },
        };
        if (bg)
        {
            // 后台启动：ShellExecuteEx + SW_SHOWNOACTIVATE 尽量避免拉起窗口抢占前台焦点。
            var sei = new SHELLEXECUTEINFO
            {
                cbSize = Marshal.SizeOf(typeof(SHELLEXECUTEINFO)),
                fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI,
                lpFile = file,
                lpParameters = args,
                nShow = SW_SHOWNOACTIVATE,
            };
            if (!ShellExecuteEx(ref sei))
                throw new Exception("launch（后台）启动失败：Win32 error " + Marshal.GetLastWin32Error());
            if (sei.hProcess != IntPtr.Zero)
            {
                try
                {
                    uint bgPid = GetProcessId(sei.hProcess);
                    if (bgPid != 0) result["pid"] = (int)bgPid;
                }
                finally
                {
                    CloseHandle(sei.hProcess);
                }
            }
            return result;
        }
        var psi = new ProcessStartInfo { FileName = file, Arguments = args, UseShellExecute = true };
        Process proc = Process.Start(psi);
        if (proc != null)
        {
            try { result["pid"] = proc.Id; } catch { /* 进程已退出则拿不到 pid */ }
        }
        return result;
    }

    /// <summary>按应用名解析可执行文件全路径：App Paths（HKLM→HKCU）→
    /// 开始菜单 .lnk 递归搜索（WScript.Shell 解析 TargetPath）→
    /// System32/PATH 回退（rundll32/taskmgr 等系统工具不注册 App Paths 也无快捷方式）。</summary>
    private static string ResolveAppByName(string name)
    {
        string exeName = name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name : name + ".exe";
        string baseName = exeName.Substring(0, exeName.Length - 4);
        var tried = new List<string>();

        // 1) App Paths 注册表（HKLM → HKCU 同路径，默认值 = 可执行文件全路径）
        string subKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exeName;
        string hit = ReadAppPaths(Registry.LocalMachine, subKey, tried)
            ?? ReadAppPaths(Registry.CurrentUser, subKey, tried);
        if (hit != null) return hit;

        // 2) 开始菜单快捷方式（ProgramData → AppData，递归、不区分大小写匹配 <name>.lnk）
        string lnkName = baseName + ".lnk";
        var dirs = new List<string>();
        string programData = Environment.GetEnvironmentVariable("ProgramData");
        if (!string.IsNullOrEmpty(programData)) dirs.Add(Path.Combine(programData, @"Microsoft\Windows\Start Menu\Programs"));
        string appData = Environment.GetEnvironmentVariable("AppData");
        if (!string.IsNullOrEmpty(appData)) dirs.Add(Path.Combine(appData, @"Microsoft\Windows\Start Menu\Programs"));
        foreach (string dir in dirs)
        {
            tried.Add(Path.Combine(dir, lnkName) + "（递归）");
            string lnk = FindFileIgnoreCase(dir, lnkName);
            if (lnk == null) continue;
            string target = ResolveShortcut(lnk);
            if (!string.IsNullOrEmpty(target) && File.Exists(target)) return target;
            tried.Add(lnk + "（TargetPath 无效）");
        }

        // 3) System32/PATH 回退：rundll32/taskmgr 等系统工具只存在于 System32（天然在 PATH），
        //    不注册 App Paths、无开始菜单快捷方式，前两级必 miss。
        string sysDir = Environment.GetFolderPath(Environment.SpecialFolder.System);
        string sysHit = Path.Combine(sysDir, exeName);
        tried.Add(sysDir);
        if (File.Exists(sysHit)) return sysHit;
        string onPath = ResolveAbsolutePath(exeName);
        tried.Add("PATH");
        if (onPath != null) return onPath;
        throw new Exception("launch：按名称找不到应用 \"" + name + "\"，已尝试：" + string.Join("；", tried.ToArray()));
    }

    private static string ReadAppPaths(RegistryKey hive, string subKey, List<string> tried)
    {
        tried.Add(hive.Name + @"\" + subKey);
        try
        {
            using (RegistryKey key = hive.OpenSubKey(subKey))
            {
                if (key == null) return null;
                string v = key.GetValue(null) as string;
                if (string.IsNullOrWhiteSpace(v)) return null;
                v = Environment.ExpandEnvironmentVariables(v.Trim().Trim('"'));
                return File.Exists(v) ? v : null;
            }
        }
        catch { return null; }
    }

    private static string FindFileIgnoreCase(string dir, string fileName)
    {
        try
        {
            if (!Directory.Exists(dir)) return null;
            foreach (string f in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories))
                if (string.Equals(Path.GetFileName(f), fileName, StringComparison.OrdinalIgnoreCase)) return f;
        }
        catch { /* 目录不可读/枚举中断 → 视为未命中 */ }
        return null;
    }

    /// <summary>WScript.Shell COM 解析 .lnk 的 TargetPath（反射调用，避免额外引用）。</summary>
    private static string ResolveShortcut(string lnkPath)
    {
        object shell = null;
        object shortcut = null;
        try
        {
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            if (t == null) return null;
            shell = Activator.CreateInstance(t);
            shortcut = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            if (shortcut == null) return null;
            string target = shortcut.GetType().InvokeMember("TargetPath", BindingFlags.GetProperty, null, shortcut, null) as string;
            return string.IsNullOrEmpty(target) ? null : Environment.ExpandEnvironmentVariables(target);
        }
        catch { return null; }
        finally
        {
            if (shortcut != null) Marshal.ReleaseComObject(shortcut);
            if (shell != null) Marshal.ReleaseComObject(shell);
        }
    }

    /// <summary>尽力把命令里的文件名解析成绝对路径（存在 → GetFullPath；裸文件名
    /// → PATH + PATHEXT 搜索），解析不了返回 null（交给 shell 启动时自己找）。</summary>
    private static string ResolveAbsolutePath(string file)
    {
        try
        {
            if (File.Exists(file)) return Path.GetFullPath(file);
            if (file.IndexOf('\\') >= 0 || file.IndexOf('/') >= 0 || file.IndexOf(':') >= 0) return null;
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            string exts = Path.HasExtension(file) ? null : (Environment.GetEnvironmentVariable("PATHEXT") ?? ".EXE;.COM;.BAT;.CMD");
            foreach (string rawDir in pathEnv.Split(';'))
            {
                string dir = rawDir.Trim();
                if (dir.Length == 0) continue;
                string direct = Path.Combine(dir, file);
                if (File.Exists(direct)) return direct;
                if (exts == null) continue;
                foreach (string ext in exts.Split(';'))
                {
                    if (ext.Length == 0) continue;
                    string cand = direct + ext;
                    if (File.Exists(cand)) return cand;
                }
            }
        }
        catch { /* 尽力而为，失败交回原始文件名 */ }
        return null;
    }

    /// <summary>args 数组拼接成命令行：含空白/引号的参数或空串按
    /// CommandLineToArgvW 规则加引号并转义（\" 与 \\ 序列）。</summary>
    private static string JoinArgs(List<string> args)
    {
        var sb = new StringBuilder();
        foreach (string a in args)
        {
            if (sb.Length > 0) sb.Append(' ');
            sb.Append(QuoteArg(a));
        }
        return sb.ToString();
    }

    private static string QuoteArg(string a)
    {
        if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return a;
        var sb = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in a)
        {
            if (c == '\\') { backslashes++; continue; }
            if (backslashes > 0)
            {
                // 引号前的反斜杠翻倍；普通字符前原样保留
                sb.Append('\\', c == '"' ? backslashes * 2 : backslashes);
                backslashes = 0;
            }
            if (c == '"') sb.Append('\\');
            sb.Append(c);
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2); // 收尾引号前的反斜杠翻倍
        sb.Append('"');
        return sb.ToString();
    }

    private static void SplitCommand(string cmd, out string file, out string args)
    {
        cmd = cmd.TrimStart();
        if (cmd.StartsWith("\"", StringComparison.Ordinal))
        {
            int end = cmd.IndexOf('"', 1);
            if (end > 0)
            {
                file = cmd.Substring(1, end - 1);
                args = cmd.Substring(end + 1).Trim();
                return;
            }
        }
        int sp = cmd.IndexOf(' ');
        if (sp < 0) { file = cmd; args = string.Empty; }
        else { file = cmd.Substring(0, sp); args = cmd.Substring(sp + 1).Trim(); }
    }

    private static object GetScreenSize()
    {
        return new Dictionary<string, object>
        {
            { "width", GetSystemMetrics(SM_CXSCREEN) },
            { "height", GetSystemMetrics(SM_CYSCREEN) },
        };
    }

    private const int WM_SETTEXT = 0x000C;
    private const int SMTO_ABORTIFHUNG = 0x0002;
    private const int SW_SHOWNOACTIVATE = 4;
    private const int PW_RENDERFULLCONTENT = 2;
    private const int WM_LBUTTONDOWN = 0x0201;
    private const int WM_LBUTTONUP = 0x0202;
    private const int WM_LBUTTONDBLCLK = 0x0203;
    private const int WM_CONTEXTMENU = 0x007B;
    private const int WM_CHAR = 0x0102;
    private const int WM_KEYDOWN = 0x0100;

    private const int WM_KEYUP = 0x0101;
    private const int WM_MOUSEWHEEL = 0x020A;
    private const int MK_LBUTTON = 0x0001;
    private const uint KC_UP = 0x40000000;
    private const uint CWP_SKIPINVISIBLE = 0x0001;
    private const uint CWP_SKIPTRANSPARENT = 0x0004;
    private const uint SEE_MASK_NOCLOSEPROCESS = 0x00000040;
    private const uint SEE_MASK_FLAG_NO_UI = 0x00000400;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SHELLEXECUTEINFO
    {
        public int cbSize;
        public uint fMask;
        public IntPtr hwnd;
        public string lpVerb;
        public string lpFile;
        public string lpParameters;
        public string lpDirectory;
        public int nShow;
        public IntPtr hInstApp;
        public IntPtr lpIDList;
        public string lpClass;
        public IntPtr hkeyClass;
        public uint dwHotKey;
        public IntPtr hIconOrMonitor;
        public IntPtr hProcess;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool ShellExecuteEx(ref SHELLEXECUTEINFO lpExecInfo);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint GetProcessId(IntPtr hProcess);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool SendMessageTimeout(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam, int fuFlags, int uTimeout, out IntPtr lpdwResult);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
    [DllImport("user32.dll")] private static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);
    [DllImport("user32.dll")] private static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, POINT pt, uint uFlags);

    /// <summary>客户区尺寸（RECT → 宽高；GetClientRect 的 out 是 RECT，
    /// 伪装 POINT 只会读到 left/top=0 的脏值）。</summary>
    private static bool TryGetClientSize(IntPtr hwnd, out int w, out int h)
    {
        RECT rc;
        if (!GetClientRectRECT(hwnd, out rc)) { w = 0; h = 0; return false; }
        w = rc.Right - rc.Left;
        h = rc.Bottom - rc.Top;
        return true;
    }

    // user32 导出名是 GetClientRect；托管名保留 GetClientRectRECT 以标注 out 形状，
    // 缺 EntryPoint 会按托管名找导出 → 运行时 EntryPointNotFoundException（实测踩坑）。
    [DllImport("user32.dll", EntryPoint = "GetClientRect")] private static extern bool GetClientRectRECT(IntPtr hWnd, out RECT lpRect);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    private const int SM_CXSCREEN = 0;
    private const int SM_CYSCREEN = 1;
    private const int SW_RESTORE = 9;
    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const ushort VK_LSHIFT = 0xA0;
    private const ushort VK_LCONTROL = 0xA2;
    private const ushort VK_LMENU = 0xA4;
    private const ushort VK_LWIN = 0x5B;

    [DllImport("user32.dll")] private static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern short VkKeyScanW(char ch);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] private static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public int mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    /// <summary>SendInput 的输入联合体（成员同址重叠，尺寸取最大者 MOUSEINPUT；
    /// FieldOffset(0) 叠加与位数无关，外层 INPUT 保持 Sequential 由运行时按架构排布）。</summary>
    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public InputUnion u;
    }

    private static INPUT MouseInput(int dx, int dy, int data, uint flags)
    {
        return new INPUT
        {
            type = INPUT_MOUSE,
            u = new InputUnion { mi = new MOUSEINPUT { dx = dx, dy = dy, mouseData = data, dwFlags = flags, time = 0, dwExtraInfo = IntPtr.Zero } },
        };
    }

    private static void SendInputs(INPUT[] inputs)
    {
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != inputs.Length) throw new Exception("SendInput 被系统拒绝（锁屏/权限桌面？）sent=" + sent + "/" + inputs.Length);
    }

    // ------------------------------------------------------------ 参数/文本 helpers

    private static string GetStr(Dictionary<string, object> p, string key)
    {
        object v;
        return p.TryGetValue(key, out v) ? v as string : null;
    }

    private static int GetInt(Dictionary<string, object> p, string key)
    {
        int? v = GetIntOpt(p, key);
        if (!v.HasValue) throw new Exception("缺少整数参数 " + key);
        return v.Value;
    }

    private static int? GetIntOpt(Dictionary<string, object> p, string key)
    {
        object v;
        if (!p.TryGetValue(key, out v) || v == null) return null;
        if (v is double) return (int)(double)v;
        if (v is long) return (int)(long)v;
        if (v is int) return (int)v;
        int parsed;
        return int.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed)
            ? parsed
            : (int?)null;
    }

    private static bool GetBool(Dictionary<string, object> p, string key, bool defaultValue)
    {
        object v;
        if (!p.TryGetValue(key, out v) || v == null) return defaultValue;
        if (v is bool) return (bool)v;
        bool b;
        return bool.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), out b) ? b : defaultValue;
    }

    private static List<string> GetStrList(Dictionary<string, object> p, string key)
    {
        var list = new List<string>();
        object v;
        if (!p.TryGetValue(key, out v)) return list;
        var arr = v as List<object>;
        if (arr == null) return list;
        foreach (object o in arr)
        {
            string s = o as string;
            if (s != null) list.Add(s);
        }
        return list;
    }

    private static string GetClassNameString(IntPtr hWnd)
    {
        var sb = new StringBuilder(256);
        return GetClassName(hWnd, sb, sb.Capacity) > 0 ? sb.ToString() : string.Empty;
    }

    /// <summary>管道行字段转义（单行化）。</summary>
    private static string Esc(string s)
    {
        if (string.IsNullOrEmpty(s)) return string.Empty;
        return s.Replace("\\", "\\\\").Replace("|", "\\p").Replace("\r", " ").Replace("\n", "\\n");
    }

    private static string Cap(string s, int max)
    {
        if (s.Length <= max) return s;
        // 截断点落在代理对中间（前一位是高代理项）时退一位：.NET 字符串长度按
        // UTF-16 码元计，Substring 劈开代理对会产出孤立代理项 —— 落 JSON 行 /
        // UTF-8 输出即成 U+FFFD 实损（窗口标题/元素名含 emoji 时必现）。
        if (max > 0 && char.IsHighSurrogate(s[max - 1])) return s.Substring(0, max - 1);
        return s.Substring(0, max);
    }

    // ------------------------------------------------------------ MiniJson（零依赖 JSON Lines）

    private static class MiniJson
    {
        public static object Parse(string s)
        {
            int i = 0;
            object v = ReadValue(s, ref i);
            return v;
        }

        private static void SkipWs(string s, ref int i)
        {
            while (i < s.Length && char.IsWhiteSpace(s[i])) i++;
        }

        private static object ReadValue(string s, ref int i)
        {
            SkipWs(s, ref i);
            if (i >= s.Length) throw new Exception("unexpected end");
            char c = s[i];
            if (c == '{')
            {
                i++;
                var obj = new Dictionary<string, object>();
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == '}') { i++; return obj; }
                for (;;)
                {
                    SkipWs(s, ref i);
                    string key = (string)ReadValue(s, ref i);
                    SkipWs(s, ref i);
                    if (i >= s.Length || s[i] != ':') throw new Exception("expected ':'");
                    i++;
                    obj[key] = ReadValue(s, ref i);
                    SkipWs(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    if (i < s.Length && s[i] == '}') { i++; return obj; }
                    throw new Exception("expected ',' or '}'");
                }
            }
            if (c == '[')
            {
                i++;
                var arr = new List<object>();
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == ']') { i++; return arr; }
                for (;;)
                {
                    arr.Add(ReadValue(s, ref i));
                    SkipWs(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    if (i < s.Length && s[i] == ']') { i++; return arr; }
                    throw new Exception("expected ',' or ']'");
                }
            }
            if (c == '"') return ReadString(s, ref i);
            if (c == 't') { Expect(s, ref i, "true"); return true; }
            if (c == 'f') { Expect(s, ref i, "false"); return false; }
            if (c == 'n') { Expect(s, ref i, "null"); return null; }
            return ReadNumber(s, ref i);
        }

        private static void Expect(string s, ref int i, string lit)
        {
            if (string.Compare(s, i, lit, 0, lit.Length, StringComparison.Ordinal) != 0) throw new Exception("bad literal");
            i += lit.Length;
        }

        private static string ReadString(string s, ref int i)
        {
            i++; // opening quote
            var sb = new StringBuilder();
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c == '\\' && i < s.Length)
                {
                    char e = s[i++];
                    switch (e)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (i + 4 > s.Length) throw new Exception("bad \\u escape");
                            sb.Append((char)int.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                            i += 4;
                            break;
                        default: sb.Append(e); break;
                    }
                }
                else sb.Append(c);
            }
            throw new Exception("unterminated string");
        }

        private static object ReadNumber(string s, ref int i)
        {
            int start = i;
            while (i < s.Length && "-+0123456789.eE".IndexOf(s[i]) >= 0) i++;
            return double.Parse(s.Substring(start, i - start), CultureInfo.InvariantCulture);
        }

        public static string Write(object v)
        {
            var sb = new StringBuilder();
            WriteValue(v, sb);
            return sb.ToString();
        }

        private static void WriteValue(object v, StringBuilder sb)
        {
            if (v == null) { sb.Append("null"); return; }
            if (v is string) { WriteString((string)v, sb); return; }
            if (v is bool) { sb.Append((bool)v ? "true" : "false"); return; }
            if (v is double)
            {
                double d = (double)v;
                sb.Append(d == Math.Floor(d) && Math.Abs(d) < 1e15
                    ? ((long)d).ToString(CultureInfo.InvariantCulture)
                    : d.ToString("R", CultureInfo.InvariantCulture));
                return;
            }
            if (v is int || v is long) { sb.Append(Convert.ToString(v, CultureInfo.InvariantCulture)); return; }
            var dict = v as Dictionary<string, object>;
            if (dict != null)
            {
                sb.Append('{');
                bool first = true;
                foreach (var kv in dict)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(kv.Key, sb);
                    sb.Append(':');
                    WriteValue(kv.Value, sb);
                }
                sb.Append('}');
                return;
            }
            var list = v as List<object>;
            if (list != null)
            {
                sb.Append('[');
                for (int idx = 0; idx < list.Count; idx++)
                {
                    if (idx > 0) sb.Append(',');
                    WriteValue(list[idx], sb);
                }
                sb.Append(']');
                return;
            }
            WriteString(Convert.ToString(v, CultureInfo.InvariantCulture) ?? string.Empty, sb);
        }

        private static void WriteString(string s, StringBuilder sb)
        {
            sb.Append('"');
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20)
                        {
                            sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        }
                        else if (char.IsHighSurrogate(c) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1]))
                        {
                            // 完整代理对（emoji 等）原样成对保留。
                            sb.Append(c).Append(s[i + 1]);
                            i++;
                        }
                        else if (char.IsSurrogate(c))
                        {
                            // 孤立代理项：显式写成 U+FFFD 转义，绝不把原始代理项写进行流。
                            sb.Append("\\uFFFD");
                        }
                        else
                        {
                            sb.Append(c);
                        }
                        break;
                }
            }
            sb.Append('"');
        }
    }
}
