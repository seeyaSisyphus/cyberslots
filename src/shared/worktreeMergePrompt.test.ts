/**
 * worktreeMergePrompt 单测 —— 合流 AI prompt 组装的契约钉死：
 * 关键数据（路径/分支/文件清单）入 prompt、红线禁令齐备、双语分流。
 */

import { describe, expect, it } from 'vitest';

import { buildCommitPrompt, buildConflictResolutionPrompt } from './worktreeMergePrompt';

const args = { branch: 'cs/0906-ab12', baseBranch: 'main', path: 'D:/wt/cs-0906-ab12', conflictFiles: ['a.txt', 'src/b.ts'] };

describe('buildConflictResolutionPrompt', () => {
  it('关键数据齐备（分支/路径/冲突文件 JSON）', () => {
    const p = buildConflictResolutionPrompt(args, 'zh');
    expect(p).toContain('cs/0906-ab12');
    expect(p).toContain('main');
    expect(p).toContain('D:/wt/cs-0906-ab12');
    expect(p).toContain('["a.txt","src/b.ts"]');
  });

  it('红线禁令齐备（rebase/abort/reset/stash/push/切分支/整边选边）', () => {
    for (const lang of ['zh', 'en'] as const) {
      const p = buildConflictResolutionPrompt(args, lang);
      for (const ban of ['rebase', '--abort', 'reset --hard', 'stash', 'push', '--ours']) {
        expect(p).toContain(ban);
      }
      expect(p).toContain('--no-edit');
      expect(p).toContain('diff --check');
      expect(p).toContain('HEAD^1..HEAD');
    }
  });
});

describe('buildCommitPrompt', () => {
  it('双语分流且含路径', () => {
    expect(buildCommitPrompt(args, 'zh')).toContain(args.path);
    expect(buildCommitPrompt(args, 'en')).toContain(args.path);
    expect(buildCommitPrompt(args, 'zh')).not.toBe(buildCommitPrompt(args, 'en'));
  });

  it('只提交不修改红线：禁止编辑文件与改写命令，发现问题只报告', () => {
    const zh = buildCommitPrompt(args, 'zh');
    const en = buildCommitPrompt(args, 'en');
    expect(zh).toContain('只提交不修改');
    expect(zh).toContain('绝不顺手修复');
    expect(en).toContain('Strictly commit-only');
    expect(en).toContain('never fix them');
  });
});

describe('设置页模板覆盖（worktreePrompts）', () => {
  it('commit 模板 {path} 占位替换；空白模板回落内置', () => {
    expect(buildCommitPrompt(args, 'zh', '提交 {path} 的改动')).toBe('提交 D:/wt/cs-0906-ab12 的改动');
    expect(buildCommitPrompt(args, 'zh', '  ')).toBe(buildCommitPrompt(args, 'zh'));
  });

  it('逐次自定义提交标题：追加标题指令且随模板覆盖共存', () => {
    const p = buildCommitPrompt(args, 'zh', undefined, 'fix: 按钮状态机');
    expect(p).toContain('"fix: 按钮状态机"');
    // 模板覆盖 + 标题同给 → 模板文本 + 标题指令尾巴
    expect(buildCommitPrompt(args, 'zh', '提交 {path}', 'x')).toBe('提交 D:/wt/cs-0906-ab12\n提交信息首行标题就用："x"（需要补充细节可在正文追加）。');
    // 空白标题 = 不加标题指令
    expect(buildCommitPrompt(args, 'zh', undefined, '  ')).toBe(buildCommitPrompt(args, 'zh'));
  });

  it('conflict 模板四占位符替换；未给模板回落内置', () => {
    const out = buildConflictResolutionPrompt(args, 'zh', '在 {path} 把 {baseBranch} 合进 {branch}，冲突：{files}');
    expect(out).toBe('在 D:/wt/cs-0906-ab12 把 main 合进 cs/0906-ab12，冲突：["a.txt","src/b.ts"]');
    expect(buildConflictResolutionPrompt(args, 'zh', undefined)).toContain('冲突文件');
  });
});
