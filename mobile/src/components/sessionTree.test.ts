/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import type { SessionSummary } from '../rpc/protocol';
import { arrangeSessions, filterCollapsedBranches, mergeSessionUniverse, raceFamilyUniverse, sortSessions } from './sessionTree';
import { computeFamilyTimestamps, effectiveSessionRank } from '@shared/sessionFamily';
import { resolveSessionActivity } from '@shared/sessionActivity';

const makeSession = (id: string, patch: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  engine: 'kimi',
  title: `title-${id}`,
  cwd: '/workspace/app',
  chatMode: 'work',
  modelId: 'kimi-k2',
  permissionMode: 'auto',
  planMode: false,
  status: 'idle',
  pinned: false,
  updatedAt: 1000,
  ...patch,
});

describe('sessionTree 移动端树形编排算法', () => {
  const rootA = makeSession('A', { engine: 'claude' });
  const forkB = makeSession('B', { parentId: 'A', engine: 'codex', chained: true });
  const forkC = makeSession('C', { parentId: 'B', engine: 'opencode', chained: true });
  const forkD = makeSession('D', { parentId: 'C', engine: 'kimi', chained: true });

  it('正确编排一层与二层嵌套关系，且深度硬封顶为 2', () => {
    const arranged = arrangeSessions([rootA, forkB, forkC, forkD], [rootA, forkB, forkC, forkD]);
    expect(arranged.map((r) => [r.session.id, r.depth])).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['D', 2], // 移动端 depth 硬封顶在 2
    ]);

    // 检查 parentEngine 解析
    expect(arranged[1]?.parentEngine).toBe('claude');
    expect(arranged[1]?.isBranch).toBe(true);
    expect(arranged[2]?.parentEngine).toBe('codex');
  });

  it('当直接父级被归档/隐藏时，沿祖先链重新挂靠至最近存活祖先', () => {
    // forkB 隐藏，forkC 应挂靠到最近祖先 rootA 下，depth 为 1
    const all = [rootA, forkB, forkC];
    const visible = [rootA, forkC];
    const arranged = arrangeSessions(visible, all);

    expect(arranged.map((r) => [r.session.id, r.depth])).toEqual([
      ['A', 0],
      ['C', 1],
    ]);
    expect(arranged[1]?.parentEngine).toBe('codex'); // directParent 仍保留实际父引擎信息
  });

  it('整条祖先链不可见时平滑回退为 root（depth 0）', () => {
    const arranged = arrangeSessions([forkC], [rootA, forkB, forkC]);
    expect(arranged.map((r) => [r.session.id, r.depth])).toEqual([['C', 0]]);
    expect(arranged[0]?.isBranch).toBe(false);
  });

  it('正确标识 isLastChild 与 hasChildren', () => {
    const child1 = makeSession('B1', { parentId: 'A' });
    const child2 = makeSession('B2', { parentId: 'A' });
    const arranged = arrangeSessions([rootA, child1, child2], [rootA, child1, child2]);

    expect(arranged[0]?.hasChildren).toBe(true);
    expect(arranged[0]?.childrenCount).toBe(2);

    expect(arranged[1]?.session.id).toBe('B1');
    expect(arranged[1]?.isLastChild).toBe(false);

    expect(arranged[2]?.session.id).toBe('B2');
    expect(arranged[2]?.isLastChild).toBe(true);
  });

  it('filterCollapsedBranches 能够沿深度栈过滤被折叠的子分支', () => {
    const child1 = makeSession('B1', { parentId: 'A' });
    const grandChild = makeSession('C1', { parentId: 'B1' });
    const arranged = arrangeSessions([rootA, child1, grandChild], [rootA, child1, grandChild]);

    // 折叠 rootA 的子分支
    const collapsedA = new Set(['A']);
    const filteredA = filterCollapsedBranches(arranged, collapsedA);
    expect(filteredA.map((r) => r.session.id)).toEqual(['A']);
    expect(filteredA[0]?.childrenCollapsed).toBe(true);

    // 仅折叠 child1
    const collapsedB = new Set(['B1']);
    const filteredB = filterCollapsedBranches(arranged, collapsedB);
    expect(filteredB.map((r) => r.session.id)).toEqual(['A', 'B1']);
    expect(filteredB[1]?.childrenCollapsed).toBe(true);
  });

  it('computeFamilyTimestamps 正确向上冒泡后代最大 updatedAt，并具备防环保护', () => {
    // 父会话 updatedAt 1000，子会话 5000，孙会话 8000
    const p = makeSession('P', { updatedAt: 1000 });
    const c = makeSession('C', { parentId: 'P', updatedAt: 5000 });
    const gc = makeSession('GC', { parentId: 'C', updatedAt: 8000 });
    const unlinked = makeSession('U', { updatedAt: 2000 });

    const familyTimes = computeFamilyTimestamps([p, c, gc, unlinked]);
    // 父节点继承其子孙最大时间 8000
    expect(familyTimes.get('P')).toBe(8000);
    // 子节点继承孙节点时间 8000
    expect(familyTimes.get('C')).toBe(8000);
    // 孙节点保持自身时间 8000
    expect(familyTimes.get('GC')).toBe(8000);
    // 无分支独立节点保持自身时间
    expect(familyTimes.get('U')).toBe(2000);

    // 防环测试：X -> Y -> X
    const loopX = makeSession('X', { parentId: 'Y', updatedAt: 3000 });
    const loopY = makeSession('Y', { parentId: 'X', updatedAt: 4000 });
    const loopTimes = computeFamilyTimestamps([loopX, loopY]);
    expect(loopTimes.get('X')).toBe(4000);
    expect(loopTimes.get('Y')).toBe(4000);
  });

  it('mergeSessionUniverse 补回归档父级：子会话挂到最近存活祖先而非提升为一级', () => {
    const universe = mergeSessionUniverse([rootA, forkC], [forkB, rootA]);
    // 同 id 以展示集为准不重复；隐藏集仅补齐缺失的血统节点
    expect(universe.map((s) => s.id)).toEqual(['A', 'C', 'B']);
    const arranged = arrangeSessions([rootA, forkC], universe);
    expect(arranged.map((r) => [r.session.id, r.depth])).toEqual([
      ['A', 0],
      ['C', 1], // 父级 forkB 归档 → 挂到最近存活祖先 rootA 下
    ]);
    // 误传展示集（缺归档父级）会断链：子会话被错误提升为一级 root，即本轮回归的层级塌陷
    expect(arrangeSessions([rootA, forkC], [rootA, forkC]).map((r) => r.depth)).toEqual([0, 0]);
  });

  it('sortSessions 家族排序键穿透归档中间层：三级会话最新活动顶起整族', () => {
    // 场景回归：从二级会话切引擎出三级会话后归档二级 —— 展示集在归档处断链，
    // 家族排序键仍必须经全量宇宙把三级会话的最新活动冒泡到根，否则整族按根自身时间掉落。
    const root = makeSession('R', { updatedAt: 1000 });
    const mid = makeSession('M', { parentId: 'R', updatedAt: 2000, archivedAt: 3000 });
    const leaf = makeSession('L', { parentId: 'M', updatedAt: 9000 });
    const other = makeSession('O', { updatedAt: 5000 });
    const display = [root, leaf, other]; // mid 已归档，不在展示集
    const universe = mergeSessionUniverse(display, [mid]);

    // 全量宇宙推导：R 家族时间 = 9000（穿透归档的 M），整族顶到 O(5000) 之前
    expect(sortSessions(display, 'updated', {}, universe).map((s) => s.id)).toEqual(['L', 'R', 'O']);
    // 误传展示集会断链：R 家族时间退回自身 1000，整族掉到 O 之后 —— 本轮回归
    expect(sortSessions(display, 'updated', {}).map((s) => s.id)).toEqual(['L', 'O', 'R']);
  });

  it('sortSessions 赛马宿主经合成家族节点顶起：「更新时间」不靠宿主自身旧时间沉底', () => {
    // 场景回归（2026-09-29 用户报障）：宿主自身 1000，名下赛马角色跑到 9000。
    // 角色会话不进手机端 session.list，家族边由 raceSignals 合成补全 ——
    // 缺这条边宿主会按自身旧时间排在普通完成会话（5000）之后。
    const host = makeSession('H', { updatedAt: 1000 });
    const finished = makeSession('F', { updatedAt: 5000 });
    const signals = new Map([['H', { hint: 'running' as const, activeAt: 9000 }]]);
    expect(sortSessions([host, finished], 'updated', {}, [host, finished], signals).map((s) => s.id)).toEqual(['H', 'F']);
    // 无信号时保持既有家族口径：宿主按自身 1000 排在 F 之后（本修复不改变无关会话行为）
    expect(sortSessions([host, finished], 'updated', {}, [host, finished]).map((s) => s.id)).toEqual(['F', 'H']);
  });

  it('sortSessions「进行中优先」：后台任务仍在跑的会话与前台在跑同梯队', () => {
    // 场景回归：回合已收尾（idle）但引擎侧后台任务仍在跑 —— 主进程不盖 completedAt、
    // 不发完成通知，排序若只看自身 status 会把它沉到已完成堆里。
    const bg = makeSession('BG', { status: 'idle', updatedAt: 1000 });
    const running = makeSession('RUN', { status: 'running', updatedAt: 2000 });
    const awaiting = makeSession('WAIT', { status: 'awaiting', updatedAt: 3000 });
    const idle = makeSession('IDLE', { status: 'idle', updatedAt: 9000 });
    const list = [idle, awaiting, running, bg];
    // 未接入 bg 集合：BG 与 IDLE 同为 idle 梯队（3），按家族时间 IDLE 先
    expect(sortSessions(list, 'status', {}, list).map((s) => s.id)).toEqual(['RUN', 'WAIT', 'IDLE', 'BG']);
    // 接入后与前台在跑同梯队（0），按家族时间混排：RUN(2000) 先于 BG(1000)
    expect(sortSessions(list, 'status', {}, list, undefined, new Set(['BG'])).map((s) => s.id)).toEqual([
      'RUN',
      'BG',
      'WAIT',
      'IDLE',
    ]);
  });

  it('sortSessions 后台任务不越权：awaiting/error 自身状态优先', () => {
    const awaiting = makeSession('WAIT', { status: 'awaiting', updatedAt: 1000 });
    const errored = makeSession('ERR', { status: 'error', updatedAt: 2000 });
    const bg = makeSession('BG', { status: 'idle', updatedAt: 9000 });
    const list = [bg, awaiting, errored];
    // 若实现把集合无条件当 0 梯队，WAIT/ERR 会被拉成 0 并按时间重排（BG, ERR, WAIT）
    expect(
      sortSessions(list, 'status', {}, list, undefined, new Set(['WAIT', 'ERR', 'BG'])).map((s) => s.id),
    ).toEqual(['BG', 'WAIT', 'ERR']);
  });

  it('sortSessions「进行中优先」：宿主自身空闲时由赛马信号接管梯队', () => {
    // 场景回归：赛马在跑的宿主自身 status=idle（回合都发生在角色会话里），
    // 旧实现落 idle 梯队；必须按名下赛马信号进 running/awaiting 梯队。
    const raceHost = makeSession('RH', { updatedAt: 1000 });
    const raceAwait = makeSession('RA', { updatedAt: 900 });
    const idleNew = makeSession('N', { updatedAt: 9000 });
    const signals = new Map([
      ['RH', { hint: 'running' as const, activeAt: 5000 }],
      ['RA', { hint: 'awaiting' as const, activeAt: 6000 }],
    ]);
    expect(sortSessions([idleNew, raceHost, raceAwait], 'status', {}, [idleNew, raceHost, raceAwait], signals).map((s) => s.id)).toEqual([
      'RH',
      'RA',
      'N',
    ]);
  });

  it('sortSessions 赛马信号不越权：会话自身已有明确状态（running/awaiting/error）时以自身为准', () => {
    // 自身 running 且名下赛马在跑 → 仍进 running 梯队（不被赛马信号改写）；
    // 自身 error（明确异常态）也不被赛马 running 信号降级为 running。
    const selfRunning = makeSession('SR', { status: 'running', updatedAt: 1000 });
    const selfError = makeSession('SE', { status: 'error', updatedAt: 2000 });
    const plainIdle = makeSession('I', { updatedAt: 9000 });
    const signals = new Map([
      ['SR', { hint: 'awaiting' as const, activeAt: 5000 }],
      ['SE', { hint: 'running' as const, activeAt: 8000 }],
    ]);
    expect(
      sortSessions([plainIdle, selfError, selfRunning], 'status', {}, [plainIdle, selfError, selfRunning], signals).map((s) => s.id),
    ).toEqual(['SR', 'SE', 'I']);
  });

  it('sortSessions「进行中优先」：在跑的子分支把整族顶到进行中梯队（树形块位置由根行决定）', () => {
    // 场景回归（2026-10-30 用户报障）：worktree 合并冲突子分支对话在跑、根会话自身
    // idle —— 树形拓扑后家族块的渲染位置只由根行的梯队决定，只看自身状态会把整族
    // 沉到空闲堆（树形化之前扁平列表里在跑的子分支自己就能排到最前）。
    const root = makeSession('R', { updatedAt: 1000 });
    const branch = makeSession('W', { parentId: 'R', status: 'running', updatedAt: 5000 });
    const idleNew = makeSession('N', { updatedAt: 9000 });
    const list = [root, branch, idleNew];
    const sorted = sortSessions(list, 'status', {}, list);
    // R 由子树最优（W 的 running）进进行中梯队，家族块整体先于空闲的 N
    expect(sorted.map((s) => s.id)).toEqual(['R', 'W', 'N']);
    // 渲染口径：W 嵌在 R 之下，家族块仍在 N 之前
    expect(arrangeSessions(sorted, list).map((r) => r.session.id)).toEqual(['R', 'W', 'N']);
  });

  it('sortSessions「进行中优先」：家族状态穿透归档中间层，awaiting 子孙同样顶起根行', () => {
    const root = makeSession('R', { updatedAt: 1000 });
    const mid = makeSession('M', { parentId: 'R', updatedAt: 2000, archivedAt: 3000 });
    const leaf = makeSession('L', { parentId: 'M', status: 'awaiting', updatedAt: 8000 });
    const other = makeSession('O', { updatedAt: 9000 });
    const display = [root, leaf, other];
    const universe = mergeSessionUniverse(display, [mid]);
    // L 的 awaiting 经归档的 M 冒泡到 R：整族进待决策梯队，先于空闲的 O
    expect(sortSessions(display, 'status', {}, universe).map((s) => s.id)).toEqual(['R', 'L', 'O']);
  });

  it('sortSessions「进行中优先」：家族状态只向上冒泡，空闲子孙不因祖上在跑被拉进进行中梯队', () => {
    const root = makeSession('R', { status: 'running', updatedAt: 5000 });
    const branch = makeSession('W', { parentId: 'R', updatedAt: 1000 });
    const other = makeSession('O', { status: 'awaiting', updatedAt: 2000 });
    const list = [branch, root, other];
    // W 自身空闲仍按空闲梯队参与扁平排序（渲染上它嵌在 R 的家族块内，块位置由根决定）
    expect(sortSessions(list, 'status', {}, list).map((s) => s.id)).toEqual(['R', 'O', 'W']);
  });

  it('raceFamilyUniverse 只补宿主家族边，不落盘改写任何会话（展示时间恒为自身 updatedAt）', () => {
    const host = makeSession('H', { updatedAt: 1000 });
    const nodes = raceFamilyUniverse([host], new Map([['H', { hint: 'running' as const, activeAt: 7000 }]]));
    // 合成节点以宿主为 parentId，宿主自身节点原样保留（updatedAt 未被改写）
    expect(nodes).toHaveLength(2);
    expect(nodes[0]?.updatedAt).toBe(1000);
    expect(nodes[1]?.parentId).toBe('H');
    expect(nodes[1]?.updatedAt).toBe(7000);
    // activeAt=0（无活动时间）不合成幽灵节点
    expect(raceFamilyUniverse([host], new Map([['H', { hint: null, activeAt: 0 }]]))).toHaveLength(1);
    expect(raceFamilyUniverse([host], new Map())).toHaveLength(1);
  });

  it('sortSessions 支持 derivedSignals 沿祖先冒泡并在 bgRunning 中置顶「进行中优先」', () => {
    const root = makeSession('R', { updatedAt: 100 });
    const host = makeSession('H', { parentId: 'R', updatedAt: 200 });
    const peer = makeSession('P', { updatedAt: 5000 });
    const list = [root, host, peer];

    const byUpdated = sortSessions(list, 'updated', {}, list, undefined, undefined, {
      H: { activeAt: 9000 },
    });
    expect(byUpdated.map((s) => s.id)).toEqual(['H', 'R', 'P']);
    expect(arrangeSessions(byUpdated, list).map((r) => r.session.id)).toEqual(['R', 'H', 'P']);
    expect(root.updatedAt).toBe(100);

    const byStatus = sortSessions(list, 'status', {}, list, undefined, new Set(['H']), {
      H: { activeAt: 9000 },
    });
    expect(byStatus.map((s) => s.id)).toEqual(['R', 'H', 'P']);
  });

  it('sortSessions「创建时间」：按会话自身 createdAt 降序，不受家族子代/赛马新时间冒泡影响（与桌面一致）', () => {
    const oldRootWithNewChild = makeSession('R_OLD', {
      status: 'running',
      createdAt: 1000,
      updatedAt: 9000,
    });
    const newChild = makeSession('C_NEW', {
      parentId: 'R_OLD',
      status: 'running',
      createdAt: 8000,
      updatedAt: 9500,
    });
    const newerSession = makeSession('S_MID', {
      status: 'idle',
      createdAt: 5000,
      updatedAt: 5000,
    });
    const list = [oldRootWithNewChild, newChild, newerSession];
    expect(sortSessions(list, 'created', {}, list).map((s) => s.id)).toEqual(['C_NEW', 'S_MID', 'R_OLD']);
  });

  it('sortSessions「进行中优先」：归档子孙自身残留 error/running 不抬升活根，未归档活跃后代仍可穿透冒泡', () => {
    const idleRootWithArchivedErr = makeSession('R_ARCH_ERR', { status: 'idle', updatedAt: 1000 });
    const archivedErrChild = makeSession('C_ARCH_ERR', {
      parentId: 'R_ARCH_ERR',
      status: 'error',
      updatedAt: 9000,
      archivedAt: 9100,
    });
    const newerIdle = makeSession('I_NEW', { status: 'idle', updatedAt: 5000 });
    // 归档子节点虽状态为 error 但不得把 R_ARCH_ERR 抬进错误梯队（仍按 R_ARCH_ERR 的状态/时间判）；
    // R_ARCH_ERR 与 I_NEW 同处 idle，家族时间穿透 archivedErrChild (9000 > 5000) 使 R_ARCH_ERR 先，
    // 但两者都会排在普通 error/awaiting 会话之后：
    const plainError = makeSession('E_LIVE', { status: 'error', updatedAt: 2000 });
    const displayWithError = [idleRootWithArchivedErr, newerIdle, plainError];
    const universeWithError = mergeSessionUniverse(displayWithError, [archivedErrChild]);
    expect(sortSessions(displayWithError, 'status', {}, universeWithError).map((s) => s.id)).toEqual([
      'E_LIVE',
      'R_ARCH_ERR',
      'I_NEW',
    ]);
  });
});

