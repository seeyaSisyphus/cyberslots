/**
 * resolveClaude × ProposeSkills 受控 env 透传回归锚点。
 *
 * v1 **不默认开启**技能提案（不替用户写开关）；只在用户显式设置
 * `CLAUDE_CODE_SKILL_PROPOSALS` 时，把开关与
 * `CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE` 透传进 spawn env，并把会关闭该工具的
 * 继承标记（`CLAUDECODE` / `CLAUDE_CODE_CHILD_SESSION`）剥掉。
 * 其余情况一个变量都不碰。
 */
import { describe, expect, it } from 'vitest';

import { applyClaudeSkillProposalPassthrough } from './resolveClaude';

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
});
