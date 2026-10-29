/**
 * 赛马上下文摘录纯函数测试（桌面 + 移动端唯一真源）。
 *
 * 行为锁覆盖：分类四类（确认类 / 操作指令 / 无信息量 / 与任务重复）的
 * 整句锚定与保守方向、归一化边界、勾选默认值、序列化（编号 / 上限截断 /
 * 首条超限保头 / 双语标题）、**分发契约常量**（收件人与排除项并集必须覆盖
 * 全部角色，防止后端接线与 UI tip 脱钩），以及双模式（conversation）：
 * 轮次聚合（助手正文 + 工具文件轨迹 + 历史赛马交付卡）、多轮不串、单轮
 * 6000 字截断、24k 预算下用户要求优先、状态转换函数的 touched 保护与
 * 无变化返回原引用、isConversationSeed 判据。
 */
import { describe, expect, it } from 'vitest';

import { RACE_ROLES } from './race';
import {
  SEED_ASSISTANT_TURN_MAX,
  SEED_CONVERSATION_TEXT_MAX,
  SEED_EXCLUDED_ROLES,
  SEED_RECEIVER_ROLES,
  SEED_TEXT_MAX,
  buildSeedItems,
  classifySeedText,
  countSeedEntries,
  defaultSeedChecked,
  editSeedItemText,
  hasSeedAssistantContext,
  isConversationSeed,
  mergeSeedItems,
  normalizeSeedText,
  reclassifySeedItems,
  seedReceiverRoles,
  serializeContextSeed,
  setAllSeedItemsChecked,
  toggleSeedItem,
  toggleSeedItemAssistant,
  type RaceSeedItem,
  type SeedSourceMessage,
} from './raceSeed';

const item = (text: string, checked = true): RaceSeedItem => ({
  id: `i-${text}`,
  text,
  kind: 'normal',
  checked,
});

const msg = (kind: string, id: string, text: string): SeedSourceMessage => ({ kind, id, text });

/** 助手正文消息（streaming 默认 false）。 */
const assistantMsg = (id: string, text: string, streaming = false): SeedSourceMessage => ({
  kind: 'text',
  id,
  text,
  streaming,
});

/** 工具调用消息（只关心路径与状态，其余字段与双端顶层同构）。 */
const toolMsg = (id: string, locations: string[], status = 'completed'): SeedSourceMessage => ({
  kind: 'tool_call',
  id,
  locations,
  status,
  toolName: 'read',
  toolKind: 'read',
});

/** 带助手分析的条目（conversation 模式素材）。 */
const assisted = (text: string, assistantText: string, extra: Partial<RaceSeedItem> = {}): RaceSeedItem => ({
  id: `i-${text}`,
  text,
  kind: 'normal',
  checked: true,
  assistantText,
  fileCount: 1,
  includeAssistant: true,
  ...extra,
});

const RACE_CARD = {
  raceId: 'r1',
  prompt: '把设置页的旧版按钮删掉',
  finalPlan: '1. 删除旧按钮\n2. 同步 i18n',
  version: 2,
  delivered: true,
};

describe('normalizeSeedText', () => {
  it('去空白、去中英标点、转小写，保留实义符号', () => {
    expect(normalizeSeedText(' 好的。 ')).toBe('好的');
    expect(normalizeSeedText('OK！')).toBe('ok');
    expect(normalizeSeedText('修 C++ / C# 编译')).toBe('修c++/c#编译');
  });
});

describe('classifySeedText —— 确认类（整句锚定）', () => {
  it('短确认词命中', () => {
    for (const t of ['继续', '好的', '好', '嗯嗯', 'OK', 'okay', '收到', '谢谢']) {
      expect(classifySeedText(t, '')).toBe('ack');
    }
  });

  it('带内容的句子不被误杀（锚定 ^...$）', () => {
    expect(classifySeedText('继续修一下 X 模块的样式', '')).toBe('normal');
    expect(classifySeedText('好的，另外把日志级别调成 debug', '')).toBe('normal');
  });
});

describe('classifySeedText —— 操作指令', () => {
  it('对宿主助手的操作类命中', () => {
    for (const t of ['停', '暂停', '撤销', '重来', '换个引擎', '继续跑', 'stop']) {
      expect(classifySeedText(t, '')).toBe('op');
    }
  });
});

describe('classifySeedText —— 无信息量（指代 / 照旧句式）', () => {
  it('短指代句命中', () => {
    expect(classifySeedText('就按刚才那个来', '')).toBe('vague');
    expect(classifySeedText('照旧', '')).toBe('vague');
    expect(classifySeedText('刚才那个', '')).toBe('vague');
  });

  it('保守方向：带实义的短指令不被误杀（不是「含指代词就算」）', () => {
    expect(classifySeedText('把这个文件删掉', '')).toBe('normal');
    expect(classifySeedText('那个按钮换成图标', '')).toBe('normal');
  });

  it('长句含指代词仍有实义 → 不判无信息量', () => {
    expect(classifySeedText('刚才那个方案里 X 是错的，改成 Y 并补测试', '')).toBe('normal');
  });
});

describe('classifySeedText —— 与任务书重复', () => {
  const prompt = '把设置页的旧版按钮删掉，并同步 i18n 文案';

  it('完全相同 / 仅标点差异 → dup', () => {
    expect(classifySeedText('把设置页的旧版按钮删掉，并同步 i18n 文案', prompt)).toBe('dup');
    expect(classifySeedText('把设置页的旧版按钮删掉并同步 i18n 文案', prompt)).toBe('dup');
  });

  it('历史里完整说过、此次精简（前缀）→ dup', () => {
    expect(classifySeedText('把设置页的旧版按钮删掉', prompt)).toBe('dup');
  });

  it('保守方向：长度差一倍以上不判重（宁可漏判，不可误杀）', () => {
    expect(classifySeedText('加个按钮', prompt)).toBe('normal');
  });

  it('保守方向：中等相似但不是同一要求 → 不判重', () => {
    expect(classifySeedText('改一下登录按钮的悬停颜色', '改一下登录按钮的悬浮颜色')).toBe('normal');
  });

  it('任务书为空 → 不可能重复', () => {
    expect(classifySeedText('把设置页的旧版按钮删掉', '')).toBe('normal');
  });
});

describe('defaultSeedChecked', () => {
  it('只有正式要求默认勾选', () => {
    expect(defaultSeedChecked('normal')).toBe(true);
    for (const k of ['ack', 'op', 'vague', 'dup'] as const) expect(defaultSeedChecked(k)).toBe(false);
  });
});

