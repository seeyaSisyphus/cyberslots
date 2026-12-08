/**
 * DesktopSidecar 跨平台键鼠/热键回归单测（契约 411 / 203）：
 * 1. Linux xdotool mousemove 禁止携带 --sync（同坐标时 upstream xdo_wait_for_mouse_move_from
 *    会阻塞到 4s 超时），且负坐标需补 '--' 防选项误解析；
 * 2. hotkey 下划线键名归一化（Page_Down 等）、OEM 标点与小键盘键、末尾 '++'（ctrl++）；
 * 3. Python XKEYS 与 C# LookupFriendlyKey 键名集跨平台对等（不漏键/不漏标点）。
 *
 * 能红口径（契约 203）：
 * - click_at / scroll 加回 '--sync' → 同坐标 click/scroll 用例立即变红；
 * - 去掉 _friendly_key 下划线剥离 → Page_Down / Print_Screen 用例立即变红；
 * - 去掉 OEM 标点或末尾 '++' 规则 → ctrl+- / ctrl++ / 跨平台对等用例立即变红。
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(__dirname, '..', '..', '..');
const PY_SIDECAR = join(REPO_ROOT, 'resources', 'computer-sidecar', 'DesktopSidecar.py');
const CS_SIDECAR = join(REPO_ROOT, 'resources', 'computer-sidecar', 'DesktopSidecar.cs');
const JXA_SIDECAR = join(REPO_ROOT, 'resources', 'computer-sidecar', 'DesktopSidecar.js');

interface PyRunOutput<T = unknown> {
  calls: string[][];
  results: T[];
  errors: Array<{ input: string; message: string }>;
}

function runPySidecar<T = unknown>(body: string): PyRunOutput<T> {
  const script = `
import importlib.util, json, types
spec = importlib.util.spec_from_file_location("DesktopSidecar", ${JSON.stringify(PY_SIDECAR)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
calls = []
def fake_run(argv, **kwargs):
    calls.append(list(argv))
    return types.SimpleNamespace(returncode=0, stdout=b"", stderr=b"")
mod.subprocess.run = fake_run
mod.check_session = lambda: None
results = []
errors = []
${body}
print(json.dumps({"calls": calls, "results": results, "errors": errors}, ensure_ascii=False))
`;
  const proc = spawnSync('python3', ['-B', '-c', script], { encoding: 'utf8' });
  expect(proc.status, `python3 stderr: ${proc.stderr}`).toBe(0);
  return JSON.parse(proc.stdout.trim()) as PyRunOutput<T>;
}

function loadPyXkeys(): Record<string, string> {
  const script = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("DesktopSidecar", ${JSON.stringify(PY_SIDECAR)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print(json.dumps(mod.XKEYS, ensure_ascii=False))
`;
  const proc = spawnSync('python3', ['-B', '-c', script], { encoding: 'utf8' });
  expect(proc.status, `python3 stderr: ${proc.stderr}`).toBe(0);
  return JSON.parse(proc.stdout.trim()) as Record<string, string>;
}

function extractCsMethodBlock(csSource: string, signaturePrefix: string, nextSignaturePrefix: string): string {
  const start = csSource.indexOf(signaturePrefix);
  expect(start, `missing C# signature: ${signaturePrefix}`).toBeGreaterThan(-1);
  const end = csSource.indexOf(nextSignaturePrefix, start);
  expect(end, `missing C# boundary: ${nextSignaturePrefix}`).toBeGreaterThan(start);
  return csSource.slice(start, end);
}

function extractCsLookupFriendlyKeys(csSource: string): { keys: Set<string>; block: string } {
  const block = extractCsMethodBlock(
    csSource,
    'private static ushort LookupFriendlyKey(',
    'private static ushort LookupLegacyKeyName(',
  );
  const keys = new Set<string>();
  const caseRe = /case\s+"((?:\\.|[^"\\])*)"\s*:/g;
  let match: RegExpExecArray | null;
  while ((match = caseRe.exec(block)) !== null) {
    const raw = match[1];
    if (raw !== undefined) keys.add(raw.replace(/\\(.)/g, '$1'));
  }
  return { keys, block };
}

describe('DesktopSidecar（Linux Python + Windows C# 对等）', () => {
  it('click 与 scroll 连续同坐标不传 --sync，且负坐标补 --', () => {
    const out = runPySidecar<string>(`
results.append(mod.click({"x": 700, "y": 600}, 1, False))
results.append(mod.click({"x": 700, "y": 600}, 1, False))
results.append(mod.scroll({"x": 700, "y": 600, "delta": -700}))
results.append(mod.scroll({"x": 700, "y": 600, "delta": -700}))
results.append(mod.click({"x": -1920, "y": 300}, 1, False))
results.append(mod.scroll({"x": 100, "y": -50, "delta": 120}))
`);

    const mousemoves = out.calls.filter((argv) => argv[0] === 'xdotool' && argv[1] === 'mousemove');
    expect(mousemoves).toHaveLength(6);
    for (const argv of mousemoves) {
      expect(argv).not.toContain('--sync');
    }

    expect(out.calls).toEqual([
      ['xdotool', 'mousemove', '700', '600'],
      ['xdotool', 'click', '--clearmodifiers', '--repeat', '1', '--delay', '60', '1'],
      ['xdotool', 'mousemove', '700', '600'],
      ['xdotool', 'click', '--clearmodifiers', '--repeat', '1', '--delay', '60', '1'],
      ['xdotool', 'mousemove', '700', '600'],
      ['xdotool', 'click', '--clearmodifiers', '--repeat', '6', '--delay', '40', '5'],
      ['xdotool', 'mousemove', '700', '600'],
      ['xdotool', 'click', '--clearmodifiers', '--repeat', '6', '--delay', '40', '5'],
      ['xdotool', 'mousemove', '--', '-1920', '300'],
      ['xdotool', 'click', '--clearmodifiers', '--repeat', '1', '--delay', '60', '1'],
      ['xdotool', 'mousemove', '--', '100', '-50'],
      ['xdotool', 'click', '--clearmodifiers', '--repeat', '1', '--delay', '40', '4'],
    ]);

    expect(out.results).toEqual([
      'click (700,600)',
      'click (700,600)',
      'scroll (700,600) delta=-700',
      'scroll (700,600) delta=-700',
      'click (-1920,300)',
      'scroll (100,-50) delta=120',
    ]);
  });

  it('hotkey 支持下划线键名、OEM 标点、小键盘键与末尾 ++ 组合，并拒绝非法输入', () => {
    const validCases: Array<[string, string]> = [
      ['Page_Down', 'Page_Down'],
      ['page_up', 'Page_Up'],
      ['Caps_Lock', 'Caps_Lock'],
      ['Num_Lock', 'Num_Lock'],
      ['Scroll_Lock', 'Scroll_Lock'],
      ['Print_Screen', 'Print'],
      ['Arrow_Up', 'Up'],
      ['Arrow_Down', 'Down'],
      ['Arrow_Left', 'Left'],
      ['Arrow_Right', 'Right'],
      ['-', 'minus'],
      ['ctrl+-', 'ctrl+minus'],
      ['ctrl+minus', 'ctrl+minus'],
      ['ctrl+shift+minus', 'ctrl+shift+minus'],
      ['ctrl+=', 'ctrl+equal'],
      ['ctrl+plus', 'ctrl+plus'],
      ['ctrl++', 'ctrl+plus'],
      ['ctrl+shift++', 'ctrl+shift+plus'],
      ['ctrl++a', 'ctrl+shift+a'],
      ['ctrl+/', 'ctrl+slash'],
      ['ctrl+[', 'ctrl+bracketleft'],
      ['ctrl+]', 'ctrl+bracketright'],
      ['[', 'bracketleft'],
      [']', 'bracketright'],
      ['ctrl+\\', 'ctrl+backslash'],
      ['ctrl+`', 'ctrl+grave'],
      ['ctrl+,', 'ctrl+comma'],
      ['ctrl+.', 'ctrl+period'],
      ['ctrl+;', 'ctrl+semicolon'],
      ["ctrl+'", 'ctrl+apostrophe'],
      ['add', 'KP_Add'],
      ['subtract', 'KP_Subtract'],
      ['multiply', 'KP_Multiply'],
      ['divide', 'KP_Divide'],
      ['decimal', 'KP_Decimal'],
    ];
    const invalidCases = ['FooBar', 'ctrl+', '_'];

    const out = runPySidecar<string>(`
valid_inputs = ${JSON.stringify(validCases.map(([k]) => k))}
invalid_inputs = ${JSON.stringify(invalidCases)}
for k in valid_inputs:
    results.append(mod.hotkey({"keys": k}))
for k in invalid_inputs:
    try:
        mod.hotkey({"keys": k})
        raise AssertionError("expected ToolError for " + k)
    except mod.ToolError as exc:
        errors.append({"input": k, "message": str(exc)})
`);

    expect(out.calls).toEqual(
      validCases.map(([, expectedKeysym]) => ['xdotool', 'key', '--clearmodifiers', expectedKeysym]),
    );
    expect(out.errors).toHaveLength(invalidCases.length);
    const errByInput = Object.fromEntries(out.errors.map((e) => [e.input, e.message]));
    expect(errByInput['FooBar']).toContain('无法识别的键名');
    expect(errByInput['ctrl+']).toContain('hotkey 非法键名：（空）');
    expect(errByInput['_']).toContain('无法识别的键名');
  });

  it('Python XKEYS 与 C# LookupFriendlyKey 键名集跨平台对等且覆盖标点/下划线/++ 规则', () => {
    const pyKeys = new Set(Object.keys(loadPyXkeys()));
    const csSource = readFileSync(CS_SIDECAR, 'utf8');
    const { keys: csKeys, block: lookupBlock } = extractCsLookupFriendlyKeys(csSource);

    const missingInCs = [...pyKeys].filter((k) => !csKeys.has(k));
    const missingInPy = [...csKeys].filter((k) => !pyKeys.has(k));
    expect(missingInCs).toEqual([]);
    expect(missingInPy).toEqual([]);

    const punctuationChars = ['-', '=', ',', '.', '/', ';', "'", '[', ']', '\\', '`'];
    for (const ch of punctuationChars) {
      expect(pyKeys.has(ch), `Python XKEYS missing ${ch}`).toBe(true);
      expect(csKeys.has(ch), `C# LookupFriendlyKey missing ${ch}`).toBe(true);
    }

    // C# LookupFriendlyKey 必须对 length > 1 去下划线，且 len == 1 不得提前 return 0 截断标点键
    expect(lookupBlock).toMatch(/if\s*\(\s*k\.Length\s*>\s*1\s*\)\s*k\s*=\s*k\.Replace\("_",\s*""\)/);
    const singleCharMatch = lookupBlock.match(/if\s*\(\s*k\.Length\s*==\s*1\s*\)\s*\{([\s\S]*?)\}/);
    expect(singleCharMatch).not.toBeNull();
    expect(singleCharMatch![1]).not.toContain('return 0');

    // C# 前后台 Hotkey 均应通过 SplitFriendlyTokens / TryParseFriendlyStroke 支持末尾 ++
    const hotkeyBlock = extractCsMethodBlock(
      csSource,
      'private static object Hotkey(Dictionary<string, object> p)',
      'private static object HotkeyBg(',
    );
    const hotkeyBgBlock = extractCsMethodBlock(
      csSource,
      'private static object HotkeyBg(',
      'private static KeyStroke ParseFriendlyStroke(',
    );
    expect(hotkeyBlock).toContain('TryParseFriendlyStroke');
    expect(hotkeyBgBlock).toContain('TryParseFriendlyStroke');
    expect(csSource).toContain('SplitFriendlyTokens');
  });

  it('DesktopSidecar.py 可通过 python3 -m py_compile 语法编译校验', () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'cyberslots-pycompile-'));
    try {
      const proc = spawnSync('python3', ['-m', 'py_compile', PY_SIDECAR], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONPYCACHEPREFIX: cacheDir },
      });
      expect(proc.status, `py_compile stderr: ${proc.stderr}`).toBe(0);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('DesktopSidecar.js (macOS JXA) 语法合法、包含完整 13 方法且 MAC_VK 与 XKEYS 键名集对齐', () => {
    const jxaSource = readFileSync(JXA_SIDECAR, 'utf8');
    const strippedShebang = jxaSource.startsWith('#!') ? jxaSource.slice(jxaSource.indexOf('\n') + 1) : jxaSource;
    expect(() => new vm.Script(strippedShebang, { filename: 'DesktopSidecar.js' })).not.toThrow();

    const pyKeys = new Set(Object.keys(loadPyXkeys()));
    const vkBlockMatch = /var MAC_VK = \{([\s\S]*?)\n\};/.exec(jxaSource);
    expect(vkBlockMatch).not.toBeNull();
    const macKeys = new Set<string>();
    const vkKeyRe = /(?:^|,)\s*(?:'((?:\\.|[^'])+)'|"((?:\\.|[^"])+)"|([a-z0-9_]+))\s*:/gm;
    let m: RegExpExecArray | null;
    while ((m = vkKeyRe.exec(vkBlockMatch![1]!)) !== null) {
      const k = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
      if (k) macKeys.add(k);
    }
    const missingInMac = [...pyKeys].filter((k) => !macKeys.has(k));
    expect(missingInMac).toEqual([]);

    for (const method of [
      'capture_screen',
      'capture_window',
      'get_tree',
      'click',
      'double_click',
      'right_click',
      'type',
      'scroll',
      'hotkey',
      'list_windows',
      'activate',
      'launch',
      'get_screen_size',
    ]) {
      expect(jxaSource).toContain(`'${method}'`);
    }

    // 结构守卫：axWindowBbox 使用 axUnpackPair（NSMutableData + DataView/CFCopyDescription），禁用坏 Ref(pt)；
    // axActionNames 用 deepUnwrap；capture_window 使用 finalizeCapturedJpeg（按真实像素而非逻辑尺寸缩图）。
    expect(jxaSource).toContain('function axUnpackPair(');
    expect(jxaSource).toContain('CFCopyDescription');
    expect(jxaSource).not.toMatch(/Ref\s*\(\s*(?:pt|sz)\s*\)/);
    expect(jxaSource).toContain('ObjC.deepUnwrap');
    expect(jxaSource).toContain('function finalizeCapturedJpeg(');
    expect(jxaSource).toContain('function setAxTimeout(');
    expect(jxaSource).toContain('delta === 0');

    // R2-H1 / M2 / M4 / M5 / L7 回归守卫：
    //  - .app 包一律经 /usr/bin/open 启动，不直调 resolveAppExecutable 绑进 sidecar 进程树；
    //  - matchAxWindow 失配返回 null，不回退 axWins[0] 错激活窗口；
    //  - pasteText 优先 non-clipboard Unicode 键入（<=400 字符不覆写剪贴板）；
    //  - runCommand 用临时文件缓冲区替代同步 NSTask 死锁管道读取；
    expect(jxaSource).not.toContain('resolveAppExecutable');
    expect(jxaSource).toContain("'/usr/bin/open'");
    expect(jxaSource).not.toContain('axWins[0]');
    expect(jxaSource).toContain('function postUnicodeText(');
    expect(jxaSource).toContain('function makeCmdTempFile(');
    expect(jxaSource).toContain('function forceKillPid(');
    expect(jxaSource).toContain('function restorePasteboard(');
    expect(jxaSource).toContain("axSetAttr(node, 'AXSelectedText'");
    expect(jxaSource).not.toContain("axSetAttr(node, 'AXValue'");
    expect(jxaSource).toContain('/usr/bin/nohup "$@"');
    expect(jxaSource).toContain('目标窗口标题与几何位置存在多个匹配');
    expect(jxaSource).toContain('NSUTF16LittleEndianStringEncoding');
    expect(jxaSource).toContain('utf16.bytes');
    expect(jxaSource).not.toContain('var utf16 = [];');

    // D1–D6 macOS JXA 回归守卫：
    //  - D1: main() 数值化比较 nlRange.location/length 与 bufLen，禁止 === $.NSNotFound；
    //  - D2: ObjC 可空指针参数传 $() 而非 JS null；
    //  - D3: 显式 ObjC.bindFunction（且 AXUIElementSetMessagingTimeout 为 float，含 CFCopyDescription / CGEvent）；
    //  - D4: listWindows 使用字面量 0 替代 undefined 的 $.kCGNullWindowID；
    //  - D5: findBundleByName 对目录元素再执行 ObjC.unwrap(entries[j])；
    //  - D6: axCopyArray 使用 ObjC.unwrap(val)，禁止无效的 $.CFArrayGetValueAtIndex。
    expect(jxaSource).not.toContain('$.NSNotFound');
    expect(jxaSource).toContain('var nlLoc = Number(nlRange.location)');
    expect(jxaSource).toContain('var nlLen = Number(nlRange.length)');
    expect(jxaSource).not.toContain('kCGNullWindowID');
    expect(jxaSource).not.toContain('CFArrayGetValueAtIndex');
    expect(jxaSource).toContain('ObjC.unwrap(entries[j])');
    expect(jxaSource).toContain('AXUIElementSetMessagingTimeout');
    expect(jxaSource).toMatch(/['"]AXUIElementSetMessagingTimeout['"]\s*,\s*\[\s*['"]int['"]\s*,\s*\[\s*['"]id['"]\s*,\s*['"]float['"]\s*\]\s*\]/);
    expect(jxaSource).toContain("['CFCopyDescription', ['id', ['id']]]");
    expect(jxaSource).toContain("['AXIsProcessTrusted', ['bool', []]]");
    expect(jxaSource).toContain("['CGWindowListCopyWindowInfo', ['id', ['uint32', 'uint32']]]");
    expect(jxaSource).toContain("['CGEventKeyboardSetUnicodeString', ['void', ['id', 'uint64', 'void*']]]");
    expect(jxaSource).not.toMatch(/removeItemAtPathError\([^)]*,\s*null\s*\)/);
    expect(jxaSource).not.toMatch(/createFileAtPathContentsAttributes\([^)]*,\s*null\s*\)/);
    expect(jxaSource).not.toMatch(/contentsOfDirectoryAtPathError\([^)]*,\s*null\s*\)/);

    // 后台定向投递（CGEventPostToPid + CGEventSetLocation + int32 EventSource + open -g）绑定守卫：
    expect(jxaSource).toContain("['CGEventPostToPid', ['void', ['int', 'id']]]");
    expect(jxaSource).toContain("['CGEventSetLocation', ['void', ['id', 'CGPoint']]]");
    expect(jxaSource).toContain("['CGEventSourceCreate', ['id', ['int32']]]");
  });

  it('Windows DesktopSidecar.cs 后台模式关键路径回归守卫（Invoke 调用、客户区下钻、双击序列、热键修饰键、ScrollPattern、后台 launch）', () => {
    const csSource = readFileSync(CS_SIDECAR, 'utf8');

    // 1. UIA 单击级联抽成唯一真源，命中 InvokePattern 必须真正调用 inv.Invoke()，且前后台 Click 均复用它
    const uiaCascade = extractCsMethodBlock(
      csSource,
      'private static string TryUiaClickPattern(',
      'private static object Click(',
    );
    expect(uiaCascade).toMatch(/if\s*\(\s*inv\s*!=\s*null\s*\)\s*\{\s*inv\.Invoke\(\);/);
    expect(uiaCascade).toContain('tog.Toggle()');
    expect(uiaCascade).toContain('sel.Select()');
    expect(uiaCascade).toContain('exp.Expand()');
    const clickBlock = extractCsMethodBlock(csSource, 'private static object Click(', 'private static object ClickBg(');
    const clickBgBlock = extractCsMethodBlock(csSource, 'private static object ClickBg(', 'private static void ScreenToClientAny(');
    expect(clickBlock).toContain('TryUiaClickPattern(');
    expect(clickBgBlock).toContain('TryUiaClickPattern(');

    // 2. ResolveWindowPoint 必须传父窗口客户区坐标 cur 给 ChildWindowFromPointEx（严禁传 screen 屏幕坐标）
    const resolveBlock = extractCsMethodBlock(
      csSource,
      'private static void ResolveWindowPoint(',
      'private static void EnsureClientPoint(',
    );
    expect(resolveBlock).toContain('ChildWindowFromPointEx(child, cur, CWP_SKIPINVISIBLE | CWP_SKIPTRANSPARENT)');
    expect(resolveBlock).toContain('ClientToScreen(child, ref pt)');
    expect(resolveBlock).toContain('ScreenToClient(next, ref pt)');
    expect(resolveBlock).not.toContain('ChildWindowFromPointEx(child, screen');

    // 3. PostClick 双击分支必须严格发 DOWN→UP→DBLCLK→UP 并立即 return，不多发前置单击
    const postClickBlock = extractCsMethodBlock(
      csSource,
      'private static void PostClick(',
      'private static void PostKey(',
    );
    expect(postClickBlock).toMatch(/if\s*\(\s*count\s*>=\s*2\s*\)\s*\{[\s\S]*?WM_LBUTTONDOWN[\s\S]*?WM_LBUTTONUP[\s\S]*?WM_LBUTTONDBLCLK[\s\S]*?WM_LBUTTONUP[\s\S]*?return;/);
    expect(postClickBlock).not.toContain('for (int i = 0; i < count; i++)');

    // 4. HotkeyBg 修饰键必须调用 PostKeyDown（不可调用 PostKey 提前抬起）
    const hotkeyBgBlock = extractCsMethodBlock(
      csSource,
      'private static object HotkeyBg(',
      'private const int ModCtrl',
    );
    expect(hotkeyBgBlock).toContain('PostKeyDown(hwnd, VK_LCONTROL)');
    expect(hotkeyBgBlock).toContain('PostKeyDown(hwnd, VK_LMENU)');
    expect(hotkeyBgBlock).toContain('PostKeyDown(hwnd, VK_LSHIFT)');
    expect(hotkeyBgBlock).toContain('PostKeyDown(hwnd, VK_LWIN)');
    expect(hotkeyBgBlock).not.toContain('PostKey(hwnd, VK_LCONTROL)');
    expect(hotkeyBgBlock).not.toContain('PostKey(hwnd, VK_LMENU)');
    expect(hotkeyBgBlock).not.toContain('PostKey(hwnd, VK_LSHIFT)');
    expect(hotkeyBgBlock).not.toContain('PostKey(hwnd, VK_LWIN)');

    // 5. Scroll 后台支持 ScrollPattern 与目标屏幕坐标（不再硬编码窗口原点 (0,0)）
    const scrollBlock = extractCsMethodBlock(
      csSource,
      'private static object Scroll(',
      'private static object Hotkey(',
    );
    expect(scrollBlock).toContain('ScrollPattern.Pattern');
    expect(scrollBlock).toContain('sp.ScrollVertical(');
    expect(scrollBlock).toContain('screenPt = client;');
    expect(scrollBlock).toContain('ClientToScreen(hwnd, ref screenPt)');

    // 6. Launch 后台分支走 ShellExecuteEx + SW_SHOWNOACTIVATE 并释放 hProcess
    const launchBlock = extractCsMethodBlock(
      csSource,
      'private static object Launch(',
      'private static string ResolveAppByName(',
    );
    expect(launchBlock).toContain('ShellExecuteEx(ref sei)');
    expect(launchBlock).toContain('nShow = SW_SHOWNOACTIVATE');
    expect(launchBlock).toContain('CloseHandle(sei.hProcess)');
  });

  it('Linux DesktopSidecar.py AT-SPI 单击支持 toggle 语义动作且前后台均不触发 xdotool', () => {
    const out = runPySidecar<string>(`
class FakeAction:
    nActions = 1
    def __init__(self):
        self.invoked = []
    def getName(self, i):
        return "toggle"
    def doAction(self, i):
        self.invoked.append(i)
        return True

class FakeNode:
    def __init__(self):
        self.act = FakeAction()
    def queryAction(self):
        return self.act

n1 = FakeNode()
mod._id_map[7] = n1
results.append(mod.click({"id": 7}, 1, False))
results.append(mod.click({"id": 7, "bg": True}, 1, False))
results.append(len(n1.act.invoked))
`);
    expect(out.calls).toEqual([]);
    expect(out.results).toEqual(['toggle id=7', 'bg toggle id=7', 2]);
  });

  it('macOS DesktopSidecar.js 后台模式通过 CGEventPostToPid / AX / open -g 执行且绝不调用全局 CGEventPost 或覆写剪贴板', () => {
    const jxaSource = readFileSync(JXA_SIDECAR, 'utf8');
    const strippedShebang = jxaSource.startsWith('#!') ? jxaSource.slice(jxaSource.indexOf('\n') + 1) : jxaSource;

    const hidPosts: Array<{ tap: number; evt: Record<string, unknown> }> = [];
    const pidPosts: Array<{ pid: number; evt: Record<string, unknown> }> = [];
    const axActionsPerformed: Array<{ id: string; action: string }> = [];
    const axAttrsWritten: Array<{ id: string; attr: string; value: unknown }> = [];
    const openCalls: Array<{ path: string; args: string[] }> = [];
    let pasteboardTouched = false;

    const wrap = (raw: unknown): Record<string, unknown> => {
      if (raw === null || raw === undefined) return { __nil: true };
      return {
        __raw: raw,
        dataUsingEncoding: () => ({ bytes: String(raw), length: String(raw).length }),
      };
    };
    const unwrap = (v: unknown): unknown =>
      v && typeof v === 'object' && '__raw' in (v as Record<string, unknown>)
        ? (v as { __raw: unknown }).__raw
        : v;
    const nsArray = (items: unknown[]) => ({
      __raw: items,
      count: items.length,
      objectAtIndex: (i: number) => items[i],
    });
    const nsDict = (obj: Record<string, unknown>) => ({
      objectForKey: (k: unknown) => {
        const key = String(unwrap(k));
        return key in obj ? obj[key] : null;
      },
    });

    const axBtn = {
      __id: 'btn1',
      AXRole: 'AXButton',
      AXTitle: 'Submit',
      AXPosition: { __desc: 'x:150 y:240' },
      AXSize: { __desc: 'w:80 h:30' },
      AXActions: ['AXPress'],
      AXChildren: [],
    };
    const axCanvas = {
      __id: 'canvas2',
      AXRole: 'AXTextField',
      AXTitle: 'Editor',
      AXPosition: { __desc: 'x:300 y:400' },
      AXSize: { __desc: 'w:200 h:40' },
      AXActions: [],
      AXChildren: [],
      acceptSelectedText: false,
    };
    const axInput = {
      __id: 'input3',
      AXRole: 'AXTextField',
      AXTitle: 'Search',
      AXPosition: { __desc: 'x:120 y:120' },
      AXSize: { __desc: 'w:160 h:24' },
      AXActions: [],
      AXChildren: [],
      acceptSelectedText: true,
    };
    const axWin = {
      __id: 'win101',
      AXTitle: 'Notes',
      AXMinimized: false,
      AXPosition: { __desc: 'x:100 y:200' },
      AXSize: { __desc: 'w:800 h:600' },
      AXChildren: [axBtn, axCanvas, axInput],
    };
    const appNode = { __id: 'app4242', AXWindows: [axWin] };

    const winDict = nsDict({
      kCGWindowLayer: wrap(0),
      kCGWindowNumber: wrap(101),
      kCGWindowOwnerPID: wrap(4242),
      kCGWindowBounds: nsDict({ X: wrap(100), Y: wrap(200), Width: wrap(800), Height: wrap(600) }),
      kCGWindowName: wrap('Notes'),
      kCGWindowOwnerName: wrap('Notes'),
      kCGWindowIsOnscreen: wrap(1),
    });

    const $ = Object.assign(
      (v?: unknown) => wrap(v),
      {
        NSDate: { get date() { return { timeIntervalSince1970: Date.now() / 1000 }; } },
        NSThread: { sleepForTimeInterval: () => {} },
        NSUUID: { get UUID() { return { UUIDString: wrap('test-uuid') }; } },
        NSTemporaryDirectory: () => wrap('/tmp'),
        NSHomeDirectory: () => wrap('/Users/test'),
        NSUTF8StringEncoding: 4,
        NSUTF16LittleEndianStringEncoding: 10,
        NSFileHandle: {
          fileHandleWithStandardInput: { availableData: { length: 0 } },
          fileHandleWithStandardOutput: { writeData: () => {} },
          fileHandleWithNullDevice: {},
          fileHandleForWritingAtPath: () => ({ closeFile: undefined }),
        },
        NSMutableData: { data: { length: 0, appendData: () => {} }, dataWithLength: () => ({}) },
        NSData: { data: {}, dataWithContentsOfFile: () => ({ length: 0 }) },
        NSString: { alloc: { initWithDataEncoding: () => wrap('') } },
        NSFileManager: {
          defaultManager: {
            createFileAtPathContentsAttributes: () => true,
            removeItemAtPathError: () => true,
            fileExistsAtPath: () => true,
          },
        },
        NSTask: {
          alloc: {
            get init() {
              const task: Record<string, unknown> = {
                launchPath: '',
                arguments: [],
                isRunning: false,
                terminationStatus: 0,
                processIdentifier: 9999,
                get launch() {
                  openCalls.push({
                    path: String(unwrap(task.launchPath)),
                    args: (unwrap(task.arguments) as unknown[]).map((a) => String(unwrap(a))),
                  });
                  return undefined;
                },
                get waitUntilExit() { return undefined; },
              };
              return task;
            },
          },
        },
        NSPasteboard: {
          generalPasteboard: {
            get pasteboardItems() { pasteboardTouched = true; return nsArray([]); },
            stringForType: () => { pasteboardTouched = true; return ''; },
            get clearContents() { pasteboardTouched = true; return undefined; },
            setStringForType: () => { pasteboardTouched = true; return true; },
          },
        },
        NSWorkspace: {
          sharedWorkspace: {
            frontmostApplication: { processIdentifier: 4242 },
            runningApplications: nsArray([
              {
                processIdentifier: 4242,
                bundleIdentifier: wrap('com.apple.Notes'),
                activationPolicy: 0,
                localizedName: wrap('Notes'),
              },
            ]),
          },
        },
        kCGWindowListOptionAll: 0,
        kCGWindowListExcludeDesktopElements: 16,
        kCGEventSourceStateHIDSystemState: 1,
        kCGHIDEventTap: 0,
        kCGEventMouseMoved: 5,
        kCGEventLeftMouseDown: 1,
        kCGEventLeftMouseUp: 2,
        kCGEventRightMouseDown: 3,
        kCGEventRightMouseUp: 4,
        kCGMouseButtonLeft: 0,
        kCGMouseButtonRight: 1,
        kCGMouseEventClickState: 1,
        kCGScrollEventUnitLine: 1,
        kAXValueCGPointType: 1,
        kAXValueCGSizeType: 2,
        kCFBooleanTrue: true,
        kCFBooleanFalse: false,
        AXIsProcessTrusted: () => true,
        AXUIElementSetMessagingTimeout: () => 0,
        AXUIElementCreateApplication: () => appNode,
        AXUIElementCopyAttributeValue: (el: Record<string, unknown>, attr: unknown, out: unknown[]) => {
          const k = String(unwrap(attr));
          if (!(k in el)) return -25212;
          const v = el[k];
          out[0] = Array.isArray(v) ? nsArray(v) : wrap(v);
          return 0;
        },
        AXUIElementSetAttributeValue: (el: Record<string, unknown>, attr: unknown, val: unknown) => {
          const k = String(unwrap(attr));
          axAttrsWritten.push({ id: String(el.__id), attr: k, value: unwrap(val) });
          if (k === 'AXSelectedText') return el.acceptSelectedText ? 0 : -25205;
          return 0;
        },
        AXUIElementCopyActionNames: (el: Record<string, unknown>, out: unknown[]) => {
          out[0] = nsArray(((el.AXActions as string[]) ?? []).map((a) => wrap(a)));
          return 0;
        },
        AXUIElementPerformAction: (el: Record<string, unknown>, action: unknown) => {
          const a = String(unwrap(action));
          axActionsPerformed.push({ id: String(el.__id), action: a });
          return 0;
        },
        AXValueGetValue: () => false,
        CFCopyDescription: (v: unknown) => wrap((unwrap(v) as { __desc?: string })?.__desc ?? ''),
        CGWindowListCopyWindowInfo: () => nsArray([winDict]),
        CGPointMake: (x: number, y: number) => ({ x, y }),
        CGEventSourceCreate: (stateId: number) => ({ kind: 'src', stateId }),
        CGEventCreateMouseEvent: (src: unknown, type: number, pt: unknown, button: number) => ({
          kind: 'mouse',
          src,
          type,
          pt,
          button,
          fields: {} as Record<number, number>,
        }),
        CGEventCreateKeyboardEvent: (src: unknown, vk: number, keyDown: boolean) => ({
          kind: 'key',
          src,
          vk,
          keyDown,
          flags: 0,
          unicode: null as string | null,
          fields: {} as Record<number, number>,
        }),
        CGEventCreateScrollWheelEvent2: (src: unknown, unit: number, count: number, wheel1: number) => ({
          kind: 'scroll',
          src,
          unit,
          count,
          wheel1,
          pt: null as unknown,
          fields: {} as Record<number, number>,
        }),
        CGEventKeyboardSetUnicodeString: (evt: Record<string, unknown>, _len: number, bytes: unknown) => {
          evt.unicode = bytes;
        },
        CGEventSetFlags: (evt: Record<string, unknown>, flags: number) => {
          evt.flags = flags;
        },
        CGEventSetIntegerValueField: (evt: { fields: Record<number, number> }, field: number, val: number) => {
          evt.fields[field] = val;
        },
        CGEventSetLocation: (evt: Record<string, unknown>, pt: unknown) => {
          evt.pt = pt;
        },
        CGEventPost: (tap: number, evt: Record<string, unknown>) => {
          hidPosts.push({ tap, evt });
        },
        CGEventPostToPid: (pid: number, evt: Record<string, unknown>) => {
          pidPosts.push({ pid, evt });
        },
      },
    );

    const sandbox: Record<string, unknown> = {
      $,
      ObjC: {
        import: () => {},
        bindFunction: () => {},
        unwrap,
        deepUnwrap: (v: unknown) => {
          const u = unwrap(v);
          return Array.isArray(u) ? u.map(unwrap) : u;
        },
      },
      Ref: () => [],
    };
    const ctx = vm.createContext(sandbox);
    new vm.Script(strippedShebang, { filename: 'DesktopSidecar.js' }).runInContext(ctx);
    const dispatch = ctx.dispatch as (method: string, params: Record<string, unknown>) => unknown;

    // 1. tree 填充 _idMap（含 pid + windowHandle）
    const treeText = String(dispatch('get_tree', {}));
    expect(treeText).toContain('1|Notes|Button|Submit|150,240,80,30|');
    expect(treeText).toContain('2|Notes|Edit|Editor|300,400,200,40|');
    expect(treeText).toContain('3|Notes|Edit|Search|120,120,160,24|');

    // 2. click(id=1, bg) 优先 AXPress，不动 CGEvent
    expect(dispatch('click', { id: 1, bg: true })).toBe('bg press id=1');
    expect(axActionsPerformed).toEqual([{ id: 'btn1', action: 'AXPress' }]);
    expect(pidPosts).toHaveLength(0);

    // 3. click(id=2, bg) 无 AXAction → 回落 CGEventPostToPid（中心点 400,420，带窗口字段 91/92=101）
    expect(dispatch('click', { id: 2, bg: true })).toBe('bg posted click id=2 (400,420)');
    expect(pidPosts).toHaveLength(2);
    expect(pidPosts[0]).toMatchObject({
      pid: 4242,
      evt: { kind: 'mouse', type: 1, pt: { x: 400, y: 420 }, fields: { 41: 4242, 91: 101, 92: 101, 1: 1 } },
    });

    // 4. double_click(handle=101, wx=40, wy=30, bg) → 全局 (140,230) clickState 1→2
    pidPosts.length = 0;
    expect(dispatch('double_click', { handle: 101, wx: 40, wy: 30, bg: true })).toContain('(140,230)');
    expect(pidPosts).toHaveLength(4);
    expect(pidPosts.map((p) => (p.evt.fields as Record<number, number>)[1])).toEqual([1, 1, 2, 2]);
    expect(pidPosts[0]!.evt.pt).toEqual({ x: 140, y: 230 });

    // 5. right_click(handle=101, wx=50, wy=60, bg) → RightMouseDown/Up
    pidPosts.length = 0;
    expect(dispatch('right_click', { handle: 101, wx: 50, wy: 60, bg: true })).toContain('(150,260)');
    expect(pidPosts.map((p) => p.evt.type)).toEqual([3, 4]);

    // 6. type(id=3, bg) AXSelectedText 成功时不发 CGEvent
    pidPosts.length = 0;
    expect(dispatch('type', { id: 3, text: 'hello', bg: true })).toBe('bg text inserted id=3（5 字符）');
    expect(pidPosts).toHaveLength(0);

    // 7. type(handle=101, wx=20, wy=15, text='hi\n', bg) → 定向点击 + 定向 Unicode + Enter（不碰剪贴板）
    pidPosts.length = 0;
    expect(dispatch('type', { handle: 101, wx: 20, wy: 15, text: 'hi\n', bg: true })).toContain('bg posted 3 chars');
    expect(pidPosts.some((p) => p.evt.kind === 'mouse' && (p.evt.pt as { x: number; y: number }).x === 120)).toBe(true);
    expect(pidPosts.some((p) => p.evt.kind === 'key' && p.evt.unicode === 'hi')).toBe(true);
    expect(pidPosts.some((p) => p.evt.kind === 'key' && p.evt.vk === 0x24)).toBe(true);

    // 8. scroll(handle=101, wx=60, wy=80, delta=-240, bg) → CGEventSetLocation(160,280) + 2 拍滚轮
    pidPosts.length = 0;
    expect(dispatch('scroll', { handle: 101, wx: 60, wy: 80, delta: -240, bg: true })).toContain('delta=-240');
    expect(pidPosts).toHaveLength(2);
    expect(pidPosts[0]).toMatchObject({
      pid: 4242,
      evt: { kind: 'scroll', wheel1: -1, pt: { x: 160, y: 280 }, fields: { 41: 4242, 91: 101, 92: 101 } },
    });

    // 9. scroll(id=2, delta=120, bg) → 元素中心点 (400,420)
    pidPosts.length = 0;
    expect(dispatch('scroll', { id: 2, delta: 120, bg: true })).toBe('bg posted wheel delta=120 → id=2');
    expect(pidPosts[0]!.evt.pt).toEqual({ x: 400, y: 420 });

    // 10. hotkey(handle=101, keys='cmd+a', bg) → CGEventPostToPid(4242) with cmd flag
    pidPosts.length = 0;
    expect(dispatch('hotkey', { handle: 101, keys: 'cmd+a', bg: true })).toContain('bg posted hotkey cmd+a');
    expect(pidPosts).toHaveLength(2);
    expect(pidPosts[0]).toMatchObject({ pid: 4242, evt: { kind: 'key', vk: 0x00, keyDown: true, flags: 0x00100000 } });

    // 11. launch .app 后台带 -g，前台不带 -g
    dispatch('launch', { path: '/Applications/TextEdit.app', bg: true });
    dispatch('launch', { path: '/Applications/TextEdit.app' });
    expect(openCalls).toEqual([
      { path: '/usr/bin/open', args: ['-g', '-a', '/Applications/TextEdit.app'] },
      { path: '/usr/bin/open', args: ['-a', '/Applications/TextEdit.app'] },
    ]);

    // 12. 越界坐标拒绝
    expect(() => dispatch('click', { handle: 101, wx: 800, wy: 10, bg: true })).toThrow('坐标在窗口客户区外');

    // 关键不变量：全程后台操作 0 次全局 HID 注入、0 次剪贴板覆写、0 次 AXValue 整值覆盖
    expect(hidPosts).toEqual([]);
    expect(pasteboardTouched).toBe(false);
    expect(axAttrsWritten.some((w) => w.attr === 'AXValue')).toBe(false);
  });

  it.runIf(process.platform === 'darwin')(
    'macOS-only 冒烟：osascript 启动 DesktopSidecar.js 并连发 3 条 get_screen_size 全部返回有效 JSON',
    () => {
      const payload = [
        JSON.stringify({ id: 1, method: 'get_screen_size' }),
        JSON.stringify({ id: 2, method: 'get_screen_size' }),
        JSON.stringify({ id: 3, method: 'get_screen_size' }),
      ].join('\n') + '\n';
      const proc = spawnSync('osascript', ['-l', 'JavaScript', JXA_SIDECAR], {
        input: payload,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(proc.status, `osascript stderr: ${proc.stderr}`).toBe(0);
      const lines = proc.stdout.trim().split(/\r?\n/).filter(Boolean);
      expect(lines).toHaveLength(3);
      for (const [idx, line] of lines.entries()) {
        const parsed = JSON.parse(line) as { id?: number; result?: { width?: number; height?: number }; error?: unknown };
        expect(parsed.id).toBe(idx + 1);
        expect(parsed.error).toBeUndefined();
        expect(parsed.result?.width).toBeGreaterThan(0);
        expect(parsed.result?.height).toBeGreaterThan(0);
      }
    },
  );
});
