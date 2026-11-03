/**
 * toolPresentation 共享真源测试 —— 分派顺序、入组资格、类别与摘要。
 *
 * 每条用例都钉住一条会被「改回去」直接打红的规则；注释写明还原哪一行会红。
 */
import { describe, expect, it } from 'vitest';

import {
  activityCategoryOf,
  activityLeadKind,
  formatActivitySummary,
  hasToolImages,
  isAgentToolName,
  isBackgroundTool,
  isResidentPresentation,
  joinsActivityGroup,
  summarizeActivity,
  toolPresentationOf,
  type ActivityCategory,
  type ActivityCounts,
  type ActivityEntryView,
} from './toolPresentation';

const tool = (over: Record<string, unknown> = {}): Parameters<typeof toolPresentationOf>[0] => ({
  toolKind: 'other',
  toolName: 'mcp__x__y',
  title: 'MCP x y',
  status: 'completed',
  ...over,
});

describe('toolPresentationOf：固定分派顺序（顺序即优先级）', () => {
  it('monitor：桌面 content.monitor 与手机顶层 monitor 两形态都认', () => {
    // 删掉 `msg.monitor ?? msg.content?.monitor` 任一分支 → 对应用例红。
    expect(toolPresentationOf(tool({ content: { monitor: {} } }))).toBe('monitor');
    expect(toolPresentationOf(tool({ monitor: {} }))).toBe('monitor');
  });

  it('workflow：toolKind 或工具名命中', () => {
    // 删掉 `msg.toolKind === 'workflow' || name === 'workflow'` 的任一侧 → 对应断言红。
    expect(toolPresentationOf(tool({ toolKind: 'workflow', toolName: 'x' }))).toBe('workflow');
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'Workflow' }))).toBe('workflow');
  });

  it('review：toolKind=review', () => {
    // 删掉 review 分支 → 会落到 line，断言红。
    expect(toolPresentationOf(tool({ toolKind: 'review' }))).toBe('review');
  });

  it('skillProposal：kind / 桌面 content.skillProposals / 手机顶层 skillProposals 三形态', () => {
    // 删掉任一数据载体分支 → 对应的数据驱动形态会退化成 line，断言红。
    expect(toolPresentationOf(tool({ toolKind: 'skill_proposal' }))).toBe('skillProposal');
    expect(toolPresentationOf(tool({ content: { skillProposals: { items: [{}] } } }))).toBe('skillProposal');
    expect(toolPresentationOf(tool({ skillProposals: { items: [{}] } }))).toBe('skillProposal');
    // 空 items 不算提案卡（历史帧带空数组不得误判）。
    expect(toolPresentationOf(tool({ content: { skillProposals: { items: [] } } }))).toBe('line');
  });

  it('compact：toolKind 或压缩标题', () => {
    // 删掉 `isCompactionTitle(msg.title)` → 只有 title 的压缩卡会退化成 line，断言红。
    expect(toolPresentationOf(tool({ toolKind: 'compact' }))).toBe('compact');
    expect(toolPresentationOf(tool({ toolKind: 'other', title: '已压缩上下文：932k (93.2%) → 10.4k (1.0%)' }))).toBe('compact');
  });

  it('★ 已知工具类型不被压缩标题启发式误判（搜索 pattern / 命令以压缩标记开头）', () => {
    // 把 title 启发式放回无条件分支 → 前两条断言红（搜索/命令卡被压缩卡吞掉）。
    expect(toolPresentationOf(tool({ toolKind: 'search', title: '正在压缩上下文 | CompactionCard' }))).toBe('line');
    expect(toolPresentationOf(tool({ toolKind: 'execute', title: 'Compacting context' }))).toBe('shell');
    // 无类型 / 兜底类仍按标题识别（历史压缩卡兼容）。
    expect(toolPresentationOf(tool({ toolKind: 'other', title: 'Compacting context' }))).toBe('compact');
    expect(toolPresentationOf(tool({ toolKind: undefined, title: 'Context compacted' }))).toBe('compact');
  });

  it('task：kind / 工具名 / 结构化 progress / 手机顶层 task / bgWait', () => {
    // 删掉任一侧（kind、name、结构化 progress、顶层 progress、task、bgWait）→ 对应形态红。
    expect(toolPresentationOf(tool({ toolKind: 'task' }))).toBe('task');
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'Task' }))).toBe('task');
    expect(toolPresentationOf(tool({ content: { progress: { transcript: [{}] } } }))).toBe('task');
    // 双载体之一：手机投影若把 progress 平铺在顶层（与 monitor/task 同款）。
    expect(toolPresentationOf(tool({ toolKind: 'other', progress: { tail: ['x'] } }))).toBe('task');
    expect(toolPresentationOf(tool({ toolKind: 'other', task: {} }))).toBe('task');
    // 后台任务等待卡（kimi TaskOutput）：无 toolKind，靠 content.bgWait 认 task 形态。
    expect(toolPresentationOf(tool({ toolKind: undefined, toolName: 'TaskOutput', content: { bgWait: true } }))).toBe('task');
  });

  it('★ 裸 progress.line 不算 task（命令卡不得被流式进度行升级成任务卡）', () => {
    // 还原「携带 progress 即 task」的旧判据（`!!msg.progress || !!msg.content?.progress`）
    // → 以下断言全红。真实落库形态（2026-10-20 kimi 会话实测 17/17 张 Bash 卡）：
    // 输出以 \n 结尾 ⇒ 末行提取恒为 ''；空数组 tail 同样不得算结构化。
    expect(
      toolPresentationOf(tool({ toolKind: 'execute', toolName: 'Bash', content: { command: 'ps -eo pid | grep x', progress: { line: '' } } })),
    ).toBe('shell');
    expect(
      toolPresentationOf(tool({ toolKind: 'execute', toolName: 'Bash', content: { progress: { line: '', tail: [] } } })),
    ).toBe('shell');
    expect(toolPresentationOf(tool({ toolKind: 'execute', content: { progress: { line: '{"ok":true}' } } }))).toBe('shell');
    // 顶层平铺载体同口径（空 line / 空对象都不算）。
    expect(toolPresentationOf(tool({ toolKind: 'execute', progress: { line: '' } }))).toBe('shell');
    expect(toolPresentationOf(tool({ toolKind: 'other', progress: {} }))).toBe('line');
    // 空数组 / 空 transcript 不算；activity 在场才算结构化。
    expect(toolPresentationOf(tool({ toolKind: 'other', content: { progress: { events: [], transcript: [] } } }))).toBe('line');
    expect(toolPresentationOf(tool({ toolKind: 'other', content: { progress: { activity: { at: 1 } } } }))).toBe('task');
  });

  it('edit / shell / line 收尾', () => {
    // 删掉 `if (msg.toolKind === 'execute') return 'shell'` → execute 断言红。
    // 注：toolKind 互斥，把 shell 判定挪到 edit 之前**不会**改变行为（实测），
    // 所以不以「挪顺序」作锚点，只以「删除分支」作锚点。
    expect(toolPresentationOf(tool({ toolKind: 'edit' }))).toBe('edit');
    expect(toolPresentationOf(tool({ toolKind: 'execute' }))).toBe('shell');
    expect(toolPresentationOf(tool({ toolKind: 'read', toolName: 'read' }))).toBe('line');
  });

  it('★ ListAgents / SendMessage 必须是 line（不得 early-return 成卡片）', () => {
    // 给 listagents 加任何卡片分支（旧 TeamRosterCard 的 early-return）→ 断言红。
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'ListAgents' }))).toBe('line');
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'SendMessage' }))).toBe('line');
    // 工具名大小写不敏感（真实帧两种写法都出现过）。
    expect(toolPresentationOf(tool({ toolKind: 'other', toolName: 'LISTAGENTS' }))).toBe('line');
  });

  it('顺序优先：monitor > workflow > review > skillProposal > compact > task', () => {
    // 打乱 toolPresentationOf 的分支顺序 → 以下每组断言红。
    expect(toolPresentationOf(tool({ monitor: {}, toolKind: 'workflow' }))).toBe('monitor');
    expect(toolPresentationOf(tool({ toolKind: 'workflow', content: { skillProposals: { items: [{}] } } }))).toBe('workflow');
    expect(toolPresentationOf(tool({ toolKind: 'review', content: { skillProposals: { items: [{}] } } }))).toBe('review');
    expect(toolPresentationOf(tool({ toolKind: 'skill_proposal', task: {} }))).toBe('skillProposal');
    expect(toolPresentationOf(tool({ toolKind: 'compact', task: {} }))).toBe('compact');
    expect(toolPresentationOf(tool({ toolKind: 'task', background: true }))).toBe('task');
  });
});