describe('buildSeedItems', () => {
  it('只收用户消息、保序、去空白、带分类与默认勾选态', () => {
    const items = buildSeedItems(
      [
        msg('user', 'u1', '  先看 A 模块  '),
        msg('text', 'a1', '助手正文不进摘录'),
        msg('thinking', 't1', '思考不进'),
        msg('user', 'u2', '继续'),
        msg('user', 'u3', '   '),
        msg('user', 'u4', '把设置页的旧版按钮删掉'),
      ],
      '把设置页的旧版按钮删掉',
    );
    expect(items.map((i) => i.id)).toEqual(['u1', 'u2', 'u4']);
    expect(items.map((i) => i.text)).toEqual(['先看 A 模块', '继续', '把设置页的旧版按钮删掉']);
    expect(items.map((i) => i.kind)).toEqual(['normal', 'ack', 'dup']);
    expect(items.map((i) => i.checked)).toEqual([true, false, false]);
  });
});

describe('serializeContextSeed', () => {
  it('空 / 全未勾选 → 空串（调用方据此传 undefined）', () => {
    expect(serializeContextSeed([])).toBe('');
    expect(serializeContextSeed([item('a', false), item('b', false)])).toBe('');
  });

  it('只序列化勾选条目并按序编号', () => {
    const out = serializeContextSeed([item('第一条要求'), item('被跳过', false), item('第二条要求')]);
    expect(out.split('\n')).toEqual(['【我此前的历次要求（按时间顺序）】', '1. 第一条要求', '2. 第二条要求']);
  });

  it('英文标题', () => {
    expect(serializeContextSeed([item('req')], 'en').split('\n')[0]).toBe('[My earlier requests (chronological)]');
  });

  it('超上限按条目边界截断并注明（不从中途切句）', () => {
    const out = serializeContextSeed([item('x'.repeat(3000)), item('y'.repeat(3000)), item('z'.repeat(3000))]);
    expect(out).toContain('x'.repeat(3000));
    expect(out).toContain('y'.repeat(3000));
    expect(out).not.toContain('z'.repeat(3000));
    expect(out).toContain('已省略');
    expect(out.length).toBeLessThan(SEED_TEXT_MAX + 64);
  });

  it('首条就超上限 → 保头截断，仍能看到该条要求', () => {
    const out = serializeContextSeed([item('z'.repeat(SEED_TEXT_MAX * 2))]);
    const lines = out.split('\n');
    expect(lines[1]!.startsWith('1. zzz')).toBe(true);
    expect(lines[1]!.endsWith('…')).toBe(true);
    expect(out).toContain('已省略');
  });
});

describe('分发契约常量', () => {
  it('收件人 + 排除项并集覆盖全部角色（含 preJudge）', () => {
    const all = new Set<string>([...RACE_ROLES, 'preJudge']);
    const covered = new Set<string>([...SEED_RECEIVER_ROLES, ...SEED_EXCLUDED_ROLES]);
    expect([...all].sort()).toEqual([...covered].sort());
  });

  it('执行与审计恒定不收摘录', () => {
    expect([...SEED_EXCLUDED_ROLES]).toEqual(['builder', 'auditor']);
    for (const r of seedReceiverRoles({ racerC: true, preJudge: true })) {
      expect([...(SEED_EXCLUDED_ROLES as readonly string[])]).not.toContain(r);
    }
  });

  it('选手 C 与 AI 初审按当场配置出现', () => {
    expect(seedReceiverRoles()).toEqual(['racerA', 'racerB', 'judge']);
    expect(seedReceiverRoles({ racerC: true })).toEqual(['racerA', 'racerB', 'racerC', 'judge']);
    expect(seedReceiverRoles({ preJudge: true })).toEqual(['racerA', 'racerB', 'judge', 'preJudge']);
  });
});

// ---------------------------------------------------------------- 双模式（conversation）

describe('buildSeedItems —— 噪声过滤与窗口缺口', () => {
  it('引擎内部记账 / 裸围栏碎片不进助手分析；planDoc 例外保留', () => {
    const book = '<analysis>internal chronology</analysis><summary>compact checkpoint</summary>';
    const items = buildSeedItems(
      [
        msg('user', 'u1', '要求'),
        assistantMsg('a1', book), // 非 planDoc：过滤
        assistantMsg('a2', '```'), // 裸围栏：过滤
        { kind: 'text', id: 'a3', text: book, streaming: false, planDoc: true }, // planDoc：保留
        { kind: 'text', id: 'a4', text: '```\nreal code\n```', streaming: false }, // 完整代码块：保留
      ],
      '',
    );
    expect(items[0]!.assistantText).toBe(`${book}\n\n\`\`\`\nreal code\n\`\`\``);
  });

  it('system / plan 插在回合中间不封口；turnId 0/-1 哨兵按顺序归轮', () => {
    const items = buildSeedItems(
      [
        // a 侧哨兵：user turnId=0，助手真实 turnId=5 → 必须按顺序归轮
        { kind: 'user', id: 'u1', turnId: 0, text: '要求一' },
        { kind: 'text', id: 'a1', turnId: 5, text: '前半段分析' },
        { kind: 'system', id: 's1', turnId: -1, text: '上下文已压缩' },
        { kind: 'plan', id: 'p1', turnId: 0 },
        // b 侧哨兵：user turnId=5，助手 turnId=0 / -1 → 仍必须归入本轮
        { kind: 'user', id: 'u2', turnId: 5, text: '要求二' },
        { kind: 'text', id: 'a2', turnId: 0, text: '零号分析' },
        { kind: 'tool_call', id: 't1', turnId: -1, locations: ['src/b.ts'], status: 'completed' },
        { kind: 'text', id: 'a3', turnId: 5, text: '正常分析' },
      ],
      '',
    );
    expect(items[0]!.assistantText).toBe('前半段分析');
    expect(items[1]!.assistantText).toContain('零号分析');
    expect(items[1]!.assistantText).toContain('正常分析');
    expect(items[1]!.fileCount).toBe(1);
  });

  it('gapIndex 真实缺口边界：缺口后的前导助手正文/工具丢弃到下一个 user', () => {
    const items = buildSeedItems(
      [
        { kind: 'user', id: 'u1', turnId: 0, text: 'follow-up A' },
        { kind: 'text', id: 'a2', turnId: 2, text: 'answer B' },
        { kind: 'tool_call', id: 't2', turnId: 2, locations: ['b.ts'], status: 'completed' },
        { kind: 'user', id: 'u2', turnId: 2, text: 'follow-up B' },
        { kind: 'text', id: 'a3', turnId: 2, text: 'answer B2' },
      ],
      '',
      'zh',
      1,
    );
    expect(items[0]!.assistantText).toBeUndefined();
    expect(items[1]!.assistantText).toBe('answer B2');
  });

  it('turnId 不一致（手机窗口中间缺口）→ 尾部助手内容不得挂到前一轮', () => {
    const items = buildSeedItems(
      [
        { kind: 'user', id: 'u1', turnId: 1, text: 'request A' },
        { kind: 'text', id: 'a2', turnId: 2, text: 'answer B' },
        { kind: 'tool_call', id: 't2', turnId: 2, locations: ['b.ts'], status: 'completed' },
        { kind: 'user', id: 'u2', turnId: 3, text: 'request C' },
        { kind: 'text', id: 'a3', turnId: 3, text: 'answer C' },
      ],
      '',
    );
    expect(items[0]!.assistantText).toBeUndefined();
    expect(items[1]!.assistantText).toBe('answer C');
  });

  it('纯图片用户轮次也生成可勾选条目并保留原始消息 id', () => {
    const items = buildSeedItems([{ kind: 'user', id: 'img-1', text: '', attachments: ['shot.png'] }], '');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'img-1', text: '[图片附件]', checked: true });
    const remote = buildSeedItems([{ kind: 'user', id: 'img-remote', text: '', imageCount: 1 }], '');
    expect(remote[0]).toMatchObject({ id: 'img-remote', text: '[图片附件]', checked: true });
  });

  it('英文界面：文件轨迹与截断标记不混入中文', () => {
    const items = buildSeedItems(
      [msg('user', 'u1', 'req'), assistantMsg('a1', 'body'), toolMsg('t1', ['/repo/a.ts', '/repo/b.ts'])],
      '',
      'en',
    );
    expect(items[0]!.assistantText).toBe('Files: /repo/a.ts, /repo/b.ts\n\nbody');
    const long = buildSeedItems(
      [msg('user', 'u2', 'req2'), assistantMsg('a2', 'X'.repeat(8000))],
      '',
      'en',
    );
    expect(long[0]!.assistantText).toContain('(assistant analysis truncated)');
    expect(long[0]!.assistantText).not.toContain('本轮助手分析');
  });
});

