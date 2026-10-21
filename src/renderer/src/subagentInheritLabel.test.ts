/**
 * 子代理「不覆盖」标签契约回归测试（subagentInheritLabel）。
 *
 * 背景（2026-09-16 用户实拍）：omp 会话从 gemini 运行时切到 deepseek 后派发的
 * scout 子代理仍跑 gemini。根因是 omp 的 scout/sonic frontmatter 写的是角色别名
 * `@smol`（reviewer = `@slow`），经 settings.modelRoles 展开 —— 未单独配置
 * smol/slow 时回落 modelRoles.default，而该值只在**进程启动时**由 `--model` 写入；
 * 运行时切模型走 ACP setSessionConfigOption，不写 modelRoles。于是这三个角色根本
 * 不跟随当前主模型（只有 task/`@task` 与无 frontmatter 的 security-reviewer 跟随）。
 * 此前 UI 一律显示「跟随主线程」，把不跟随的角色也说成跟随 —— 本测试锁住「如实点名
 * 档位」这一契约，防止文案退回。
 *
 * 注：断言「档位别名必须出现」而非具体措辞（措辞可再润色），也不 pin UI 文案原文。
 */
// @vitest-environment jsdom
// 需要 jsdom：i18n.ts 传递依赖 store/logger，模块级访问 window。

import { describe, expect, it } from 'vitest';

import { BUILTIN_ROLE_INHERIT_PATTERN } from '@shared/subagentPresets';

import { subagentInheritLabel } from './i18n';

const t = (key: string, params?: Record<string, string | number>): string =>
  params ? key + ':' + JSON.stringify(params) : key;

describe('subagentInheritLabel', () => {
  it('omp-rpc 非跟随角色点名其真实档位', () => {
    expect(subagentInheritLabel(t, 'omp-rpc', 'scout')).toContain('@smol');
    expect(subagentInheritLabel(t, 'omp-rpc', 'sonic')).toContain('@smol');
    expect(subagentInheritLabel(t, 'omp-rpc', 'reviewer')).toContain('@slow');
  });

  it('真跟随主模型的角色不虚构档位', () => {
    // task frontmatter = `@task`、security-reviewer 无 frontmatter —— 二者跟随当前主模型。
    expect(subagentInheritLabel(t, 'omp-rpc', 'task')).toBe('subagentFollowMain');
    expect(subagentInheritLabel(t, 'omp-rpc', 'security-reviewer')).toBe('subagentFollowMain');
  });

  it('无档位表的引擎一律回落到通用标签', () => {
    expect(subagentInheritLabel(t, 'claude', 'explorer')).toBe('subagentFollowMain');
    expect(subagentInheritLabel(t, 'codex', 'worker')).toBe('subagentFollowMain');
    expect(subagentInheritLabel(t, undefined, 'scout')).toBe('subagentFollowMain');
  });

  it('档位表只登记真正落别名的角色（task/security-reviewer 不得入表）', () => {
    const omp = BUILTIN_ROLE_INHERIT_PATTERN['omp-rpc'] ?? {};
    expect(Object.keys(omp).sort()).toEqual(['reviewer', 'scout', 'sonic']);
  });
});
