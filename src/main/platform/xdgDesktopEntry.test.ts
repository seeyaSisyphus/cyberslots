// @vitest-environment node
/**
 * xdgDesktopEntry —— Desktop Entry 语法层守卫（Linux 右键菜单后端的公共地基）。
 *
 * 钉住四类「错了就静默失效」的事：
 *  1. **保序 round-trip**：解析→序列化必须保住用户手写的段与键（只增删我们那几项）；
 *  2. **Exec 两层转义**：含空格/引号/`$`/反引号/反斜杠的路径写进 GKeyFile 后必须能被
 *     反解回原值（GLib 先做 GKeyFile 层反转义，再交给 `g_shell_parse_argv`）；
 *  3. **`Actions=` 列表增删**：加动作幂等、摘动作不留 `Actions=` 空值；
 *  4. **动作 id 合法**：Desktop Entry 规范对段名字符集有约束（`^[A-Za-z0-9-]+$`），
 *     派生 id 必须只用十六进制（否则整份 .desktop 被 GLib 拒绝加载）。
 *
 * 变异自检（写完实跑）：①`escapeGKeyFileExecArg` 去掉反斜杠翻倍 → 反解用例转红；
 * ②`withoutAction` 摘到空时仍写空值 → 「不留空 Actions=」转红；③`stableActionId` 换成
 * 带下划线/点的拼法 → id 字符合法性用例转红；④`parseDesktopEntry` 改成后写覆盖前写
 * 之外的键序 → round-trip 用例转红。
 */
import { describe, expect, it } from 'vitest';

import {
  buildGKeyFileExecLine,
  escapeGKeyFileExecArg,
  getSectionValue,
  isGKeyFileSafe,
  parseDesktopEntry,
  parseGKeyFileExecArgs,
  parseListValue,
  parseShellArgs,
  quoteExecArg,
  removeSection,
  serializeDesktopEntry,
  serializeListValue,
  setSectionValue,
  stableActionId,
  withAction,
  withoutAction,
} from './xdgDesktopEntry';

describe('xdgDesktopEntry · Exec 转义', () => {
  const paths = [
    '/home/u/Apps/CyberSlots-0.1.0-linux-x86_64.AppImage',
    '/home/u/My Apps/CyberSlots.AppImage',
    "/home/u/it's here/CyberSlots.AppImage",
    '/home/u/quote"d/CyberSlots.AppImage',
    '/home/u/dollar$/CyberSlots.AppImage',
    '/home/u/back`tick/CyberSlots.AppImage',
    '/home/u/back\\slash/CyberSlots.AppImage',
  ];

  it('含保留字符的路径加双引号并转义引号内特殊字符', () => {
    expect(quoteExecArg('/home/u/plain/App')).toBe('/home/u/plain/App');
    expect(quoteExecArg('/home/u/My Apps/App')).toBe('"/home/u/My Apps/App"');
    expect(quoteExecArg('/a/b$c')).toBe('"/a/b\\$c"');
  });

  it('round-trip：两层转义后的 Exec 行必须能反解回原 argv', () => {
    const argv = ['/home/u/My Apps/CyberSlots.AppImage', '--no-sandbox', '%f'];
    const line = buildGKeyFileExecLine(argv);
    expect(parseGKeyFileExecArgs(line)).toEqual(argv);
  });

  it('round-trip：六类特殊字符逐字还原', () => {
    const argv = paths;
    const line = buildGKeyFileExecLine(argv);
    expect(parseGKeyFileExecArgs(line)).toEqual(argv);
    // 每个参数单独转义后也必须能反解（含 `%f` 字段码混排）。
    for (const p of paths) {
      expect(parseGKeyFileExecArgs(escapeGKeyFileExecArg(p))).toEqual([p]);
    }
  });

  it('GKeyFile 层只允许 `\\\\`：其它反斜杠转义会让整条条目加载失败', () => {
    expect(isGKeyFileSafe(buildGKeyFileExecLine(paths))).toBe(true);
    // 单层（未翻倍）写法在 GLib 下是硬错误 —— 这正是必须两层叠加的原因。
    expect(isGKeyFileSafe('Exec=/a/My\\ App/App')).toBe(false);
  });

  it('shell 分词（Thunar command）与 GKeyFile 反解在常见路径上一致', () => {
    expect(parseShellArgs("'/home/u/My Apps/App' --no-sandbox '%f'")).toEqual([
      '/home/u/My Apps/App',
      '--no-sandbox',
      '%f',
    ]);
    expect(parseShellArgs(`'/home/u/it'\\''s here/App' %f`)).toEqual(["/home/u/it's here/App", '%f']);
  });
});