describe('buildSeedItems —— 轮次聚合（conversation 素材）', () => {
  it('助手正文 + 工具文件轨迹 → assistantText（先列文件再接正文）、fileCount、includeAssistant', () => {
    const items = buildSeedItems(
      [
        msg('user', 'u1', '把 A 模块改成 B'),
        assistantMsg('a1', '先看 A 模块的实现'),
        toolMsg('t1', ['/repo/src/a.ts', '/repo/src/b.ts']),
        assistantMsg('a2', '建议先改 a.ts 再改 b.ts'),
        toolMsg('t2', ['/repo/src/a.ts']), // 重复路径只计一次
      ],
      '',
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.assistantText).toBe(
      '涉及文件：/repo/src/a.ts、/repo/src/b.ts\n\n先看 A 模块的实现\n\n建议先改 a.ts 再改 b.ts',
    );
    expect(items[0]!.fileCount).toBe(2);
    expect(items[0]!.includeAssistant).toBe(true);
    expect(items[0]!.isRaceResult).toBeUndefined();
  });

  it('只有文件轨迹 → 只有「涉及文件」行；只有正文 → 正文（fileCount 0）', () => {
    const filesOnly = buildSeedItems([msg('user', 'u1', '要求'), toolMsg('t1', ['/repo/a.ts'])], '');
    expect(filesOnly[0]!.assistantText).toBe('涉及文件：/repo/a.ts');
    expect(filesOnly[0]!.fileCount).toBe(1);
    const textOnly = buildSeedItems([msg('user', 'u1', '要求'), assistantMsg('a1', '分析')], '');
    expect(textOnly[0]!.assistantText).toBe('分析');
    expect(textOnly[0]!.fileCount).toBe(0);
  });

  it('多轮归属：第二个 user 的助手内容不串到第一条', () => {
    const items = buildSeedItems(
      [
        msg('user', 'u1', '第一轮要求'),
        assistantMsg('a1', '第一轮助手分析'),
        msg('user', 'u2', '第二轮要求'),
        assistantMsg('a2', '第二轮助手分析'),
      ],
      '',
    );
    expect(items.map((i) => i.id)).toEqual(['u1', 'u2']);
    expect(items[0]!.assistantText).toBe('第一轮助手分析');
    expect(items[1]!.assistantText).toBe('第二轮助手分析');
  });

  it('流式正文不纳入、空白正文忽略', () => {
    const items = buildSeedItems(
      [
        msg('user', 'u1', '要求'),
        assistantMsg('a1', '半截流式', true),
        assistantMsg('a2', '   '),
        assistantMsg('a3', '完整分析'),
      ],
      '',
    );
    expect(items[0]!.assistantText).toBe('完整分析');
  });

  it('失败工具仍保留路径（失败尝试也是线索），无 locations 的工具不收集', () => {
    const items = buildSeedItems(
      [
        msg('user', 'u1', '要求'),
        toolMsg('t1', ['/repo/x.ts'], 'failed'),
        { kind: 'tool_call', id: 't2', status: 'completed' },
      ],
      '',
    );
    expect(items[0]!.assistantText).toBe('涉及文件：/repo/x.ts');
    expect(items[0]!.fileCount).toBe(1);
  });

  it('工具路径的空白项被跳过，只列真实文件（去重按 trim 后比较）', () => {
    const items = buildSeedItems(
      [msg('user', 'u1', '要求'), toolMsg('t1', ['', '  ', '/repo/a.ts', '/repo/a.ts '])],
      '',
    );
    expect(items[0]!.assistantText).toBe('涉及文件：/repo/a.ts');
    expect(items[0]!.fileCount).toBe(1);
  });

  it('单轮工具文件轨迹最多 12 个（去重保序后截断）', () => {
    const many = Array.from({ length: 15 }, (_, i) => `/repo/f${i}.ts`);
    const items = buildSeedItems([msg('user', 'u1', '要求'), toolMsg('t1', many)], '');
    expect(items[0]!.fileCount).toBe(12);
    expect(items[0]!.assistantText).toContain('/repo/f11.ts');
    expect(items[0]!.assistantText).not.toContain('/repo/f12.ts');
  });

  it('单轮助手正文超 6000 字 → 保头 70% + 截断标记 + 尾部 30%（总长 ≤ 6000）', () => {
    const body = 'H'.repeat(5000) + 'T'.repeat(5000);
    const items = buildSeedItems([msg('user', 'u1', '要求'), assistantMsg('a1', body)], '');
    const at = items[0]!.assistantText!;
    // 预算 = 6000 − 截断标记 18 字；保头 4187 / 尾部 1795。
    expect(at.startsWith('H'.repeat(4187))).toBe(true);
    expect(at.endsWith('T'.repeat(1795))).toBe(true);
    expect(at).toContain('…（本轮助手分析过长，已截断）…');
    expect(at.length).toBe(SEED_ASSISTANT_TURN_MAX);
  });

  it('无助手产出的轮次整体省略新字段（旧 toEqual 兼容）', () => {
    const items = buildSeedItems(
      [msg('user', 'u1', '要求'), msg('thinking', 'th1', '思考不进'), assistantMsg('a0', '')],
      '',
    );
    expect(Object.keys(items[0]!)).toEqual(['id', 'text', 'kind', 'checked']);
  });

  it('首条 user 之前的助手产出无归属轮次，不串到任何条目', () => {
    const items = buildSeedItems([assistantMsg('a0', '开场白'), msg('user', 'u1', '要求')], '');
    expect(items[0]!.assistantText).toBeUndefined();
  });

  it('空文本 user 仍开启新轮次：其后助手内容不会串回上一条', () => {
    const items = buildSeedItems(
      [
        msg('user', 'u1', '第一轮要求'),
        assistantMsg('a1', '第一轮分析'),
        msg('user', 'u2', '   '),
        assistantMsg('a2', '第二轮分析'),
        msg('user', 'u3', '第三轮要求'),
      ],
      '',
    );
    expect(items.map((i) => i.id)).toEqual(['u1', 'u3']);
    expect(items[0]!.assistantText).toBe('第一轮分析');
    expect(items[1]!.assistantText).toBeUndefined();
  });
});

