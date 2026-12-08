#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# DesktopSidecar.py —— CyberSlots computer use 的 Linux（X11）桌面侧车。
#
# 与 Windows 侧车（DesktopSidecar.cs）讲同一套 stdio JSON Lines 协议：
# 每行一个 {"id",method,params} 请求，回一行 {"id",result} 或 {"id",error}。
# ComputerHost 按平台分流：win32 编译/拉起 C# 侧车，linux 直接 spawn
# 本脚本（python3，零编译、随包分发免构建）。
#
# 会话前提（ComputerHost 启动前已预检，此处防御性复核）：
#   - 仅支持 X11 会话（DISPLAY 可达）：XTest 注入键鼠、任意窗口抓图均可用。
#     Wayland 设计上禁止全局注入/截屏（需 XDG Portal 授权弹窗链路），v1 不支持。
#   - 依赖：xdotool（键鼠/窗口，必备，缺则 Host 直接拒绝启动）；
#     ImageMagick import/convert（capture_window 窗口截图，缺则仅该方法报错）；
#     xclip 或 xsel（剪贴板粘贴输入，缺则回退 xdotool type 逐键输入）；
#     python3-pyatspi（get_tree 控件树与 id 级动作，缺则 tree 报错并提示
#     改用 screenshot + 坐标操作 —— 与 Anthropic 官方 Linux computer-use
#     demo（xdotool + scrot 纯坐标路线）能力对齐）。
#
# 方法语义与 C# 版逐项对齐（回执风格/错误文案口径一致）：
#   get_screen_size → {width,height}：xdotool getdisplaygeometry。
#   list_windows    → {windows:[{handle,pid,title,x,y,w,h,minimized}]}：
#                     _NET_CLIENT_LIST_STACKING（z 序）逐窗取标题/几何/pid；
#                     handle = X Window ID（十进制）；minimized 判
#                     _NET_WM_STATE_HIDDEN。
#   activate        {handle|pid|title} + 可选 {bg:true}：前台默认
#                   xdotool windowactivate（EWMH，自动切桌面）；bg 只对最小化
#                   窗口 windowmap 恢复（不抢焦点不改 z 序）。
#                   → {ok:true, window:{...}, mode:"no-activate"|"restored"}。
#   click / double_click / right_click {id} 或 {x,y}：
#                   id 优先 AT-SPI Action（press/click/activate，等价 UIA
#                   Invoke——不移动鼠标不抢焦点），不支持则取组件 bbox 中心
#                   走坐标点击兜底；x,y 走 XTest（mousemove + click
#                   --clearmodifiers；不加 --sync 防同坐标阻塞）。
#   type            {text, id} | {text, x, y} | {text, focused:true}：
#                   id 优先 AT-SPI EditableText.setTextContents（等价
#                   ValuePattern.SetValue，不经键盘不碰剪贴板），失败回退
#                   聚焦/点击 + 剪贴板粘贴（保存/还原剪贴板）；focused = 输入到
#                   当前焦点，不点任何坐标（缺坐标兜底成 (0,0) 的实测事故对称
#                   规避）。无剪贴板工具时回退 xdotool type 逐键输入。
#   scroll          {x, y, delta}：delta 沿用 Windows 滚轮口径（120/格，
#                   正=上），换算成 button4/5 重复点击。
#   hotkey          {keys}：友好语法 '+' 分隔（修饰键 ctrl/control/^、alt/%、
#                   shift（连续 '+' 空 token 视为 shift）、win/meta/# → super），
#                   键名表与 C# 版同集（enter/esc/tab/f1..f24/方向键…），
#                   映射 X keysym 交 xdotool key --clearmodifiers；
#                   兼容 SendKeys 旧语法子集（^c、%{F4}、{WIN}r、{ENTER}）。
#                   未识别裸词一律拒绝（对称 C# 的 SendKeys 字面文本事故闸口）。
#   get_tree（别名 tree）{includeShell?}：AT-SPI2（D-Bus）遍历桌面应用窗口，
#                   采集交互型 + 信息型角色（集合与 C# 版对齐），输出管道行
#                   文本；id → AT-SPI 对象映射留进程内供后续动作回指。
#                   includeShell 在 Linux 为兼容参数：AT-SPI 注册表天然含
#                   面板/dock 应用，不单独分流。逐应用 try/except + 3.5s
#                   遍历时限（Host 外层 5s 超时内必须应答），超时截断并注明。
#   capture_window  {handle}：import -window 抓单窗口（X11 合成器下被遮挡
#                   可截；最小化/已_unmap 不可截，报错与 C# 口径一致），等比缩到
#                   ≤1568px、JPEG q75、base64 返回 {image,handle,w,h,imgW,imgH}；
#                   近纯色空图（标准差阈值判定）标 blank:true。
#   launch          {path|name, args[]}：path 直接 Popen（detached）；
#                   name 按 PATH 解析（shutil.which，大小写与原样各试一次），
#                    miss 回退 /usr/share/applications/<name>.desktop 的
#                   gtk-launch；→ {ok:true, resolvedPath, pid?}。
#
# 后台（bg）模式诚实降级（X11 无 PostMessage 语义等价物，XSendEvent 合成
# 事件被 GTK/Qt 普遍忽略，不做「假后台」）：
#   - id 动作可用：click 走 AT-SPI Action、type 走 EditableText.setTextContents
#     —— 这两类是真正的后台语义（D-Bus 直调，不碰焦点）。
#   - handle+wx,wy 坐标投递、bg scroll/hotkey：返回明确不支持错误，不静默
#     退化到前台注入（那是越权抢焦点）。
#
# 隐私：type 文本只用于 setTextContents/剪贴板/逐键，回执只带字符数；
# get_tree 对 password 角色剥离 value。stdout 只允许协议行（所有子进程
# 输出一律 PIPE/DEVNULL 捕获，绝不透传）。

