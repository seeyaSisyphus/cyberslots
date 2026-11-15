/**
 * sessionPolicy 单测：赛马角色 / 普通会话 / sidechat 分支三组语义钉板。
 *
 * 这些布尔位是 SessionManager 生命周期分支的唯一真源（重试 / 挂起 / 归档 /
 * 迁移 / 无人值守 / 用量归并 / 家族挂接）；任何一位翻转都会直接改变真实会话
 * 行为，故逐位断言整个对象，禁止只挑一两个字段。
 *
 * 另附一条生产接线守卫：SessionManager 必须经 `policyOf` 消费本模块，且旧的
 * 内联 `raceId` 策略分支不得复活（契约 202「禁止半迁移」）。
 */
import { describe, expect, it } from 'vitest';

import { sessionPolicyFor, type SessionPolicy } from './sessionPolicy';

/** 普通会话：全部放行。 */
const ORDINARY: SessionPolicy = {
  hidden: false,
  unattended: false,
  retryable: true,
  suspendable: true,
  archivable: true,
  worktreeMigratable: true,
  usageRollupExcluded: false,
  familyLinked: false,
};

/** 赛马角色会话：隐藏 + 无人值守 + 生命周期收口 + 归并排除 + 家族挂接。 */
const RACE_ROLE: SessionPolicy = {
  hidden: true,
  unattended: true,
  retryable: false,
  suspendable: false,
  archivable: false,
  worktreeMigratable: false,
  usageRollupExcluded: true,
  familyLinked: true,
};

describe('sessionPolicyFor', () => {
  it('普通会话：可见、可重试、可挂起、可归档、可迁移、计入归并、不挂家族', () => {
    expect(sessionPolicyFor({})).toEqual(ORDINARY);
    // 显式 undefined 与缺省同义。
    expect(sessionPolicyFor({ raceId: undefined, sidechat: undefined })).toEqual(ORDINARY);
    // sidechat=false 不是「sidechat 分支」：不得连带关闭挂起。
    expect(sessionPolicyFor({ sidechat: false })).toEqual(ORDINARY);
    // raceId 空串不等于「存在」：仍按普通会话处理（与旧内联判断的真值口径一致）。
    expect(sessionPolicyFor({ raceId: '' })).toEqual(ORDINARY);
  });

  it('赛马角色会话：隐藏 + 无人值守 + 禁重试/挂起/归档/迁移 + 归并排除 + 家族挂接', () => {
    expect(sessionPolicyFor({ raceId: 'race-1' })).toEqual(RACE_ROLE);
  });

  it('sidechat 分支：可见但不参与挂起，其余与普通会话一致', () => {
    expect(sessionPolicyFor({ sidechat: true })).toEqual({ ...ORDINARY, suspendable: false });
  });

  it('赛马角色 + sidechat：以赛马角色语义为准（挂起仍不可用）', () => {
    expect(sessionPolicyFor({ raceId: 'race-2', sidechat: true })).toEqual(RACE_ROLE);
  });

  it('xagent 派生会话：隐藏/禁重试挂起归档迁移/归并排除/家族挂接，但 unattended=false（审批透传宿主）', () => {
    expect(sessionPolicyFor({ derivedKind: 'xagent' })).toEqual({
      ...RACE_ROLE,
      unattended: false,
    });
  });
});

/** 生产接线（`?raw` 源码导入）：shared 纯净性门禁禁止 node:fs，故走 vitest/Vite
 *  的 `import.meta.glob`；类型由 `@ts-expect-error` 局部说明（与 sidechat.test.ts 同法）。 */
// @ts-expect-error vite/client 类型不在 tsconfig.node 的 types 中；vitest 运行时提供 import.meta.glob
const SESSION_MANAGER = import.meta.glob('/src/main/engine/SessionManager.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('SessionManager 接线（策略型分支收口）', () => {
  it('★ 策略型分支经 policyOf 消费本模块，旧的内联 raceId 分支不得复活', () => {
    const src = SESSION_MANAGER['/src/main/engine/SessionManager.ts'];
    if (src === undefined) throw new Error('?raw 源码导入失败：/src/main/engine/SessionManager.ts');
    // 唯一入口 + 委托：任一被删掉都说明接线断回内联判断。
    expect(src).toContain('private policyOf(');
    expect(src).toContain('sessionPolicyFor(meta)');
    // 逐条钉死旧策略分支（这些字符串一旦重新出现，本用例即红）。
    for (const legacy of [
      'if (s.meta.raceId) return false;',
      'if (s.meta.raceId || s.meta.archived)',
      'if (s.meta.raceId || s.meta.sidechat)',
      'unattended: !!meta.raceId',
      'if (!meta || meta.raceId) return out;',
      'if (archived && s.meta.raceId)',
      "if (s.meta.raceId) throw new Error(L('赛马角色会话不支持隔离迁移'",
    ]) {
      expect(src, `旧策略分支仍在：${legacy}`).not.toContain(legacy);
    }
  });
});