describe('buildSeedItems —— 历史赛马交付卡', () => {
  it('user-only 保留宿主原消息文本；assistantText 带最终方案与版本号；isRaceResult/includeAssistant', () => {
    const items = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: '赛马完成：很长的汇报正文……', raceResult: RACE_CARD }],
      '',
    );
    // user-only 逐字节兼容：条目 text 必须是宿主原消息，不得被改写成「上一场赛马：…」。
    expect(items[0]!.text).toBe('赛马完成：很长的汇报正文……');
    expect(serializeContextSeed(items, 'zh')).toBe(
      '【我此前的历次要求（按时间顺序）】\n1. 赛马完成：很长的汇报正文……',
    );
    expect(items[0]!.kind).toBe('normal');
    expect(items[0]!.checked).toBe(true);
    expect(items[0]!.isRaceResult).toBe(true);
    expect(items[0]!.raceResultPrompt).toBe('把设置页的旧版按钮删掉');
    expect(items[0]!.raceResultDelivered).toBe(true);
    expect(items[0]!.includeAssistant).toBe(true);
    expect(items[0]!.assistantText).toBe('【上一场赛马最终方案 v2】\n1. 删除旧按钮\n2. 同步 i18n');
  });

  it('conversation 顶层行用任务要求；未交付时如实标注（不冒充已核实事实）', () => {
    const delivered = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: '汇报正文', raceResult: RACE_CARD }],
      '',
    );
    const out = serializeContextSeed(delivered, 'zh', 'conversation');
    expect(out).toContain('1. 【我的要求】上一场赛马：把设置页的旧版按钮删掉');
    expect(out).not.toContain('汇报正文');

    const undelivered = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: '汇报正文', raceResult: { ...RACE_CARD, delivered: false } }],
      '',
    );
    const out2 = serializeContextSeed(undelivered, 'zh', 'conversation');
    expect(out2).toContain('1. 【我的要求】上一场赛马（未交付）：把设置页的旧版按钮删掉');
    expect(out2).toContain('【上一场赛马最终方案 v2（未交付）】');
  });

  it('英文 raceResult 标签不混入中文', () => {
    const items = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: 'report', raceResult: RACE_CARD }],
      '',
      'en',
    );
    const out = serializeContextSeed(items, 'en', 'conversation');
    expect(out).toContain('1. [My request]Previous race: ');
    expect(out).toContain('[Previous race final plan v2]');
    expect(out).not.toContain('上一场赛马');
    expect(out).not.toContain('最终方案');
  });

  it('审计未通过但人工放行：顶层与方案头明确标注，不冒充普通最终方案', () => {
    const items = buildSeedItems(
      [{
        kind: 'user',
        id: 'r1',
        text: '汇报正文',
        raceResult: { ...RACE_CARD, auditPassed: false, overridden: true },
      }],
      '',
    );
    const out = serializeContextSeed(items, 'zh', 'conversation');
    expect(out).toContain('1. 【我的要求】上一场赛马（审计未通过 · 人工放行）：把设置页的旧版按钮删掉');
    expect(out).toContain('【上一场赛马最终方案 v2（审计未通过 · 人工放行）】');
  });

  it('英文未交付赛马卡：前缀与方案头都带 not delivered，不混中文', () => {
    const items = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: 'report', raceResult: { ...RACE_CARD, delivered: false } }],
      '',
      'en',
    );
    const out = serializeContextSeed(items, 'en', 'conversation');
    expect(out).toContain('1. [My request]Previous race (not delivered): ');
    expect(out).toContain('[Previous race final plan v2 (not delivered)]');
    expect(out).not.toContain('未交付');
  });

  it('用户编辑 raceResult 条目后 conversation 使用编辑文本（所见即所带）', () => {
    const items = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: '汇报正文', raceResult: RACE_CARD }],
      '',
    );
    const edited = editSeedItemText(items, 'r1', '用户编辑后的要求');
    expect(edited[0]!.textEdited).toBe(true);
    const userOnly = serializeContextSeed(edited, 'zh');
    expect(userOnly).toContain('1. 用户编辑后的要求');
    const conversation = serializeContextSeed(edited, 'zh', 'conversation');
    expect(conversation).toContain('1. 【我的要求】用户编辑后的要求');
    expect(conversation).not.toContain('上一场赛马：把设置页的旧版按钮删掉');
  });

  it('与工具轨迹合并时先列文件、再列方案正文', () => {
    const items = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: '汇报', raceResult: RACE_CARD }, toolMsg('t1', ['/repo/race.ts'])],
      '',
    );
    expect(items[0]!.assistantText).toBe(
      '涉及文件：/repo/race.ts\n\n【上一场赛马最终方案 v2】\n1. 删除旧按钮\n2. 同步 i18n',
    );
    expect(items[0]!.fileCount).toBe(1);
  });

  it('交付卡之后的助手正文接在方案正文之后（同一轮）', () => {
    const items = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: '汇报', raceResult: RACE_CARD }, assistantMsg('a1', '后续分析')],
      '',
    );
    expect(items[0]!.assistantText).toBe(
      '【上一场赛马最终方案 v2】\n1. 删除旧按钮\n2. 同步 i18n\n\n后续分析',
    );
  });

  it('交付卡 finalPlan 为空 → 只带版本标题（不拼空正文）', () => {
    const items = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: '汇报', raceResult: { ...RACE_CARD, finalPlan: '' } }],
      '',
    );
    expect(items[0]!.assistantText).toBe('【上一场赛马最终方案 v2】');
    expect(items[0]!.fileCount).toBe(0);
  });

  it('交付卡最终方案超 6000 字 → 单轮上限仍生效（raceResult 不得绕过）', () => {
    const items = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: '汇报', raceResult: { ...RACE_CARD, finalPlan: 'P'.repeat(10_000) } }],
      '',
    );
    const at = items[0]!.assistantText!;
    expect(at.length).toBe(SEED_ASSISTANT_TURN_MAX);
    expect(at).toContain('…（本轮助手分析过长，已截断）…');
  });
});

