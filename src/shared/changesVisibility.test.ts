/**
 * changesVisibility 单测（共享真源 src/shared/changesVisibility.ts，双端合并）：输入框上方变更行条的可见性规则 ——
 * 手动关闭后保持隐藏，清单内容真更新（增删文件/行数变化/tracked 翻转）后恢复显示；
 * 顺序抖动不算更新。
 */

import { describe, expect, it } from 'vitest';

import {
  changesDismissKey,
  changesEditActivity,
  changesSignature,
  resolveVisibleChanges,
  summarizeChanges,
  type ChangeEntryLike,
  type ChangeGitState,
  type ChangeToolMessageLike,
} from './changesVisibility';
interface Entry extends ChangeEntryLike {
  name: string;
  status: 'modified' | 'added' | 'deleted' | 'accepted';
  sessions: number;
}

function entry(
  path: string,
  adds = 1,
  dels = 0,
  tracked?: boolean,
  gitState?: ChangeGitState,
  status: Entry['status'] = 'modified',
): Entry {
  return {
    path,
    name: path.split('/').pop()!,
    adds,
    dels,
    status,
    sessions: 1,
    ...(tracked === undefined ? {} : { tracked }),
    ...(gitState === undefined ? {} : { gitState }),
  };
}

const a = entry('D:/demo/a.ts', 3, 1);
const b = entry('D:/demo/b.ts', 2, 0);
const nested = entry('D:/demo/cyberslots/c.ts', 0, 0, false);

describe('resolveVisibleChanges（双端合并）', () => {
  it('空清单 → 隐藏', () => {
    expect(resolveVisibleChanges([], undefined)).toBeNull();
  });

  it('非空清单正常显示（含 git 不可见条目）', () => {
    expect(resolveVisibleChanges([a], undefined)).toEqual([a]);
    expect(resolveVisibleChanges([a, nested], undefined)).toEqual([a, nested]);
  });

  it('手动关闭：签名一致保持隐藏，清单真更新后恢复显示', () => {
    const sig = changesSignature([a, b]);
    expect(resolveVisibleChanges([a, b], sig)).toBeNull();
    // 新增文件 → 恢复显示。
    expect(resolveVisibleChanges([a, b, nested], sig)).not.toBeNull();
    // 行数变化 → 恢复显示。
    expect(resolveVisibleChanges([entry('D:/demo/a.ts', 5, 1), b], sig)).not.toBeNull();
    // tracked 翻转（省略视为 true）→ 恢复显示。
    expect(resolveVisibleChanges([entry('D:/demo/a.ts', 3, 1, false), b], sig)).not.toBeNull();
  });

  it('顺序抖动不算更新：排序后签名一致，仍隐藏', () => {
    const sig = changesSignature([a, b]);
    expect(resolveVisibleChanges([b, a], sig)).toBeNull();
  });

  it('tracked 省略与显式 true 等价、与 false 不等价', () => {
    expect(changesSignature([entry('D:/demo/a.ts', 3, 1)])).toBe(changesSignature([entry('D:/demo/a.ts', 3, 1, true)]));
    expect(changesSignature([nested])).not.toBe(changesSignature([entry('D:/demo/cyberslots/c.ts', 0, 0)]));
  });
});


