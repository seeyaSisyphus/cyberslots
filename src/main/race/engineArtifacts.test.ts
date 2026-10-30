/**
 * engineArtifacts 单测：omp local:// 工件解析与内联（赛马产物交接的兜底桥）。
 * 用临时目录注入 sessionsRoot，不触真实 ~/.omp。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { inlineOmpLocalArtifacts } from './engineArtifacts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'engine-artifacts-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** 按 omp 布局造会话工件目录：<root>/<工作区编码>/<时间戳>_<会话id>/local/ */
function makeLocalDir(engineSessionId: string, files: Record<string, string>): void {
  const dir = join(root, '--D--demo--', `2026-08-08T10-56-54-407Z_${engineSessionId}`, 'local');
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, 'utf8');
}

describe('inlineOmpLocalArtifacts', () => {
  it('解析 local:// 引用并把工件全文内联到文末', () => {
    makeLocalDir('sid-1', { 'fork-branch-plan.md': '# 完整方案\n步骤一……' });
    const { text, resolved } = inlineOmpLocalArtifacts('方案见 local://fork-branch-plan.md，请实施。', 'sid-1', root);
    expect(resolved).toEqual(['fork-branch-plan.md']);
    expect(text).toContain('方案见 local://fork-branch-plan.md');
    expect(text).toContain('【引擎工件全文 · local://fork-branch-plan.md】');
    expect(text).toContain('# 完整方案');
  });

  it('引用去重；工件缺失 / 会话 id 不匹配时原样返回', () => {
    makeLocalDir('sid-1', { 'a-plan.md': 'A' });
    const miss = inlineOmpLocalArtifacts('见 local://not-exist.md', 'sid-1', root);
    expect(miss.text).toBe('见 local://not-exist.md');
    expect(miss.resolved).toEqual([]);
    expect(inlineOmpLocalArtifacts('见 local://a-plan.md', 'sid-2', root).resolved).toEqual([]);
    const dup = inlineOmpLocalArtifacts('local://a-plan.md 与 local://a-plan.md', 'sid-1', root);
    expect(dup.resolved).toEqual(['a-plan.md']);
    expect(dup.text.match(/【引擎工件全文/g)).toHaveLength(1);
  });

  it('路径穿越不会逃逸 local 目录', () => {
    makeLocalDir('sid-1', { 'plan.md': 'SAFE' });
    const { text, resolved } = inlineOmpLocalArtifacts('见 local://../../secret', 'sid-1', root);
    expect(resolved).toEqual([]);
    expect(text).toBe('见 local://../../secret');
  });

  it('超大工件按上限截断并标注', () => {
    makeLocalDir('sid-1', { 'big.md': 'x'.repeat(40_000) });
    const { text, resolved } = inlineOmpLocalArtifacts('见 local://big.md', 'sid-1', root);
    expect(resolved).toEqual(['big.md']);
    expect(text).toContain('已截断');
    expect(text.length).toBeLessThan(40_000 + 500);
  });

  it('截断刀口落在代理对中间 → 回退一位，标注记回退后实长', () => {
    // 31999 个 x 后紧跟 😀：32000 刀口劈在代理对中间 → 回退到 31999，标注同步。
    makeLocalDir('sid-1', { 'emoji.md': 'x'.repeat(31_999) + '😀'.repeat(10) });
    const { text, resolved } = inlineOmpLocalArtifacts('见 local://emoji.md', 'sid-1', root);
    expect(resolved).toEqual(['emoji.md']);
    const header = '【引擎工件全文 · local://emoji.md】\n';
    const body = text.slice(text.indexOf(header) + header.length);
    expect(body).toBe('x'.repeat(31_999) + '\n…（工件过长，已截断至 31999 字符）');
    expect(text.includes('\ud83d')).toBe(false);
  });

  it('无引擎会话 id / 无引用时原样返回', () => {
    expect(inlineOmpLocalArtifacts('见 local://a.md', '', root).resolved).toEqual([]);
    expect(inlineOmpLocalArtifacts('没有引用', 'sid-1', root).resolved).toEqual([]);
  });
});
