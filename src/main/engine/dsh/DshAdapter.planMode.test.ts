/**
 * DshAdapter Plan 轴单测 —— **按 preset 分档的闸口** + `/plan` 命令通道 +
 * `plan/mode` 事件与 `plan` 投影两条回流路径。
 *
 * 为什么单列：Plan 轴此前在 dsh 上恒为 false（本程序未接），接入后有三处
 * 各自会独立失效、且失效后**都不报错**的接缝：
 *   ① 闸口（planModeSupported）：minimal 会话若被放进 plan，`/plan` 命令未注册，
 *      用户拿到一个按下去无效的开关；
 *   ② 命令通道（applyPlanMode）：`/plan` 与 `/plan off` 拼错就静默不进/不出计划态；
 *   ③ 态回流（plan/mode 事件 + plan 投影）：漏了则 UI 开关与实际态脱节 ——
 *      尤其 exit_plan_mode 审批通过后引擎落 plan/mode:false，本端不收就永不弹回。
 *
 * 本文件用**真实 wire 帧**喂 `normalizeFollowItem` 再投给真实 `DshAdapter`，
 * 断言产出 `modes.update`（走生产链路，不打桩协议面）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';
import { planModeEngineSupported, planModeSupported } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem } from './protocol';

/** 原始 SessionWireEvent 帧（`{type:'event', event:{type, seq, time, data}}`）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

/** follow 快照帧（携 projections.values）。 */
function snapshot(values: Record<string, unknown>, records: unknown[] = [], cursor = 5): Record<string, unknown> {
  return { type: 'snapshot', cursor, records, projections: { values } };
}

const adapters: DshAdapter[] = [];

function makeAdapter(): { events: EngineEvent[]; feed: (frame: Record<string, unknown>) => void } {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    { onCatalogSignal: () => () => {}, subscribeSubagent: () => () => undefined } as never,
    (e) => events.push(e),
  );
  adapters.push(adapter);
  return {
    events,
    // **生产链路**：真帧 → normalizeFollowItem → adapter.onEvent（无打桩）。
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) (adapter as unknown as { onEvent: (e: unknown) => void }).onEvent(evt);
    },
  };
}

afterEach(() => {
  for (const a of adapters.splice(0)) void a.dispose();
});

/** 收集 modes.update 里的 planMode 序列。 */
const plansOf = (events: EngineEvent[]): boolean[] =>
  events.filter((e) => e.type === 'modes.update').map((e) => (e as { planMode: boolean }).planMode);

describe('dsh Plan 闸口（planModeSupported 按 preset 分档）', () => {
  it('★ minimal 判不支持；standard/ptc/cordis 判支持', () => {
    expect(planModeSupported('dsh', 'minimal')).toBe(false);
    expect(planModeSupported('dsh', 'standard')).toBe(true);
    expect(planModeSupported('dsh', 'ptc')).toBe(true);
    expect(planModeSupported('dsh', 'cordis')).toBe(true);
  });

  it('★ 缺省 preset 按支持判（roster 默认 = standard），未知 id 也不误判为不支持', () => {
    // 第二参必填（可显式 undefined）：漏传会让 dsh minimal 静默按 standard 判支持（漏闸），
    // 故由类型层强制调用方表态；这里显式传 undefined 保持原语义。
    expect(planModeSupported('dsh', undefined)).toBe(true);
    expect(planModeSupported('dsh', 'user-authored')).toBe(true);
  });

  it('★ 非 dsh 引擎走矩阵，不受 preset 参数影响', () => {
    expect(planModeSupported('claude', 'minimal')).toBe(true);
    expect(planModeSupported('opencode', undefined)).toBe(true);
  });

  it('★ 轴可见性 ≠ 实例可用性：planModeEngineSupported 判「有没有 Plan 轴」', () => {
    // dsh 恒 true（standard/ptc/cordis 都挂 plan-mode，只有 minimal 没有）——
    // 与改动前单参调用 planModeSupported('dsh') 逐字等价，不得写成 PLAN_MODE_SUPPORT.dsh（恒 false）。
    expect(planModeEngineSupported('dsh')).toBe(true);
    // 实例可用性仍按 preset 分档（轴在，但 minimal 档不可用）。
    expect(planModeSupported('dsh', 'minimal')).toBe(false);
    // 引擎级无 Plan 轴的 omp-rpc：UI Plan 入口整条隐藏。
    expect(planModeEngineSupported('omp-rpc')).toBe(false);
    expect(planModeSupported('omp-rpc', undefined)).toBe(false);
    // 矩阵为 true 的引擎在轴与实例两侧一致。
    expect(planModeEngineSupported('claude')).toBe(true);
    expect(planModeEngineSupported('codex')).toBe(true);
    expect(planModeEngineSupported('opencode')).toBe(true);
    expect(planModeEngineSupported('kimi')).toBe(true);
    expect(planModeEngineSupported('antigravity')).toBe(true);
  });
});

