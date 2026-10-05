/**
 * workspaceName — 命名工作区显示名与空名兜底的特征化用例。
 *
 * 覆盖「两端 + 主进程同源」的三类风险：
 *  ① 自动名（顺序 / 分隔符 / 尾斜杠 / 磁盘根 / UNC / 中文）；
 *  ② 空名兜底判据（undefined / 空串 / 纯空白都必须回落自动名）；
 *  ③ 显式名不被改动（仅去首尾空白，内部空白与中文原样保留）。
 */

import { describe, expect, it } from 'vitest';

import { resolveWorkspaceName, workspaceDisplayName } from './workspaceName';

describe('workspaceDisplayName', () => {
  const cases: Array<[string[], string]> = [
    [[], ''],
    [['D:\\ai-agent\\cyberslots'], 'cyberslots'],
    [['D:\\ai-agent\\cyberslots', 'D:\\ai-agent\\mobile'], 'cyberslots + mobile'],
    // 顺序即目录添加顺序（首目录 = 新会话默认目录，语义上有意义，不得排序）
    [['D:\\b\\zeta', 'D:\\a\\alpha'], 'zeta + alpha'],
    // 尾分隔符剥离（Windows 正反斜杠通吃）
    [['D:\\a\\alpha\\', 'D:/b/beta/'], 'alpha + beta'],
    [['/usr/local/alpha', '/opt/beta'], 'alpha + beta'],
    // 磁盘根：尾分隔符剥离后取盘符（与全应用路径基名展示同口径，不留空标题）
    [['C:\\', 'D:\\'], 'C: + D:'],
    [['C:', 'D:'], 'C: + D:'],
    // POSIX 根
    [['/'], '/'],
    [['/', '/opt/beta'], '/ + beta'],
    // UNC
    [['\\\\server\\share\\alpha', '\\\\server\\share\\beta'], 'alpha + beta'],
    // 中文与特殊字符
    [['D:\\工作\\潜目录', 'D:\\项目\\赛博老虎机'], '潜目录 + 赛博老虎机'],
    [['D:\\a\\my project', 'D:\\a\\with-dash'], 'my project + with-dash'],
    // 深路径
    [['D:\\a\\b\\c\\d\\e\\leaf', 'D:\\x\\y'], 'leaf + y'],
  ];

  for (const [roots, expected] of cases) {
    it(`workspaceDisplayName(${JSON.stringify(roots)}) = ${JSON.stringify(expected)}`, () => {
      expect(workspaceDisplayName(roots)).toBe(expected);
    });
  }
});

describe('resolveWorkspaceName', () => {
  const roots = ['D:\\ai-agent\\cyberslots', 'D:\\ai-agent\\mobile'];

  it('留空（undefined / 空串 / 纯空白）一律回落目录集合自动名', () => {
    expect(resolveWorkspaceName(undefined, roots)).toBe('cyberslots + mobile');
    expect(resolveWorkspaceName('', roots)).toBe('cyberslots + mobile');
    expect(resolveWorkspaceName('   ', roots)).toBe('cyberslots + mobile');
    expect(resolveWorkspaceName('\t\n ', roots)).toBe('cyberslots + mobile');
  });

  it('显式名优先，仅去首尾空白（内部空白与中文原样保留）', () => {
    expect(resolveWorkspaceName('agents', roots)).toBe('agents');
    expect(resolveWorkspaceName('  agents  ', roots)).toBe('agents');
    expect(resolveWorkspaceName('my agents', roots)).toBe('my agents');
    expect(resolveWorkspaceName('赛博 老虎机', roots)).toBe('赛博 老虎机');
  });

  it('显式名不会因目录集合为空而丢字（两端弹窗与主进程同一答案）', () => {
    expect(resolveWorkspaceName('agents', [])).toBe('agents');
    expect(resolveWorkspaceName('', [])).toBe('');
  });
});
