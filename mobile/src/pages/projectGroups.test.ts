/**
 * projectGroups 单测 —— 手机端项目分组键的跨平台归一。
 *
 * cwd 有两条到达路径：realpath 规范化后的反斜杠（普通会话）与 git 输出 /
 * worktree repoRoot 的正斜杠（worktree 归源项目）；分组键不归一会把同一
 * 目录拆成两个同名分类（历史事故：手机端两个 cyberslots）。
 *
 * 分组键/基名已收敛到共享真源：本测试直接消费 @shared/remote 的 pathKey
 * 与 @shared/format 的 baseName，端内不再有 projectPathKey/pathBaseName 副本。
 */
import { describe, expect, it } from 'vitest';

import type { SessionSummary } from '../rpc/protocol';
import { pathKey } from '@shared/remote';
import { baseName } from '@shared/format';
import { appendEmptyPositionGroups, groupSessionsByProject, projectRawKey } from './projectGroups';

type Mini = Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource' | 'workspaceId'> & {
  pinned?: boolean;
  updatedAt?: number;
  archivedAt?: number;
};

const work = (cwd: string, worktreeSource?: string): Mini => ({ chatMode: 'work', cwd, worktreeSource });
const chat = (): Mini => ({ chatMode: 'chat', cwd: '' });
/** 工作区会话：cwd 是 active 目录（可随 slot 切换），workspaceId 才是身份。 */
const inWs = (workspaceId: string, cwd: string, worktreeSource?: string): Mini => ({ chatMode: 'work', cwd, worktreeSource, workspaceId });
const WS: ReadonlyArray<{ id: string; name: string; folderCount: number }> = [
  { id: 'ws-agents', name: 'agents', folderCount: 2 },
];

describe('pathKey（@shared/remote 真源）', () => {
  it('反斜杠 / 正斜杠 / 大小写 / 尾斜杠归一为同一键', () => {
    expect(pathKey('D:\\ai-agent\\cyberslots')).toBe(pathKey('D:/ai-agent/cyberslots'));
    expect(pathKey('D:/ai-agent/CyberSlots/')).toBe(pathKey('d:\\ai-agent\\cyberslots'));
    expect(pathKey('D:\\ai-agent\\cyberslots\\')).toBe('d:/ai-agent/cyberslots');
  });
});

describe('projectRawKey', () => {
  it('worktree 会话归源项目路径；普通 work 会话用 cwd；纯聊天为空串', () => {
    expect(projectRawKey(work('C:\\wt\\cs-0906-ab12', 'D:\\repo\\alpha'))).toBe('D:\\repo\\alpha');
    expect(projectRawKey(work('C:\\repo\\alpha'))).toBe('C:\\repo\\alpha');
    expect(projectRawKey(chat())).toBe('');
  });
});

describe('baseName（@shared/format 真源）', () => {
  it('磁盘根 / 尾分隔符不落空串（桌面侧栏同名函数的跨端同口径）', () => {
    expect(baseName('C:\\')).toBe('C:');
    expect(baseName('C:/')).toBe('C:');
    expect(baseName('C:\\Users\\me\\proj\\')).toBe('proj');
    expect(baseName('/')).toBe('/');
  });
});