describe('sessionTree · 共享活跃快照接入', () => {
  it('raceFamilyUniverse 兼容 number(=activeAt) 与旧 RaceSortSignal 对象两种输入', () => {
    const host = makeSession('H', { updatedAt: 1000 });
    const byNumber = raceFamilyUniverse([host], new Map([['H', 7000]]));
    const bySignal = raceFamilyUniverse([host], new Map([['H', { hint: 'running' as const, activeAt: 7000 }]]));
    expect(byNumber).toEqual(bySignal);
    expect(byNumber[1]?.updatedAt).toBe(7000);
  });

  it('sortSessions 优先 activities.rank；同宿主 awaiting+running 仍按 running 梯队且与旧信号等价', () => {
    const mixed = makeSession('M', { status: 'idle', updatedAt: 1000 });
    const idle = makeSession('I', { status: 'idle', updatedAt: 5000 });
    const list = [idle, mixed];
    const summary = {
      hasRace: true,
      hasAwaiting: true,
      hasRunning: true,
      hasInterrupted: false,
      active: true,
      phase: 'awaiting' as const,
      latestId: 'r1',
      latestActive: true,
    };
    const activities = new Map([
      ['M', resolveSessionActivity({ status: 'idle', hostRace: summary })],
      ['I', resolveSessionActivity({ status: 'idle' })],
    ]);
    expect(activities.get('M')!.rank).toBe(effectiveSessionRank('idle', { raceHint: 'running' }));

    const byTable = sortSessions(list, 'status', {}, list, undefined, undefined, undefined, activities);
    const byLegacy = sortSessions(list, 'status', {}, list, new Map([['M', { hint: 'running' as const, activeAt: 0 }]]));
    expect(byTable.map((s) => s.id)).toEqual(['M', 'I']);
    expect(byLegacy.map((s) => s.id)).toEqual(byTable.map((s) => s.id));
  });
});
