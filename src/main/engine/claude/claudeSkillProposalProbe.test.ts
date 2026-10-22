/**
 * claudeSkillProposalProbe 单测：用户环境状态判定、init.tools 解析、探针参数/env 隔离。
 * 真正 spawn CLI 的路径由设置页「检测支持」手动触发；单测不跑真实模型调用。
 */
import { describe, expect, it } from 'vitest';

import {
  buildSkillProposalProbeArgs,
  buildSkillProposalProbeEnv,
  readSkillProposalEnvState,
  skillProposalSupportedFromInit,
} from './claudeSkillProposalProbe';

describe('readSkillProposalEnvState', () => {
  it('未设置 = unset；假值 = off；大小写不敏感', () => {
    expect(readSkillProposalEnvState({}, {})).toBe('unset');
    for (const value of ['0', 'false', 'off', 'no', '', '   ']) {
      expect(readSkillProposalEnvState({}, { CLAUDE_CODE_SKILL_PROPOSALS: value })).toBe('off');
    }
    expect(readSkillProposalEnvState({}, { claude_code_skill_proposals: '1' })).toBe('incomplete');
  });

  it('开关开但缺远端类型 = incomplete；两者都有 = on', () => {
    expect(readSkillProposalEnvState({ CLAUDE_CODE_SKILL_PROPOSALS: '1' }, {})).toBe('incomplete');
    expect(
      readSkillProposalEnvState(
        {},
        { CLAUDE_CODE_SKILL_PROPOSALS: 'true', CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: 'local' },
      ),
    ).toBe('on');
    expect(
      readSkillProposalEnvState(
        { CLAUDE_CODE_SKILL_PROPOSALS: '1', CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: 'local' },
        {},
      ),
    ).toBe('on');
  });

  it('settings 显式空 remote = remote-empty（应用不覆盖）；process 空 remote 可由应用补', () => {
    expect(
      readSkillProposalEnvState(
        { CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: '' },
        { CLAUDE_CODE_SKILL_PROPOSALS: '1', CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: 'local' },
      ),
    ).toBe('remote-empty');
    expect(
      readSkillProposalEnvState({}, { CLAUDE_CODE_SKILL_PROPOSALS: '1', CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: '' }),
    ).toBe('incomplete');
    expect(readSkillProposalEnvState({}, { CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: '' })).toBe('unset');
  });

  it('settings 小写 0 压过 process 大写 1 → off', () => {
    expect(
      readSkillProposalEnvState(
        { claude_code_skill_proposals: '0' },
        { CLAUDE_CODE_SKILL_PROPOSALS: '1', CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: 'local' },
      ),
    ).toBe('off');
  });
});

describe('skillProposalSupportedFromInit', () => {
  it('非 init 帧返回 null', () => {
    expect(skillProposalSupportedFromInit(null)).toBeNull();
    expect(skillProposalSupportedFromInit('x')).toBeNull();
    expect(skillProposalSupportedFromInit({ type: 'assistant' })).toBeNull();
    expect(skillProposalSupportedFromInit({ type: 'system', subtype: 'other' })).toBeNull();
  });

  it('init.tools 字符串/对象两种形态都识别 propose_skills（大小写不敏感）', () => {
    expect(
      skillProposalSupportedFromInit({ type: 'system', subtype: 'init', tools: ['Read', 'propose_skills'] }),
    ).toBe(true);
    expect(
      skillProposalSupportedFromInit({
        type: 'system',
        subtype: 'init',
        tools: [{ name: 'Read' }, { name: 'ProposeSkills' }],
      }),
    ).toBe(true);
  });

  it('init 明确不含该工具 → false；tools 缺失/非数组/无法解析 → null（契约 282）', () => {
    expect(skillProposalSupportedFromInit({ type: 'system', subtype: 'init', tools: ['Read'] })).toBe(false);
    expect(skillProposalSupportedFromInit({ type: 'system', subtype: 'init', tools: [{ name: 'Read' }] })).toBe(false);
    expect(skillProposalSupportedFromInit({ type: 'system', subtype: 'init' })).toBeNull();
    expect(skillProposalSupportedFromInit({ type: 'system', subtype: 'init', tools: [] })).toBeNull();
    expect(skillProposalSupportedFromInit({ type: 'system', subtype: 'init', tools: 'Read' })).toBeNull();
    expect(
      skillProposalSupportedFromInit({ type: 'system', subtype: 'init', tools: [{ description: 'no name' }] }),
    ).toBeNull();
  });
});

describe('buildSkillProposalProbeArgs', () => {
  it('包含隔离 flags、临时 settings 与模型', () => {
    const args = buildSkillProposalProbeArgs('some-model[1M]', '/tmp/probe-settings.json');
    expect(args).toEqual(
      expect.arrayContaining([
        '-p',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--setting-sources',
        'user',
        '--settings',
        '/tmp/probe-settings.json',
        '--model',
        'some-model',
      ]),
    );
  });

  it('default/空模型不传 --model', () => {
    expect(buildSkillProposalProbeArgs('default', '/tmp/s.json')).not.toContain('--model');
    expect(buildSkillProposalProbeArgs(undefined, '/tmp/s.json')).not.toContain('--model');
  });
});

describe('buildSkillProposalProbeEnv', () => {
  it('强制 1/local，剥继承标记，保留其他 env', () => {
    const env = buildSkillProposalProbeEnv({
      PATH: '/usr/bin',
      CLAUDE_CODE_SKILL_PROPOSALS: '0',
      CLAUDECODE: '1',
      CLAUDE_CODE_CHILD_SESSION: '1',
    });
    expect(env.CLAUDE_CODE_SKILL_PROPOSALS).toBe('1');
    expect(env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE).toBe('local');
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_CHILD_SESSION).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
  });
});