describe('xdgDesktopEntry · 文档模型', () => {
  const sample = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=CyberSlots',
    'Exec=/opt/cyber/CyberSlots',
    '',
    '[Desktop Action other]',
    'Name=Other',
    'Exec=/bin/true',
    '',
  ].join('\n');

  it('解析保序、后写覆盖先写', () => {
    // 后写覆盖先写（重复键）；无主键区（段名前）应被忽略而不是挂到某个段上。
    const doc = parseDesktopEntry(`${sample}Name=Last\n`.replace('Exec=/opt/cyber/CyberSlots', 'Exec=/opt/cyber/CyberSlots\nName=Last'));
    expect(getSectionValue(doc, 'Desktop Entry', 'Name')).toBe('Last');
    expect([...doc.sections.keys()]).toEqual(['Desktop Entry', 'Desktop Action other']);
    // 段名前的无主键单独留存在 preamble（不挂到任何段上），round-trip 原样保留。
    const withPreamble = parseDesktopEntry('# c\nStray=1\n[Desktop Entry]\nName=X\n');
    expect(withPreamble.preamble).toEqual([['Stray', '1']]);
    expect(serializeDesktopEntry(withPreamble)).toContain('Stray=1');
  });

  it('round-trip 不丢用户手写的段与键', () => {
    const doc = parseDesktopEntry(sample);
    setSectionValue(doc, 'Desktop Entry', 'Actions', 'OpenWithCyberSlots-1;');
    const out = serializeDesktopEntry(doc);
    const again = parseDesktopEntry(out);
    expect(getSectionValue(again, 'Desktop Entry', 'Exec')).toBe('/opt/cyber/CyberSlots');
    expect(getSectionValue(again, 'Desktop Entry', 'Actions')).toBe('OpenWithCyberSlots-1;');
    expect(getSectionValue(again, 'Desktop Action other', 'Exec')).toBe('/bin/true');
  });

  it('Actions 列表增删：幂等、摘到空则删键', () => {
    const doc = parseDesktopEntry(sample);
    withAction(doc, 'Desktop Entry', 'A-1');
    withAction(doc, 'Desktop Entry', 'A-1');
    withAction(doc, 'Desktop Entry', 'A-2');
    expect(getSectionValue(doc, 'Desktop Entry', 'Actions')).toBe('A-1;A-2;');
    withoutAction(doc, 'Desktop Entry', 'A-1');
    expect(getSectionValue(doc, 'Desktop Entry', 'Actions')).toBe('A-2;');
    withoutAction(doc, 'Desktop Entry', 'A-2');
    expect(getSectionValue(doc, 'Desktop Entry', 'Actions')).toBeUndefined();
    // 键被真正摘掉，而不是留一个空值（空 `Actions=` 会被 GLib 当成一个空动作名）。
    expect(serializeDesktopEntry(doc)).not.toContain('Actions=');
  });

  it('段删除与列表取值', () => {
    const doc = parseDesktopEntry(sample);
    removeSection(doc, 'Desktop Action other');
    expect(doc.sections.has('Desktop Action other')).toBe(false);
    expect(parseListValue('a;b,')).toEqual(['a', 'b']);
    expect(serializeListValue([])).toBe('');
  });

  it('动作 id 只含规范允许字符（否则 GLib 拒绝加载整份 .desktop）', () => {
    const id = stableActionId('OpenWithCyberSlots', '/home/u/My Apps/CyberSlots-0.1.0.AppImage');
    expect(id).toMatch(/^[A-Za-z0-9-]+$/);
    // 同一路径必须稳定（跨次启动/自愈对账要靠它）。
    expect(stableActionId('OpenWithCyberSlots', 'x')).toBe(stableActionId('OpenWithCyberSlots', 'x'));
    expect(stableActionId('OpenWithCyberSlots', 'x')).not.toBe(stableActionId('OpenWithCyberSlots', 'y'));
  });
});
