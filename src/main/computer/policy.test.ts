/**
 * computer use 策略层单测：工具清单与分级元数据、出口闸口（read 放行 /
 * write 必审 / 锁屏拒绝）、摘要防泄漏（输入文本绝不进摘要）、截断预算、
 * 图像坐标越界校验。
 */

import { describe, expect, it } from 'vitest';

import {
  BUDGET,
  COMPUTER_TOOLS,
  GRANT_MEMORY_MAX,
  GrantMemory,
  OWNER_IDLE_TTL_MS,
  checkImagePoint,
  decideGate,
  decideOwner,
  grantKey,
  isAutoApproveMode,
  summarizeArgs,
  toolDef,
  toolsForMode,
  truncate,
  writeAllGrantKey,
} from './policy';

describe('工具清单与分级元数据', () => {
  it('十三个原语齐备且每个都带 tier', () => {
    const names = COMPUTER_TOOLS.map((t) => t.name).sort();
    expect(names).toEqual([
      'activate',
      'click',
      'double_click',
      'hotkey',
      'launch',
      'list_windows',
      'right_click',
      'screenshot',
      'scroll',
      'tree',
      'type',
      'wait',
      'wait_for_window',
    ]);
    for (const t of COMPUTER_TOOLS) expect(['read', 'write']).toContain(t.tier);
  });

  it('分级符合方案：screenshot/tree/list_windows=read，其余=write（activate 与 click 同级）', () => {
    for (const n of ['screenshot', 'tree', 'list_windows', 'wait', 'wait_for_window']) expect(toolDef(n)!.tier).toBe('read');
    for (const n of ['activate', 'click', 'double_click', 'right_click', 'type', 'scroll', 'hotkey', 'launch']) {
      expect(toolDef(n)!.tier).toBe('write');
    }
  });

  it('新工具 schema：list_windows 无入参；activate handle/pid/title 三选一', () => {
    expect(toolDef('list_windows')!.inputSchema.properties).toEqual({});
    const props = (toolDef('activate')!.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(Object.keys(props).sort()).toEqual(['handle', 'pid', 'title']);
    expect(toolDef('activate')!.inputSchema.required).toBeUndefined();
  });

  it('launch schema：path/name/args/cdp，无 required（path/name 二选一由运行期校验）', () => {
    const schema = toolDef('launch')!.inputSchema;
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    expect(Object.keys(props).sort()).toEqual(['args', 'cdp', 'name', 'path']);
    expect(props.args).toMatchObject({ type: 'array', items: { type: 'string' } });
    expect(props.cdp).toMatchObject({ type: 'boolean' });
    expect(schema.required).toBeUndefined();
  });

  it('tree schema 带 includeShell 可选参数（含任务栏/开始菜单 XAML 元素）', () => {
    const props = (toolDef('tree')!.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(props.includeShell).toMatchObject({ type: 'boolean' });
  });
});

describe('图像坐标越界校验 checkImagePoint（见同类 _point）', () => {
  const img = { w: 400, h: 300 };

  it('域内与边界通过：(0,0)、(w-1,h-1)、域内小数（侧车取整落点）', () => {
    expect(checkImagePoint({ x: 0, y: 0 }, img, '截图')).toBeUndefined();
    expect(checkImagePoint({ x: 399, y: 299 }, img, '截图')).toBeUndefined();
    expect(checkImagePoint({ x: 0.5, y: 299.9 }, img, '截图')).toBeUndefined();
  });

  it('严格小于：x=w / y=h / 负数 / 远超界 → 错误文案（含 kind、有效范围、恢复提示，预算内）', () => {
    for (const pt of [{ x: 400, y: 150 }, { x: 399, y: 300 }, { x: -1, y: 0 }, { x: 9999, y: 50 }, { x: NaN, y: 5 }]) {
      const msg = checkImagePoint(pt, img, '窗口截图');
      expect(typeof msg).toBe('string');
      expect(msg).toContain('超出窗口截图范围 400x300');
      expect(msg).toContain('0–399');
      expect(msg).toContain('重新截图');
      expect(msg!.length).toBeLessThanOrEqual(BUDGET.confirmMaxChars);
    }
  });

  it('非数值坐标 → undefined（无可校验，交各工具必填参数校验收口）', () => {
    expect(checkImagePoint({}, img, '截图')).toBeUndefined();
    expect(checkImagePoint({ x: 10 }, img, '截图')).toBeUndefined();
    expect(checkImagePoint({ y: 10 }, img, '截图')).toBeUndefined();
    expect(checkImagePoint({ x: '10', y: '20' }, img, '截图')).toBeUndefined();
  });
});

describe('后台模式工具变体（toolsForMode）', () => {
  it('foreground 原样返回 COMPUTER_TOOLS（同一引用）', () => {
    expect(toolsForMode('foreground')).toBe(COMPUTER_TOOLS);
  });

  it('background 十三个名字不变、tier 不变', () => {
    const bg = toolsForMode('background');
    expect(bg.map((t) => t.name).sort()).toEqual(COMPUTER_TOOLS.map((t) => t.name).sort());
    expect(bg.map((t) => t.tier).sort()).toEqual(COMPUTER_TOOLS.map((t) => t.tier).sort());
  });

  it('background 坐标动作 schema 带 handle；screenshot 亦带 handle', () => {
    const bg = toolsForMode('background');
    for (const n of ['screenshot', 'click', 'double_click', 'right_click', 'type', 'scroll', 'hotkey']) {
      const props = (bg.find((t) => t.name === n)!.inputSchema.properties ?? {}) as Record<string, unknown>;
      expect(props.handle, n).toMatchObject({ type: 'number' });
    }
  });

  it('background hotkey/scroll 带 id（投递目标）；scroll 仅要求 delta；launch/activate 描述声明不抢焦点', () => {
    const bg = toolsForMode('background');
    const hotkeyProps = (bg.find((t) => t.name === 'hotkey')!.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(hotkeyProps.id).toMatchObject({ type: 'number' });
    const scrollTool = bg.find((t) => t.name === 'scroll')!;
    const scrollProps = (scrollTool.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(scrollProps.id).toMatchObject({ type: 'number' });
    expect(scrollProps.handle).toMatchObject({ type: 'number' });
    expect(scrollTool.inputSchema.required).toEqual(['delta']);
    expect(bg.find((t) => t.name === 'hotkey')!.description).toContain('Win/macOS');
    expect(bg.find((t) => t.name === 'launch')!.description).toContain('open -g');
    expect(bg.find((t) => t.name === 'activate')!.description).toContain('never steals focus');
    expect(bg.find((t) => t.name === 'click')!.description).toContain('handle');
  });

  it('foreground 默认描述引导 tree 元素 id 免激活直调，不强制每次写前 activate', () => {
    expect(toolDef('activate')!.description).toContain('skip when tree id works');
    expect(toolDef('click')!.description).toContain('non-focus');
    expect(toolDef('type')!.description).toContain('non-focus');
  });
});


describe('出口闸口 decideGate', () => {
  it('read 无条件放行（含锁屏）', () => {
    for (const n of ['screenshot', 'tree', 'list_windows']) {
      expect(decideGate(toolDef(n)!, false).decision).toBe('allow');
      expect(decideGate(toolDef(n)!, true).decision).toBe('allow');
    }
  });

  it('write 未锁屏时必须审批', () => {
    for (const n of ['activate', 'click', 'double_click', 'right_click', 'type', 'scroll', 'hotkey', 'launch']) {
      const gate = decideGate(toolDef(n)!, false);
      expect(gate.decision).toBe('approve');
    }
  });

  it('锁屏时 write 直接拒绝并给明确报错', () => {
    for (const n of ['activate', 'click', 'double_click', 'right_click', 'type', 'scroll', 'hotkey', 'launch']) {
      const gate = decideGate(toolDef(n)!, true);
      expect(gate.decision).toBe('deny');
      if (gate.decision === 'deny') expect(gate.reason).toContain('锁屏');
    }
  });
});

describe('摘要防泄漏与预算', () => {
  it('type 摘要只带字符数，绝不携带输入内容', () => {
    const text = 'S3cret-不要乱传';
    const s = summarizeArgs('type', { id: 7, text });
    expect(s).toContain('#7');
    expect(s).toContain(String(text.length)); // 只带字符数
    expect(s).not.toContain('S3cret');
    expect(s).not.toContain('乱传');
  });

  it('点击族摘要：id 优先，其次坐标', () => {
    expect(summarizeArgs('click', { id: 12 })).toBe('点击 #12');
    expect(summarizeArgs('double_click', { x: 100, y: 200 })).toBe('双击 (100,200)');
    expect(summarizeArgs('right_click', { x: 1, y: 2 })).toContain('(1,2)');
  });

  it('scroll/hotkey/launch 摘要', () => {
    expect(summarizeArgs('scroll', { x: 10, y: 20, delta: -120 })).toContain('-120');
    expect(summarizeArgs('hotkey', { keys: '^s' })).toContain('^s');
    const long = 'C:\\apps\\' + 'a'.repeat(300) + '.exe';
    const s = summarizeArgs('launch', { path: long });
    expect(s).toContain('启动应用');
    expect(s).toContain('已截断');
    expect(summarizeArgs('launch', { name: 'notepad' })).toContain('notepad');
    expect(summarizeArgs('launch', {})).toContain('(无目标)');
  });

  it('list_windows/activate 摘要', () => {
    expect(summarizeArgs('list_windows', {})).toContain('窗口');
    expect(summarizeArgs('activate', { handle: 12345 })).toContain('handle 12345');
    expect(summarizeArgs('activate', { pid: 4321 })).toContain('pid 4321');
    expect(summarizeArgs('activate', { title: '记事本' })).toContain('记事本');
    expect(summarizeArgs('activate', {})).toContain('(无目标)');
  });

  it('truncate 超预算截断并标注', () => {
    const longText = 'x'.repeat(BUDGET.treeMaxChars + 100);
    const t = truncate(longText, BUDGET.treeMaxChars);
    expect(t.length).toBeLessThan(longText.length);
    expect(t).toContain('已截断');
  });
});

describe('本会话允许：记忆键 grantKey', () => {
  it('write 工具按 `${sessionId}|tool:${name}` 归键（工具粒度），read 不可归键', () => {
    expect(grantKey('s1', toolDef('click')!)).toBe('s1|tool:click');
    expect(grantKey('s1', toolDef('hotkey')!)).toBe('s1|tool:hotkey');
    expect(grantKey('s2', toolDef('click')!)).toBe('s2|tool:click');
    expect(grantKey('s1', toolDef('click')!)).not.toBe(grantKey('s1', toolDef('type')!));
    expect(grantKey('s1', toolDef('screenshot')!)).toBeUndefined();
    expect(grantKey('s1', toolDef('tree')!)).toBeUndefined();
  });

  it('域级键 `${sessionId}|computer:write`：与工具键不同域、按会话隔离、可被 deleteSession 清', () => {
    const all = writeAllGrantKey('s1');
    expect(all).toBe('s1|computer:write');
    expect(all).toBe(writeAllGrantKey('s1'));
    expect(all).not.toBe(writeAllGrantKey('s2'));
    // 域级键不带工具名：任何工具的按工具键都不与它相等（两个命名空间互不覆盖）
    for (const n of ['click', 'type', 'hotkey', 'scroll', 'launch']) {
      expect(grantKey('s1', toolDef(n)!)).not.toBe(all);
    }
    const m = new GrantMemory();
    m.add(all);
    expect(m.has(all)).toBe(true);
    expect(m.deleteSession('s1')).toBe(1);
    expect(m.has(all)).toBe(false);
  });
});

describe('免审批档判定 isAutoApproveMode', () => {
  it('仅 auto/yolo 明确的免审批档且非 plan 期间通透；default/plan/缺省照旧审批', () => {
    expect(isAutoApproveMode('yolo')).toBe(true);
    expect(isAutoApproveMode('auto')).toBe(true);
    expect(isAutoApproveMode('default')).toBe(false);
    expect(isAutoApproveMode(undefined)).toBe(false);
    // plan 已拆为独立开关：plan 期间即使 auto/yolo 也照旧审批（只读意图）。
    expect(isAutoApproveMode('auto', true)).toBe(false);
    expect(isAutoApproveMode('yolo', true)).toBe(false);
    expect(isAutoApproveMode('default', true)).toBe(false);
    expect(isAutoApproveMode('auto', false)).toBe(true);
  });
});

describe('授权记忆 GrantMemory（内存 Map，cap 500 FIFO）', () => {
  it('add/has/clear 基本语义', () => {
    const m = new GrantMemory();
    m.add('s1|tool:click');
    expect(m.has('s1|tool:click')).toBe(true);
    expect(m.has('s1|tool:type')).toBe(false);
    m.clear();
    expect(m.has('s1|tool:click')).toBe(false);
    expect(m.size).toBe(0);
  });

  it('超出 500 条 FIFO 淘汰最旧键', () => {
    const m = new GrantMemory();
    for (let i = 0; i < GRANT_MEMORY_MAX + 10; i++) m.add(`s1|tool:t${i}`);
    expect(m.size).toBe(GRANT_MEMORY_MAX);
    expect(m.has('s1|tool:t0')).toBe(false);
    expect(m.has('s1|tool:t10')).toBe(true);
    expect(m.has(`s1|tool:t${GRANT_MEMORY_MAX + 9}`)).toBe(true);
  });

  it('deleteSession 按会话前缀清键，不影响其它会话与前缀相近会话', () => {
    const m = new GrantMemory();
    m.add('s1|tool:click');
    m.add('s1|tool:type');
    m.add('s2|tool:click');
    m.add('s1x|tool:click');
    m.deleteSession('s1');
    expect(m.has('s1|tool:click')).toBe(false);
    expect(m.has('s1|tool:type')).toBe(false);
    expect(m.has('s2|tool:click')).toBe(true);
    expect(m.has('s1x|tool:click')).toBe(true); // `s1|` 前缀不含 `s1x`
    expect(m.size).toBe(2);
  });
});

describe('会话独占闸口 decideOwner', () => {
  const owner = { sessionId: 'sess-aaaa-bbbb', lastActionAt: 1_000_000 };

  it('无占用 / 占用者即本会话 / 占用已超 TTL（含恰好到期）→ 放行', () => {
    expect(decideOwner(undefined, 's2', 1_000_000).decision).toBe('allow');
    expect(decideOwner(owner, 'sess-aaaa-bbbb', 1_000_000 + 60_000).decision).toBe('allow');
    expect(decideOwner(owner, 's2', 1_000_000 + OWNER_IDLE_TTL_MS).decision).toBe('allow');
    expect(decideOwner(owner, 's2', 1_000_000 + OWNER_IDLE_TTL_MS + 1).decision).toBe('allow');
  });

  it('占用属于其它会话且未过期 → 拒绝，文案含占用会话标识（前 8 位）与预计释放分钟数', () => {
    const g = decideOwner(owner, 's2', 1_000_000 + 5 * 60_000);
    expect(g.decision).toBe('deny');
    if (g.decision === 'deny') {
      expect(g.reason).toContain('电脑控制正被会话 sess-aaa 占用');
      expect(g.reason).toContain('约 5 分钟后释放');
    }
  });

  it('释放分钟数向上取整（不足 1 分钟按 1 分钟）', () => {
    const g = decideOwner(owner, 's2', 1_000_000 + OWNER_IDLE_TTL_MS - 30_000);
    expect(g.decision).toBe('deny');
    if (g.decision === 'deny') expect(g.reason).toContain('约 1 分钟后释放');
  });
});