describe('changesDismissKey（文件编辑活动 snooze）', () => {
  const runningEdit = { kind: 'tool_call', id: 'edit-1', turnId: 17, toolCallId: 'call-1', toolKind: 'edit', toolName: 'edit', title: 'Edit a.ts', status: 'in_progress' };
  const doneEdit = { ...runningEdit, status: 'completed' };

  it('同一运行回合里净增删行数不变，新的编辑活动也会解除隐藏', () => {
    const sig = changesSignature([a]);
    const dismissed = changesDismissKey([a], [doneEdit]);
    expect(dismissed).toBe(`${sig}@17:call-1:completed`);
    // 关闭时的活动证据在窗口内重发（同卡同终态）→ 不是新进展，保持隐藏。
    expect(resolveVisibleChanges([a], dismissed, [doneEdit])).toBeNull();
    // 同文件再次编辑：台账尚未 settle，行数签名仍相同，但新工具身份是新进展。
    expect(resolveVisibleChanges([a], dismissed, [{ ...doneEdit, id: 'edit-2', toolCallId: 'call-2' }])).toEqual([a]);
    // 同一工具从进行中到终态同样有新进展（可能此刻才真实写盘）。
    expect(resolveVisibleChanges([a], changesDismissKey([a], [runningEdit]), [doneEdit])).toEqual([a]);
  });

  it('普通 bash/测试不冒充文件编辑；同一工具重发与换序保持隐藏', () => {
    const bashCard = { ...doneEdit, id: 'bash', toolCallId: 'bash-1', toolKind: 'execute', toolName: 'bash', title: 'npm test' };
    const dismissed = changesDismissKey([a, b], [doneEdit]);
    expect(changesEditActivity([doneEdit])).toBe('17:call-1:completed');
    expect(resolveVisibleChanges([b, a], dismissed, [doneEdit])).toBeNull();
    // bash 与编辑卡并存（消息只增不减的真实形态）→ 不产生新活动，保持隐藏。
    expect(resolveVisibleChanges([a, b], dismissed, [doneEdit, bashCard])).toBeNull();
    // 证据窗口整段丢失（只剩 bash）→ 签名段兜底命中，保持隐藏（P2 修复：
    // 证据缺失按失败关闭处理，不再闪烁复活）。
    expect(resolveVisibleChanges([a, b], dismissed, [bashCard])).toBeNull();
  });

  it('只认最新真实回合；非编辑卡不会遮蔽更新回合的文件工具', () => {
    const bash = { ...doneEdit, id: 'bash', turnId: 18, toolCallId: 'bash-1', toolKind: 'execute', toolName: 'bash', title: 'npm test' };
    expect(changesEditActivity([doneEdit, bash])).toBe('17:call-1:completed');
    const dismissed = changesDismissKey([a], [doneEdit]);
    expect(resolveVisibleChanges([a], dismissed, [doneEdit, bash])).toBeNull();
    expect(resolveVisibleChanges([a], dismissed, [doneEdit, bash, { ...doneEdit, turnId: 18, id: 'edit-new', toolCallId: 'edit-new' }])).toEqual([a]);
    expect(changesEditActivity([{ ...doneEdit, turnId: -1 }])).toBe('');
    expect(changesDismissKey([a], [{ ...doneEdit, turnId: -1 }])).toBe(changesSignature([a]));
  });

  it('预派生活动串直接透传；旧裸签名继续按原规则匹配（命中保持隐藏）', () => {
    const activity = changesEditActivity([doneEdit]);
    expect(changesDismissKey([a], activity)).toBe(`${changesSignature([a])}@${activity}`);
    expect(resolveVisibleChanges([a], changesSignature([a]))).toBeNull();
    expect(resolveVisibleChanges([a], changesSignature([a]), activity)).toEqual([a]);
  });

  it('活动证据暂不可得（水合首帧/尾窗无编辑卡）：签名段兜底，不闪烁复活', () => {
    const dismissed = changesDismissKey([a], [doneEdit]);
    // 消息未水合（messages 缺省）或尾窗已无编辑卡（空数组 / 只剩 bash）：
    // sig@历史活动 与旧格式裸 sig 都按签名段命中 → 已隐藏行条保持隐藏。
    expect(resolveVisibleChanges([a], dismissed)).toBeNull();
    expect(resolveVisibleChanges([a], dismissed, [])).toBeNull();
    expect(resolveVisibleChanges([a], dismissed, [{ ...doneEdit, toolKind: 'execute', toolName: 'bash', title: 'npm test' }])).toBeNull();
    expect(resolveVisibleChanges([a], changesSignature([a]), [])).toBeNull();
    // 清单真变化（签名段不同）→ 自然重现；同清单新编辑（活动前进）→ 重现。
    expect(resolveVisibleChanges([{ ...a, adds: 99 }], dismissed, [])).toEqual([{ ...a, adds: 99 }]);
    expect(resolveVisibleChanges([a], dismissed, [{ ...doneEdit, id: 'edit-2', toolCallId: 'call-2' }])).toEqual([a]);
  });

  it('文件工具名/标题与结构化 diff 都能识别；读文件不误唤醒；失败编辑不算进展', () => {
    const write = { ...doneEdit, id: 'write', toolCallId: 'write', toolKind: 'other', toolName: 'apply_patch', title: 'Patch' };
    const read = { ...doneEdit, id: 'read', toolCallId: 'read', toolKind: 'read', toolName: 'read', title: 'Read a.ts' };
    const diff = { ...doneEdit, id: 'diff', toolCallId: 'diff', toolKind: 'other', toolName: 'custom', title: 'Custom', content: { diff: { path: 'a.ts', newText: 'next' } } };
    expect(changesEditActivity([write])).toBe('17:write:completed');
    expect(changesEditActivity([diff])).toBe('17:diff:completed');
    expect(resolveVisibleChanges([a], changesDismissKey([a], [read]), [read])).toBeNull();
    expect(changesDismissKey([a], [])).toBe(changesSignature([a]));
    // failed/canceled 不算新进展：失败的编辑不唤醒已隐藏行条（回退到更早编辑卡）。
    const failed = { ...doneEdit, status: 'failed' };
    expect(changesEditActivity([failed])).toBe('');
    const dismissed = changesDismissKey([a], [doneEdit]);
    expect(resolveVisibleChanges([a], dismissed, [failed])).toBeNull();
    expect(resolveVisibleChanges([a], dismissed, [failed, doneEdit])).toBeNull();
  });
});

