/**
 * skillProposal 共享数据面回归锚点（契约 225 / 206）。
 *
 * 钉住：
 *  ① frontmatter 拆分兼容 BOM / CRLF，正文原样；
 *  ② canonical 重建只保留 name/description，正文全文保留且幂等；
 *  ③ 校验规则与 SDK 同源（kebab-case / ≤64 / 保留词 / improvement target）；
 *  ④ 归一化容忍 `skill_md` 别名、缺省 kind 推断、裸数组形态、最多 3 条；
 *  ⑤ proposalKey 纯 JS FNV-1a 稳定（跨调用确定）。
 */
import { describe, expect, it } from 'vitest';

import {
  isErrorToolResultText,
  normalizeProposal,
  normalizeSkillProposals,
  proposalKey,
  rebuildSkillMd,
  splitSkillFrontmatter,
  validateProposal,
  type SkillProposalItem,
} from './skillProposal';

const md = '---\nname: alpha\ndescription: old\nlicense: MIT\n---\n\n# Alpha\n\nDo the thing.\n';

function proposal(overrides: Partial<SkillProposalItem> = {}): SkillProposalItem {
  return {
    name: 'alpha-skill',
    kind: 'new',
    description: 'Use when alpha work is needed',
    skillMd: md,
    ...overrides,
  };
}

describe('splitSkillFrontmatter', () => {
  it('拆分 frontmatter 与正文（保留正文全文）', () => {
    const { frontmatter, body } = splitSkillFrontmatter(md);
    expect(frontmatter).toContain('name: alpha');
    expect(frontmatter).toContain('license: MIT');
    expect(body).toBe('\n# Alpha\n\nDo the thing.\n');
  });

  it('兼容 BOM 与 CRLF', () => {
    const crlf = '﻿---\r\nname: alpha\r\n---\r\n\r\nBody line\r\n';
    const { frontmatter, body } = splitSkillFrontmatter(crlf);
    expect(frontmatter).toBe('name: alpha');
    expect(body).toBe('\r\nBody line\r\n');
  });

  it('无 frontmatter 时整篇作为正文', () => {
    expect(splitSkillFrontmatter('# Just body')).toEqual({ body: '# Just body' });
  });

  it('开头 `---` 只是正文水平分隔线时不得误当 frontmatter（否则重建丢段落）', () => {
    const src = '---\n\n# Intro\n\n---\n\n## Steps\n\nDo it.\n';
    expect(splitSkillFrontmatter(src)).toEqual({ body: src });
    // canonical 重建必须保留两线之间的正文。
    const out = rebuildSkillMd('alpha', 'desc', src);
    expect(out).toContain('# Intro');
    expect(out).toContain('## Steps');
  });
});

describe('rebuildSkillMd', () => {
  it('只保留 name/description，正文全文保留', () => {
    const out = rebuildSkillMd('alpha-skill', 'Use when alpha work is needed', md);
    expect(out).toBe(
      '---\nname: alpha-skill\ndescription: "Use when alpha work is needed"\n---\n\n# Alpha\n\nDo the thing.\n',
    );
    expect(out).not.toContain('license: MIT');
    expect(out).toContain('# Alpha\n\nDo the thing.');
  });

  it('幂等：重复重建不累积空行、不改写正文', () => {
    const once = rebuildSkillMd('alpha-skill', 'desc', md);
    const twice = rebuildSkillMd('alpha-skill', 'desc', once);
    expect(twice).toBe(once);
  });

  it('description 含引号/换行时产出合法双引号标量', () => {
    const out = rebuildSkillMd('alpha-skill', 'say "hi"\nthen stop', md);
    expect(out).toContain('description: "say \\"hi\\"\\nthen stop"');
  });
});