describe('serializeContextSeed —— conversation 模式', () => {
  it('标题 + 每个勾选轮次一条顶层编号行 + 助手块 3 空格缩进（空行保留）', () => {
    const out = serializeContextSeed(
      [assisted('把 A 改成 B', '涉及文件：/repo/a.ts\n\n先看 A'), assisted('再补测试', '补 e2e')],
      'zh',
      'conversation',
    );
    expect(out.split('\n')).toEqual([
      '【前序对话脉络（按时间顺序 · 含我方要求与助手调研分析）】',
      '1. 【我的要求】把 A 改成 B',
      '   【助手分析与定位】',
      '   涉及文件：/repo/a.ts',
      '   ',
      '   先看 A',
      '2. 【我的要求】再补测试',
      '   【助手分析与定位】',
      '   补 e2e',
    ]);
  });

  it('顶层编号行仍按 /^\\d+\\.\\s/ 可计数（RaceView.seedLineCount 口径）', () => {
    const out = serializeContextSeed(
      [assisted('要求一', '分析一'), assisted('要求二', '分析二'), item('跳过', false)],
      'zh',
      'conversation',
    );
    const numbered = out.split('\n').filter((line) => /^\d+\.\s/.test(line));
    expect(numbered).toHaveLength(2);
    expect(numbered[0]).toBe('1. 【我的要求】要求一');
    expect(numbered[1]).toBe('2. 【我的要求】要求二');
  });

  it('includeAssistant=false 的轮次无助手块；未勾选条目不出现', () => {
    const out = serializeContextSeed(
      [
        assisted('保留的要求', '这段分析被关掉', { includeAssistant: false }),
        assisted('未勾选要求', '未勾选分析', { checked: false }),
        assisted('第二条要求', '第二条分析'),
      ],
      'zh',
      'conversation',
    );
    expect(out).not.toContain('这段分析被关掉');
    expect(out).not.toContain('未勾选要求');
    expect(out).not.toContain('未勾选分析');
    expect(out).toContain('2. 【我的要求】第二条要求');
    expect(out).toContain('   第二条分析');
  });

  it('所有勾选轮次都关闭助手分析 → 退回 user-only 标题与格式', () => {
    const out = serializeContextSeed(
      [assisted('要求', '分析', { includeAssistant: false })],
      'zh',
      'conversation',
    );
    expect(out).toBe('【我此前的历次要求（按时间顺序）】\n1. 【我的要求】要求');
    expect(isConversationSeed(out)).toBe(false);
  });

  it('全部助手块关闭仍保持 24k 预算（不降回 user-only 的 8k）', () => {
    const long = '要'.repeat(9000);
    const out = serializeContextSeed([assisted(long, '分析', { includeAssistant: false })], 'zh', 'conversation');
    expect(out).toContain(long);
    expect(out.length).toBeGreaterThan(9000);
    expect(out).not.toContain('已省略');
  });

  it('全部助手块关闭时历史赛马卡只带任务要求，不重新带回宿主汇报全文', () => {
    const items = buildSeedItems(
      [{ kind: 'user', id: 'r1', text: '【最终方案 v1】\nSECRET PRIOR PLAN', raceResult: RACE_CARD }],
      '',
    );
    const out = serializeContextSeed(
      items.map((it) => ({ ...it, includeAssistant: false })),
      'zh',
      'conversation',
    );
    expect(out).toContain('1. 【我的要求】上一场赛马：把设置页的旧版按钮删掉');
    expect(out).not.toContain('SECRET PRIOR PLAN');
    expect(out).not.toContain('【最终方案 v1】');
  });

  it('混合集合：一条助手块被关 + 一条普通要求 → 仍退回 user-only（不得谎报完整脉络）', () => {
    const out = serializeContextSeed(
      [assisted('要求一', '分析', { includeAssistant: false }), item('要求二')],
      'zh',
      'conversation',
    );
    expect(out.startsWith('【我此前的历次要求（按时间顺序）】')).toBe(true);
    expect(out).not.toContain('【前序对话脉络');
    expect(isConversationSeed(out)).toBe(false);
  });

  it('唯一带助手块的条目被取消勾选 → 退回 user-only', () => {
    const out = serializeContextSeed(
      [assisted('要求一', '分析', { checked: false }), item('要求二')],
      'zh',
      'conversation',
    );
    expect(out.startsWith('【我此前的历次要求（按时间顺序）】')).toBe(true);
    expect(out).not.toContain('【前序对话脉络');
  });

  it('includeAssistant 缺省视为 true（有 assistantText 即带上）', () => {
    const out = serializeContextSeed(
      [{ id: 'u1', text: '要求', kind: 'normal', checked: true, assistantText: '分析' }],
      'zh',
      'conversation',
    );
    expect(out).toContain('   【助手分析与定位】');
    expect(out).toContain('   分析');
  });

  it('空白 assistantText 不渲染助手块（公共 API 入口的跳过出口）', () => {
    const out = serializeContextSeed([assisted('要求', '   ')], 'zh', 'conversation');
    expect(out.split('\n')).toEqual([
      '【我此前的历次要求（按时间顺序）】',
      '1. 【我的要求】要求',
    ]);
    expect(out).not.toContain('【助手分析与定位】');
    expect(out).not.toContain('…');
  });

  it('英文标题与标签', () => {
    const out = serializeContextSeed([assisted('req', 'analysis')], 'en', 'conversation');
    expect(out.split('\n')[0]).toBe(
      '[Prior conversation context (chronological · my requests + assistant research)]',
    );
    expect(out).toContain('1. [My request]req');
    expect(out).toContain('   [Assistant analysis & locations]');
  });

  it('空 / 全未勾选 → 空串', () => {
    expect(serializeContextSeed([], 'zh', 'conversation')).toBe('');
    expect(serializeContextSeed([item('a', false)], 'zh', 'conversation')).toBe('');
  });

  it('countSeedEntries：多行正文续行缩进，双模式均不把正文编号列表计成新条目', () => {
    const items = [
      assisted('请按以下要求改造：\n1. 保留现有协议\n2. 补齐双端测试', '分析：\n1. 先定位调用方'),
      item('第二条要求'),
    ];
    for (const mode of ['user-only', 'conversation'] as const) {
      const out = serializeContextSeed(items, 'zh', mode);
      expect(countSeedEntries(out)).toBe(2);
      expect(out).toContain('\n   1. 保留现有协议');
      expect(out).toContain('\n   2. 补齐双端测试');
      expect(out).toContain(mode === 'conversation' ? '\n2. 【我的要求】第二条要求' : '\n2. 第二条要求');
    }
    expect(countSeedEntries(serializeContextSeed(items, 'zh', 'user-only'))).toBe(2);
    expect(countSeedEntries(serializeContextSeed([item('单条')]))).toBe(1);
  });

  it('多行首条超限：续行缩进后正文编号不冒充新条目', () => {
    const long = `要求开始\n${'x'.repeat(SEED_CONVERSATION_TEXT_MAX * 2)}\n1. 不应被当成第二条`;
    const userOnly = serializeContextSeed([item(long)], 'zh', 'user-only');
    expect(countSeedEntries(userOnly)).toBe(1);
    expect(userOnly.match(/已省略/g)).toHaveLength(1);
    const conversation = serializeContextSeed([assisted(long, '')], 'zh', 'conversation');
    expect(countSeedEntries(conversation)).toBe(1);
    expect(conversation).not.toContain('\n1. 不应被当成第二条');
    expect(conversation.length).toBeLessThanOrEqual(SEED_CONVERSATION_TEXT_MAX);
  });

  it('多行首条截断点之前含正文编号：保头截断也缩进续行，计数不膨胀', () => {
    const long = `要求开始\n1. 这是正文编号不是第二条\n${'x'.repeat(SEED_CONVERSATION_TEXT_MAX * 2)}`;
    for (const mode of ['user-only', 'conversation'] as const) {
      const out = serializeContextSeed([assisted(long, '')], 'zh', mode);
      expect(countSeedEntries(out)).toBe(1);
      expect(out).toContain('\n   1. 这是正文编号不是第二条');
      expect(out).not.toContain('\n1. 这是正文编号不是第二条');
    }
  });

  it('第三参缺省 = user-only（与旧输出逐字节一致）', () => {
    const items = [item('第一条要求'), item('被跳过', false), item('第二条要求')];
    expect(serializeContextSeed(items, 'zh', 'user-only')).toBe(serializeContextSeed(items, 'zh'));
    expect(serializeContextSeed(items)).toBe(serializeContextSeed(items, 'zh', 'user-only'));
  });

  it('预算：助手块超预算时截断，全部勾选用户要求一条不丢；截断后不再追加后续助手块', () => {
    const items = Array.from({ length: 10 }, (_, i) =>
      assisted(`要求第${i + 1}条`, `助手分析${i + 1}：` + 'x'.repeat(4000)),
    );
    const out = serializeContextSeed(items, 'zh', 'conversation');
    for (let i = 0; i < 10; i++) expect(out).toContain(`${i + 1}. 【我的要求】要求第${i + 1}条`);
    // 标题与全部要求行都计入 24k 预算：输出绝不越过上限（无松弛）。
    expect(out.length).toBeLessThanOrEqual(SEED_CONVERSATION_TEXT_MAX);
    expect(out).toContain('…'); // 至少一条助手块被尾部截断
    // 某块截断后 assistantClosed：后续助手块不再追加（要求行仍然照常输出）。
    expect(out).toContain('【助手分析与定位】');
    expect(out).not.toContain('助手分析7：');
    expect(out).not.toContain('助手分析10：');
    expect(out.trimEnd().endsWith('10. 【我的要求】要求第10条')).toBe(true);
  });

  it('预算：用户要求自身超限 → 按条目边界截断并注明，助手块整体让位', () => {
    const out = serializeContextSeed(
      [assisted('z'.repeat(SEED_CONVERSATION_TEXT_MAX * 2), '这段助手分析不该出现')],
      'zh',
      'conversation',
    );
    const lines = out.split('\n');
    expect(lines[0]).toBe('【前序对话脉络（按时间顺序 · 含我方要求与助手调研分析）】');
    expect(lines[1]!.startsWith('1. 【我的要求】zzz')).toBe(true);
    expect(lines[1]!.endsWith('…')).toBe(true);
    // 截断行长度按「标题 + 首条保留位」推算：正文只保留到预算留白前。
    expect(lines[1]!.length).toBe(SEED_CONVERSATION_TEXT_MAX - lines[0]!.length - 24 + 1);
    expect(out).toContain('已省略');
    expect(out).not.toContain('这段助手分析不该出现');
    // 总长锁 24k（防「保留全文再补 …」一类实现漏掉预算）。
    expect(out.length).toBeLessThanOrEqual(SEED_CONVERSATION_TEXT_MAX);
    // 不截断正文的反例：装得下的长要求逐字保留、不补省略标记。
    const fit = serializeContextSeed([assisted('z'.repeat(200), '不该出现')], 'zh', 'conversation');
    expect(fit).toContain('z'.repeat(200));
    expect(fit).not.toContain('已省略');
    expect(fit.length).toBeLessThan(SEED_CONVERSATION_TEXT_MAX);
  });

  it('预算：en 单条超长要求 → 首条保留位不足时重排，截断标记不得越 24k', () => {
    // en 截断标记（50 字）远大于 SEED_FIRST_RESERVE(24)，首条超限必须走
    // 「上限 − 标记成本」重排；删掉该分支会输出 24029 > 24000。
    const out = serializeContextSeed(
      [assisted('z'.repeat(SEED_CONVERSATION_TEXT_MAX * 2), '')],
      'en',
      'conversation',
    );
    expect(out.split('\n')[0]).toBe('[My earlier requests (chronological)]');
    expect(out).toContain('1. [My request]zzz');
    expect(out).toContain('remaining items omitted');
    expect(out.length).toBeLessThanOrEqual(SEED_CONVERSATION_TEXT_MAX);
  });

  it('预算：标题计入 24k（正好装满不截断，多 1 字即触发截断）', () => {
    // assistantText 为空 → 标题退回 user-only（但仍走 conversation 的 24k 预算）。
    const title = '【我此前的历次要求（按时间顺序）】';
    const prefix = '1. 【我的要求】';
    const body = 'a'.repeat(SEED_CONVERSATION_TEXT_MAX - title.length - prefix.length - 1);
    const exact = serializeContextSeed([assisted(body, '')], 'zh', 'conversation');
    expect(exact).toContain(body);
    expect(exact).not.toContain('已省略');
    expect(exact.length).toBe(SEED_CONVERSATION_TEXT_MAX);
    const over = serializeContextSeed([assisted(body + 'a', '')], 'zh', 'conversation');
    expect(over).toContain('已省略');
    expect(over.length).toBeLessThanOrEqual(SEED_CONVERSATION_TEXT_MAX);
  });

  it('预算：要求行恰好填满 24k 且还有下一条要求 → 截断标记不得把输出顶出上限', () => {
    // 回归：阶段一按满额排完首条后才发现第二条装不下，若直接追加「已省略」
    // 会越界（实测 zh 24018 / en 24051）。截断标记必须自己占预算。
    for (const lang of ['zh', 'en'] as const) {
      const title = lang === 'zh'
        ? '【我此前的历次要求（按时间顺序）】'
        : '[My earlier requests (chronological)]';
      const prefix = lang === 'zh' ? '1. 【我的要求】' : '1. [My request]';
      const body = 'a'.repeat(SEED_CONVERSATION_TEXT_MAX - title.length - prefix.length - 1);
      const out = serializeContextSeed([assisted(body, ''), assisted('b', '')], lang, 'conversation');
      expect(out).toContain(lang === 'zh' ? '已省略' : 'remaining items omitted');
      expect(out.length).toBeLessThanOrEqual(SEED_CONVERSATION_TEXT_MAX);
    }
  });

  it('助手块内前几行放得下、后续行截断：保留已放下的行 + 尾部省略号', () => {
    const head = 'x'.repeat(100);
    const out = serializeContextSeed([assisted('要求', `${head}\n${'y'.repeat(30000)}TAIL`)], 'zh', 'conversation');
    expect(out).toContain(`   ${head}`);
    expect(out).toContain('   …');
    expect(out).not.toContain('TAIL');
    expect(out.length).toBeLessThanOrEqual(SEED_CONVERSATION_TEXT_MAX);
  });

  it('预算恰好只够标签 + 信号行：助手正文不出现，仍保留可见截断信号（不越 24k）', () => {
    // 要求行占用后恰好剩「标签 + 信号行」的预算：正文一行都放不下。
    const title = '【前序对话脉络（按时间顺序 · 含我方要求与助手调研分析）】';
    const prefix = '1. 【我的要求】';
    const budget = '   【助手分析与定位】'.length + 1 + '   …'.length + 1;
    const body = 'a'.repeat(SEED_CONVERSATION_TEXT_MAX - budget - title.length - prefix.length - 1);
    const out = serializeContextSeed([assisted(body, '这段正文放不下')], 'zh', 'conversation');
    expect(out).toContain('【助手分析与定位】');
    expect(out.split('\n').filter((line) => line === '   …')).toHaveLength(1);
    expect(out).not.toContain('这段正文放不下');
    expect(out.length).toBe(SEED_CONVERSATION_TEXT_MAX);
  });

  it('预算只剩一行省略号：用户要求全部保留，助手块以可见 `…` 标记而不是无声消失', () => {
    // 96 条要求恰好把预算吃到只剩 10 字（< 标签 13 + 信号 5）：助手块放不下
    // 标签，但必须留下可见截断信号，且总长绝不越过 24k。
    const items = [
      ...Array.from({ length: 95 }, (_, i) => assisted('要'.repeat(239), `助手分析第${i + 1}轮`)),
      assisted('要'.repeat(208), '最后一轮助手分析'),
    ];
    const out = serializeContextSeed(items, 'zh', 'conversation');
    const numbered = out.split('\n').filter((line) => /^\d+\.\s/.test(line));
    expect(numbered).toHaveLength(96);
    expect(numbered[0]).toBe(`1. 【我的要求】${'要'.repeat(239)}`);
    expect(numbered[95]).toBe(`96. 【我的要求】${'要'.repeat(208)}`);
    expect(out).not.toContain('【助手分析与定位】');
    expect(out).not.toContain('助手分析第1轮');
    expect(out).not.toContain('最后一轮助手分析');
    // 只有第一条助手块留下信号行：一旦某块被截断，后续助手块不再追加
    // （即使还剩够一行 `…` 的预算，也不得继续塞第二条信号）。
    expect(out.split('\n').filter((line) => line === '   …')).toHaveLength(1);
    expect(out.length).toBeLessThanOrEqual(SEED_CONVERSATION_TEXT_MAX);
  });

  it('预算连一行 `…` 都放不下：不追加任何助手行，用户要求仍全部保留', () => {
    // 95×239 + 217 = 23999 → 剩余预算 1 字：连 5 字的信号行都放不下。
    const items = [
      ...Array.from({ length: 95 }, (_, i) => assisted('要'.repeat(239), `助手分析第${i + 1}轮`)),
      assisted('要'.repeat(217), '最后一轮助手分析'),
    ];
    const out = serializeContextSeed(items, 'zh', 'conversation');
    expect(out.split('\n').filter((line) => /^\d+\.\s/.test(line))).toHaveLength(96);
    expect(out).not.toContain('【助手分析与定位】');
    expect(out).not.toContain('   …');
    expect(out).not.toContain('助手分析第1轮');
    expect(out.length).toBe(SEED_CONVERSATION_TEXT_MAX - 1);
  });
});