describe('isResidentPresentation：只有压缩卡与技能提案卡常驻', () => {
  it('compact / skillProposal 为 true，其余为 false', () => {
    // 把任一其它类别加入白名单 → 对应断言红。
    expect(isResidentPresentation('compact')).toBe(true);
    expect(isResidentPresentation('skillProposal')).toBe(true);
    for (const p of ['monitor', 'workflow', 'task', 'review', 'edit', 'shell', 'line'] as const) {
      expect(isResidentPresentation(p)).toBe(false);
    }
  });
});

describe('isAgentToolName：代理间消息工具的唯一集合', () => {
  it('SendMessage / ListAgents 命中（大小写不敏感），其余不命中', () => {
    // 删掉集合里的任一项 → 对应断言红（新增 agent 工具只改这一处）。
    expect(isAgentToolName('SendMessage')).toBe(true);
    expect(isAgentToolName('sendmessage')).toBe(true);
    expect(isAgentToolName('ListAgents')).toBe(true);
    expect(isAgentToolName('listagents')).toBe(true);
    expect(isAgentToolName('Task')).toBe(false);
    expect(isAgentToolName(undefined)).toBe(false);
  });
});

describe('isBackgroundTool / hasToolImages', () => {
  it('后台跨回合工具：顶层与 content.background 两形态', () => {
    // 删掉任一侧 → 对应断言红（后台 Bash 会重新入组，整组永不折叠）。
    expect(isBackgroundTool(tool({ background: true }))).toBe(true);
    expect(isBackgroundTool(tool({ content: { background: true } }))).toBe(true);
    expect(isBackgroundTool(tool({ background: false }))).toBe(false);
    expect(isBackgroundTool(tool())).toBe(false);
  });

  it('带图产物：content.images 非空才算', () => {
    // 把 `> 0` 写成 `>= 0`（空数组也算有图）→ 第二条断言红。
    expect(hasToolImages(tool({ content: { images: ['data:image/png;base64,xx'] } }))).toBe(true);
    expect(hasToolImages(tool({ content: { images: [] } }))).toBe(false);
    expect(hasToolImages(tool())).toBe(false);
  });
});

