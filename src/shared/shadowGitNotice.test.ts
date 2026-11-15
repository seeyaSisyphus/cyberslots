/**
 * shadowGitNotice 单测（共享真源 src/shared/shadowGitNotice.ts，双端行条共用）。
 *
 * 钉三件事，都是**判拒行条的可见性契约**而非实现细节：
 *  1. 签名 = 判拒状态身份 —— 用户关闭行条后，只有判拒**真变化**（原因或规模）才重新浮现；
 *  2. 判拒 → i18n 键与参数的映射（reason 三分支，参数含格式化后的体积）；
 *  3. 历史遗留系统公告的识别口径（加载期剥离的唯一判据）。
 *
 * 文案本身不在此断言（各端字典措辞可不同，见 AGENTS.md 25）；断言的是键名与参数，
 * 它们错位会让行条渲染出错误文案或 `{size}` 字面量。
 */

import { describe, expect, it } from 'vitest';

import { isLegacyShadowRefusalNote, shadowRefusalRender, shadowRefusalSignature } from './shadowGitNotice';
import type { ShadowRefusal } from './types';

describe('shadowRefusalSignature', () => {
  it('同原因同规模 = 同一状态（关闭记忆据此保持隐藏）', () => {
    const a: ShadowRefusal = { reason: 'too-large', files: 300_000, bytes: 5 * 1024 ** 3 };
    expect(shadowRefusalSignature(a)).toBe(shadowRefusalSignature({ ...a }));
  });

  it('规模变化 = 新状态（行条必须重新浮现）', () => {
    const base: ShadowRefusal = { reason: 'too-large', files: 300_000, bytes: 5 * 1024 ** 3 };
    expect(shadowRefusalSignature({ ...base, files: 300_001 })).not.toBe(shadowRefusalSignature(base));
    expect(shadowRefusalSignature({ ...base, bytes: 5 * 1024 ** 3 + 1 })).not.toBe(shadowRefusalSignature(base));
  });

  it('原因变化 = 新状态（同规模但拒因不同必须重现）', () => {
    expect(shadowRefusalSignature({ reason: 'drive-root' })).not.toBe(shadowRefusalSignature({ reason: 'repo-too-large' }));
  });

  it('规模缺省与显式 0 同签名（drive-root 无规模，两端一致）', () => {
    expect(shadowRefusalSignature({ reason: 'drive-root' })).toBe(shadowRefusalSignature({ reason: 'drive-root', files: 0, bytes: 0 }));
  });
});

describe('shadowRefusalRender', () => {
  it('drive-root → 盘根键组、无参数', () => {
    const r = shadowRefusalRender({ reason: 'drive-root' });
    expect(r.key).toBe('shadowRefusalDriveRoot');
    expect(r.hintKey).toBe('shadowRefusalDriveRootHint');
    expect(r.params).toEqual({});
  });

  it('snapshot-failed → 快照失败键组、无参数', () => {
    const r = shadowRefusalRender({ reason: 'snapshot-failed' });
    expect(r.key).toBe('shadowRefusalSnapshotFailed');
    expect(r.hintKey).toBe('shadowRefusalSnapshotFailedHint');
    expect(r.params).toEqual({});
  });

  it('too-large → 工作树键组，参数带文件数与格式化体积', () => {
    const r = shadowRefusalRender({ reason: 'too-large', files: 300_000, bytes: 5 * 1024 ** 3 });
    expect(r.key).toBe('shadowRefusalTooLarge');
    expect(r.hintKey).toBe('shadowRefusalTooLargeHint');
    expect(r.params).toEqual({ files: 300_000, size: '5.0 GB' });
  });

  it('repo-too-large → 仓库键组，参数只有体积', () => {
    const r = shadowRefusalRender({ reason: 'repo-too-large', bytes: 2 * 1024 ** 3 });
    expect(r.key).toBe('shadowRefusalRepoTooLarge');
    expect(r.hintKey).toBe('shadowRefusalRepoTooLargeHint');
    expect(r.params).toEqual({ size: '2.0 GB' });
  });

  it('规模缺省时回退 0 / 未统计占位（不产生 undefined 参数与字面量 {files}）', () => {
    expect(shadowRefusalRender({ reason: 'too-large' }).params).toEqual({ files: 0, size: '—' });
    expect(shadowRefusalRender({ reason: 'repo-too-large' }).params).toEqual({ size: '—' });
  });

  it('★ 文件数闸早退（bytes 缺省）→ size 为「未统计」，绝不投影假的 0 B', () => {
    // 退化实现（bytes ?? 0）会渲染「250000 个文件 / 0 B」，与文案的
    // 「按实际纳入集合统计」自相矛盾。
    expect(shadowRefusalRender({ reason: 'too-large', files: 250_000 }).params).toEqual({
      files: 250_000,
      size: '—',
    });
    expect(shadowRefusalRender({ reason: 'scan-timeout', files: 120 }).params).toEqual({
      files: 120,
      size: '—',
    });
  });

  it('显式 bytes=0（全空文件树）仍如实显示 0 B', () => {
    expect(shadowRefusalRender({ reason: 'too-large', files: 3, bytes: 0 }).params.size).toBe('0 B');
  });
});

describe('isLegacyShadowRefusalNote（加载期剥离判据）', () => {
  it('命中中英两种历史公告前缀（含前导空白）', () => {
    expect(isLegacyShadowRefusalNote('⚠️ 影子 git（改动回退底座）已对本工作区停用：x')).toBe(true);
    expect(isLegacyShadowRefusalNote('\n  ⚠️ 影子 git（改动回退底座）已对本工作区停用')).toBe(true);
    expect(isLegacyShadowRefusalNote('⚠️ Shadow git (change-revert safety net) is disabled for this workspace')).toBe(true);
  });

  it('不误伤正常系统公告与本程序其它文案', () => {
    expect(isLegacyShadowRefusalNote('后台任务已完成：跑测试')).toBe(false);
    expect(isLegacyShadowRefusalNote('本工作区已停用改动回退（工作区是盘符根目录）')).toBe(false);
    expect(isLegacyShadowRefusalNote('')).toBe(false);
  });

  it('只匹配**开头**：正文里引用过这段话的普通消息不被剥离', () => {
    expect(isLegacyShadowRefusalNote('问题排查：为什么会出现 ⚠️ 影子 git（改动回退底座）已对本工作区停用 这条？')).toBe(false);
  });
});
