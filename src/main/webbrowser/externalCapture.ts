/**
 * externalCapture — 来源 2「日常浏览器批注」无 CDP 降级形态（V1.5 §5.1/§13 二档）
 * 的主进程半边：枚举系统窗口 → 选定后整窗原分辨率截图（PNG 落盘附件目录 +
 * dataUrl 回传）。
 *
 * 与内置浏览器批注（WebBrowserService，CDP 注入层）完全独立：这里没有
 * DOM/selector 信息，坐标一律截图像素系 —— 刻意的降级形态，消息里明说。
 *
 * 双通道（P14 实证驱动）：
 * - desktopCapturer 的 webrtc 窗口枚举会漏掉 Chrome 等完全正常的可见窗口
 *   （可见/非最小化/未 cloaked/普通 exStyle，依旧不进源列表），故**枚举权威
 *   走 PowerShell EnumWindows**，desktopCapturer 只贡献缩略图与首选截图通道；
 * - 截图首选 desktopCapturer 全分辨率缩略图（DPI 物理像素、实测稳定）；
 *   源缺失/为空时兜底 PowerShell PrintWindow(PW_RENDERFULLCONTENT)（Chrome
 *   实测完美成像；最小化窗口返回 null，UI 提示还原后重试）。
 * PS 一律 -EncodedCommand（UTF-16LE base64）执行，无脚本文件、无转义坑；
 * JSON 回传再套一层 UTF8 base64，绕开控制台代码页对中文标题的破坏。
 *
 * IPC 注册在文件底部 registerExternalCaptureIpc（由 main/ipc.ts 调用）。
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BrowserWindow, desktopCapturer, ipcMain, nativeImage, screen } from 'electron';

import { IPC } from '@shared/ipc';
import type { WebExternalCapture, WebExternalWindow } from '@shared/webBrowser';
import { saveTempAttachment } from '../fs/fsService';
import { assertHarnessIpcAllowed } from '../devHarness/isolationPolicy';
import type { SecretContextRegistry } from '../infra/secretContextRegistry';
import { log } from '../log/logger';

/** 选择浮层缩略图上限（desktopCapturer 枚举阶段只取小图，省内存/IPC 流量）。 */
const PICK_THUMB_SIZE = { width: 320, height: 200 };
/** PowerShell 调用超时（Add-Type 首编译 + 枚举/截图足够）。 */
const PS_TIMEOUT_MS = 20_000;

/** 原生窗口句柄 → desktopCapturer window 源 id（Windows 上 = HWND 十进制串）。 */
export function handleToId(handle: Buffer): string {
  // 64 位 Windows HWND 为指针宽度（8 字节）；32 位兜底 4 字节
  return handle.length >= 8 ? String(handle.readBigUInt64LE(0)) : String(handle.readUInt32LE(0));
}

/** 本进程全部窗口的源 id 集合（desktopCapturer 兜底通道过滤自身用）。 */
function ownWindowIds(): Set<string> {
  const ids = new Set<string>();
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      ids.add(handleToId(win.getNativeWindowHandle()));
    } catch { /* 窗口销毁竞态：跳过该窗 */ }
  }
  return ids;
}

/** 窗口源过滤（纯函数，单测覆盖）：排除自身窗口与无标题窗口。 */
export function isAnnotatableWindow(src: { id: string; name: string }, ownIds: Set<string>): boolean {
  return src.name.trim().length > 0 && !ownIds.has(src.id);
}

/** 全分辨率截图的缩略图请求尺寸（纯函数，单测覆盖）：所有显示器物理像素的最大边。 */
export function fullResThumbSize(displays: { width: number; height: number; scaleFactor: number }[]): { width: number; height: number } {
  let width = 0;
  let height = 0;
  for (const d of displays) {
    width = Math.max(width, Math.round(d.width * d.scaleFactor));
    height = Math.max(height, Math.round(d.height * d.scaleFactor));
  }
  // 无显示器信息（不应发生）时给 1080p 兜底，保证请求尺寸合法
  return { width: Math.max(width, 1920), height: Math.max(height, 1080) };
}

// ---------- PowerShell 通道（枚举权威 + PrintWindow 兜底） ----------

/** PS 枚举到的窗口行。 */
export interface PsWindowRow {
  hwnd: string;
  title: string;
  proc: string;
  minimized: boolean;
}

/** 执行 PowerShell（-EncodedCommand 免文件免转义；超时强杀）。 */
function runPs(script: string): Promise<string> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: PS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout.trim())),
    );
  });
}