describe('dsh Plan · 态回流（真 wire 帧 → adapter → modes.update）', () => {
  it('★ 真帧 `plan/mode`{active:true} 走完整链路产出 modes.update(planMode=true)', () => {
    const { events, feed } = makeAdapter();
    feed(wire('plan/mode', 7, { active: true }));
    expect(plansOf(events)).toEqual([true]);
  });

  it('★ exit_plan_mode 审批通过后引擎落 `plan/mode`{active:false} → 开关自动弹回', () => {
    // 这是 Plan 轴最容易脱节的一处：进 plan 后用户批准计划，引擎自己落 false，
    // 本端若不收就永远显示「仍在计划态」。
    const { events, feed } = makeAdapter();
    feed(wire('plan/mode', 7, { active: true }));
    feed(wire('plan/mode', 9, { active: false }));
    expect(plansOf(events)).toEqual([true, false]);
  });

  it('★ 重复同态不广播（去重：同 active 的二次事件不刷 UI）', () => {
    const { events, feed } = makeAdapter();
    feed(wire('plan/mode', 7, { active: true }));
    feed(wire('plan/mode', 8, { active: true }));
    expect(plansOf(events)).toEqual([true]);
  });

  it('★ 重连补档：lastSeq>=0 时快照 records 里的 plan/mode 被回放（窗口内恢复）', () => {
    const { events, feed } = makeAdapter();
    feed(wire('plan/mode', 3, { active: false }));
    feed(snapshot({}, [wire('plan/mode', 9, { active: true })], 9));
    expect(plansOf(events).at(-1)).toBe(true);
  });
});

describe('dsh Plan · 投影恢复（跨重启，同 goal/todos 的权威通道）', () => {
  it('★ 首订（lastSeq=-1）走投影恢复：`plan` 投影 active → 产出 modes.update(true)', () => {
    // `plan/mode` 是尾部窗口事件，长会话重启后早滚出 records 窗口 → 只回放 records
    // 会让「仍在计划态」的会话开关熄灭，而模型实际仍受 plan 策略约束。
    const { events, feed } = makeAdapter();
    feed(snapshot({ plan: { active: true, pending: false } }, [], 42));
    expect(plansOf(events)).toEqual([true]);
  });

  it('★ 投影 active=false → 不产出（非 plan 态是 fold 默认，不刷 UI）', () => {
    const { events, feed } = makeAdapter();
    feed(snapshot({ plan: { active: false, pending: false } }, [], 42));
    expect(plansOf(events)).toHaveLength(0);
  });

  it('★ 投影缺键（preset 未挂载 plan-mode，如 minimal）→ 退回 records 回放', () => {
    const { events, feed } = makeAdapter();
    feed(snapshot({}, [wire('plan/mode', 5, { active: true })], 5));
    expect(plansOf(events)).toEqual([true]);
  });

  it('★ 投影优先于 records（两者都在时以投影为准，不双投）', () => {
    const { events, feed } = makeAdapter();
    feed(snapshot({ plan: { active: true } }, [wire('plan/mode', 5, { active: false })], 5));
    expect(plansOf(events), '投影与 records 双投 = 开关抖动').toEqual([true]);
  });
});

/** 捕获 commands/execute 下发的命令行（`/plan` 等）—— 命令字面量是本次新引入的
 *  load-bearing 常量，拼错（如 `/plan false`）会被 dsh 当成**进** plan，反向生效
 *  且不报错，故必须钉住。 */
function makeCommandAdapter(): {
  events: EngineEvent[];
  setPlanMode: (active: boolean) => Promise<void>;
  lines: string[];
} {
  const events: EngineEvent[] = [];
  const lines: string[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String((init as { body: string }).body)) as {
      payload: { args: { line?: string } };
    };
    const line = req.payload.args.line;
    if (line !== undefined) lines.push(line);
    // commands/execute 的成功回执：`value.result = {kind:'success', text}`
    //（parseCommandExecution 认 `value.result.kind`/`.text`）。
    return new Response(
      JSON.stringify({
        type: 'server-response',
        rpcId: 'x',
        result: { ok: true, value: { commandId: 'c1', result: { kind: 'success', text: 'ok' } } },
      }),
      { status: 200 },
    );
  });
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    {
      conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
      onCatalogSignal: () => () => {},
      subscribeSubagent: () => () => undefined,
    } as never,
    (e) => events.push(e),
  );
  adapters.push(adapter);
  return { events, setPlanMode: (active) => adapter.setPlanMode(active), lines };
}

describe('dsh Plan · 命令通道（/plan 与 /plan off 字面量）', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('★ 进 Plan 发 `/plan`、出 Plan 发 `/plan off`（拼错即反向生效，必须钉住）', async () => {
    const { setPlanMode, lines } = makeCommandAdapter();
    await setPlanMode(true);
    await setPlanMode(false);
    expect(lines).toContain('/plan');
    expect(lines).toContain('/plan off');
    // 退 plan 的那条**不得**是 `/plan false` 之类的变体：dsh 侧
    // `rawInput.trim() === 'off'` 才退出，其余一律当「进 plan + steer」。
    const exitLines = lines.filter((l) => l.startsWith('/plan') && l !== '/plan');
    expect(exitLines).toEqual(['/plan off']);
  });

  it('★ 同态重复切换不重发命令（幂等，不发多余 RPC）', async () => {
    const { setPlanMode, lines } = makeCommandAdapter();
    await setPlanMode(true);
    await setPlanMode(true);
    expect(lines.filter((l) => l === '/plan')).toHaveLength(1);
  });

  it('★ 切换串行化：进 plan 在途时点退出，退出意图不被吞（最终态=非 plan）', async () => {
    // 竞态复现：若按「旧态」比较，开在途时点关会因 want=false === planMode=false
    // 被判成无操作而整个丢弃 —— 用户看到的「关」没发生。
    const { events, setPlanMode, lines } = makeCommandAdapter();
    const first = setPlanMode(true);
    const second = setPlanMode(false);
    await Promise.all([first, second]);
    expect(lines).toContain('/plan');
    expect(lines).toContain('/plan off');
    expect(plansOf(events).at(-1), '最终必须落在非 plan').toBe(false);
  });
});