describe('changesSignature 边界（迁移补充）', () => {
  it('空清单 → 空签名', () => {
    expect(changesSignature([])).toBe('');
  });

  it('单条目逐字节签名 path:adds:dels:tracked', () => {
    expect(changesSignature([a])).toBe('D:/demo/a.ts:3:1:1');
    expect(changesSignature([nested])).toBe('D:/demo/cyberslots/c.ts:0:0:0');
  });

  it('tracked 缺省记 1、false 记 0（手机端 RemoteSessionChangeEntry 同形）', () => {
    expect(changesSignature([entry('p.ts', 0, 0)])).toBe('p.ts:0:0:1');
    expect(changesSignature([entry('p.ts', 0, 0, true)])).toBe('p.ts:0:0:1');
    expect(changesSignature([entry('p.ts', 0, 0, false)])).toBe('p.ts:0:0:0');
  });

  it('中文 / 空格 / 反斜杠路径原样进签名', () => {
    expect(changesSignature([entry('D:\\项目\\文件 名.ts', 2, 3)])).toBe('D:\\项目\\文件 名.ts:2:3:1');
  });

  it('负数与超大行数原样进签名（不取整、不夹紧）', () => {
    expect(changesSignature([entry('p.ts', -5, 1e12)])).toBe('p.ts:-5:1000000000000:1');
  });

  it('脏数据：path 含换行/冒号按现状拼接（钉死现状，不做转义）', () => {
    expect(changesSignature([entry('a:1\nb', 0, 0)])).toBe('a:1\nb:0:0:1');
  });

  it('脏数据：字段缺失 → undefined 字面量进签名（钉死现状）', () => {
    expect(changesSignature([{} as unknown as ChangeEntryLike])).toBe('undefined:undefined:undefined:1');
  });

  it('脏数据：null 条目 → 抛 TypeError（与迁移前一致）', () => {
    expect(() => changesSignature([null as unknown as ChangeEntryLike])).toThrow(TypeError);
  });

  it('超大清单（5000 条）签名确定性且不丢条目', () => {
    const list = Array.from({ length: 5000 }, (_, i) => entry(`f${i}.ts`, i, 5000 - i));
    const sig = changesSignature(list);
    expect(sig.split('\n')).toHaveLength(5000);
    expect(changesSignature([...list].reverse())).toBe(sig);
  });

  it('中英混合顺序抖动：排序后签名一致', () => {
    const zh = entry('D:/项目/甲.ts', 1, 0);
    const en = entry('D:/demo/b.ts', 2, 0);
    expect(changesSignature([zh, en])).toBe(changesSignature([en, zh]));
  });
});

