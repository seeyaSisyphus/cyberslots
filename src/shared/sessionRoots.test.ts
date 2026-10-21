/**
 * sessionRoots / 根基名亲和的纯函数单测（契约 362 的跨端单一真源）。
 */
import { describe, expect, it } from 'vitest';

import type { SessionMeta } from './types';
import { rootAffinityOf, rootAffinityPath, sessionRootsOf } from './sessionRoots';

function meta(partial: Partial<SessionMeta>): SessionMeta {
  return {
    id: 's1',
    engine: 'codex',
    title: 't',
    cwd: '',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    pinned: false,
    ...partial,
  };
}

describe('sessionRootsOf', () => {
  it('优先会话 workspaceRoots 快照并保持顺序', () => {
    expect(sessionRootsOf(meta({ cwd: 'D:/a', workspaceRoots: ['D:/a', 'D:/b'] }))).toEqual(['D:/a', 'D:/b']);
  });

  it('旧数据/普通项目回退 cwd', () => {
    expect(sessionRootsOf(meta({ cwd: 'D:/a' }))).toEqual(['D:/a']);
  });

  it('无 cwd 无根返回空数组', () => {
    expect(sessionRootsOf(meta({ cwd: '' }))).toEqual([]);
  });
});

describe('rootAffinityPath / rootAffinityOf', () => {
  it('剥离根基名前缀（正/反斜杠与 ./ 前缀都认）', () => {
    expect(rootAffinityPath('D:/work/app-api', 'app-api/config/a.json')).toBe('config/a.json');
    expect(rootAffinityPath('D:/work/app-api', 'app-api\\config\\a.json')).toBe('config/a.json');
    expect(rootAffinityPath('D:/work/app-api', './app-api/config/a.json')).toBe('config/a.json');
  });

  it('不是该根前缀 / 只有根名没有子路径 → null', () => {
    expect(rootAffinityPath('D:/work/app-api', 'other/config/a.json')).toBeNull();
    expect(rootAffinityPath('D:/work/app-api', 'app-api')).toBeNull();
    expect(rootAffinityPath('D:/work/app-api', 'app-api/')).toBe('');
  });

  it('恰好一个根名亲和时返回该根', () => {
    expect(rootAffinityOf(['D:/work/a', 'D:/work/app-ui'], 'app-ui/config/a.json')).toEqual({
      root: 'D:/work/app-ui',
      rel: 'config/a.json',
    });
  });

  it('根名重复 → null（不按根序猜）', () => {
    expect(rootAffinityOf(['D:/one/ui', 'D:/two/ui'], 'ui/config/a.json')).toBeNull();
  });

  it('同一根重复出现时去重，不误判为歧义', () => {
    expect(rootAffinityOf(['D:/work/ui', 'D:/work/ui'], 'ui/config/a.json')).toEqual({
      root: 'D:/work/ui',
      rel: 'config/a.json',
    });
  });
});