describe('joinsActivityGroup：唯一入组判定', () => {
  it('shell / line 入组；七类产物卡打断', () => {
    // 放宽成「所有 presentation 都入组」→ 七类断言红。
    expect(joinsActivityGroup(tool({ toolKind: 'execute' }))).toBe(true);
    expect(joinsActivityGroup(tool({ toolKind: 'read' }))).toBe(true);
    expect(joinsActivityGroup(tool({ toolKind: 'other', toolName: 'ListAgents' }))).toBe(true);
    for (const over of [
      { monitor: {} },
      { toolKind: 'workflow' },
      { toolKind: 'task' },
      { toolKind: 'review' },
      { toolKind: 'skill_proposal' },
      { toolKind: 'compact' },
      { toolKind: 'edit' },
    ]) {
      expect(joinsActivityGroup(tool(over))).toBe(false);
    }
  });

  it('后台工具否决入组；带图工具照常入组（缩略图随行折叠）', () => {
    // 删掉 `!isBackgroundTool(msg)` → 后台 Bash 重新入组（整组永久 active），断言红。
    expect(joinsActivityGroup(tool({ toolKind: 'execute', background: true }))).toBe(false);
    expect(joinsActivityGroup(tool({ toolKind: 'execute', content: { background: true } }))).toBe(false);
    // 带图工具入组（2026-11-03 用户裁决）：图片改为随工具行折叠，折叠态不露出，
    // 不再以正文兄弟块打断活动组。改回「带图不入组」→ 下面两条断言红。
    expect(joinsActivityGroup(tool({ toolKind: 'read', content: { images: ['x'] } }))).toBe(true);
    expect(joinsActivityGroup(tool({ toolKind: 'other', content: { images: ['x'] } }))).toBe(true);
    // 非后台非带图的命令照常入组（防止把整条判定写成永远 false 的假绿）。
    expect(joinsActivityGroup(tool({ toolKind: 'execute' }))).toBe(true);
  });
});

describe('activityCategoryOf：类别判定', () => {
  it('execute→command 优先于工具名；read/search/fetch/agent/other', () => {
    // 把 execute 判定挪到 agent 判定之后 → 第一条（execute + listagents 名）断言红。
    expect(activityCategoryOf(tool({ toolKind: 'execute', toolName: 'ListAgents' }))).toBe('command');
    expect(activityCategoryOf(tool({ toolKind: 'read' }))).toBe('read');
    expect(activityCategoryOf(tool({ toolKind: 'search' }))).toBe('search');
    expect(activityCategoryOf(tool({ toolKind: 'fetch' }))).toBe('fetch');
    expect(activityCategoryOf(tool({ toolKind: 'other', toolName: 'SendMessage' }))).toBe('agent');
    expect(activityCategoryOf(tool({ toolKind: 'other', toolName: 'mcp__x__y' }))).toBe('other');
  });
});