describe('validateProposal', () => {
  it('接受合法 new 提案', () => {
    expect(validateProposal(proposal())).toMatchObject({
      name: 'alpha-skill',
      kind: 'new',
      description: 'Use when alpha work is needed',
    });
  });

  it('拒绝非法技能名（大小写/下划线/保留词/超长）', () => {
    expect(validateProposal(proposal({ name: 'Alpha' }))).toBeUndefined();
    expect(validateProposal(proposal({ name: 'alpha_skill' }))).toBeUndefined();
    expect(validateProposal(proposal({ name: 'claude-helper' }))).toBeUndefined();
    expect(validateProposal(proposal({ name: 'anthropic-tools' }))).toBeUndefined();
    expect(validateProposal(proposal({ name: 'a'.repeat(65) }))).toBeUndefined();
  });

  it('improvement 必须有合法 target；new 携带 target 被拒绝', () => {
    expect(validateProposal(proposal({ kind: 'improvement' }))).toBeUndefined();
    expect(validateProposal(proposal({ kind: 'improvement', target: 'alpha' }))).toMatchObject({
      kind: 'improvement',
      target: 'alpha',
    });
    expect(validateProposal(proposal({ kind: 'new', target: 'alpha' }))).toBeUndefined();
  });

  it('improvement 的 name 仅展示：不要求 kebab-case、可与 target 不同（上游只要求非空）', () => {
    const out = validateProposal(
      proposal({ name: 'Review Loop v2', kind: 'improvement', target: 'review-loop' }),
    );
    expect(out).toMatchObject({ name: 'Review Loop v2', kind: 'improvement', target: 'review-loop' });
    expect(validateProposal(proposal({ name: '   ', kind: 'improvement', target: 'review-loop' }))).toBeUndefined();
  });

  it('description 上限 1024、skillMd 不得为空', () => {
    expect(validateProposal(proposal({ description: 'x'.repeat(1025) }))).toBeUndefined();
    expect(validateProposal(proposal({ skillMd: '   ' }))).toBeUndefined();
  });

  it('skillMd 全文保留，不做任何截断', () => {
    const big = `---\nname: x\n---\n\n${'line\n'.repeat(50_000)}`;
    const out = validateProposal(proposal({ skillMd: big }));
    expect(out?.skillMd).toBe(big);
  });
});

describe('normalizeProposal / normalizeSkillProposals', () => {
  it('认 skill_md 别名；缺 kind 时按 target 推断', () => {
    const out = normalizeProposal({
      name: 'alpha-skill',
      description: '  Use   when alpha  ',
      target: 'alpha',
      skill_md: md,
    });
    expect(out).toMatchObject({ kind: 'improvement', target: 'alpha', description: 'Use when alpha' });
  });

  it('裸数组形态与 {proposals} 形态皆认，最多 3 条', () => {
    const list = [proposal({ name: 'one' }), proposal({ name: 'two' }), proposal({ name: 'three' }), proposal({ name: 'four' })];
    expect(normalizeSkillProposals(list)?.items.map((i) => i.name)).toEqual(['one', 'two', 'three']);
    expect(normalizeSkillProposals({ proposals: list })?.items).toHaveLength(3);
  });

  it('非法条目丢弃；全非法返回 undefined', () => {
    expect(normalizeSkillProposals([{ name: 'Bad Name' }, proposal()])?.items).toHaveLength(1);
    expect(normalizeSkillProposals([{ name: 'Bad Name' }])).toBeUndefined();
    expect(normalizeSkillProposals({})).toBeUndefined();
  });

  it('完全相同的提案去重', () => {
    const p = proposal();
    expect(normalizeSkillProposals([p, p])?.items).toHaveLength(1);
  });
});

describe('isErrorToolResultText（桌面 IPC 与远程 RPC 共用判据）', () => {
  it('只认行首错误关键字，正常回执与正文中的 error 不误伤', () => {
    expect(isErrorToolResultText('Error: tool failed')).toBe(true);
    expect(isErrorToolResultText('  failed to run')).toBe(true);
    expect(isErrorToolResultText('permission denied')).toBe(true);
    expect(isErrorToolResultText('Shown 1 skill proposal(s)')).toBe(false);
    expect(isErrorToolResultText('body mentions an error inside')).toBe(false);
    expect(isErrorToolResultText(undefined)).toBe(false);
  });
});

describe('proposalKey', () => {
  it('同内容稳定、不同内容不同键', () => {
    const a = proposalKey(proposal());
    expect(proposalKey(proposal())).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{8}$/);
    expect(proposalKey(proposal({ name: 'beta' }))).not.toBe(a);
    expect(proposalKey(proposal({ skillMd: `${md}\nmore` }))).not.toBe(a);
  });
});