import json
import os
import shutil
import subprocess
import sys
import time

# 协议通道编码钉死 UTF-8（cron/systemd 等 LC_ALL=C 环境下默认 ASCII 会炸中文回执）。
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stdin.reconfigure(encoding="utf-8", errors="replace")

MAX_ELEMENTS = 600
TREE_TIME_BUDGET_SEC = 3.5
SHOT_MAX_DIM = 1568
SHOT_JPEG_QUALITY = 75
TOOL_TIMEOUT_SEC = 4
CAPTURE_TIMEOUT_SEC = 10

# ------------------------------------------------------------ 工具调用

class ToolError(Exception):
    pass


def run_tool(argv, timeout=TOOL_TIMEOUT_SEC, input_bytes=None):
    """跑外部工具：stdout 需要时捕获，否则丢弃；stderr 永远捕获供报错。"""
    try:
        proc = subprocess.run(
            argv,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            input=input_bytes,
            timeout=timeout,
        )
    except FileNotFoundError:
        raise ToolError(f"缺少依赖工具：{argv[0]}（Debian/Ubuntu 可 sudo apt install 后重试）")
    except subprocess.TimeoutExpired:
        raise ToolError(f"{argv[0]} 执行超时（{timeout}s）")
    return proc


def require_tool(name):
    if shutil.which(name) is None:
        raise ToolError(f"缺少依赖工具：{name}（sudo apt install {name} 后重试）")


def tool_ok(name):
    return shutil.which(name) is not None


def check_session():
    if os.environ.get("XDG_SESSION_TYPE", "").lower() == "wayland":
        raise ToolError(
            "当前为 Wayland 会话：Wayland 禁止全局键鼠注入与屏幕抓取，"
            "computer use 暂仅支持 X11 会话（登录界面可选择 X11 会话）"
        )
    if not os.environ.get("DISPLAY"):
        raise ToolError("未检测到图形会话（DISPLAY 为空），computer use 需要 X11 桌面环境")


# ------------------------------------------------------------ AT-SPI（可选）

_atspi = None
_atspi_tried = False


def atspi():
    """惰性导入 pyatspi；不可用返回 None（调用方给提示性错误）。"""
    global _atspi, _atspi_tried
    if _atspi_tried:
        return _atspi
    _atspi_tried = True
    try:
        import pyatspi  # noqa: F401
        _atspi = pyatspi
    except Exception:
        _atspi = None
    return _atspi


def atspi_missing_error():
    return ToolError(
        "get_tree 需要 AT-SPI 无障碍接口（sudo apt install python3-pyatspi，"
        "并在桌面设置开启辅助功能）；也可直接用 screenshot + 坐标方式操作"
    )