/**
 * 窗口枚举脚本：EnumWindows 全量走一遍（Z 序），过滤规则——可见、有标题、
 * 非 cloaked（UWP 隐藏）、非工具窗、矩形非空、非本进程（ownPid 数字内联，无注入面）。
 * 输出 = UTF8 JSON 的 base64。
 */
function psEnumScript(ownPid: number): string {
  return `
$ownPid = ${Math.floor(ownPid)}
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WinEnumX {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern long GetWindowLongPtrW(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int sz);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
$rows = @()
[void][WinEnumX]::EnumWindows({ param($h, $l)
  if (-not [WinEnumX]::IsWindowVisible($h)) { return $true }
  $len = [WinEnumX]::GetWindowTextLengthW($h)
  if ($len -eq 0) { return $true }
  $cloaked = 0
  [void][WinEnumX]::DwmGetWindowAttribute($h, 14, [ref]$cloaked, 4)
  if ($cloaked -ne 0) { return $true }
  $ex = [WinEnumX]::GetWindowLongPtrW($h, -20)
  if (($ex -band 0x80) -ne 0) { return $true }  # WS_EX_TOOLWINDOW
  $procId = 0
  [void][WinEnumX]::GetWindowThreadProcessId($h, [ref]$procId)
  if ($procId -eq $ownPid) { return $true }
  $r = New-Object WinEnumX+RECT
  [void][WinEnumX]::GetWindowRect($h, [ref]$r)
  if (($r.Right - $r.Left) -le 0 -or ($r.Bottom - $r.Top) -le 0) { return $true }
  $sb = New-Object System.Text.StringBuilder ($len + 1)
  [void][WinEnumX]::GetWindowTextW($h, $sb, $sb.Capacity)
  $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
  $script:rows += [pscustomobject]@{
    hwnd = $h.ToString()
    title = $sb.ToString()
    proc = $(if ($p) { $p.ProcessName } else { '' })
    minimized = [WinEnumX]::IsIconic($h)
  }
  return $true
}, [IntPtr]::Zero)
if ($rows.Count -eq 0) { Write-Output '' } else {
  Write-Output ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject @($rows) -Compress))))
}
`;
}

/** PS 枚举窗口；失败（PS 不可用/超时）返回 null，调用方回退 desktopCapturer-only。 */
async function listViaPowerShell(): Promise<PsWindowRow[] | null> {
  const out = await runPs(psEnumScript(process.pid));
  if (!out) return [];
  try {
    const parsed: unknown = JSON.parse(Buffer.from(out, 'base64').toString('utf8'));
    const rows = Array.isArray(parsed)
      ? (parsed as PsWindowRow[])
      : parsed && typeof parsed === 'object'
        ? [parsed as PsWindowRow]
        : null;
    if (!rows) return null;
    return rows.filter((r) => r && /^\d+$/.test(String(r.hwnd)) && typeof r.title === 'string');
  } catch {
    return null;
  }
}

/** 合并（纯函数，单测覆盖）：PS 枚举为权威顺序（Z 序），desktopCapturer 缩略图按 HWND 对齐贴上。 */
export function mergeWindowLists(
  psWins: PsWindowRow[],
  dcSources: { id: string; thumbnail: Electron.NativeImage }[],
): WebExternalWindow[] {
  const thumbById = new Map<string, string>();
  for (const s of dcSources) {
    if (!s.thumbnail.isEmpty()) thumbById.set(s.id, s.thumbnail.toDataURL());
  }
  return psWins.map((w) => {
    const thumbDataUrl = thumbById.get(String(w.hwnd));
    const row: WebExternalWindow = { id: String(w.hwnd), name: w.title, app: w.proc || undefined };
    if (thumbDataUrl) row.thumbDataUrl = thumbDataUrl;
    if (w.minimized) row.minimized = true;
    return row;
  });
}

/** desktopCapturer 全分辨率截图（首选通道）；源缺失/缩略图为空或已触发污点返回 null（绝不在已污点态落盘）。 */
async function captureViaDesktopCapturer(
  id: string,
  shouldAbort?: () => boolean,
): Promise<WebExternalCapture | null> {
  const size = fullResThumbSize(screen.getAllDisplays().map((d) => ({ width: d.size.width, height: d.size.height, scaleFactor: d.scaleFactor })));
  const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: size });
  if (shouldAbort?.()) return null;
  const src = sources.find((s) => s.id === id);
  if (!src || src.thumbnail.isEmpty()) return null;
  const img = src.thumbnail;
  const { width, height } = img.getSize();
  if (width <= 0 || height <= 0) return null;
  if (shouldAbort?.()) return null;
  // 落盘附件目录（userData/pasted，与粘贴图片同一条封顶清扫通道），发送时作末位附件
  const attachmentPath = await saveTempAttachment(new Uint8Array(img.toPNG()), 'png');
  return { windowTitle: src.name, attachmentPath, dataUrl: img.toDataURL(), width, height };
}

