/**
 * projectGroups 单测 —— 手机端项目分组键的跨平台归一。
 *
 * cwd 有两条到达路径：realpath 规范化后的反斜杠（普通会话）与 git 输出 /
 * worktree repoRoot 的正斜杠（worktree 归源项目）；分组键不归一会把同一
 * 目录拆成两个同名分类（历史事故：手机端两个 cyberslots）。
 */
import { describe, expect, it } from 'vitest';

import type { SessionSummary } from '../rpc/protocol';
import { groupSessionsByProject, pathBaseName, projectPathKey, projectRawKey } from './projectGroups';

type Mini = Pick<SessionSummary, 'chatMode' | 'cwd' | 'worktreeSource'>;

const work = (cwd: string, worktreeSource?: string): Mini => ({ chatMode: 'work', cwd, worktreeSource });
const chat = (): Mini => ({ chatMode: 'chat', cwd: '' });

describe('projectPathKey', () => {
  it('反斜杠 / 正斜杠 / 大小写 / 尾斜杠归一为同一键', () => {
    expect(projectPathKey('D:\\ai-agent\\cyberslots')).toBe(projectPathKey('D:/ai-agent/cyberslots'));
    expect(projectPathKey('D:/ai-agent/CyberSlots/')).toBe(projectPathKey('d:\\ai-agent\\cyberslots'));
    expect(projectPathKey('D:\\ai-agent\\cyberslots\\')).toBe('d:/ai-agent/cyberslots');
  });
});

describe('projectRawKey', () => {
  it('worktree 会话归源项目路径；普通 work 会话用 cwd；纯聊天为空串', () => {
    expect(projectRawKey(work('C:\\wt\\cs-0906-ab12', 'D:\\repo\\alpha'))).toBe('D:\\repo\\alpha');
    expect(projectRawKey(work('C:\\repo\\alpha'))).toBe('C:\\repo\\alpha');
    expect(projectRawKey(chat())).toBe('');
  });
});

describe('pathBaseName', () => {
  it('磁盘根 / 尾分隔符不落空串（桌面侧栏同名函数的跨端同口径）', () => {
    expect(pathBaseName('C:\\')).toBe('C:');
    expect(pathBaseName('C:/')).toBe('C:');
    expect(pathBaseName('C:\\Users\\me\\proj\\')).toBe('proj');
    expect(pathBaseName('/')).toBe('/');
  });
});

describe('groupSessionsByProject', () => {
  it('同一目录的正反斜杠写法合并为一组，标题取首个原始写法的末段', () => {
    const groups = groupSessionsByProject([work('D:/ai-agent/cyberslots'), work('D:\\ai-agent\\cyberslots')]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.label).toBe('cyberslots');
    expect(groups[0]!.sessions).toHaveLength(2);
  });

  it('worktree 会话与源目录普通会话同组（不单列隔离检出目录）', () => {
    const groups = groupSessionsByProject([
      work('D:/ai-agent/cyberslots'),
      work('C:\\wt\\cs-0906-ab12', 'D:\\ai-agent\\Cyberslots'),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe('d:/ai-agent/cyberslots');
  });

  it('纯聊天归聊天组，组序保持传入（已排序）列表的首见顺序', () => {
    const groups = groupSessionsByProject([work('D:\\repo\\a'), chat(), work('D:\\repo\\b')], 'Chats');
    expect(groups.map((g) => g.label)).toEqual(['a', 'Chats', 'b']);
    expect(groups[1]!.key).toBe('');
  });
});