describe('resolveVisibleChanges 边界（迁移补充）', () => {
  it('可见时返回同一数组引用（消费端 useMemo 依赖稳定）', () => {
    const list = [a, nested];
    expect(resolveVisibleChanges(list, undefined)).toBe(list);
  });

  it('dismissed 为空串 / null（脏数据）不误隐藏', () => {
    expect(resolveVisibleChanges([a], '')).toEqual([a]);
    expect(resolveVisibleChanges([a], null as unknown as string)).toEqual([a]);
  });

  it('单条目关闭键命中 → 隐藏', () => {
    expect(resolveVisibleChanges([a], changesSignature([a]))).toBeNull();
  });

  it('超大清单（5000 条）显示与隐藏双向不误伤', () => {
    const list = Array.from({ length: 5000 }, (_, i) => entry(`f${i}.ts`, i, 1));
    expect(resolveVisibleChanges(list, undefined)).toBe(list);
    expect(resolveVisibleChanges(list, changesSignature(list))).toBeNull();
  });

  it('编辑活动只回看最近 400 条：上限内命中、超限走签名段兜底', () => {
    const editCard: ChangeToolMessageLike = { kind: 'tool_call', turnId: 17, toolCallId: 'call-1', toolKind: 'edit', toolName: 'edit', title: 'Edit a.ts', status: 'completed' };
    const filler = (n: number): ChangeToolMessageLike[] =>
      Array.from({ length: n }, (_, i) => ({ kind: 'text', turnId: 1, text: `t${i}` }));
    // 编辑卡在最近 400 条内（第 400 位）→ 命中。
    const within = [...filler(399), editCard];
    expect(changesEditActivity(within)).toBe('17:call-1:completed');
    // 编辑卡被其后的 400 条纯文本挤出回看窗 → 活动为 ''（签名段兜底）。
    const beyond = [...filler(1), editCard, ...filler(400)];
    expect(changesEditActivity(beyond)).toBe('');
    const dismissed = changesDismissKey([a], [editCard]);
    expect(resolveVisibleChanges([a], dismissed, beyond)).toBeNull();
  });
});

