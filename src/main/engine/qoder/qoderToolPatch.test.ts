/**
 * Qoder 工具卡补丁的两条「update 帧不得洗回开卡信息」规则（见 `qoderToolPatch.ts` 文件头）。
 *
 * 反例自检（**注意别只盯标题像的那条**）：
 *  · 把 `patchKind` 的 `keepExisting &&` 去掉 → 红的是**开卡帧**那两条
 *    （「kind=other 也照样写」「无既有卡仍按开卡处理」）：去掉前置后开卡帧不再写 toolKind，
 *    反而把开卡判据丢了。原本以为会红的「update 帧不写 toolKind」在两种写法下都绿 ——
 *    因为 `other` 那一支本来就什么都不写，可见**变异必须落在断言真正覆盖的分支上**。
 *  · 把 `title` 的 `keepExisting ? explicitTitle : …` 改成恒 `explicitTitle ?? id`
 *    → 「update 帧不带标题时不写 title」必红。
 */
import { describe, expect, it } from 'vitest';

import { buildQoderToolPatch } from './qoderToolPatch';

const BASE = { id: 'call_1', isUpdate: false, hasExisting: false, nextKind: 'edit' } as const;

describe('buildQoderToolPatch · 开卡帧', () => {
  it('缺 title 时用工具调用 id 兜底（卡片必须有可读标题）', () => {
    const { patch } = buildQoderToolPatch({ ...BASE });
    expect(patch.title).toBe('call_1');
    expect(patch.toolKind).toBe('edit');
  });

  it('给了 title/name 就原样带上；kind=other 也照样写（开卡帧是唯一判据来源）', () => {
    const { patch } = buildQoderToolPatch({
      ...BASE,
      explicitTitle: 'Edit src/a.ts',
      toolName: 'Edit',
      nextKind: 'other',
    });
    expect(patch.title).toBe('Edit src/a.ts');
    expect(patch.toolName).toBe('Edit');
    expect(patch.toolKind).toBe('other');
  });

  it('只带本帧有的键：没给 status/content/locations 就不落地', () => {
    const { patch } = buildQoderToolPatch({ ...BASE, explicitTitle: 'Read' });
    expect(Object.keys(patch).sort()).toEqual(['title', 'toolKind']);
  });
});

describe('buildQoderToolPatch · update 帧（不洗回开卡信息）', () => {
  it('★ 已存在卡 + 本帧算出 other → 补丁不含 toolKind（防编辑卡退化成普通行）', () => {
    const { patch } = buildQoderToolPatch({
      ...BASE,
      isUpdate: true,
      hasExisting: true,
      nextKind: 'other',
      status: 'completed',
    });
    expect('toolKind' in patch, 'toolKind 必须缺席').toBe(false);
    expect(patch.status).toBe('completed');
  });

  it('★ 已存在卡 + 本帧不带标题 → 补丁不含 title（防标题被改写成工具 id）', () => {
    const { patch } = buildQoderToolPatch({
      ...BASE,
      isUpdate: true,
      hasExisting: true,
      nextKind: 'edit',
      status: 'in_progress',
    });
    expect('title' in patch, 'title 必须缺席').toBe(false);
  });

  it('已存在卡 + 本帧带了标题/kind → 照常更新（增量是真增量，不是一律不动）', () => {
    const { patch } = buildQoderToolPatch({
      ...BASE,
      isUpdate: true,
      hasExisting: true,
      explicitTitle: 'Edit src/b.ts',
      nextKind: 'task',
      status: 'in_progress',
    });
    expect(patch.title).toBe('Edit src/b.ts');
    expect(patch.toolKind).toBe('task');
  });

  it('无既有卡（update 先到、开卡帧丢了）仍按开卡处理：标题兜底 id、kind 落地', () => {
    const { patch } = buildQoderToolPatch({ ...BASE, isUpdate: true, hasExisting: false, nextKind: 'other' });
    expect(patch.title).toBe('call_1');
    expect(patch.toolKind).toBe('other');
  });
});

describe('buildQoderToolPatch · 终态判定', () => {
  it.each(['completed', 'failed', 'canceled'] as const)('%s 是终态', (status) => {
    expect(buildQoderToolPatch({ ...BASE, status }).terminal).toBe(true);
  });

  it.each(['pending', 'in_progress', undefined] as const)('%s 不是终态', (status) => {
    expect(buildQoderToolPatch({ ...BASE, status }).terminal).toBe(false);
  });
});
