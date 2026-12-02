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