def _active_window_pid():
    """_NET_ACTIVE_WINDOW 窗口的 pid（取不到返回 -1；两次轻量进程调用）。"""
    try:
        proc = subprocess.run(
            ["xprop", "-root", "_NET_ACTIVE_WINDOW"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=TOOL_TIMEOUT_SEC,
        )
        line = (proc.stdout.decode("utf-8", errors="replace").splitlines() or [""])[0]
        if "#" not in line:
            return -1
        wid_tok = line.split("#", 1)[1].replace(",", " ").split()[0]
        if not wid_tok.startswith("0x"):
            return -1
        proc = subprocess.run(
            ["xdotool", "getwindowpid", str(int(wid_tok, 16))],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=TOOL_TIMEOUT_SEC,
        )
        return int(proc.stdout.decode().strip())
    except Exception:
        return -1


# AT-SPI 角色 → 控件类型标签（向 C# 版 UIA 命名对齐，模型跨平台心智一致）。
ROLE_MAP = {
    "push button": "Button", "toggle button": "Button", "split button": "SplitButton",
    "text": "Edit", "password text": "Edit", "check box": "CheckBox",
    "radio button": "RadioButton", "combo box": "ComboBox", "list item": "ListItem",
    "menu item": "MenuItem", "menu": "Menu", "tool bar": "ToolBar",
    "page tab": "TabItem", "link": "Hyperlink", "slider": "Slider",
    "spin button": "Spinner", "document web": "Document", "document frame": "Document",
    "tree item": "TreeItem", "table cell": "DataItem",
    "label": "Text", "static": "Text", "image": "Image", "icon": "Image",
    "status bar": "StatusBar",
}
INTERACTIVE = {
    "Button", "Edit", "ListItem", "MenuItem", "ComboBox", "TabItem", "CheckBox",
    "RadioButton", "Hyperlink", "Slider", "Document", "Spinner", "SplitButton",
    "Menu", "ToolBar", "TreeItem", "DataItem",
}
INFORMATIVE = {"Text", "Image", "StatusBar"}

# id → AT-SPI Accessible 代理（进程内映射，元素失效时动作报错由 D-Bus 异常体现）。
_id_map = {}


def _esc(text):
    """管道行转义（与 C# 版同规则）：\\ = 反斜杠，\\p = 竖线，\\n = 换行。"""
    return (text or "").replace("\\", "\\\\").replace("|", "\\p").replace("\n", "\\n").replace("\r", "")


def _role_of(node):
    try:
        return node.getRoleName() or ""
    except Exception:
        return ""


def _bbox_of(node):
    try:
        comp = node.queryComponent()
        ext = comp.getExtents(_atspi.DESKTOP_COORDS)
        x, y, w, h = int(ext.x), int(ext.y), int(ext.width), int(ext.height)
        # AT-SPI 对「无几何」节点（未展开菜单的菜单项等）返回 INT_MIN 哨兵坐标。
        if x <= -2147483000 or y <= -2147483000:
            return (0, 0, 0, 0)
        return (x, y, w, h)
    except Exception:
        return (0, 0, 0, 0)


def _tree_meta(node, role_name, states):
    """metadata k=v; 串：value / toggle_state / is_password（password 角色剥 value）。
    D-Bus 往返昂贵：value 只对 Edit 类取，toggle 只对可勾选角色取。"""
    parts = []
    is_password = role_name == "password text"
    if is_password:
        parts.append("is_password=true")
    elif ROLE_MAP.get(role_name) == "Edit":
        try:
            text = node.queryEditableText().getText(0, -1) or ""
            if text:
                parts.append("value=" + _esc(text[:80]))
        except Exception:
            pass
    if role_name in ("check box", "radio button", "toggle button"):
        parts.append("toggle_state=on" if _atspi.STATE_CHECKED in states else "toggle_state=off")
    return ";".join(parts)


def get_tree(params):
    if atspi() is None:
        raise atspi_missing_error()
    check_session()
    _id_map.clear()
    lines = []
    deadline = time.monotonic() + TREE_TIME_BUDGET_SEC
    truncated = False
    next_id = [1]

    def visit(node, window_title, depth):
        if len(lines) >= MAX_ELEMENTS:
            return False
        if time.monotonic() > deadline:
            return False
        # 可见性剪枝：STATE_SHOWING 缺失 = 未实现/隐藏子树（未展开菜单的整片
        # 菜单项森林即此类）——不记录也不下钻。这是 pyatspi 无批量取属性
        # （逐节点 D-Bus 往返）下覆盖率的关键。
        try:
            states = node.getState().getStates()
        except Exception:
            return True
        if _atspi.STATE_SHOWING not in states:
            return True
        role_name = _role_of(node)
        label = ROLE_MAP.get(role_name)
        if label in INTERACTIVE or label in INFORMATIVE:
            x, y, w, h = _bbox_of(node)
            if w >= 1 and h >= 1:
                try:
                    name = node.name or ""
                except Exception:
                    name = ""
                eid = next_id[0]
                next_id[0] += 1
                _id_map[eid] = node
                lines.append(
                    f"{eid}|{_esc(window_title)}|{label}|{_esc(name)}|{x},{y},{w},{h}|{_tree_meta(node, role_name, states)}"
                )
                if len(lines) >= MAX_ELEMENTS:
                    return False
        if depth < 40:
            try:
                count = node.childCount
            except Exception:
                return True
            for i in range(count):
                try:
                    child = node.getChildAtIndex(i)
                except Exception:
                    continue
                if child is None:
                    continue
                if not visit(child, window_title, depth + 1):
                    return False
        return True

    try:
        desktop = _atspi.Registry.getDesktop(0)
    except Exception as exc:
        raise ToolError(f"AT-SPI 注册表不可达（辅助功能未开启？）：{exc}")
    app_count = 0
    try:
        app_count = desktop.childCount
    except Exception:
        pass
    # 收集有窗口的应用（零窗口的守护进程/托盘插件整棵跳过——pyatspi 无批量
    # 取属性，逐节点都是 D-Bus 往返，遍历时限内覆盖率就是一切）；活动窗口
    # 所属应用排最前（模型要的几乎总是前台应用），其余按注册表序。
    active_pid = _active_window_pid()
    apps = []
    for i in range(app_count):
        try:
            app_obj = desktop.getChildAtIndex(i)
        except Exception:
            continue
        if app_obj is None:
            continue
        try:
            win_count = app_obj.childCount
        except Exception:
            continue
        if win_count == 0:
            continue
        app_pid = -1
        try:
            app_pid = app_obj.get_process_id()
        except Exception:
            pass
        apps.append((0 if active_pid > 0 and app_pid == active_pid else 1, app_obj, win_count))
    apps.sort(key=lambda t: t[0])
    for _, app_obj, win_count in apps:
        if time.monotonic() > deadline or len(lines) >= MAX_ELEMENTS:
            truncated = True
            break
        for j in range(win_count):
            if len(lines) >= MAX_ELEMENTS or time.monotonic() > deadline:
                truncated = True
                break
            try:
                win = app_obj.getChildAtIndex(j)
                if win is None:
                    continue
                title = win.name or ""
            except Exception:
                continue
            if not visit(win, title, 0):
                truncated = True
                break
    header = "id|windowTitle|controlType|name|x,y,w,h|metadata"
    out = [header] + lines
    if truncated:
        out.append(f"（结果截断：元素上限 {MAX_ELEMENTS} 或遍历时限 {TREE_TIME_BUDGET_SEC}s）")
    if not lines:
        out.append("（AT-SPI 未发现可枚举控件：目标应用可能未暴露无障碍树——Electron 应用需 --force-renderer-accessibility；改用 screenshot + 坐标操作）")
    return "\n".join(out)


def resolve_element(eid):
    node = _id_map.get(eid)
    if node is None:
        raise ToolError(f"元素 id={eid} 不存在（tree 结果已过期？请重新 tree）")
    return node


# ------------------------------------------------------------ 键鼠注入（XTest via xdotool）

def _mousemove_argv(x, y):
    # 多屏负坐标需加 '--' 防 xdotool 把负数当选项解析；不加 --sync 防同坐标死等。
    return ["xdotool", "mousemove", *(["--"] if (x < 0 or y < 0) else []), str(x), str(y)]


def click_at(x, y, count=1, right=False):
    button = 3 if right else 1
    run_tool(_mousemove_argv(x, y))
    run_tool(["xdotool", "click", "--clearmodifiers", "--repeat", str(count), "--delay", "60", str(button)])


def _try_atspi_action(node):
    """AT-SPI Action 接口语义级触发（等价 UIA Invoke）：成功返回动作名，否则 None。"""
    try:
        action = node.queryAction()
    except Exception:
        return None
    for candidate in ("press", "click", "activate", "toggle"):
        try:
            for i in range(action.nActions):
                if (action.getName(i) or "").lower() == candidate:
                    if action.doAction(i):
                        return candidate
        except Exception:
            return None
    return None


def click(params, count, right):
    label = "right_click" if right else ("double_click" if count == 2 else "click")
    eid = params.get("id")
    bg = params.get("bg") is True
    if eid is not None:
        node = resolve_element(int(eid))
        action = _try_atspi_action(node) if not right and count == 1 else None
        if action:
            prefix = "bg " if bg else ""
            return f"{prefix}{action} id={int(eid)}"
        if bg:
            raise ToolError("后台模式：元素无可触发动作（Linux 后台坐标投递不支持），请用前台模式或换元素")
        x, y, w, h = _bbox_of(node)
        if w < 1 or h < 1:
            raise ToolError(f"元素无可见区域（id={int(eid)}）")
        cx, cy = x + w // 2, y + h // 2
        click_at(cx, cy, count, right)
        return f"{label} id={int(eid)} ({cx},{cy})"
    if bg:
        raise ToolError("后台模式：Linux 不支持 handle 坐标投递，请用 tree 元素 id 或前台模式")
    x = int(params.get("x") or 0)
    y = int(params.get("y") or 0)
    click_at(x, y, count, right)
    return f"{label} ({x},{y})"


def _clipboard_tool():
    if tool_ok("xclip"):
        return "xclip"
    if tool_ok("xsel"):
        return "xsel"
    return None


def paste_text(text):
    """剪贴板粘贴输入：保存/还原剪贴板（等价 C# PasteText）；无剪贴板工具回退逐键。"""
    tool = _clipboard_tool()
    if tool is None:
        run_tool(["xdotool", "type", "--clearmodifiers", "--delay", "12", "--", text], timeout=max(TOOL_TIMEOUT_SEC, 2 + len(text) // 20))
        return "逐键输入（无剪贴板工具 xclip/xsel）"
    data = text.encode("utf-8", errors="replace")
    if tool == "xclip":
        backup = subprocess.run(["xclip", "-selection", "clipboard", "-out"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2).stdout
        try:
            run_tool(["xclip", "-selection", "clipboard", "-in"], input_bytes=data)
            run_tool(["xdotool", "key", "--clearmodifiers", "ctrl+v"])
            time.sleep(0.15)
        finally:
            if backup:
                try:
                    run_tool(["xclip", "-selection", "clipboard", "-in"], input_bytes=backup, timeout=2)
                except ToolError:
                    pass
    else:
        backup = subprocess.run(["xsel", "--clipboard", "--output"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2).stdout
        try:
            run_tool(["xsel", "--clipboard", "--input"], input_bytes=data)
            run_tool(["xdotool", "key", "--clearmodifiers", "ctrl+v"])
            time.sleep(0.15)
        finally:
            if backup:
                try:
                    run_tool(["xsel", "--clipboard", "--input"], input_bytes=backup, timeout=2)
                except ToolError:
                    pass
    return "剪贴板粘贴"


def type_text(params):
    text = params.get("text")
    if not isinstance(text, str):
        raise ToolError("type 需要 text 参数")
    check_session()
    eid = params.get("id")
    bg = params.get("bg") is True
    n = len(text)
    if eid is not None:
        node = resolve_element(int(eid))
        try:
            editable = node.queryEditableText()
            if editable.setTextContents(text):
                prefix = "bg " if bg else ""
                return f"{prefix}value set id={int(eid)}（{n} 字符）"
        except Exception:
            pass
        if bg:
            raise ToolError("后台模式：元素不支持文本写入（Linux 后台逐键投递不支持），请用前台模式")
        # 回退：聚焦（失败则点中心）+ 粘贴。
        focused = False
        try:
            focused = bool(node.queryComponent().grabFocus())
        except Exception:
            focused = False
        if not focused:
            x, y, w, h = _bbox_of(node)
            if w >= 1 and h >= 1:
                click_at(x + w // 2, y + h // 2)
        time.sleep(0.08)
        via = paste_text(text)
        return f"typed id={int(eid)}（{n} 字符，{via}）"
    if bg:
        raise ToolError("后台模式：type 需要元素 id（Linux 后台 handle 坐标投递不支持）")
    if params.get("focused") is True:
        via = paste_text(text)
        return f"typed → 当前焦点（{n} 字符，{via}）"
    x = int(params.get("x") or 0)
    y = int(params.get("y") or 0)
    click_at(x, y)
    time.sleep(0.08)
    via = paste_text(text)
    return f"typed ({x},{y})（{n} 字符，{via}）"


def scroll(params):
    if params.get("bg") is True:
        raise ToolError("后台模式：Linux 不支持后台滚轮投递，请用前台模式")
    check_session()
    delta = int(params.get("delta") or 0)
    x = int(params.get("x") or 0)
    y = int(params.get("y") or 0)
    run_tool(_mousemove_argv(x, y))
    time.sleep(0.02)
    notches = max(1, round(abs(delta) / 120))
    button = 4 if delta > 0 else 5
    run_tool(["xdotool", "click", "--clearmodifiers", "--repeat", str(notches), "--delay", "40", str(button)])
    return f"scroll ({x},{y}) delta={delta}"


# ------------------------------------------------------------ hotkey

# 友好键名 → X keysym（键名集与 C# LookupFriendlyKey 同集）。
XKEYS = {
    "enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape",
    "tab": "Tab", "space": "space", "spacebar": "space",
    "backspace": "BackSpace", "bs": "BackSpace", "bksp": "BackSpace",
    "delete": "Delete", "del": "Delete", "insert": "Insert", "ins": "Insert",
    "home": "Home", "end": "End", "pageup": "Page_Up", "pgup": "Page_Up",
    "pagedown": "Page_Down", "pgdn": "Page_Down",
    "up": "Up", "arrowup": "Up", "down": "Down", "arrowdown": "Down",
    "left": "Left", "arrowleft": "Left", "right": "Right", "arrowright": "Right",
    "capslock": "Caps_Lock", "numlock": "Num_Lock", "scrolllock": "Scroll_Lock",
    "pause": "Pause", "break": "Pause", "printscreen": "Print", "prtsc": "Print",
    "apps": "Menu", "menu": "Menu",
    # 小键盘（与 C# LookupFriendlyKey 同集）
    "add": "KP_Add", "subtract": "KP_Subtract", "multiply": "KP_Multiply",
    "divide": "KP_Divide", "decimal": "KP_Decimal",
    # OEM 标点（与 C# LookupFriendlyKey 同集）
    "-": "minus", "minus": "minus", "hyphen": "minus",
    "=": "equal", "equal": "equal", "equals": "equal",
    "plus": "plus",
    ",": "comma", "comma": "comma",
    ".": "period", "period": "period", "dot": "period",
    "/": "slash", "slash": "slash",
    ";": "semicolon", "semicolon": "semicolon",
    "'": "apostrophe", "quote": "apostrophe", "apostrophe": "apostrophe",
    "[": "bracketleft", "bracketleft": "bracketleft", "lbracket": "bracketleft",
    "]": "bracketright", "bracketright": "bracketright", "rbracket": "bracketright",
    "\\": "backslash", "backslash": "backslash",
    "`": "grave", "grave": "grave", "backquote": "grave", "backtick": "grave",
}
MOD_ALIASES = {
    "ctrl": "ctrl", "control": "ctrl", "^": "ctrl",
    "alt": "alt", "%": "alt",
    "shift": "shift",
    "win": "super", "meta": "super", "#": "super",
}
SENDKEYS_MARKS = set("^%+~{}()[]")


def _friendly_key(name):
    k = (name or "").strip().lower()
    if len(k) > 1:
        k = k.replace("_", "")
    # 仅 ASCII 字母/数字：str.isalpha() 对 CJK 字符也返回 True（会把非法键名
    # 原样交给 xdotool——与 C# 版「裸词闸口」同语义的事故防线）。
    if len(k) == 1 and (("a" <= k <= "z") or ("0" <= k <= "9")):
        return k
    if len(k) in (2, 3) and k.startswith("f") and k[1:].isdigit() and 1 <= int(k[1:]) <= 24:
        return "F" + k[1:]
    return XKEYS.get(k)


def _split_friendly_tokens(text):
    """按 '+' 拆分友好组合键；末尾连续 '++'（如 'ctrl++'）归一为末尾 'plus'。"""
    tokens = text.split("+")
    if len(tokens) >= 3 and tokens[0].strip() != "" and tokens[-1].strip() == "" and tokens[-2].strip() == "":
        return tokens[:-2] + ["plus"]
    return tokens


def _parse_friendly(text):
    """友好语法 → xdotool key 参数串（如 'ctrl+shift+Escape'）；非法抛 ToolError。"""
    tokens = text if isinstance(text, (list, tuple)) else _split_friendly_tokens(text)
    mods = []
    for tok in tokens[:-1]:
        t = tok.strip().lower()
        if t == "":
            mods.append("shift")  # 连续 '+' 空 token 视为 shift（与 C# 对齐）
            continue
        mod = MOD_ALIASES.get(t)
        if mod is None:
            raise ToolError(f"hotkey 非法修饰键：{tok}")
        if mod not in mods:
            mods.append(mod)
    key = _friendly_key(tokens[-1])
    if key is None:
        raise ToolError(f"hotkey 非法键名：{tokens[-1].strip() or '（空）'}")
    return "+".join(mods + [key])


def _parse_legacy(text):
    """SendKeys 旧语法子集（^c / %{F4} / {WIN}r / {ENTER}）→ xdotool key 串。"""
    mods = []
    i = 0
    key = None
    while i < len(text):
        c = text[i]
        if c == "^":
            mods.append("ctrl")
        elif c == "%":
            mods.append("alt")
        elif c == "+":
            mods.append("shift")
        elif c == "~":
            key = "Return"
        elif c == "{":
            end = text.find("}", i)
            if end < 0:
                raise ToolError(f"hotkey 语法错误（未闭合 {{）：{text}")
            name = text[i + 1:end].strip()
            if name.lower() == "win":
                mods.append("super")
            else:
                mapped = _friendly_key(name)
                if mapped is None:
                    raise ToolError(f"hotkey 无法识别的键名：{{{name}}}")
                key = mapped
            i = end
        elif ("a" <= c.lower() <= "z") or ("0" <= c <= "9"):
            key = c.lower() if c.isalpha() else c
        else:
            raise ToolError(f"hotkey 无法识别的记号：{c}")
        i += 1
    if key is None:
        raise ToolError(f"hotkey 语法错误（无按键）：{text}")
    seen = []
    for m in mods:
        if m not in seen:
            seen.append(m)
    return "+".join(seen + [key])


def hotkey(params):
    keys = params.get("keys")
    if not isinstance(keys, str) or not keys.strip():
        raise ToolError('hotkey 需要 keys 参数（如 "win+r"、"ctrl+shift+esc"、"^c"、"%{F4}"）')
    if params.get("bg") is True:
        raise ToolError("后台模式：Linux 不支持后台键击投递，请用前台模式")
    check_session()
    text = keys.strip()
    combo = None
    if "{" not in text:
        tokens = _split_friendly_tokens(text)
        friendly = _friendly_key(tokens[0]) is not None if len(tokens) == 1 else tokens[0].strip().lower() in MOD_ALIASES
        if friendly:
            combo = _parse_friendly(tokens)
    if combo is None and any(m in text for m in SENDKEYS_MARKS):
        combo = _parse_legacy(text)
    if combo is None:
        raise ToolError(
            f"hotkey 无法识别的键名：{keys}（单键用友好键名 enter/esc/tab/delete/backspace/home/end/"
            "pageup/pagedown/方向键/f1..f24，组合用 ctrl+a 友好语法，旧语法需带 ^ % + ~ {{ }} 记号）"
        )
    proc = run_tool(["xdotool", "key", "--clearmodifiers", combo])
    if proc.returncode != 0:
        raise ToolError(f"hotkey 注入失败：{proc.stderr.decode('utf-8', errors='replace').strip()[:200]}")
    return f"hotkey {keys}"


# ------------------------------------------------------------ 窗口枚举 / 激活

def _client_list():
    """_NET_CLIENT_LIST_STACKING（z 序窗口 id 列表，十进制）。
    xprop 对 WINDOW 列表的输出形如 `NAME(WINDOW): window id # 0x…, 0x…`（无 '='）。"""
    proc = run_tool(["xprop", "-root", "_NET_CLIENT_LIST_STACKING"])
    line = (proc.stdout.decode("utf-8", errors="replace").splitlines() or [""])[0]
    if "not found" in line:
        return []
    payload = line.split("#", 1)[1] if "#" in line else (line.split(":", 1)[1] if ":" in line else "")
    return [int(tok, 16) for tok in payload.replace(",", " ").split() if tok.startswith("0x")]


def _win_info(wid, with_minimized=True):
    info = {"handle": wid}
    proc = run_tool(["xdotool", "getwindowgeometry", "--shell", str(wid)])
    geo = {}
    for line in proc.stdout.decode("utf-8", errors="replace").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            geo[k.strip()] = v.strip()
    info["x"] = int(geo.get("X", 0))
    info["y"] = int(geo.get("Y", 0))
    info["w"] = int(geo.get("WIDTH", 0))
    info["h"] = int(geo.get("HEIGHT", 0))
    proc = run_tool(["xdotool", "getwindowname", str(wid)])
    info["title"] = proc.stdout.decode("utf-8", errors="replace").rstrip("\n") if proc.returncode == 0 else ""
    proc = run_tool(["xdotool", "getwindowpid", str(wid)])
    try:
        info["pid"] = int(proc.stdout.decode().strip())
    except ValueError:
        info["pid"] = 0
    if with_minimized:
        proc = run_tool(["xprop", "-id", str(wid), "_NET_WM_STATE"])
        info["minimized"] = "_NET_WM_STATE_HIDDEN" in proc.stdout.decode("utf-8", errors="replace")
    return info


def list_windows():
    check_session()
    windows = []
    for wid in _client_list():
        try:
            windows.append(_win_info(wid))
        except ToolError:
            continue
    return {"windows": windows}


def _find_window(params):
    handle = params.get("handle")
    pid = params.get("pid")
    title = params.get("title")
    if handle is not None:
        wid = int(handle)
        proc = subprocess.run(["xprop", "-id", str(wid), "WM_NAME"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=TOOL_TIMEOUT_SEC)
        if proc.returncode != 0 or b"not found" in proc.stdout:
            raise ToolError(f"activate：无效窗口句柄 {wid}")
        return wid
    windows = list_windows()["windows"]
    if pid is not None:
        for w in windows:
            if w["pid"] == int(pid):
                return w["handle"]
        raise ToolError(f"activate：找不到 pid={int(pid)} 的可见顶层窗口")
    if isinstance(title, str) and title.strip():
        needle = title.strip().lower()
        for w in windows:
            if needle in (w["title"] or "").lower():
                return w["handle"]
        raise ToolError(f'activate：没有标题包含 "{title.strip()}" 的可见顶层窗口')
    raise ToolError("activate 需要 handle / pid / title 参数之一")


def activate(params):
    check_session()
    wid = _find_window(params)
    if params.get("bg") is True:
        mode = "no-activate"
        info = _win_info(wid)
        if info.get("minimized"):
            run_tool(["xdotool", "windowmap", str(wid)])
            time.sleep(0.06)
            mode = "restored"
            info = _win_info(wid, with_minimized=False)
        return {"ok": True, "mode": mode, "window": info}
    info = _win_info(wid)
    if info.get("minimized"):
        run_tool(["xdotool", "windowmap", str(wid)])
        time.sleep(0.06)
    proc = run_tool(["xdotool", "windowactivate", str(wid)])
    if proc.returncode != 0:
        raise ToolError(f"activate 置前失败：{proc.stderr.decode('utf-8', errors='replace').strip()[:200]}")
    return {"ok": True, "window": _win_info(wid, with_minimized=False)}


# ------------------------------------------------------------ 窗口截图 / 屏幕尺寸 / 启动

def capture_window(params):
    check_session()
    handle = params.get("handle")
    if handle is None:
        raise ToolError("capture_window 需要 handle 参数")
    wid = int(handle)
    require_tool("import")
    info = _win_info(wid)
    if info.get("minimized"):
        raise ToolError("窗口已最小化，无法截取（X11 未映射窗口无像素可取；先 activate 恢复）")
    proc = run_tool(
        ["import", "-window", str(wid), "-resize", f"{SHOT_MAX_DIM}x{SHOT_MAX_DIM}>", "-quality", str(SHOT_JPEG_QUALITY), "jpeg:-"],
        timeout=CAPTURE_TIMEOUT_SEC,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise ToolError("窗口截图失败（handle 无效 / 窗口已关闭 / 系统不支持）")
    jpeg = proc.stdout
    img_w, img_h = info["w"], info["h"]
    blank = False
    if tool_ok("identify"):
        proc2 = subprocess.run(
            ["identify", "-format", "%w %h %[fx:standard_deviation]", "jpeg:-"],
            input=jpeg, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=CAPTURE_TIMEOUT_SEC,
        )
        parts = proc2.stdout.decode("utf-8", errors="replace").split()
        if len(parts) >= 3:
            try:
                img_w, img_h = int(parts[0]), int(parts[1])
                blank = float(parts[2]) < 0.01
            except ValueError:
                pass
    import base64
    result = {
        "image": base64.b64encode(jpeg).decode("ascii"),
        "handle": wid,
        "w": info["w"],
        "h": info["h"],
        "imgW": img_w,
        "imgH": img_h,
    }
    if blank:
        result["blank"] = True
    return result


def _primary_screen_geometry(params, remaining_budget):
    rx, ry, rw, rh = params.get("x"), params.get("y"), params.get("w"), params.get("h")
    if all(isinstance(v, (int, float)) for v in (rx, ry, rw, rh)) and rw > 0 and rh > 0:
        return int(round(rx)), int(round(ry)), int(round(rw)), int(round(rh))
    if tool_ok("xrandr"):
        try:
            proc = subprocess.run(
                ["xrandr", "--query"],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=min(2.0, max(0.3, remaining_budget())),
            )
            if proc.returncode == 0:
                import re
                text = proc.stdout.decode("utf-8", errors="replace")
                m = re.search(r"\bconnected\s+primary\s+(\d+)x(\d+)\+(-?\d+)\+(-?\d+)", text)
                if m:
                    return int(m.group(3)), int(m.group(4)), int(m.group(1)), int(m.group(2))
        except Exception:
            pass
    if tool_ok("xdotool"):
        try:
            proc = subprocess.run(
                ["xdotool", "getdisplaygeometry"],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=min(2.0, max(0.3, remaining_budget())),
            )
            parts = proc.stdout.decode("utf-8", errors="replace").split()
            if proc.returncode == 0 and len(parts) >= 2:
                return 0, 0, int(parts[0]), int(parts[1])
        except Exception:
            pass
    return None


def capture_screen(params):
    check_session()
    require_tool("import")
    deadline = time.monotonic() + 9.0
    rem = lambda: max(0.5, deadline - time.monotonic())
    raw_max = params.get("maxDim")
    max_dim = int(raw_max) if isinstance(raw_max, (int, float)) else SHOT_MAX_DIM
    max_dim = max(64, min(4096, max_dim))
    geom = _primary_screen_geometry(params, rem)
    cmd = ["import", "-window", "root"]
    if geom is not None:
        gx, gy, gw, gh = geom
        cmd += ["-crop", f"{gw}x{gh}+{gx}+{gy}", "+repage"]
    cmd += ["-resize", f"{max_dim}x{max_dim}>", "-quality", str(SHOT_JPEG_QUALITY), "jpeg:-"]
    proc = run_tool(cmd, timeout=rem())
    if proc.returncode != 0 or not proc.stdout:
        raise ToolError("主屏截图失败")
    jpeg = proc.stdout
    w, h = (geom[2], geom[3]) if geom is not None else (0, 0)
    scale = min(1.0, max_dim / max(w, h)) if (w > 0 and h > 0) else 1.0
    img_w = max(1, round(w * scale)) if w > 0 else 0
    img_h = max(1, round(h * scale)) if h > 0 else 0
    blank = False
    if tool_ok("identify"):
        try:
            proc2 = subprocess.run(
                ["identify", "-format", "%w %h %[fx:standard_deviation]", "jpeg:-"],
                input=jpeg, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=rem(),
            )
            parts = proc2.stdout.decode("utf-8", errors="replace").split()
            if proc2.returncode == 0 and len(parts) >= 3:
                img_w, img_h = int(parts[0]), int(parts[1])
                blank = float(parts[2]) < 0.01
        except Exception:
            pass
    if w <= 0 or h <= 0:
        w, h = img_w, img_h
    if w <= 0 or h <= 0 or img_w <= 0 or img_h <= 0:
        raise ToolError("无法确定主屏截图尺寸")
    import base64
    result = {
        "image": base64.b64encode(jpeg).decode("ascii"),
        "w": w,
        "h": h,
        "imgW": img_w,
        "imgH": img_h,
    }
    if blank:
        result["blank"] = True
    return result


def get_screen_size():
    check_session()
    proc = run_tool(["xdotool", "getdisplaygeometry"])
    parts = proc.stdout.decode("utf-8", errors="replace").split()
    if len(parts) >= 2:
        return {"width": int(parts[0]), "height": int(parts[1])}
    raise ToolError("无法获取屏幕尺寸")


def launch(params):
    name = params.get("name")
    path = params.get("path")
    args = [a for a in (params.get("args") or []) if isinstance(a, str)]
    file_path = None
    resolved = None
    pid = None
    if isinstance(path, str) and path.strip():
        file_path = path.strip()
        if not os.path.isfile(file_path):
            raise ToolError(f"launch：找不到可执行文件 {file_path}")
        resolved = os.path.abspath(file_path)
    elif isinstance(name, str) and name.strip():
        n = name.strip()
        file_path = shutil.which(n) or shutil.which(n.lower())
        if file_path is None:
            desktop_id = n if n.endswith(".desktop") else f"{n}.desktop"
            for base in ("/usr/share/applications", os.path.expanduser("~/.local/share/applications")):
                if os.path.isfile(os.path.join(base, desktop_id)):
                    proc = subprocess.Popen(
                        ["gtk-launch", desktop_id[:-8]] + args,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
                    )
                    return {"ok": True, "resolvedPath": f"desktop:{desktop_id}", "pid": proc.pid}
            raise ToolError(f'launch：按名称找不到应用 "{n}"，已尝试：PATH（含小写变体）；/usr/share/applications/{desktop_id}')
        resolved = file_path
    else:
        raise ToolError("launch 需要 name / path 参数之一")
    try:
        proc = subprocess.Popen(
            [file_path] + args,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
        )
        pid = proc.pid
    except OSError as exc:
        raise ToolError(f"launch 启动失败：{exc}")
    result = {"ok": True, "resolvedPath": resolved}
    if pid:
        result["pid"] = pid
    return result


# ------------------------------------------------------------ 协议主循环

def dispatch(method, params):
    if method == "capture_screen":
        return capture_screen(params)
    if method == "capture_window":
        return capture_window(params)
    if method in ("get_tree", "tree"):
        return get_tree(params)
    if method == "click":
        return click(params, 1, False)
    if method == "double_click":
        return click(params, 2, False)
    if method == "right_click":
        return click(params, 1, True)
    if method == "type":
        return type_text(params)
    if method == "scroll":
        return scroll(params)
    if method == "hotkey":
        return hotkey(params)
    if method == "list_windows":
        return list_windows()
    if method == "activate":
        return activate(params)
    if method == "launch":
        return launch(params)
    if method == "get_screen_size":
        return get_screen_size()
    raise ToolError("unknown method: " + method)


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            msg = json.loads(line)
            req_id = msg.get("id")
            method = msg.get("method")
            params = msg.get("params") or {}
            result = dispatch(method, params)
            sys.stdout.write(json.dumps({"id": req_id, "result": result}, ensure_ascii=False) + "\n")
        except ToolError as exc:
            sys.stdout.write(json.dumps({"id": req_id, "error": str(exc)}, ensure_ascii=False) + "\n")
        except Exception as exc:  # 兜底：协议永续，单个请求异常不拖垮侧车
            sys.stdout.write(json.dumps({"id": req_id, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