/** PrintWindow 兜底截图脚本：PW_RENDERFULLCONTENT（2）。输出首行 OK <w> <h> <标题b64> / MINIMIZED / FAIL。 */
function psCaptureScript(hwndDec: string, outPath: string): string {
  // outPath 由本进程生成（tmpdir + uuid），hwndDec 已过 /^\d+$/ 校验——无注入面
  const outB64 = Buffer.from(outPath, 'utf16le').toString('base64');
  return `
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WinCapX {
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
$h = [IntPtr]${hwndDec}
if ([WinCapX]::IsIconic($h)) { Write-Output 'MINIMIZED'; exit 0 }
$r = New-Object WinCapX+RECT
[void][WinCapX]::GetWindowRect($h, [ref]$r)
$w = $r.Right - $r.Left; $hgt = $r.Bottom - $r.Top
if ($w -le 0 -or $hgt -le 0) { Write-Output 'FAIL'; exit 0 }
$bmp = New-Object System.Drawing.Bitmap $w, $hgt
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [WinCapX]::PrintWindow($h, $hdc, 2)
$g.ReleaseHdc($hdc)
if (-not $ok) { $g.Dispose(); $bmp.Dispose(); Write-Output 'FAIL'; exit 0 }
$outPath = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${outB64}'))
$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
$len = [WinCapX]::GetWindowTextLengthW($h)
$sb = New-Object System.Text.StringBuilder ($len + 1)
[void][WinCapX]::GetWindowTextW($h, $sb, $sb.Capacity)
Write-Output ("OK {0} {1} {2}" -f $w, $hgt, [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($sb.ToString())))
`;
}