describe('groupSessionsByProject', () => {
  it('同一目录的正反斜杠写法合并为一组，标题取首个原始写法的末段', () => {
    const groups = groupSessionsByProject([work('D:/ai-agent/cyberslots'), work('D:\\ai-agent\\cyberslots')], []);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.label).toBe('cyberslots');
    expect(groups[0]!.sessions).toHaveLength(2);
    // cwd = 组内首个会话的原始路径（首个写法），不是归一化 key
    expect(groups[0]!.cwd).toBe('D:/ai-agent/cyberslots');
    expect(groups[0]!.cwd).not.toBe(groups[0]!.key);
  });

  it('cwd 保留组内首个会话的原始大小写与反斜杠写法，不从 key 反解', () => {
    const groups = groupSessionsByProject([work('D:\\Repo\\Alpha'), work('d:/repo/alpha/')], []);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe('d:/repo/alpha');
    expect(groups[0]!.cwd).toBe('D:\\Repo\\Alpha');
  });

  it('worktree 会话与源目录普通会话同组（不单列隔离检出目录）', () => {
    const groups = groupSessionsByProject(
      [work('D:/ai-agent/cyberslots'), work('C:\\wt\\cs-0906-ab12', 'D:\\ai-agent\\Cyberslots')],
      [],
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe('d:/ai-agent/cyberslots');
    // 组 cwd = 组内首个会话（普通会话）的原始路径
    expect(groups[0]!.cwd).toBe('D:/ai-agent/cyberslots');
  });

  it('worktree 会话作为组内首个会话时，cwd 取 worktreeSource 源仓库而非检出目录', () => {
    const groups = groupSessionsByProject([work('C:\\wt\\cs-0906-ab12', 'D:\\ai-agent\\Cyberslots')], []);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.kind).toBe('project');
    expect(groups[0]!.cwd).toBe('D:\\ai-agent\\Cyberslots');
    expect(groups[0]!.cwd).not.toBe('C:\\wt\\cs-0906-ab12');
  });

  it('纯聊天归聊天组，组序保持传入（已排序）列表的首见顺序', () => {
    const groups = groupSessionsByProject([work('D:\\repo\\a'), chat(), work('D:\\repo\\b')], [], 'Chats');
    expect(groups.map((g) => g.label)).toEqual(['a', 'Chats', 'b']);
    expect(groups[1]!.key).toBe('');
    expect('cwd' in groups[1]!).toBe(false);
  });

  it('工作区会话按实体聚组：active 目录切到第二个成员也不分裂，组名取实体名', () => {
    const groups = groupSessionsByProject(
      [
        inWs('ws-agents', 'D:\\repo\\alpha'),
        // 同一工作区、active 目录已切到另一个成员：只按 cwd 分组的旧口径会裂成两组
        inWs('ws-agents', 'D:\\repo\\beta'),
        work('D:\\repo\\alpha'),
      ],
      WS,
    );
    expect(groups.map((g) => g.kind)).toEqual(['workspace', 'project']);
    expect(groups[0]!.label).toBe('agents');
    expect(groups[0]!.folderCount).toBe(2);
    expect(groups[0]!.sessions).toHaveLength(2);
    // 组键带 ws: 前缀，与项目组路径键天然隔离（不会与名为 ws 的目录撞键）
    expect(groups[0]!.key).toBe('ws:ws-agents');
    expect('cwd' in groups[0]!).toBe(false);
    expect(groups[1]!.sessions).toHaveLength(1);
  });

  it('workspaceId 指向已删实体（孤儿）时回落 cwd 项目组 —— 与桌面判据同源', () => {
    const groups = groupSessionsByProject([inWs('ws-gone', 'D:\\repo\\alpha')], WS);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.kind).toBe('project');
    expect(groups[0]!.key).toBe('d:/repo/alpha');
  });

  it('工作区会话同时带 worktreeSource 时工作区优先（隔离检出也不另立组）', () => {
    const groups = groupSessionsByProject([inWs('ws-agents', 'C:\\wt\\cs-x', 'D:\\repo\\alpha')], WS);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.kind).toBe('workspace');
    expect(groups[0]!.label).toBe('agents');
  });
});

describe('appendEmptyPositionGroups', () => {
  it('补齐无会话工作区与历史项目；已有组不重复，置顶成员不撑组', () => {
    const live = work('D:/repo/live');
    const archived = { ...work('D:/repo/old'), archivedAt: 1 };
    const pinned = { ...work('D:/repo/pinned-only'), pinned: true };
    const groups = groupSessionsByProject([live], WS, 'Chats');
    const withEmpty = appendEmptyPositionGroups(groups, [live, archived, pinned], [...WS, { id: 'ws-empty', name: '空工作区', folderCount: 1 }]);

    expect(withEmpty.filter((g) => g.kind === 'workspace').map((g) => g.label)).toEqual(['agents', '空工作区']);
    expect(withEmpty.filter((g) => g.kind === 'project').map((g) => g.label)).toEqual(['live', 'old']);
    expect(withEmpty.find((g) => g.label === 'live')!.sessions).toHaveLength(1);
    expect(withEmpty.find((g) => g.label === 'old')!.sessions).toEqual([]);
    expect(withEmpty.some((g) => g.label === 'pinned-only')).toBe(false);
  });
});