const entry = (kind: string, over: Record<string, unknown> = {}): ActivityEntryView => ({
  kind,
  toolKind: 'read',
  toolName: 'read',
  status: 'completed',
  ...over,
});

describe('summarizeActivity：只统计 tool_call，thinking 不计入', () => {
  it('thinking 行不进入任何类别与 total', () => {
    // 删掉 `if (e.kind !== 'tool_call') continue` → thinking 被算进 others，断言红。
    const counts = summarizeActivity([entry('thinking', { toolKind: undefined, toolName: undefined }), entry('tool_call')]);
    expect(counts.total).toBe(1);
    expect(counts.others).toBe(0);
    expect(counts.reads).toBe(1);
  });

  it('各类别计数与 failed / total', () => {
    // 把某一类 switch 分支删掉 → 对应计数变 0，断言红。
    const counts = summarizeActivity([
      entry('tool_call', { toolKind: 'execute', toolName: 'bash' }),
      entry('tool_call', { toolKind: 'read' }),
      entry('tool_call', { toolKind: 'read', status: 'failed' }),
      entry('tool_call', { toolKind: 'search' }),
      entry('tool_call', { toolKind: 'fetch' }),
      entry('tool_call', { toolKind: 'other', toolName: 'ListAgents' }),
      entry('tool_call', { toolKind: 'other', toolName: 'mcp__x__y' }),
    ]);
    expect(counts).toEqual({ commands: 1, reads: 2, searches: 1, fetches: 1, agents: 1, images: 0, others: 1, total: 7, failed: 1 });
  });

  it('★ 带图工具按图片张数单独计数（不并进 files / others）', () => {
    // 删掉 summarizeActivity 里的 hasToolImages 分支 → read_image 落回 reads，
    // 摘要变 `1 file`，本用例红（2026-11-03 用户裁决：图片不是文件）。
    const one = summarizeActivity([
      entry('tool_call', { toolKind: 'read', toolName: 'read_image', title: 'read_image', content: { images: ['x'] } }),
    ]);
    expect(one).toMatchObject({ reads: 0, images: 1, total: 1 });

    // 一次结果多图按**张数**计；同图重复读两次 → 2 images（无路径身份，不误并）。
    const many = summarizeActivity([
      entry('tool_call', { toolKind: 'other', toolName: 'mcp_shot', content: { images: ['a', 'b', 'c'] } }),
      entry('tool_call', { toolKind: 'read', toolName: 'read_image', title: 'read_image', content: { images: ['x'] } }),
      entry('tool_call', { toolKind: 'read', toolName: 'read_image', title: 'read_image', content: { images: ['x'] } }),
    ]);
    expect(many).toMatchObject({ reads: 0, others: 0, images: 5, total: 3 });
  });

  it('★ files 按唯一文件计数：同一文件多次读取只算一次（全文 + 任意选择器）', () => {
    // 删掉 read 去重 → 第一条 reads 变 3，断言红。
    const counts = summarizeActivity([
      entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
      entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
      entry('tool_call', { toolKind: 'read', locations: ['/p/b.ts'] }),
    ]);
    expect(counts.reads).toBe(2);
    expect(counts.total).toBe(3);

    // 完整 read 选择器语法（:raw / :N+K / :N- / 多区间 / 复合 / 视频）都归一到同一文件。
    const selectors = ['', ':raw', ':50+100', ':50-', ':1-10,20-30', ':raw:50-100', ':50-100:raw', ':1h5m42s'];
    const omp = summarizeActivity([
      ...selectors.map((sel) => entry('tool_call', { toolKind: 'read', title: `src/a.ts${sel}` })),
      entry('tool_call', { toolKind: 'read', title: '[src/a.ts#CF84]' }),
      entry('tool_call', { toolKind: 'read', title: '[src/a.ts#ABCD]' }),
    ]);
    expect(omp.reads).toBe(1);

    // 非路径标题（intent 短语 / 裸工具名）不是文件身份：不同文件不得误并。
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', title: 'Reading the config' }),
        entry('tool_call', { toolKind: 'read', title: 'Reading the config' }),
      ]).reads,
    ).toBe(2);
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', title: 'Read' }),
        entry('tool_call', { toolKind: 'read', title: 'Read' }),
      ]).reads,
    ).toBe(2);

    // 路径归一：分隔符 / 盘符大小写 / ./ 前缀；不同目录的同名文件不并。
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', locations: ['D:\\repo\\a.ts'] }),
        entry('tool_call', { toolKind: 'read', locations: ['d:/repo/a.ts'] }),
        entry('tool_call', { toolKind: 'read', locations: ['./src/b.ts'] }),
        entry('tool_call', { toolKind: 'read', locations: ['src/b.ts'] }),
      ]).reads,
    ).toBe(2);
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', locations: ['/p/a.ts'] }),
        entry('tool_call', { toolKind: 'read', locations: ['/q/a.ts'] }),
      ]).reads,
    ).toBe(2);

    // 路径本身含 `#`：信封按最后一个 `#` 切，不得把 `C#.md` 截成 `C`。
    expect(
      summarizeActivity([
        entry('tool_call', { toolKind: 'read', title: '[docs/C#.md#CF84]' }),
        entry('tool_call', { toolKind: 'read', title: 'docs/C#.md' }),
      ]).reads,
    ).toBe(1);

    // 无身份（title/locations 缺失）→ 按调用计，绝不把不同文件误并。
    expect(summarizeActivity([entry('tool_call'), entry('tool_call')]).reads).toBe(2);
  });
});