describe('isConversationSeed', () => {
  it('中英 conversation 标题命中，user-only / 空串不命中', () => {
    const zhSeed = serializeContextSeed([assisted('要求', '分析')], 'zh', 'conversation');
    const enSeed = serializeContextSeed([assisted('req', 'analysis')], 'en', 'conversation');
    expect(isConversationSeed(zhSeed)).toBe(true);
    expect(isConversationSeed(enSeed)).toBe(true);
    expect(isConversationSeed(serializeContextSeed([item('要求')]))).toBe(false);
    expect(isConversationSeed('')).toBe(false);
  });
});

describe('摘录条目状态转换（双端共用）', () => {
  const pair = (): RaceSeedItem[] => [
    { id: 'a', text: '继续', kind: 'normal', checked: true },
    { id: 'b', text: '把设置页的旧版按钮删掉', kind: 'ack', checked: false },
  ];

  it('toggleSeedItem 只翻转目标条目；未命中返回原引用', () => {
    const src = pair();
    const next = toggleSeedItem(src, 'a');
    expect(next[0]).toEqual({ ...src[0], checked: false });
    expect(next[1]).toBe(src[1]);
    expect(src[0]!.checked).toBe(true); // 不改原数组
    expect(toggleSeedItem(src, 'nope')).toBe(src);
  });

  it('editSeedItemText 只改目标文本；无变化 / 未命中返回原引用', () => {
    const src = pair();
    const next = editSeedItemText(src, 'b', '换成图标');
    expect(next[1]!.text).toBe('换成图标');
    expect(next[0]).toBe(src[0]);
    expect(editSeedItemText(src, 'b', src[1]!.text)).toBe(src);
    expect(editSeedItemText(src, 'nope', 'x')).toBe(src);
  });

  it('toggleSeedItemAssistant 默认 true → 关 → 开；无助手内容的条目原样', () => {
    const withAssistant: RaceSeedItem = {
      id: 'a',
      text: '要求',
      kind: 'normal',
      checked: true,
      assistantText: '分析',
      includeAssistant: true,
    };
    const plain: RaceSeedItem = { id: 'b', text: '要求2', kind: 'normal', checked: true };
    const src = [withAssistant, plain];
    const off = toggleSeedItemAssistant(src, 'a');
    expect(off[0]!.includeAssistant).toBe(false);
    expect(off[1]).toBe(plain);
    const on = toggleSeedItemAssistant(off, 'a');
    expect(on[0]!.includeAssistant).toBe(true);
    expect(toggleSeedItemAssistant(src, 'b')).toBe(src);
    expect(toggleSeedItemAssistant(src, 'nope')).toBe(src);
  });

  it('setAllSeedItemsChecked 全量设置；已是目标态返回原引用', () => {
    const src = pair();
    expect(setAllSeedItemsChecked(src, false).map((i) => i.checked)).toEqual([false, false]);
    expect(setAllSeedItemsChecked(src, true).map((i) => i.checked)).toEqual([true, true]);
    expect(setAllSeedItemsChecked(src, true)).not.toBe(src);
    const allTrue = src.map((i) => ({ ...i, checked: true }));
    expect(setAllSeedItemsChecked(allTrue, true)).toBe(allTrue);
  });

  it('reclassifySeedItems：重算分类；touchedIds 保留手动勾选，未碰过回默认', () => {
    const src = pair();
    const next = reclassifySeedItems(src, '', new Set(['a']));
    expect(next[0]).toEqual({ id: 'a', text: '继续', kind: 'ack', checked: true });
    expect(next[1]).toEqual({ id: 'b', text: '把设置页的旧版按钮删掉', kind: 'normal', checked: true });
  });

  it('reclassifySeedItems：其他字段原样保留；无变化返回原引用', () => {
    const changed: RaceSeedItem[] = [
      {
        id: 'a',
        text: '把 A 改成 B',
        kind: 'ack',
        checked: false,
        assistantText: '分析',
        fileCount: 1,
        includeAssistant: true,
        isRaceResult: true,
      },
    ];
    const next = reclassifySeedItems(changed, '', new Set(['a']));
    expect(next[0]!.kind).toBe('normal');
    expect(next[0]!.checked).toBe(false); // touched 保留原勾选
    expect(next[0]!.assistantText).toBe('分析');
    expect(next[0]!.fileCount).toBe(1);
    expect(next[0]!.includeAssistant).toBe(true);
    expect(next[0]!.isRaceResult).toBe(true);

    const stable: RaceSeedItem[] = [{ id: 'b', text: '把 A 改成 B', kind: 'normal', checked: true }];
    expect(reclassifySeedItems(stable, '', new Set())).toBe(stable);
  });

  it('hasSeedAssistantContext：有非空 assistantText 才为真', () => {
    expect(hasSeedAssistantContext([])).toBe(false);
    expect(hasSeedAssistantContext([item('a')])).toBe(false);
    expect(hasSeedAssistantContext([{ ...item('a'), assistantText: '   ' }])).toBe(false);
    expect(hasSeedAssistantContext([{ ...item('a'), assistantText: '分析' }])).toBe(true);
  });

  it('mergeSeedItems：流式完成补助手素材，同时保留用户编辑/勾选/单轮开关', () => {
    const prev: RaceSeedItem[] = [
      {
        id: 'u1',
        text: '用户改过的要求',
        kind: 'normal',
        checked: false,
        includeAssistant: false,
        textEdited: true,
      },
    ];
    const fresh: RaceSeedItem[] = [
      {
        id: 'u1',
        text: '原始要求',
        kind: 'normal',
        checked: true,
        assistantText: '刚完成的助手分析',
        fileCount: 2,
        includeAssistant: true,
      },
      { id: 'u2', text: '新要求', kind: 'normal', checked: true },
    ];
    const merged = mergeSeedItems(prev, fresh);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual({
      id: 'u1',
      text: '用户改过的要求',
      kind: 'normal',
      checked: false,
      assistantText: '刚完成的助手分析',
      fileCount: 2,
      includeAssistant: false,
      textEdited: true,
    });
    expect(merged[1]).toEqual(fresh[1]);
  });

  it('mergeSeedItems：未编辑条目接受 fresh 最新文本；编辑过的才保留旧文本', () => {
    const prev: RaceSeedItem[] = [{ id: 'u1', text: '旧文本', kind: 'normal', checked: true }];
    const fresh: RaceSeedItem[] = [{ id: 'u1', text: '宿主最新文本', kind: 'normal', checked: true }];
    expect(mergeSeedItems(prev, fresh)[0]!.text).toBe('宿主最新文本');
    const edited = editSeedItemText(prev, 'u1', '用户编辑文本');
    expect(mergeSeedItems(edited, fresh)[0]!.text).toBe('用户编辑文本');
  });

  it('mergeSeedItems：无变化返回原引用', () => {
    const src: RaceSeedItem[] = [{ id: 'u1', text: '要求', kind: 'normal', checked: true }];
    expect(mergeSeedItems(src, [{ ...src[0]! }])).toBe(src);
  });
});
