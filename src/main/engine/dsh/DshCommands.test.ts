/**
 * dsh 命令注册表（U1）—— 归一化与信号接线两层纯单测：
 *
 *  - `commands/list` 响应归一化：正常 / 畸形 / 空 / 条目级畸形四态。
 *    **「拉不到」与「没有命令」必须二分**：畸形整包返回 ok:false（调用方保留旧目录
 *    并记账），空数组才是合法的「引擎确实没命令」。
 *  - `commands/change` 从静默表挪进消费面（`normalizeEventsItem` → commandsChange），
 *    而 plugin-manager/* 三条与 agent-preset/selected **仍静默**（U1 只放开这一条）。
 *  - `DshServerHost.handleEventsItem` 把 commandsChange 广播给命令信号订阅者。
 *
 * 纯函数直测 + 假 `this` 直呼 private（复用 `graph` 类型的「Object.create 跳过构造」
 * 手法：DshServerHost 构造会预热版本探测、起子进程，单测不该付这个代价）。
 */

import { describe, expect, it } from 'vitest';

import type { DshCommandEntry } from './protocol';
import { normalizeEventsItem, parseCommandList } from './protocol';
import { DshServerHost } from './DshServerHost';

describe('parseCommandList（commands/list → 斜杠命令归一化）', () => {
  it('正常：description 取全、input.hint 单列、前导 / 剥除、同名去重（首见胜）', () => {
    const parsed = parseCommandList([
      { name: 'feedback', description: 'Send feedback', input: { hint: 'what happened?' } },
      { name: '/compact', description: 'Compact the conversation' },
      { name: 'FEEDBACK', description: 'duplicate, different case' },
      { name: 'goal', input: { hint: 'objective' } },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.commands).toEqual([
      { name: 'feedback', description: 'Send feedback', hint: 'what happened?' },
      { name: 'compact', description: 'Compact the conversation' },
      // description 缺省退 input.hint（唯一可用描述）。
      { name: 'goal', description: 'objective', hint: 'objective' },
    ]);
    // 大小写同名的那条被计为丢弃（不静默吞）。
    expect(parsed.dropped).toBe(1);
    // 结构上必须能直接当 SlashCommandInfo 用（commands.update 载荷）。
    const asSlashCommands: Array<{ name: string; description?: string; hint?: string }> = parsed.commands;
    expect(asSlashCommands[0]!.name).toBe('feedback');
  });

  it('★ 空数组是合法结果（引擎确实没有命令）—— 与「拉不到」严格区分', () => {
    const parsed = parseCommandList([]);
    expect(parsed).toEqual({ ok: true, commands: [], dropped: 0 });
  });

  it('★ 畸形整包（null / 字符串 / 对象 / undefined）→ ok:false 且带原因', () => {
    for (const bad of [null, undefined, 'commands', 42, { commands: [] }, { ok: true, value: [] }]) {
      const parsed = parseCommandList(bad);
      expect(parsed.ok, `${JSON.stringify(bad)} 不得被当成空清单`).toBe(false);
      if (!parsed.ok) expect(parsed.reason.length).toBeGreaterThan(0);
    }
  });

  it('条目级畸形：缺 name / 空白名 / 非对象 → 计入 dropped，其余照常归一', () => {
    const parsed = parseCommandList([
      { description: 'no name at all' },
      { name: '   ' },
      { name: 'has space' },
      'not-an-object',
      null,
      { name: 'ok', description: 'fine' },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.commands.map((c: DshCommandEntry) => c.name)).toEqual(['ok']);
    expect(parsed.dropped).toBe(5);
  });

  it('★ 全畸形（数组非空但一条都没解析出来）→ ok:false：与「引擎确实没有命令」结果同形、含义相反', () => {
    const parsed = parseCommandList([{ description: 'field renamed upstream' }, 'junk', { name: '  ' }]);
    expect(parsed.ok, '全畸形不得被当成空清单推给菜单').toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain('malformed');
    // 关键反例：只有**空数组**才是「引擎真无命令」（上一条用例）。
    expect(parseCommandList([])).toEqual({ ok: true, commands: [], dropped: 0 });
  });

  it('description 与 hint 都缺 → 只留 name（不塞空串充数）', () => {
    const parsed = parseCommandList([{ name: 'plan' }]);
    expect(parsed.ok && parsed.commands).toEqual([{ name: 'plan' }]);
  });

  it('★ input.attachments 声明随条目保留（缺省/false 都不置真）—— 附件准入闸门的唯一依据', () => {
    const parsed = parseCommandList([
      { name: 'feedback', description: 'Send feedback', input: { hint: 'what happened?', attachments: true } },
      { name: 'compact', description: 'Compact', input: { attachments: false } },
      { name: 'goal', description: 'Goal' },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.commands).toEqual([
      { name: 'feedback', description: 'Send feedback', hint: 'what happened?', attachments: true },
      // false 与缺省同义（不接受附件）：不带进形状，避免等价载荷抖动。
      { name: 'compact', description: 'Compact' },
      { name: 'goal', description: 'Goal' },
    ]);
  });
});

describe('normalizeEventsItem · commands/change 不再静默（U1 只放开这一条）', () => {
  it('★ commands/change → commandsChange（宿主级无参 emit）', () => {
    expect(normalizeEventsItem({ type: 'emit', event: 'commands/change', args: [] })).toEqual({ kind: 'commandsChange' });
    // 缺 args 的帧同样归一（该事件本无参）。
    expect(normalizeEventsItem({ type: 'emit', event: 'commands/change' })).toEqual({ kind: 'commandsChange' });
  });

  it('★ 白名单只放命令这一条：plugin-manager 安装族与 agent-preset/selected 仍静默', () => {
    // `plugin-manager/changed` 已由 U3 接手消费（见 protocol.wire.test 的 pluginsChange 用例），
    // 故本表**只剩**安装过程诊断两条 + preset 选中回声。
    for (const event of ['plugin-manager/install-log', 'plugin-manager/install-state', 'agent-preset/selected']) {
      expect(normalizeEventsItem({ type: 'emit', event, args: ['x'] }), `${event} 不应被本单元消费`).toBeNull();
    }
    // 反向：未登记的同类事件仍必须记账（静默表是白名单不是前缀匹配）。
    const frame = { type: 'emit', event: 'plugin-manager/future-event', args: [] };
    expect(normalizeEventsItem(frame)).toEqual({ kind: 'unknown', frameType: 'emit:plugin-manager/future-event', raw: frame });
  });
});

/** 假 host：跳过 DshServerHost 构造（它会预热版本探测、起子进程），只装事件分派需要的账。 */
function fakeHost(): DshServerHost {
  const host = Object.create(DshServerHost.prototype) as DshServerHost;
  const internals = host as unknown as {
    catalogSignalListeners: Set<(event: string) => void>;
    commandSignalListeners: Set<() => void>;
    pluginSignalListeners: Set<(reason: string) => void>;
    followListeners: Map<string, unknown>;
    followStreams: Map<string, unknown>;
    waterfallSessions: Map<string, unknown>;
  };
  internals.catalogSignalListeners = new Set();
  internals.commandSignalListeners = new Set();
  internals.pluginSignalListeners = new Set();
  internals.followListeners = new Map();
  // closeWs（最后一个订阅者退订时走）要清这两本账 —— 假 this 也得给上。
  internals.followStreams = new Map();
  internals.waterfallSessions = new Map();
  return host;
}

function dispatch(host: DshServerHost, frame: unknown): void {
  (host as unknown as { handleEventsItem(value: unknown): void }).handleEventsItem(frame);
}

describe('DshServerHost · commands/change 广播（host 侧接线）', () => {
  it('★ commandsChange → 每个命令信号订阅者各收一次；目录/插件信号订阅者不被误触', () => {
    const host = fakeHost();
    let commandHits = 0;
    let catalogHits = 0;
    let pluginHits = 0;
    const unsubCommand = host.onCommandsChanged(() => {
      commandHits++;
    });
    const unsubCatalog = host.onCatalogSignal(() => {
      catalogHits++;
    });
    const unsubPlugin = host.onPluginsChanged(() => {
      pluginHits++;
    });

    dispatch(host, { type: 'emit', event: 'commands/change', args: [] });
    expect(commandHits, '命令注册表变更必须广播（否则新命令永久不可见）').toBe(1);
    // 三个失效面分开：命令注册表变更不该触发模型目录重拉（那是重活），
    // 也不该当成插件配置变更（会凭空多弹一条「请新建会话」）。
    expect(catalogHits).toBe(0);
    expect(pluginHits).toBe(0);

    // 目录信号仍只走目录一路。
    dispatch(host, { type: 'emit', event: 'llm/adapters-updated', args: [] });
    expect(catalogHits).toBe(1);
    expect(commandHits).toBe(1);
    expect(pluginHits).toBe(0);

    unsubCommand();
    unsubCatalog();
    unsubPlugin();
    dispatch(host, { type: 'emit', event: 'commands/change', args: [] });
    dispatch(host, { type: 'emit', event: 'plugin-manager/changed', args: [{ reason: 'bundle' }] });
    expect(commandHits, '退订后不得再投递').toBe(1);
    expect(pluginHits, '退订后不得再投递').toBe(0);
  });

  it('★ pluginsChange → 每个插件信号订阅者各收一次并带 reason；命令/目录信号不被误触', () => {
    const host = fakeHost();
    const reasons: string[] = [];
    let commandHits = 0;
    let catalogHits = 0;
    const unsubPlugin = host.onPluginsChanged((reason) => reasons.push(reason));
    const unsubCommand = host.onCommandsChanged(() => {
      commandHits++;
    });
    const unsubCatalog = host.onCatalogSignal(() => {
      catalogHits++;
    });

    dispatch(host, { type: 'emit', event: 'plugin-manager/changed', args: [{ reason: 'install' }] });
    expect(reasons).toEqual(['install']);
    expect(commandHits).toBe(0);
    expect(catalogHits).toBe(0);

    // 未登记的同类子事件仍必须记账、且不得冒充变更（白名单不是前缀匹配）。
    dispatch(host, { type: 'emit', event: 'plugin-manager/future-event', args: [] });
    expect(reasons).toEqual(['install']);

    unsubPlugin();
    unsubCommand();
    unsubCatalog();
    dispatch(host, { type: 'emit', event: 'plugin-manager/changed', args: [{ reason: 'remove' }] });
    expect(reasons).toEqual(['install']);
  });
});