const counts = (over: Partial<ActivityCounts>): ActivityCounts => ({
  commands: 0,
  reads: 0,
  searches: 0,
  fetches: 0,
  agents: 0,
  images: 0,
  others: 0,
  total: 0,
  failed: 0,
  ...over,
});

describe('formatActivitySummary：段序、单复数与首段动词', () => {
  // 以下每组断言：改段序 / 单复数 / 动词二分任一处都会红。
  const cases: Array<[Partial<ActivityCounts>, string]> = [
    [{ commands: 1, total: 1 }, 'Ran 1 command'],
    [{ commands: 18, reads: 3, searches: 1, total: 22 }, 'Ran 18 commands · 3 files · 1 search'],
    [{ commands: 3, agents: 1, total: 4 }, 'Ran 3 commands · 1 agent query'],
    [{ reads: 1, searches: 1, total: 2 }, 'Explored 1 file · 1 search'],
    [{ fetches: 1, total: 1 }, 'Explored 1 fetch'],
    [{ reads: 1, others: 1, total: 2 }, 'Explored 1 file · 1 tool'],
    // 图片单独成段（2026-11-03）：图片不是 file；段序在 files 之后。
    [{ images: 1, total: 1 }, 'Explored 1 image'],
    [{ commands: 2, reads: 1, images: 2, total: 5 }, 'Ran 2 commands · 1 file · 2 images'],
    [{ agents: 1, total: 1 }, '1 agent query'],
    [{ agents: 2, total: 2 }, '2 agent queries'],
    [{ others: 1, total: 1 }, '1 tool'],
    [{ others: 2, total: 2 }, '2 tools'],
    [{ agents: 1, others: 2, total: 3 }, '1 agent query · 2 tools'],
    [{ searches: 2, total: 2 }, 'Explored 2 searches'],
    [{ fetches: 2, total: 2 }, 'Explored 2 fetches'],
    // 全类别混合：段序固定 commands → files → images → searches → fetches → agents → tools。
    [
      { commands: 2, reads: 1, images: 2, searches: 1, fetches: 1, agents: 1, others: 1, total: 9 },
      'Ran 2 commands · 1 file · 2 images · 1 search · 1 fetch · 1 agent query · 1 tool',
    ],
  ];
  for (const [c, expected] of cases) {
    it(expected, () => {
      expect(formatActivitySummary(counts(c))).toBe(expected);
    });
  }

  it('total=0 → 空串（渲染端不得因此渲染空行）', () => {
    // 能红的变异：给 total=0 返回占位（`0 steps` / `' · '` / `Ran 0 commands`）→ 断言红。
    // 注：删掉 `if (counts.total === 0) return ''` 本身**不会**红（各段为 0，join 也是空串），
    // 故不把该早退当作锚点 —— 这里钉的是「零组不得产出占位文案」这条 API 契约。
    expect(formatActivitySummary(counts({}))).toBe('');
  });
});

describe('activityLeadKind：图标与进行态动词', () => {
  it('有命令走 shell，否则 explore（agent/others 组也走 explore）', () => {
    // 把返回条件反过来 → 对应断言红。
    expect(activityLeadKind(counts({ commands: 1, total: 1 }))).toBe('shell');
    expect(activityLeadKind(counts({ reads: 1, total: 1 }))).toBe('explore');
    expect(activityLeadKind(counts({ agents: 1, total: 1 }))).toBe('explore');
    expect(activityLeadKind(counts({ others: 2, total: 2 }))).toBe('explore');
  });
});

describe('类别类型（编译期收口）', () => {
  it('ActivityCategory 覆盖六类', () => {
    const all: ActivityCategory[] = ['command', 'read', 'search', 'fetch', 'agent', 'other'];
    expect(all).toHaveLength(6);
  });
});