describe('gitState 签名与 summarizeChanges 分组聚合（双端共享真源）', () => {
  it('gitState 变化使签名变化，唤醒被隐藏的行条；省略时严格保持四段向后兼容', () => {
    const plain = entry('D:/demo/a.ts', 3, 1);
    const uncomm = entry('D:/demo/a.ts', 3, 1, undefined, 'uncommitted');
    const comm = entry('D:/demo/a.ts', 3, 1, undefined, 'committed');
    expect(changesSignature([plain])).toBe('D:/demo/a.ts:3:1:1');
    expect(changesSignature([uncomm])).toBe('D:/demo/a.ts:3:1:1:uncommitted');
    expect(changesSignature([comm])).toBe('D:/demo/a.ts:3:1:1:committed');
    const dismissed = changesSignature([uncomm]);
    expect(resolveVisibleChanges([uncomm], dismissed)).toBeNull();
    // 全部提交后签名变化（方案 1B：保留完成态行条，允许用户自行隐藏）
    expect(resolveVisibleChanges([comm], dismissed)).toEqual([comm]);
    // 隐藏完成态后，若用户 git reset 回退为 uncommitted，则自动重新出现
    const dismissedCommitted = changesSignature([comm]);
    expect(resolveVisibleChanges([comm], dismissedCommitted)).toBeNull();
    expect(resolveVisibleChanges([uncomm], dismissedCommitted)).toEqual([uncomm]);
  });

  it('summarizeChanges：三态分组（uncommitted / committed / ignored），ignored 独立出列且不计入待办角标与不阻断全已提交态', () => {
    const partial = summarizeChanges([
      entry('a.ts', 10, 2, true, 'staged'),
      entry('b.ts', 5, 1, true, 'partial'),
      entry('c.ts', 3, 0, true, 'uncommitted', 'accepted'),
      entry('d.ts', 99, 88, false, 'ignored'),
      entry('e.ts', 50, 20, true, 'committed'),
      entry('f.ts', 4, 1, true, 'committed', 'accepted'),
    ]);
    expect(partial.uncommittedCount).toBe(3);
    expect(partial.committedCount).toBe(2);
    expect(partial.ignoredCount).toBe(1);
    expect(partial.hasIgnored).toBe(true);
    expect(partial.partialCommitted).toBe(true);
    expect(partial.allCommitted).toBe(false);
    expect(partial.allIgnored).toBe(false);
    // 待办角标排除 accepted、committed 与 ignored：仅 a, b = 2
    expect(partial.pendingCount).toBe(2);
    // acceptedOnlyCount 只计未提交的 accepted：仅 c = 1
    expect(partial.acceptedOnlyCount).toBe(1);
    // 部分提交主汇总只计未提交 tracked（a+b+c = +18/−3，排除 d=ignored 与 e/f=committed）
    expect(partial.activeAdds).toBe(18);
    expect(partial.activeDels).toBe(3);
    expect(partial.hasActiveTracked).toBe(true);
    expect(partial.totalAdds).toBe(72);
    expect(partial.totalDels).toBe(24);

    // 全部已提交 + 1 个已忽略（方案 2A：已忽略不阻断全部已提交态，待办角标清零，行数只计已提交）
    const committedWithIgnored = summarizeChanges([
      entry('e.ts', 50, 20, true, 'committed'),
      entry('f.ts', 4, 1, true, 'committed'),
      entry('.env.local', 0, 0, false, 'ignored'),
      entry('secret.txt', 8, 2, true, 'ignored'),
    ]);
    expect(committedWithIgnored.allCommitted).toBe(true);
    expect(committedWithIgnored.allIgnored).toBe(false);
    expect(committedWithIgnored.partialCommitted).toBe(false);
    expect(committedWithIgnored.hasIgnored).toBe(true);
    expect(committedWithIgnored.committedCount).toBe(2);
    expect(committedWithIgnored.ignoredCount).toBe(2);
    expect(committedWithIgnored.pendingCount).toBe(0);
    expect(committedWithIgnored.activeAdds).toBe(54);
    expect(committedWithIgnored.activeDels).toBe(21);
    expect(committedWithIgnored.hasActiveTracked).toBe(true);

    // 仅存在已忽略文件（全忽略态）：allIgnored=true, allCommitted=false, pendingCount=0
    const allIgnoredUntracked = summarizeChanges([entry('.env.local', 0, 0, false, 'ignored')]);
    expect(allIgnoredUntracked.allIgnored).toBe(true);
    expect(allIgnoredUntracked.allCommitted).toBe(false);
    expect(allIgnoredUntracked.partialCommitted).toBe(false);
    expect(allIgnoredUntracked.pendingCount).toBe(0);
    expect(allIgnoredUntracked.ignoredCount).toBe(1);
    expect(allIgnoredUntracked.hasActiveTracked).toBe(false);
    expect(allIgnoredUntracked.activeAdds).toBe(0);
    expect(allIgnoredUntracked.activeDels).toBe(0);

    // 仅存在有基线（场景③）的已忽略文件：hasActiveTracked=true 且暴露真实行数
    const allIgnoredTracked = summarizeChanges([entry('secret.txt', 6, 2, true, 'ignored')]);
    expect(allIgnoredTracked.allIgnored).toBe(true);
    expect(allIgnoredTracked.hasActiveTracked).toBe(true);
    expect(allIgnoredTracked.activeAdds).toBe(6);
    expect(allIgnoredTracked.activeDels).toBe(2);
  });
});