/** PrintWindow 兜底通道（desktopCapturer 漏枚举的窗口——Chrome 实测场景）。 */
async function captureViaPrintWindow(
  id: string,
  shouldAbort?: () => boolean,
): Promise<WebExternalCapture | null> {
  if (!/^\d+$/.test(id)) return null;
  const tmpPath = join(tmpdir(), `cyberslots-extcap-${randomUUID()}.png`);
  try {
    const out = await runPs(psCaptureScript(id, tmpPath));
    if (shouldAbort?.()) return null;
    const m = /^OK (\d+) (\d+) (.*)$/.exec(out);
    if (!m) return null; // MINIMIZED / FAIL / 异常输出
    const png = await readFile(tmpPath);
    if (shouldAbort?.()) return null;
    const img = nativeImage.createFromBuffer(png);
    if (img.isEmpty()) return null;
    const { width, height } = img.getSize();
    const windowTitle = Buffer.from(m[3] ?? '', 'base64').toString('utf8');
    if (shouldAbort?.()) return null;
    const attachmentPath = await saveTempAttachment(new Uint8Array(png), 'png');
    return { windowTitle, attachmentPath, dataUrl: img.toDataURL(), width, height };
  } finally {
    void rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

/** 枚举可批注外部窗口：PS EnumWindows 权威（修 webrtc 漏 Chrome），desktopCapturer 供缩略图。
 *  通道 E 污点守卫：入口与异步返回后双检 `hasAnyTaintedContext()` 与 `taintedGeneration()`（封死跨 release 重放）。 */
export async function listExternalWindows(
  secretRegistry?: SecretContextRegistry | null,
): Promise<WebExternalWindow[]> {
  const reg = secretRegistry === undefined ? defaultSecretRegistry : secretRegistry;
  if (reg?.hasAnyTaintedContext()) return [];
  const genBefore = reg ? reg.taintedGeneration() : 0;
  const [psWins, dcSources] = await Promise.all([
    listViaPowerShell().catch((err: unknown) => {
      log.warn('web.ext', 'ps enum failed, fallback desktopCapturer-only', {}, err);
      return null;
    }),
    desktopCapturer.getSources({ types: ['window'], thumbnailSize: PICK_THUMB_SIZE }).catch(() => []),
  ]);
  if (reg && (reg.hasAnyTaintedContext() || reg.taintedGeneration() !== genBefore)) {
    return [];
  }
  if (psWins) return mergeWindowLists(psWins, dcSources);
  // PS 整体不可用（极罕见）：回退旧行为——desktopCapturer 枚举 + 自身过滤
  const own = ownWindowIds();
  return dcSources
    .filter((s) => isAnnotatableWindow(s, own))
    .map((s) => {
      const row: WebExternalWindow = { id: s.id, name: s.name };
      if (!s.thumbnail.isEmpty()) row.thumbDataUrl = s.thumbnail.toDataURL();
      return row;
    });
}

/** 选定窗口整窗原分辨率截图；窗口已关闭/最小化（截不到）或受保护上下文 tainted（含跨 release 竞态）返回 null 并清理已建临时附件。 */
export async function captureExternalWindow(
  id: string,
  secretRegistry?: SecretContextRegistry | null,
): Promise<WebExternalCapture | null> {
  const reg = secretRegistry === undefined ? defaultSecretRegistry : secretRegistry;
  if (reg?.hasAnyTaintedContext()) return null;
  const genBefore = reg ? reg.taintedGeneration() : 0;
  const isTaintedOrChanged = (): boolean =>
    Boolean(reg && (reg.hasAnyTaintedContext() || reg.taintedGeneration() !== genBefore));
  const discardIfTainted = async (res: WebExternalCapture | null): Promise<WebExternalCapture | null> => {
    if (!isTaintedOrChanged()) return res;
    if (res?.attachmentPath) {
      await rm(res.attachmentPath, { force: true }).catch(() => undefined);
    }
    return null;
  };

  const viaDc = await captureViaDesktopCapturer(id, isTaintedOrChanged).catch(() => null);
  if (isTaintedOrChanged()) return discardIfTainted(viaDc);
  if (viaDc) return viaDc;
  // desktopCapturer 漏枚举的窗口（P14：Chrome 不进源列表）→ PrintWindow 兜底
  const viaPw = await captureViaPrintWindow(id, isTaintedOrChanged);
  return discardIfTainted(viaPw);
}

/**
 * 注意：这两个通道**刻意**不用 `handleIpc` 包装。`handleIpc` 的口径是
 * 「记日志后原样回抛」，而截图/枚举失败是可降级的（返回 [] / null 让 UI 自己
 * 兜），不该把异常抛进渲染层。两者各自 try/catch 并带精确 scope（web.ext）落日志，
 * 已满足「失败可定位」的契约，套上 handleIpc 只是多一层永不触发的 catch。
 */
let defaultMainSenderGuard: ((sender: Electron.WebContents) => boolean) | null = null;
let defaultSecretRegistry: SecretContextRegistry | null = null;

/** 注入默认主窗 sender 校验（由 registerWebBrowserIpc 绑定，免 main/ipc 额外传参）。 */
export function setExternalCaptureMainGuard(
  guard: ((sender: Electron.WebContents) => boolean) | null,
): void {
  defaultMainSenderGuard = guard;
}

/** 注入跨层受保护上下文污点注册表（由组合根 `src/main/index.ts` 注入，免 main/ipc 额外传参）。 */
export function setExternalCaptureSecretRegistry(
  registry: SecretContextRegistry | null,
): void {
  defaultSecretRegistry = registry;
}

export function registerExternalCaptureIpc(
  isMainSender?: (sender: Electron.WebContents) => boolean,
  secretRegistry?: SecretContextRegistry | null,
): void {
  const allowed = (sender: Electron.WebContents | undefined): boolean => {
    const guard = isMainSender ?? defaultMainSenderGuard;
    return Boolean(guard && sender && guard(sender));
  };
  const activeRegistry = (): SecretContextRegistry | null =>
    secretRegistry === undefined ? defaultSecretRegistry : secretRegistry;
  ipcMain.handle(IPC.webExternalList, async (e) => {
    try {
      assertHarnessIpcAllowed(IPC.webExternalList, []);
    } catch {
      return [];
    }
    if (!allowed(e.sender)) {
      log.warn('web.ext', 'rejected non-main webExternalList', {});
      return [];
    }
    try {
      return await listExternalWindows(activeRegistry());
    } catch (err) {
      log.error('web.ext', 'list external windows failed', {}, err);
      return [];
    }
  });
  ipcMain.handle(IPC.webExternalCapture, async (e, a: { id?: string } | null | undefined) => {
    try {
      assertHarnessIpcAllowed(IPC.webExternalCapture, [a]);
    } catch {
      return null;
    }
    if (!allowed(e.sender)) {
      log.warn('web.ext', 'rejected non-main webExternalCapture', {});
      return null;
    }
    if (!a || typeof a.id !== 'string' || !a.id) return null;
    try {
      return await captureExternalWindow(a.id, activeRegistry());
    } catch (err) {
      log.error('web.ext', 'capture external window failed', { id: a?.id }, err);
      return null;
    }
  });
}
