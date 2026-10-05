import { describe, expect, it, vi } from 'vitest';
import {
  buildToolCard,
  buildToolContent,
  filterLocations,
  isTerminalStatus,
  isVirtualPath,
  SettledTools,
  VIRTUAL_URI_RE,
  syntheticCardId,
} from './toolCard';

describe('toolCard · syntheticCardId（跨适配器代唯一）', () => {
  it('★ 同前缀多次取号互不相同（跨适配器代/跨回合撞号 = 2026-10-02 压缩卡并进旧卡事故）', () => {
    const ids = Array.from({ length: 50 }, () => syntheticCardId('compact'));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^compact-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('★ 取号不可预测（防「进程内自增计数器」伪 uuid —— 那种实现重启即与上次撞号）', () => {
    // 为什么单列：其余用例只钉「同一批取号互异」，而**自增计数器**也满足互异 ——
    // 但它在模块重载/应用重启后会从头开始，首个 id 必然与上次撞号，正是 2026-10-02
    // 事故的「适配器代重建」形态。自增计数器必然**严格单调递增**，randomUUID 不会。
    // 判据：连续取 20 个号，尾段不得严格递增（真随机下该概率 ~1/20!）。
    const tail = (id: string): number => Number.parseInt(id.slice(-12), 16);
    const seq = Array.from({ length: 20 }, () => tail(syntheticCardId('compact')));
    const strictlyIncreasing = seq.every((v, idx) => idx === 0 || v > seq[idx - 1]!);
    expect(strictlyIncreasing, '取号呈单调递增 = 计数器伪随机实现（重启必撞号）').toBe(false);
  });
  it('前缀原样保留（引擎命名空间可辨）且不与局部 turnId 形态同形', () => {
    expect(syntheticCardId('kap-compact')).toMatch(/^kap-compact-/);
    expect(syntheticCardId('auto-compact')).toMatch(/^auto-compact-/);
    // 旧形态 compact-3 / compact-1 是纯数字后缀 —— 与 uuid 后缀天然不撞。
    expect(syntheticCardId('compact')).not.toMatch(/^compact-\d+$/);
  });
});
describe('toolCard · 路径过滤', () => {
  it('识别引擎虚拟命名空间（agent:// pr:// local:// xd:// conflict://）', () => {
    for (const p of ['agent://x', 'pr://y', 'local://z', 'xd://plan', 'conflict://a', 'artifact://b']) {
      expect(isVirtualPath(p)).toBe(true);
    }
  });

  it('磁盘路径（含 Windows 盘符与 UNC）不误判', () => {
    for (const p of ['D:\\ai-agent\\x.ts', '/usr/local/bin/x', 'src/main/index.ts', 'C:/a/b', '//srv/share/x']) {
      expect(isVirtualPath(p)).toBe(false);
    }
  });

  it('VIRTUAL_URI_RE 与下游三处内联正则同形（锚定行首的 scheme://）', () => {
    expect(VIRTUAL_URI_RE.source).toBe('^[a-z][a-z0-9+.-]*:\\/\\/');
    expect(VIRTUAL_URI_RE.flags).toBe('i');
  });

  it('过滤虚拟路径并保留磁盘路径', () => {
    expect(filterLocations(['agent://x', 'D:\\a.ts', 'xd://y'])).toEqual(['D:\\a.ts']);
  });

  it('全部为虚拟路径 / 空输入 → undefined（不产空数组）', () => {
    expect(filterLocations(['agent://x'])).toBeUndefined();
    expect(filterLocations([])).toBeUndefined();
    expect(filterLocations(undefined)).toBeUndefined();
  });

  it('过滤空串项（空路径进台账同样会脏）', () => {
    expect(filterLocations(['', 'D:\\a.ts'])).toEqual(['D:\\a.ts']);
  });
});

describe('toolCard · content 组装（有值才建键）', () => {
  it('未传的字段不建键（显式 undefined 不得出现）', () => {
    const c = buildToolContent({ text: 'hi' });
    expect(c).toEqual({ text: 'hi' });
    expect(Object.keys(c!)).toEqual(['text']);
    expect('command' in c!).toBe(false);
    expect('receipt' in c!).toBe(false);
  });

  it('显式 false 要建键（三态：终态翻回必须能写 false）', () => {
    const c = buildToolContent({ background: false, receipt: false });
    expect(c).toEqual({ background: false, receipt: false });
    expect('background' in c!).toBe(true);
    expect('receipt' in c!).toBe(true);
  });

  it('显式 true 照常建键', () => {
    expect(buildToolContent({ receipt: true })).toEqual({ receipt: true });
  });

  it('空输入 → undefined（调用方据此不建 content 键）', () => {
    expect(buildToolContent({})).toBeUndefined();
  });

  it('diff 的嵌套字段同样有值才建键', () => {
    expect(buildToolContent({ diff: { path: 'a.ts' } })).toEqual({ diff: { path: 'a.ts' } });
    const full = buildToolContent({ diff: { path: 'a.ts', oldText: 'a', newText: 'b' } });
    expect(full!.diff).toEqual({ path: 'a.ts', oldText: 'a', newText: 'b' });
    expect('oldText' in buildToolContent({ diff: { path: 'a.ts' } })!.diff!).toBe(false);
  });

  it('自动补算编辑行数（引擎只给 diff 时不再各自漏调 fillEditCounts）', () => {
    const c = buildToolContent({ diff: { path: 'a.ts', oldText: 'x\ny\n', newText: 'x\nz\nw\n' } });
    expect(c!.additions).toBeGreaterThan(0);
    expect(c!.deletions).toBeGreaterThan(0);
  });

  it('引擎已自报行数时不覆盖', () => {
    const c = buildToolContent({
      additions: 7,
      deletions: 3,
      diff: { path: 'a.ts', oldText: 'x', newText: 'y\nz\nw' },
    });
    expect(c).toMatchObject({ additions: 7, deletions: 3 });
  });

  it('无 diff 时不补行数（codex/dsh 的「有 locations 无 content」形态）', () => {
    const c = buildToolContent({ text: 'ok' });
    expect(c!.additions).toBeUndefined();
    expect(c!.deletions).toBeUndefined();
  });

  it('CRLF 归一：纯行尾翻转不算增删', () => {
    const c = buildToolContent({ diff: { path: 'a.ts', oldText: 'a\r\nb\r\n', newText: 'a\nb\n' } });
    expect(c).toMatchObject({ additions: 0, deletions: 0 });
  });
});

describe('toolCard · buildToolCard', () => {
  const base = { turnId: 3, toolCallId: 'tc-1' };

  it('空 toolCallId → undefined（不得用空 id 建卡）', () => {
    expect(buildToolCard({ ...base, toolCallId: '' })).toBeUndefined();
    expect(buildToolCard({ ...base, toolCallId: undefined as unknown as string })).toBeUndefined();
  });

  it('事件形状：只带有值的键', () => {
    const ev = buildToolCard({ ...base, title: 'Run', toolKind: 'execute', status: 'in_progress' });
    expect(ev).toEqual({
      type: 'tool.upsert',
      turnId: 3,
      toolCallId: 'tc-1',
      title: 'Run',
      toolKind: 'execute',
      status: 'in_progress',
    });
    expect('content' in ev!).toBe(false);
    expect('locations' in ev!).toBe(false);
  });

  it('locations 自动过滤虚拟路径；全虚拟时不建键', () => {
    expect(buildToolCard({ ...base, locations: ['agent://x', 'D:\\a.ts'] })!.locations).toEqual(['D:\\a.ts']);
    expect('locations' in buildToolCard({ ...base, locations: ['agent://x'] })!).toBe(false);
  });

  it("cleanTitle 缺省 'always'：一切卡都清洗（omp/kimi ACP/dsh 现状）", () => {
    const ev = buildToolCard({ ...base, title: 'pwsh -Command "echo hi"', toolKind: 'read' });
    expect(ev!.title).toBe('echo hi');
  });

  it("cleanTitle 'execute-only'：非命令卡原样（claude/codex 现状）", () => {
    const cmd = buildToolCard({ ...base, title: 'pwsh -Command "echo hi"', toolKind: 'execute' }, { cleanTitle: 'execute-only' });
    expect(cmd!.title).toBe('echo hi');
    const read = buildToolCard({ ...base, title: 'pwsh -Command "echo hi"', toolKind: 'read' }, { cleanTitle: 'execute-only' });
    expect(read!.title).toBe('pwsh -Command "echo hi"');
  });

  it("cleanTitle 'never'：完全不清（opencode/antigravity 现状）", () => {
    const ev = buildToolCard({ ...base, title: 'pwsh -Command "echo hi"', toolKind: 'execute' }, { cleanTitle: 'never' });
    expect(ev!.title).toBe('pwsh -Command "echo hi"');
  });

  it('cwd 参与剥引擎自加的 cd 前缀；路径不等于 cwd 时保留（模型自己的换目录）', () => {
    const ev = buildToolCard(
      { ...base, title: 'cd D:\\repo; npm test', toolKind: 'execute' },
      { cwd: 'D:\\repo', cleanTitle: 'always' },
    );
    expect(ev!.title).toBe('npm test');
    const other = buildToolCard(
      { ...base, title: 'cd /tmp && npm test', toolKind: 'execute' },
      { cwd: 'D:\\repo', cleanTitle: 'always' },
    );
    expect(other!.title).toBe('cd /tmp && npm test');
  });

  it('title 为空串/未传时不建 title 键（不产空标题）', () => {
    expect('title' in buildToolCard({ ...base, title: '' })!).toBe(false);
    expect('title' in buildToolCard({ ...base })!).toBe(false);
  });

  it('isExecute 可显式覆盖（引擎 kind 未归一时判断命令卡）', () => {
    const ev = buildToolCard(
      { ...base, title: 'pwsh -Command "echo hi"', toolKind: 'other' },
      { cleanTitle: 'execute-only', isExecute: true },
    );
    expect(ev!.title).toBe('echo hi');
  });

  it('content 原样透传（组装纪律由 buildToolContent 保证）', () => {
    const content = buildToolContent({ text: 'out' });
    expect(buildToolCard({ ...base, content })!.content).toEqual({ text: 'out' });
  });
});

describe('toolCard · SettledTools 终态防回退', () => {
  it('识别终态', () => {
    expect(isTerminalStatus('completed')).toBe(true);
    expect(isTerminalStatus('failed')).toBe(true);
    expect(isTerminalStatus('canceled')).toBe(true);
    expect(isTerminalStatus('in_progress')).toBe(false);
    expect(isTerminalStatus('pending')).toBe(false);
    expect(isTerminalStatus('proposed')).toBe(false);
    expect(isTerminalStatus(undefined)).toBe(false);
  });

  it('迟到的 in_progress 打不回已完成（omp 的「卡永远 Delegating」事故）', () => {
    const s = new SettledTools();
    const first = buildToolCard({ turnId: 1, toolCallId: 'a', status: 'in_progress' }, { settled: s });
    expect(first!.status).toBe('in_progress');
    const done = buildToolCard({ turnId: 1, toolCallId: 'a', status: 'completed' }, { settled: s });
    expect(done!.status).toBe('completed');
    const late = buildToolCard({ turnId: 1, toolCallId: 'a', status: 'in_progress' }, { settled: s });
    expect(late!.status).toBe('completed');
  });

  it('迟到帧的内容照常更新（只锁状态，不锁内容）', () => {
    const s = new SettledTools();
    buildToolCard({ turnId: 1, toolCallId: 'a', status: 'completed' }, { settled: s });
    const late = buildToolCard(
      { turnId: 1, toolCallId: 'a', status: 'in_progress', content: buildToolContent({ text: 'more' }) },
      { settled: s },
    );
    expect(late!.status).toBe('completed');
    expect(late!.content).toEqual({ text: 'more' });
  });

  it('失败/取消同样是终态，锁定后不回退', () => {
    const s = new SettledTools();
    buildToolCard({ turnId: 1, toolCallId: 'f', status: 'failed' }, { settled: s });
    expect(buildToolCard({ turnId: 1, toolCallId: 'f', status: 'in_progress' }, { settled: s })!.status).toBe('failed');
  });

  it('未登记过的 id 不受影响', () => {
    const s = new SettledTools();
    buildToolCard({ turnId: 1, toolCallId: 'a', status: 'completed' }, { settled: s });
    expect(buildToolCard({ turnId: 1, toolCallId: 'b', status: 'in_progress' }, { settled: s })!.status).toBe('in_progress');
  });

  it('delete 后重新登记（派发失败回滚路径）', () => {
    const s = new SettledTools();
    buildToolCard({ turnId: 1, toolCallId: 'a', status: 'completed' }, { settled: s });
    expect(s.has('a')).toBe(true);
    s.delete('a');
    expect(s.has('a')).toBe(false);
    expect(buildToolCard({ turnId: 1, toolCallId: 'a', status: 'in_progress' }, { settled: s })!.status).toBe('in_progress');
  });

  it('guard 在未传 status 时返回 undefined（不伪造状态）', () => {
    const s = new SettledTools();
    expect(s.guard('a', undefined)).toBeUndefined();
    s.mark('a', 'completed');
    expect(s.guard('a', undefined)).toBe('completed');
  });

  it('clear 清空（引擎重启 / 新回合起点自愈）', () => {
    const s = new SettledTools();
    s.mark('a', 'completed');
    s.clear();
    expect(s.has('a')).toBe(false);
  });
});

/**
 * 终态**纠正**（对抗评审实测的行为差异）：旧 omp 手写台账允许后到的终态覆盖先到的
 * （completed → failed 这类修正），而首版 `SettledTools` 把**首个终态永久锁定**，
 * 会把纠正冻住。现语义：只挡「非终态打回终态」，终态→终态照常放行并改锁。
 */
describe('toolCard SettledTools 终态纠正', () => {
  it('completed → failed 允许纠正（并改锁，此后再来非终态仍被打回 failed）', () => {
    const s = new SettledTools();
    s.mark('a', 'completed');
    expect(s.guard('a', 'failed')).toBe('failed');
    expect(s.guard('a', 'in_progress')).toBe('failed');
    // 改锁生效：再报 completed 也是新的终态 → 放行
    expect(s.guard('a', 'completed')).toBe('completed');
  });

  it('非终态打不回终态（原语义不变）', () => {
    const s = new SettledTools();
    s.mark('a', 'failed');
    expect(s.guard('a', 'in_progress')).toBe('failed');
    expect(s.guard('a', 'pending')).toBe('failed');
  });
});
