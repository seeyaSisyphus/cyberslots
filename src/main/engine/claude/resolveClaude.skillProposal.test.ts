/**
 * resolveClaude × ProposeSkills 受控 env 透传回归锚点。
 *
 * 默认关闭。两个显式入口：
 *  - 用户自己设置 `CLAUDE_CODE_SKILL_PROPOSALS`：旧透传语义（② 仍须用户配置）；
 *  - 应用设置 `claudeSkillProposals=true`：注入 ①=1 + ②=local（用户已设则尊重），
 *    并剥掉继承标记（`CLAUDECODE` / `CLAUDE_CODE_CHILD_SESSION`）。
 * 用户显式关闭优先于应用设置；其余情况一个变量都不碰。
 */
import { describe, expect, it } from 'vitest';

import {
  applyClaudeSkillProposalPassthrough,
  isSkillProposalEnvOn,
  mergeClaudeEnv,
  pickSkillProposalEnv,
} from './resolveClaude';

function spawnEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin',
    CLAUDECODE: '1',
    CLAUDE_CODE_CHILD_SESSION: '1',
  };
}

describe('applyClaudeSkillProposalPassthrough', () => {
  it('未设置开关：不剥任何继承标记、也不注入任何变量（v1 不默认开启）', () => {
    const env = applyClaudeSkillProposalPassthrough(spawnEnv(), {});
    expect(env.CLAUDECODE).toBe('1');
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBe('1');
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBeUndefined();
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBeUndefined();
  });

  it('显式开启：透传开关、剥掉两个继承标记，其余 env 不动', () => {
    const env = applyClaudeSkillProposalPassthrough(spawnEnv(), { CLAUDE_CODE_SKILL_PROPOSALS: '1' });
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('1');
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBeUndefined();
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
  });

  it('开关与远端环境类型来自 settings.json（effectiveEnv 合并结果）同样生效', () => {
    const env = applyClaudeSkillProposalPassthrough(spawnEnv(), {
      CLAUDE_CODE_SKILL_PROPOSALS: 'true',
      CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: 'cse',
    });
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('true');
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBe('cse');
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
  });

  it('远端环境类型为空/空白：不伪造，开关照常透传（CLI 仍会关闭）', () => {
    const env = applyClaudeSkillProposalPassthrough(spawnEnv(), {
      CLAUDE_CODE_SKILL_PROPOSALS: '1',
      CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: '   ',
    });
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('1');
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBeUndefined();
  });

  it('假值（0/false/off/no/空串）视为未开启', () => {
    for (const value of ['0', 'false', 'off', 'no', '   ']) {
      const env = applyClaudeSkillProposalPassthrough(spawnEnv(), { CLAUDE_CODE_SKILL_PROPOSALS: value });
      expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBeUndefined();
      expect(env.CLAUDECODE).toBe('1');
      expect(env.CLAUDE_CODE_CHILD_SESSION).toBe('1');
    }
  });

  it('Windows 小写键同样被识别，并统一写成大写键', () => {
    const env = applyClaudeSkillProposalPassthrough(spawnEnv(), { claude_code_skill_proposals: '1' });
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('1');
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
  });

  it('应用设置开启：注入 1 + local，并剥掉继承标记', () => {
    const env = applyClaudeSkillProposalPassthrough(spawnEnv(), {}, true);
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('1');
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBe('local');
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
  });

  it('应用设置开启但用户显式关闭：不覆盖用户选择', () => {
    const env = applyClaudeSkillProposalPassthrough(spawnEnv(), { CLAUDE_CODE_SKILL_PROPOSALS: '0' }, true);
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBeUndefined();
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBeUndefined();
    expect(env.CLAUDECODE).toBe('1');
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBe('1');
  });

  it('用户显式关闭时，继承 spawnEnv 里已有的 1（含小写键）也必须删掉', () => {
    const env = applyClaudeSkillProposalPassthrough(
      { ...spawnEnv(), CLAUDE_CODE_SKILL_PROPOSALS: '1', claude_code_skill_proposals: '1' },
      { CLAUDE_CODE_SKILL_PROPOSALS: '0' },
      true,
    );
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBeUndefined();
    expect(env.claude_code_skill_proposals).toBeUndefined();
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBeUndefined();
  });

  it('应用设置开启且用户已开 + 自定义远端类型：尊重用户值', () => {
    const env = applyClaudeSkillProposalPassthrough(
      spawnEnv(),
      { CLAUDE_CODE_SKILL_PROPOSALS: 'true', CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: 'cse' },
      true,
    );
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('true');
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBe('cse');
    expect(env.CLAUDECODE).toBeUndefined();
  });

  it('应用设置开启且用户已开但缺远端类型：补 local', () => {
    const env = applyClaudeSkillProposalPassthrough(spawnEnv(), { CLAUDE_CODE_SKILL_PROPOSALS: '1' }, true);
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('1');
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBe('local');
  });

  it('应用设置关闭且用户已开但缺远端类型：保持旧语义，不伪造 local', () => {
    const env = applyClaudeSkillProposalPassthrough(spawnEnv(), { CLAUDE_CODE_SKILL_PROPOSALS: '1' }, false);
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('1');
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBeUndefined();
  });

  it('mergeClaudeEnv：settings 小写 0 压过 process 大写 1（大小写不敏感优先级）', () => {
    const merged = mergeClaudeEnv(
      { PATH: '/usr/bin', CLAUDE_CODE_SKILL_PROPOSALS: '1' },
      { claude_code_skill_proposals: '0' },
    );
    expect(pickSkillProposalEnv(merged)).toBe('0');
    expect(isSkillProposalEnvOn(pickSkillProposalEnv(merged))).toBe(false);
    expect(merged.PATH).toBe('/usr/bin');
  });
});
