/**
 * pack:dir 类型检查分级判据的回归守卫（见 `scripts/packdir-typecheck-tier.mjs`）。
 *
 * 为什么必须守：这条判据决定「tsc 报错要不要挡住开发自测产物的打包」。判松了会把产品代码的
 * 类型错误静默放行（产物可能真的坏），判紧了则退回「一条测试用例漏写类型 → pack:dir 整条被挡」
 * 的老毛病（2026-11-10 实测：并行会话新增的 mobile 测试 TS7006 拦住打包，而测试不进产物）。
 * 正反两侧都要有可失败锚点：测试文件降级、产品代码阻断、混合报错阻断、无定位全局报错阻断。
 */
import { describe, expect, it } from 'vitest';

import { classifyTypecheckFailure } from '../scripts/packdir-typecheck-tier.mjs';

describe('pack:dir 类型检查分级判据', () => {
  it('★ 报错全在测试文件 → 降级（真实 mobile TS7006 行）', () => {
    const verdict = classifyTypecheckFailure(
      "mobile/src/components/workspace/WorkspaceFilesSheet.resolve.test.tsx(196,19): error TS7006: Parameter 'params' implicitly has an 'any' type.",
    );
    expect(verdict.testOnly).toBe(true);
    expect(verdict.blocking).toEqual([]);
    expect(verdict.testErrors).toHaveLength(1);
  });

  it('★ 产品代码报错 → 阻断（不得被测试文件规则放行）', () => {
    const verdict = classifyTypecheckFailure(
      'src/main/engine/SessionManager.ts(10,3): error TS2322: Type string is not assignable to type number.',
    );
    expect(verdict.testOnly).toBe(false);
    expect(verdict.blocking).toHaveLength(1);
  });

  it('产品 + 测试混报 → 阻断（测试错误不得掩盖产品错误）', () => {
    const verdict = classifyTypecheckFailure(
      [
        'src/main/foo.ts(1,1): error TS2322: bad.',
        'src/main/foo.test.ts(2,2): error TS7006: implicit any.',
      ].join('\n'),
    );
    expect(verdict.testOnly).toBe(false);
    expect(verdict.testErrors).toHaveLength(1);
    expect(verdict.blocking).toHaveLength(1);
  });

  it('无定位的全局报错（tsconfig 冲突）→ 阻断', () => {
    const verdict = classifyTypecheckFailure("error TS5053: Option 'a' cannot be specified with option 'b'.");
    expect(verdict.testOnly).toBe(false);
    expect(verdict.blocking).toHaveLength(1);
  });

  it('认不出报错格式 / 无输出 → 不降级（宁可不放行）', () => {
    expect(classifyTypecheckFailure('npm ERR! boom\n').testOnly).toBe(false);
    expect(classifyTypecheckFailure('').hasErrors).toBe(false);
  });

  it('Windows 路径与 --pretty 颜色不破坏识别', () => {
    const windows = classifyTypecheckFailure('mobile\\src\\a.spec.tsx(3,4): error TS7006: implicit any.');
    expect(windows.testOnly).toBe(true);
    const colored = classifyTypecheckFailure(
      '\u001b[96mmobile/src/a.test.ts\u001b[0m(1,1): \u001b[91merror\u001b[0m TS7006: implicit any.',
    );
    expect(colored.testOnly).toBe(true);
  });
});
