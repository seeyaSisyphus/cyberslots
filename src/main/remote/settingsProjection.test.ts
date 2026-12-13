describe('toPublicSettings — 跨端设置补齐投影', () => {
  it('投影错误重试/自动信任，且不下发密钥类内部字段', () => {
    const s = {
      themeMode: 'dark',
      language: 'zh',
      closeBehavior: 'tray',
      defaultPermissionMode: 'default',
      defaultPlanMode: false,
      engineOrder: ['codex'],
      notifications: { taskComplete: true, question: true, error: true },
      // 历史磁盘形状：旧 vision 块即使 enabled=true 也只会被投影成恒 false 桩。
      vision: { enabled: true, apiKey: 'SECRET-KEY' },
      browserUse: { enabled: false, mode: 'managed' },
      computerUse: false,
      computerUseMode: 'foreground',
      engineTurnTimeoutMin: 30,
      errorRetry: { enabled: true, maxAttempts: 5, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 },
      workspaceAutoTrust: true,
      displayCurrency: 'cny',
      cnyRate: 7.2,
      codeCollapseThreshold: 20,
      htmlPreviewEnabled: true,
      htmlPreviewExternalResources: false,
    } as unknown as AppSettings;
    const pub = toPublicSettings(s);
    expect(pub.errorRetry).toEqual({ enabled: true, maxAttempts: 5, rateLimitPolicy: 'delay' });
    expect(pub.workspaceAutoTrust).toBe(true);
    expect(pub.htmlPreviewEnabled).toBe(true);
    expect(pub.htmlPreviewExternalResources).toBe(false);
    expect(JSON.stringify(pub)).not.toContain('SECRET-KEY');
    // 视觉子系统已移除：投影恒 {enabled:false}（直通输入 → 红）。
    expect(pub.vision).toEqual({ enabled: false });
    expect(pub.perfLogEnabled).toBe(true);
    process.env.CS_PERF_LOG = 'off';
    try {
      expect(toPublicSettings(s).perfLogEnabled).toBe(false);
    } finally {
      delete process.env.CS_PERF_LOG;
    }
  });

  it('工作区实体投影：给 id/名称/目录数与成员显示名，绝对路径绝不下发；旧存档缺失时回落空数组', () => {
    const pub = toPublicSettings(
      legacySettings({
        workspaces: [
          { id: 'ws-1', name: 'agents', folders: ['D:\\repo\\a', 'D:\\repo\\b'] },
          { id: 'ws-2', name: 'docs', folders: ['D:\\docs'] },
        ],
      }),
    );
    // 成员只给路径末段（手机端「N 目录」胶囊点开列的清单）；目录数与之同源。
    expect(pub.workspaces).toEqual([
      { id: 'ws-1', name: 'agents', folderCount: 2, folders: ['a', 'b'] },
      { id: 'ws-2', name: 'docs', folderCount: 1, folders: ['docs'] },
    ]);
    // 完整绝对路径属桌面磁盘结构：一旦下发就等于把它透出到远端。
    expect(JSON.stringify(pub.workspaces)).not.toContain('D:');
    expect(toPublicSettings(legacySettings()).workspaces).toEqual([]);
  });
});

describe('toPublicSettings — usageGrouping 只读投影', () => {
  it('只下发 enabled（手机端 chip 用），旧桌面缺字段按关闭处理', () => {
    expect(toPublicSettings(legacySettings({ usageGrouping: { enabled: true } })).usageGrouping).toEqual({
      enabled: true,
    });
    expect(toPublicSettings(legacySettings()).usageGrouping).toEqual({ enabled: false });
  });
});


/** 旧存档最小夹具：只填 toPublicSettings 必须解引用的字段，用来验证新字段缺失时的默认投影。 */
function legacySettings(extra: Record<string, unknown> = {}): AppSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'managed' },
    computerUse: false,
    computerUseMode: 'foreground',
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 },
    remote: { enabled: false },
    ...extra,
  } as unknown as AppSettings;
}

describe('toPublicSettings — 详细过程（CLI 风格）手机端开关投影', () => {
  it('旧桌面缺字段也恒下发 {}（手机端据此区分「支持但关」与「桌面太旧」）', () => {
    const pub = toPublicSettings(legacySettings());
    expect(pub.mobileVerboseTranscript).toEqual({});
    expect(Object.prototype.hasOwnProperty.call(pub, 'mobileVerboseTranscript')).toBe(true);
  });

  it('按引擎表原样投影；桌面的 verboseTranscript 永不外发', () => {
    const pub = toPublicSettings(
      legacySettings({ verboseTranscript: { codex: true }, mobileVerboseTranscript: { kimi: true, claude: false } }),
    );
    expect(pub.mobileVerboseTranscript).toEqual({ kimi: true, claude: false });
    expect(Object.prototype.hasOwnProperty.call(pub, 'verboseTranscript')).toBe(false);
    expect(JSON.stringify(pub)).not.toContain('verboseTranscript\":{');
  });
});

describe('toPublicSettings — Composer 布局投影', () => {
  it('新宿主无偏好也恒下发 {}（与旧宿主缺键可区分）', () => {
    const pub = toPublicSettings(legacySettings());
    expect(pub.composerLayout).toEqual({});
    expect(Object.prototype.hasOwnProperty.call(pub, 'composerLayout')).toBe(true);
  });

  it('深度消毒后投影：剔除非法 auto / 平台不支持动作，保留顺序与 mobileActiveShortcuts', () => {
    const pub = toPublicSettings(
      legacySettings({
        composerLayout: {
          desktop: {
            placements: { plan: 'menu', goal: 'auto', photos: 'inline', race: null },
            order: ['goal', 'photos', 'goal'],
          },
          mobile: {
            placements: { expand: 'menu', swarm: 'inline' },
            order: ['swarm', 'voice'],
          },
          mobileActiveShortcuts: false,
        },
      }),
    );
    expect(pub.composerLayout).toEqual({
      desktop: {
        placements: { plan: 'menu' },
        order: [
          'goal',
          'files',
          'expand',
          'permission',
          'plan',
          'swarm',
          'tower',
          'race',
          'xagent',
          'sessionLink',
        ],
      },
      mobile: {
        placements: { expand: 'menu' },
        order: [
          'swarm',
          'photos',
          'files',
          'expand',
          'permission',
          'plan',
          'goal',
          'tower',
          'race',
          'xagent',
          'sessionLink',
        ],
      },
      mobileActiveShortcuts: false,
    });
  });
});

describe('toPublicSettings — 画面观测能力投影', () => {
  afterEach(() => {
    platformGate.supported = true;
  });

  it('computerEnabled = computerUse 开关 ∧ 平台能力（平台不支持时不下发死入口）', () => {
    platformGate.supported = true;
    expect(toPublicSettings(legacySettings({ computerUse: true })).screencast?.computerEnabled).toBe(true);
    expect(toPublicSettings(legacySettings({ computerUse: false })).screencast?.computerEnabled).toBe(false);
    // 平台/会话不支持（如 Linux Wayland）：开关开着也投影 false，手机端不显示「桌面」页签。
    platformGate.supported = false;
    expect(toPublicSettings(legacySettings({ computerUse: true })).screencast?.computerEnabled).toBe(false);
  });
});

describe('toPublicSettings — 引擎内置代理开关', () => {
  it('开关集原样投影；空/缺省不带键（手机端据此不渲染任何勾选）', () => {
    expect(toPublicSettings(legacySettings({ builtinAgentSwitches: ['claude:Explore'] })).builtinAgentSwitches).toEqual(['claude:Explore']);
    expect(toPublicSettings(legacySettings()).builtinAgentSwitches).toBeUndefined();
    expect(toPublicSettings(legacySettings({ builtinAgentSwitches: [] })).builtinAgentSwitches).toBeUndefined();
  });
});

describe('toPublicSettings — Kimi 子代理模型', () => {
  it('投影配置与默认 inherit，不泄漏额外字段', () => {
    expect(toPublicSettings(legacySettings()).kimiSubagentModel).toEqual({ model: 'inherit', force: false });
    expect(toPublicSettings(legacySettings({ kimiSubagentModel: { model: 'kimi-alias', force: true, secret: 'hidden' } })).kimiSubagentModel)
      .toEqual({ model: 'kimi-alias', force: true });
  });
});

describe('toPublicSettings — HTML 预览开关投影', () => {
  it('旧存档缺失字段时默认开启预览、默认阻止外部资源', () => {
    const pub = toPublicSettings(legacySettings());
    expect(pub.htmlPreviewEnabled).toBe(true);
    expect(pub.htmlPreviewExternalResources).toBe(false);
  });

  it('显式关闭预览 / 显式允许外部资源时如实下发', () => {
    const pub = toPublicSettings(legacySettings({ htmlPreviewEnabled: false, htmlPreviewExternalResources: true }));
    expect(pub.htmlPreviewEnabled).toBe(false);
    expect(pub.htmlPreviewExternalResources).toBe(true);
  });
});

describe('toPublicSettings — 模型展示黑名单投影', () => {
  it('★ 缺省也**恒下发数组**（不是省略键）：手机端靠 undefined 判「桌面版本较旧」', () => {
    // `undefined` = 电脑端没有这个功能 → 手机端整块只读；
    // `[]` = 有功能、当前一个都没隐藏 → 手机端可写、列表全显示。
    // 写成条件展开（空则省略）会让新手机端配旧桌面时**永久只读**。
    const pub = toPublicSettings(legacySettings());
    expect(pub.opencodeHiddenModels).toEqual([]);
    expect(pub.opencodeHiddenModels).not.toBeUndefined();
  });

  it('★ omp 第三栏缺省也**恒下发 []**（不是省略键）—— 删掉投影行即红', () => {
    // 与 opencode 同口径：`undefined` = 桌面无此功能（手机端整块只读），
    // `[]` = 有功能、当前全显示。写成条件展开（空则省略）会让新手机端配旧桌面退化成永久只读。
    const pub = toPublicSettings(legacySettings());
    expect(pub.ompHiddenModels).toEqual([]);
    expect(pub.ompHiddenModels).not.toBeUndefined();
    // 键必须**在场**（不是靠 `?? []` 的读侧兜底；`in` 判定投影层真的写下了这一项）。
    expect('ompHiddenModels' in pub).toBe(true);
  });

  it('显式值原样下发；显式空数组也是 []', () => {
    expect(toPublicSettings(legacySettings({ opencodeHiddenModels: ['a/x'], ompHiddenModels: ['rpc/z'] })))
      .toMatchObject({ opencodeHiddenModels: ['a/x'], ompHiddenModels: ['rpc/z'] });
    expect(toPublicSettings(legacySettings({ opencodeHiddenModels: [] })).opencodeHiddenModels).toEqual([]);
    expect(toPublicSettings(legacySettings({ ompHiddenModels: [] })).ompHiddenModels).toEqual([]);
  });

  it('★ 两栏各自独立、互不套用：只改一栏时另一栏投影不受影响', () => {
    // 跨引擎套用是静默耦合（用户以为只在 omp 隐藏，omp 也跟着变）——两份黑名单
    // 必须各读各的键。改错键名（如 omp 支读 ompHiddenModels）会让本用例转红。
    const onlyOc = toPublicSettings(legacySettings({ opencodeHiddenModels: ['oc/x'] }));
    expect(onlyOc).toMatchObject({ opencodeHiddenModels: ['oc/x'], ompHiddenModels: [] });

    const onlyRpc = toPublicSettings(legacySettings({ ompHiddenModels: ['rpc/z'] }));
    expect(onlyRpc).toMatchObject({ opencodeHiddenModels: [], ompHiddenModels: ['rpc/z'], piHiddenModels: [] });
  });

  it('★ pi 第四栏缺省也**恒下发 []**，显式值原样下发且与其它栏互不套用', () => {
    const pub = toPublicSettings(legacySettings());
    expect(pub.piHiddenModels).toEqual([]);
    expect(pub.piHiddenModels).not.toBeUndefined();
    expect('piHiddenModels' in pub).toBe(true);

    const onlyPi = toPublicSettings(legacySettings({ piHiddenModels: ['anthropic/claude-sonnet-4'] }));
    expect(onlyPi).toMatchObject({
      opencodeHiddenModels: [],
      ompHiddenModels: [],
      piHiddenModels: ['anthropic/claude-sonnet-4'],
    });
  });
});
/**
 * settingsProjection 子代理任务卡投影单测：UnifiedMessage(tool_call) →
 * RemoteMessage.task（桌面 TaskCard 同构视图）。回归锚点 ——
 * ① 仅 task 类调用投影（toolName 'task' / toolKind 'task' / 带 progress）；
 * ② 进度事件/tail/transcript **全量逐字下行**（条数窗口 50/120 与内容刀口 200/512/4KB
 *    已于 2026-09-23 按「能不截断则不截断」删除）—— 用例改为**反向锚点**：刀口复活即红；
 * ③ 非 task 工具不带 task 视图；纯 Task 工具调用（无 content）也给卡壳。
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { AppSettings, ToolCallContent, UnifiedMessage } from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { computeBackgroundRailState } from '@shared/backgroundRailState';
import { recoverInterruptedMessages } from '../engine/historyRecovery';
import { digestPlan, toPublicSettings, toRemoteMessageBody, toRemoteMessages, toRemoteRaceDefaults } from './settingsProjection';

/** computer 平台能力门禁 mock：投影口径不得依赖宿主平台（CI 在 win32）。 */
const platformGate = vi.hoisted(() => ({ supported: true }));
vi.mock('../computer/platform', () => ({
  computerUseSessionSupported: () => platformGate.supported,
}));

/** 旧任务书上限（64KB）的**字面量** —— 常量已随 2026-09-23 去截断删除，
 *  用例仍跨过它做反向锚点：手机下行刀口复活即红。 */
const LEGACY_TASK_PROMPT_MAX = 65536;

function toolMsg(partial: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> & { content?: ToolCallContent }): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id: 't1',
    turnId: 1,
    toolCallId: 'tc-1',
    title: '审计代码',
    toolKind: 'task',
    status: 'in_progress',
    createdAt: 123,
    ...partial,
  } as Extract<UnifiedMessage, { kind: 'tool_call' }>;
}

describe('toRemoteMessages 动态工作流卡投影（契约 76）', () => {
  it('workflow 类调用随投影下发 workflow 视图，不剥离（否则手机端降级成普通工具行）', () => {
    const msg = toolMsg({
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'deep-research',
      content: {
        workflow: {
          name: 'deep-research',
          status: 'in_progress',
          phases: [{ title: 'Scope', agents: [{ id: 'a1', label: 'scope', state: 'running', tokens: 12 }] }],
          agentsTotal: 1,
          agentsDone: 0,
          usage: { totalTokens: 12, toolUses: 2, durationMs: 300 },
        },
      },
    });
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.workflow?.name).toBe('deep-research');
    expect(out.workflow?.phases[0]?.title).toBe('Scope');
    expect(out.workflow?.phases[0]?.agents[0]?.label).toBe('scope');
    expect(out.workflow?.usage?.totalTokens).toBe(12);
    // 非 workflow 调用不得携带该字段（防误投影）。
    const plain = toolMsg({ toolKind: 'read', toolName: 'Read' });
    const outPlain = toRemoteMessages([plain])[0];
    if (!outPlain || outPlain.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(outPlain.workflow).toBeUndefined();
  });
});

/**
 * turn_end 的 usage 白名单投影（回合回答信息 tip 的跨端数据面）。
 *
 * `apiCallsEstimated` 是 omp 工具循环的**估算**标记：手机端据此在调用次数前加 `≈`
 * （口径见 `@shared/usageSummary` 的 `normalizeTurnUsage` → `estimatedCalls`）。漏投影
 * 会让手机端把估算值当实测值显示（假精确），故此处逐字段钉死。
 */
describe('toRemoteMessages turn_end usage 投影', () => {
  it('★ usage 白名单逐字段透传（含 apiCallsEstimated 估算标记）', () => {
    const msg: UnifiedMessage = {
      kind: 'turn_end',
      id: 'te-usage',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 1234,
      apiDurationMs: 900,
      outputDurationMs: 334,
      createdAt: 1,
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 20,
        contextUsed: 170,
        apiCalls: 3,
        apiCallsEstimated: true,
        approx: false,
      },
      engine: 'omp',
      modelId: 'gpt-x',
      effort: 'high',
    } as unknown as UnifiedMessage;
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'turn_end') throw new Error('kind mismatch');
    expect(out.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cachedInputTokens: 20,
      contextUsed: 170,
      apiCalls: 3,
      apiCallsEstimated: true,
      approx: false,
    });
    // 回答信息卡快照字段同样下发（手机端据此渲染引擎/模型/思考档）。
    expect(out.engine).toBe('omp');
    expect(out.modelId).toBe('gpt-x');
    expect(out.effort).toBe('high');
  });

  it('无 usage 的 turn_end 不带该键（旧消息维持旧观感）', () => {
    const msg: UnifiedMessage = {
      kind: 'turn_end',
      id: 'te-no-usage',
      turnId: 1,
      stopReason: 'end_turn',
      createdAt: 1,
    } as unknown as UnifiedMessage;
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'turn_end') throw new Error('kind mismatch');
    expect(out.usage).toBeUndefined();
  });

  it('★ subagentDurationMs 随 turn_end 投影（手机端 genMs 分母的消息通道来源，契约 412）', () => {
    const msg: UnifiedMessage = {
      kind: 'turn_end',
      id: 'te-sub',
      turnId: 1,
      stopReason: 'end_turn',
      durationMs: 20_000,
      apiDurationMs: 10_000,
      subagentDurationMs: 30_000,
      usage: { inputTokens: 100, outputTokens: 50 },
      createdAt: 1,
    } as unknown as UnifiedMessage;
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'turn_end') throw new Error('kind mismatch');
    expect(out.subagentDurationMs).toBe(30_000);
    // 无派生流的回合读不出值（缺省 = 无派生流，genMs 退化为 llmMs）。
    const plain = toRemoteMessages([
      { kind: 'turn_end', id: 'te-plain', turnId: 1, stopReason: 'end_turn', createdAt: 1 } as unknown as UnifiedMessage,
    ])[0];
    if (!plain || plain.kind !== 'turn_end') throw new Error('kind mismatch');
    expect(plain.subagentDurationMs).toBeUndefined();
  });
});

describe('toRemoteMessages 子代理任务卡投影', () => {  it('task 类调用携带 task 视图：进度/模型/统计/免审批标，摘要在 detail', () => {
    const msg = toolMsg({
      content: {
        text: '审计结论：无重大问题',
        autoApproved: true,
        progress: { line: '正在读源码…', tail: ['a', 'b'], events: [{ kind: 'text', title: '开始', ts: 1 }, { kind: 'tool_call', title: 'Read', detail: 'src/a.ts', ts: 2 }] },
        subagent: { model: 'haiku', modelSource: 'inherited', modelsUsed: ['sonnet', 'haiku'], stats: { totalTokens: 1234, totalDurationMs: 4567, totalToolUseCount: 3 } },
      },
    });
    const out = toRemoteMessages([msg])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.detail).toBe('审计结论：无重大问题');
    expect(out.task?.autoApproved).toBe(true);
    expect(out.task?.progress?.line).toBe('正在读源码…');
    expect(out.task?.progress?.tail).toEqual(['a', 'b']);
    expect(out.task?.subagent?.model).toBe('haiku');
    expect(out.task?.subagent?.modelsUsed).toEqual(['sonnet', 'haiku']);
    // 来源标与模型同帧透传（手机端据此渲染 ≈ 推断前缀；漏传即把推断值当实测值）。
    expect(out.task?.subagent?.modelSource).toBe('inherited');
    expect(out.task?.subagent?.stats).toEqual({ totalTokens: 1234, totalDurationMs: 4567, totalToolUseCount: 3 });
  });

  it('captureTaskPrompt → 投影真实链路：两层都全文，旗标按源透传（下行刀口已删）', () => {
    // 2026-09-23 起**两层都全文**：
    //  · 捕获层（`captureTaskPrompt`）是**数据层**：任务书不计大小全文入 IR、恒置
    //    `taskPromptTruncated: false`（用户要求——截断即无据可依）；
    //  · 投影层（本视图）原有的 64KB 下行刀口已**删除** —— 它与捕获层不同源，会造成
    //    「桌面读旗标说没截、手机被打出已截断」的口径分裂。
    const short = 5228;
    const capturedShort = captureTaskPrompt('z'.repeat(short));
    if (!capturedShort) throw new Error('capture failed');
    const outShort = toRemoteMessages([toolMsg({ content: { ...capturedShort } })])[0];
    if (!outShort || outShort.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(outShort.task?.taskPrompt).toBe(capturedShort.taskPrompt); // 短书原样
    expect(outShort.task?.taskPromptTruncated).toBeFalsy();

    const long = LEGACY_TASK_PROMPT_MAX + 500;
    const capturedLong = captureTaskPrompt('z'.repeat(long));
    if (!capturedLong) throw new Error('capture failed');
    expect(capturedLong.taskPrompt.length).toBe(long); // 捕获层：全文
    expect(capturedLong.taskPromptTruncated).toBe(false); // 且不再谎报截断
    const outLong = toRemoteMessages([toolMsg({ content: { ...capturedLong } })])[0];
    if (!outLong || outLong.kind !== 'tool_call') throw new Error('kind mismatch');
    // 下行**逐字全文**（旧断言是「≤ 旧上限 + 1」，即断言「一定被截」—— 反向锚点）。
    expect(outLong.task?.taskPrompt).toBe(capturedLong.taskPrompt);
    expect(outLong.task?.taskPrompt?.length).toBe(long);
    expect(outLong.task?.taskPromptTruncated).toBe(false); // 源没截 → 手机也不得被打「已截断」
  });

  it('命令原文 command 投影：逐字全文透传（不截断，缺省不带键）', () => {
    const raw = '"C:\\pwsh.exe" -Command "cd D:\\x; npm test"';
    const kept = toRemoteMessages([toolMsg({ toolKind: 'execute', title: 'npm test', content: { command: raw, text: 'ok' } })])[0];
    if (!kept || kept.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(kept.command).toBe(raw);

    // 超长命令：**逐字全文**（旧口径 truncateMiddle 保头+保尾到 4096、加省略号，已删）。
    const longCmd = `npx vitest run ${'y'.repeat(5000)} --reporter=dot`;
    const long = toRemoteMessages([toolMsg({ toolKind: 'execute', title: 'x', content: { command: longCmd } })])[0];
    if (!long || long.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(long.command).toBe(longCmd);
    expect(long.command?.length).toBe(longCmd.length);
    expect(long.command).not.toContain('…');
    expect(long.command?.startsWith('npx vitest run ')).toBe(true); // 头部（识别性最强）保留
    expect(long.command?.endsWith('--reporter=dot')).toBe(true); // 尾部同样保留

    const none = toRemoteMessages([toolMsg({ toolKind: 'execute', title: 'x', content: { text: 'ok' } })])[0];
    if (!none || none.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(none.command).toBeUndefined();
  });

  it('detail / patch 投影逐字全文（旧尾截 4096 / 8192 已删，反向锚点）', () => {
    // 旧口径：`detail` 尾截 4096（加 `…` 前缀）、`patch` 尾截 8192。两者都是展开区
    // 真正要读的正文，2026-09-23 一并去掉 —— 这里用**跨过旧上限**的哨兵钉住
    // 「全文 + 无省略号 + 头尾都在」，旧刀口复活即红。
    const detailBody = `DETAIL-HEAD${'d'.repeat(6000)}DETAIL-TAIL`;
    const patchBody = `--- a/x\n+PATCH-HEAD${'p'.repeat(9000)}+PATCH-TAIL`;
    const out = toRemoteMessages([toolMsg({ toolKind: 'execute', title: 'x', content: { text: detailBody, patch: patchBody } })])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.detail).toBe(detailBody);
    expect(out.detail).not.toContain('…');
    expect(out.detail?.startsWith('DETAIL-HEAD')).toBe(true);
    expect(out.detail?.endsWith('DETAIL-TAIL')).toBe(true);
    expect(out.patch).toBe(patchBody);
    expect(out.patch).not.toContain('…');
    expect(out.patch?.length).toBe(patchBody.length);
  });

  it('receipt 派发回执标记原样透传', () => {
    const msg = toolMsg({
      content: { text: '子代理已派发，后台执行中', receipt: true },
    });
    const out = toRemoteMessages([msg])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.task?.receipt).toBe(true);
  });

  it('bgWait 等待卡标记投影为 wait（普通进度卡缺省不带键）', () => {
    const waited = toRemoteMessages([
      toolMsg({ toolName: 'TaskOutput', title: '等待后台任务：跑测试', content: { bgWait: true, progress: { line: 'Waiting 1m / 7m' } } }),
    ])[0];
    if (!waited || waited.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(waited.task?.wait).toBe(true);

    const plain = toRemoteMessages([toolMsg({ content: { progress: { line: '正在读源码…' } } })])[0];
    if (!plain || plain.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(plain.task?.wait).toBeUndefined();
  });

  it('★ 裸 progress.line 不挂 task 视图（命令卡的流式末行不得升级成任务卡）', () => {
    // 还原旧的本地判据 `!!c?.progress`（或任何与共享分类不同源的「认 line」判据）
    // → 首条断言红。真实落库形态（2026-10-20 kimi 会话实测）：Bash 卡恒带
    // `progress: { line: '' }`（输出以 \n 结尾 ⇒ 末行提取为空串）。
    const bash = toRemoteMessages([
      toolMsg({
        toolKind: 'execute',
        toolName: 'Bash',
        title: 'ps -eo pid,ppid,lstart,cmd | grep -i qoder',
        content: { command: 'ps -eo pid,ppid,lstart,cmd | grep -i qoder', text: '1363 1318 …', progress: { line: '' } },
      }),
    ])[0];
    if (!bash || bash.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(bash.task).toBeUndefined();
    // 空数组同样不算结构化过程。
    const emptyTail = toRemoteMessages([
      toolMsg({ toolKind: 'execute', content: { progress: { line: '', tail: [] } } }),
    ])[0];
    if (!emptyTail || emptyTail.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(emptyTail.task).toBeUndefined();
    // 结构化过程（transcript 非空）仍挂 task 视图 —— 防把门收死（能红自检：
    // 把 isTask 改成恒 false → 本断言红）。
    const sub = toRemoteMessages([
      toolMsg({ toolKind: 'execute', content: { progress: { transcript: [{ seq: 0, kind: 'text' as const, text: 'x', ts: 0 }] } } }),
    ])[0];
    if (!sub || sub.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(sub.task).toBeDefined();
    // 等待卡（bgWait）无 toolKind 也挂 task 视图。
    const wait = toRemoteMessages([
      toolMsg({ toolKind: undefined, toolName: 'TaskOutput', content: { bgWait: true } }),
    ])[0];
    if (!wait || wait.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(wait.task?.wait).toBe(true);
  });

  it('事件全量下发（旧 slice(-50) 已删）且标题/详情逐字全文', () => {
    // 旧口径：只留尾部 50 条（ev-10 起），title/detail 各截 200 字加 `…`。
    // 手机端没有向前翻页能力 ⇒ 被砍的 50 条之外永远拿不回来，故条数与内容都不再砍。
    const longTitle = `T-HEAD${'t'.repeat(300)}T-TAIL`;
    const longDetail = `D-HEAD${'d'.repeat(300)}D-TAIL`;
    const events = Array.from({ length: 60 }, (_, i) => ({
      kind: 'text' as const,
      title: i === 0 ? longTitle : `ev-${i}`,
      detail: i === 0 ? longDetail : 'x'.repeat(300),
      ts: i,
    }));
    const out = toRemoteMessages([toolMsg({ content: { progress: { line: 'L', events } } })])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    const evs = out.task?.progress?.events ?? [];
    expect(evs).toHaveLength(60); // 旧实现 50 ⇒ 必红
    expect(evs[1]?.title).toBe('ev-1'); // 旧实现首条是 ev-10（头 10 条被砍）
    // 逐字全文：首尾都在、长度等于原串、无省略号。
    expect(evs[0]?.title).toHaveLength(longTitle.length);
    expect(evs[0]?.title?.startsWith('T-HEAD')).toBe(true);
    expect(evs[0]?.title?.endsWith('T-TAIL')).toBe(true);
    expect(evs[0]?.detail).toBe(longDetail); // 逐字相等（旧实现是 201 字的截断串）
    expect(evs[0]?.title?.includes('…')).toBe(false);
    expect(evs[0]?.detail?.includes('…')).toBe(false);
    expect(evs[59]?.title).toBe('ev-59');
  });

  it('tail 原样透传（旧 4KB 预算 + 单行 512 刀口已删）', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line-${i}-${'y'.repeat(600)}`);
    const out = toRemoteMessages([toolMsg({ content: { progress: { line: 'L', tail: lines } } })])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    const tail = out.task?.progress?.tail ?? [];
    expect(tail).toHaveLength(100); // 旧实现按 4KB 预算只剩十几行 ⇒ 必红
    expect(tail[0]).toBe(lines[0]); // 逐字相等：首行（旧实现被预算挤掉）
    expect(tail[99]).toBe(lines[99]);
    expect(tail[0]?.length).toBeGreaterThan(512); // 单行不再被切到 512
    for (const l of tail) expect(l.includes('…')).toBe(false);
  });

  it('transcript 全量下发（旧 slice(-120) 已删），单条正文/入参/输出逐字全文', () => {
    // 旧口径：只带最近 120 条（transcript 的条数窗口）；单条内容刀口（4096/1024/4096）
    // 已在更早一轮去掉，本用例同时锚住这两者都不复活。
    const body = `B-HEAD${'b'.repeat(5000)}B-TAIL`;
    const tx = Array.from({ length: 150 }, (_, i) => ({
      seq: i,
      kind: 'text' as const,
      text: i === 0 ? body : `tx-${i}`,
      input: i === 1 ? body : undefined,
      output: i === 2 ? body : undefined,
      ts: i,
    }));
    const out = toRemoteMessages([toolMsg({ content: { progress: { line: 'L', transcript: tx } } })])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    const rtx = out.task?.progress?.transcript ?? [];
    expect(rtx).toHaveLength(150); // 旧实现 120 ⇒ 必红
    expect(rtx[0]?.seq).toBe(0); // 旧实现从 seq 30 起（头 30 条被砍）
    expect(rtx[0]?.text).toBe(body); // 逐字全文（旧内容刀口是 4096 的截断串）
    expect(rtx[0]?.text?.startsWith('B-HEAD')).toBe(true);
    expect(rtx[0]?.text?.endsWith('B-TAIL')).toBe(true);
    expect(rtx[1]?.input).toBe(body);
    expect(rtx[2]?.output).toBe(body);
    for (const e of rtx) {
      expect(e.text?.includes('…') ?? false).toBe(false);
    }
    expect(rtx[149]?.text).toBe('tx-149');
  });

  it('transcript 条目透传 toolName（手机端动词/卡片形态的独立判据，不得被投影丢弃）', () => {
    const tx = [
      {
        seq: 0,
        kind: 'tool_call' as const,
        text: 'src/a.ts',
        toolName: 'read',
        toolKind: 'read',
        ts: 0,
      },
    ];
    const out = toRemoteMessages([toolMsg({ content: { progress: { line: 'L', transcript: tx } } })])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    const rtx = out.task?.progress?.transcript ?? [];
    expect(rtx[0]?.toolName).toBe('read');
    expect(rtx[0]?.text).toBe('src/a.ts');
  });

  it('taskPromptMissing 投影：无任务书时如实透传；有任务书时不带该键', () => {
    const missing = toRemoteMessages([toolMsg({ content: { taskPromptMissing: true } })])[0];
    if (!missing || missing.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(missing.task?.taskPromptMissing).toBe(true);
    const withPrompt = toRemoteMessages([toolMsg({ content: { taskPrompt: '派发书', taskPromptMissing: true } })])[0];
    if (!withPrompt || withPrompt.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(withPrompt.task?.taskPromptMissing).toBeUndefined();
  });
  it('background 后台标记投影：后台子代理带 background，同步子代理不带', () => {
    const bg = toRemoteMessages([toolMsg({ content: { background: true, progress: { line: 'Running' } } })])[0];
    if (!bg || bg.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(bg.task?.background).toBe(true);
    expect(bg.background).toBe(true);

    const sync = toRemoteMessages([toolMsg({ content: { progress: { line: 'Running' } } })])[0];
    if (!sync || sync.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(sync.task?.background).toBeUndefined();
    expect(sync.background).toBeUndefined();
    // 跟踪能力同帧透传（detached = 引擎无逐任务终态事件 → 手机端渲染中性
    // 「已派发 · 不再跟踪」微标；漏传会让手机回落成"没有标"，用户误以为会等到结果）。
    const detached = toRemoteMessages([toolMsg({ content: { receipt: true, bgTracking: 'detached' } })])[0];
    if (!detached || detached.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(detached.task?.bgTracking).toBe('detached');
    expect(detached.task?.background).toBeUndefined();

    // 兜底收尾标同帧透传（手机端渲染「可能仍在引擎侧继续」的中性说明）。
    const fallback = toRemoteMessages([toolMsg({ content: { progress: { line: 'x' }, bgFallbackSettled: true } })])[0];
    if (!fallback || fallback.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(fallback.task?.bgFallbackSettled).toBe(true);
    expect(fallback.bgFallbackSettled).toBe(true);

    // 显式 false 的回归锚点：两条投影口径**不同**（历史沿革，对消费端等价 —— 消费点一律
    // truthy / `=== true` 判定）：任务视图按 truthy 折成 undefined，消息级原样保 false。
    // 改动任一侧前先看这里，别把 `=== false` 判定当成可用契约。
    const cleared = toRemoteMessages([toolMsg({ content: { background: false, receipt: false } })])[0];
    if (!cleared || cleared.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(cleared.task?.background).toBeUndefined();
    expect(cleared.background).toBe(false);
  });
  it('重启恢复 → 远程投影 → 后台行条：历史命令卡保留未知事实但不复活为在途任务', () => {
    const persisted: UnifiedMessage[] = [
      toolMsg({
        toolKind: 'execute',
        title: './gradlew assembleDebug',
        content: { background: true, command: './gradlew assembleDebug' },
      }),
      { kind: 'turn_end', id: 'end-1', turnId: 1, stopReason: 'background', createdAt: 124 },
    ];

    const recovered = recoverInterruptedMessages(persisted);
    const remote = toRemoteMessages(recovered);

    expect(remote[0]).toMatchObject({ kind: 'tool_call', status: 'in_progress', bgFallbackSettled: true });
    expect(computeBackgroundRailState(remote)).toBeNull();
  });

  it('taskPrompt 投影：逐字全文透传 + 旗标按源，无正文不带键', () => {
    const kept = toRemoteMessages([toolMsg({ content: { taskPrompt: '审计代码', taskPromptTruncated: false } })])[0];
      if (!kept || kept.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(kept.task?.taskPrompt).toBe('审计代码');
    expect(kept.task?.taskPromptTruncated).toBe(false);

    // 手机下行**不再有二次刀口**（旧 64KB 上限已删）。实测回归锚点：派发任务书 5228 字
    // 曾被截成 4096 并打出「派发任务内容已截断」，而桌面读捕获旗标为 false。
    const mid = toRemoteMessages([toolMsg({ content: { taskPrompt: 'x'.repeat(5228), taskPromptTruncated: false } })])[0];
      if (!mid || mid.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(mid.task?.taskPrompt?.length).toBe(5228);
    expect(mid.task?.taskPrompt?.includes('…')).toBe(false);
    expect(mid.task?.taskPromptTruncated).toBe(false);

    // 跨过旧上限（64KB）：正文仍**逐字全文**（旧断言是「= 旧上限 + 1」，即断言「一定被截」）。
    const overLegacy = LEGACY_TASK_PROMPT_MAX + 100;
    const longBody = 'x'.repeat(overLegacy);
    const long = toRemoteMessages([toolMsg({ content: { taskPrompt: longBody, taskPromptTruncated: true } })])[0];
      if (!long || long.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(long.task?.taskPrompt).toBe(longBody);
    expect(long.task?.taskPrompt?.length).toBe(overLegacy);
    expect(long.task?.taskPrompt?.includes('…')).toBe(false);
    expect(long.task?.taskPromptTruncated).toBe(true); // 源旗标（引擎侧 preview 兜底）原样透传

    // 源旗标缺失（异常数据，未经捕获层）：投影**不再按长度自行合成旗标**（旧的
    // 「兜底截断 + 补齐旗标」已删）—— 正文全文、旗标按源为 false。
    const noFlag = toRemoteMessages([toolMsg({ content: { taskPrompt: 'y'.repeat(overLegacy) } })])[0];
      if (!noFlag || noFlag.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(noFlag.task?.taskPrompt?.length).toBe(overLegacy);
    expect(noFlag.task?.taskPromptTruncated).toBe(false);

    const none = toRemoteMessages([toolMsg({})])[0];
      if (!none || none.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(none.task?.taskPrompt).toBeUndefined();
    expect(none.task?.taskPromptTruncated).toBeUndefined();
  });

  it('agentType 类别投影：透传与缺省', () => {
    const withType = toRemoteMessages([toolMsg({ content: { subagent: { model: 'haiku', agentType: 'Explore' } } })])[0];
    if (!withType || withType.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(withType.task?.subagent?.agentType).toBe('Explore');

    const without = toRemoteMessages([toolMsg({ content: { subagent: { model: 'haiku' } } })])[0];
    if (!without || without.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(without.task?.subagent?.agentType).toBeUndefined();
  });

  it('非 task 工具不投影 task 视图；纯 Task 调用（无 content）仍给空卡壳', () => {
    const plain = toRemoteMessages([toolMsg({ toolKind: 'execute', title: 'npm test', content: { text: 'ok' } })])[0];
      if (!plain || plain.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(plain.task).toBeUndefined();

    const bare = toRemoteMessages([{ ...toolMsg({}), content: undefined }])[0];
      if (!bare || bare.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(bare.task).toBeDefined();
    expect(bare.task?.progress).toBeUndefined();
    expect(bare.task?.subagent).toBeUndefined();
  });
});

describe('toRemoteMessages 编辑类工具投影', () => {
  it('代码评审 findings 原样投影（移动端 ReviewCard 依赖）', () => {
    const findings = {
      level: 'high',
      items: [
        {
          file: 'src/main/foo.ts',
          line: 42,
          summary: '并发 flush 时 map 未加锁',
          shortSummary: '并发竞态',
          failureScenario: '两个会话同时 flush → 后者覆盖前者',
          category: 'correctness',
          verdict: 'CONFIRMED' as const,
        },
      ],
    };
    const out = toRemoteMessages([toolMsg({ toolKind: 'review', toolName: 'ReportFindings', content: { findings } })])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.findings).toEqual(findings);
  });

  it('edit 类调用携带 changeKind / additions / deletions / patch / diff', () => {
    const msg = toolMsg({
      toolKind: 'edit',
      toolName: 'edit',
      title: 'edit src/index.ts',
      locations: ['src/index.ts'],
      content: {
        changeKind: 'modify',
        additions: 10,
        deletions: 2,
        patch: '--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1,2 +1,3 @@\n+line1\n-line2',
        diff: { path: 'src/index.ts', oldText: 'line2', newText: 'line1' },
        text: 'edited',
      },
    });
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.toolKind).toBe('edit');
    expect(out.changeKind).toBe('modify');
    expect(out.additions).toBe(10);
    expect(out.deletions).toBe(2);
    expect(out.patch).toContain('+line1');
    expect(out.diff?.path).toBe('src/index.ts');
    expect(out.locations).toEqual(['src/index.ts']);
  });
});

describe('toRemoteMessages 用户消息附件投影', () => {
  it('混合附件分类：图片只给 imageCount，文件引用路径进 fileAttachments', () => {
    const msg: Extract<UnifiedMessage, { kind: 'user' }> = {
      kind: 'user',
      id: 'u1',
      turnId: 1,
      text: '看下\n\nmain.ts(D:/p/main.ts)',
      createdAt: 1,
      attachments: ['D:/p/shot.png', 'D:/p/main.ts', 'D:/p/photo.jpg', 'D:/p/docs'],
    };
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'user') throw new Error('kind mismatch');
    expect(out.imageCount).toBe(2);
    expect(out.fileAttachments).toEqual(['D:/p/main.ts', 'D:/p/docs']);
  });

  it('无附件 / 纯图片附件时两字段均为 undefined', () => {
    const plain = toRemoteMessages([{ kind: 'user', id: 'u2', turnId: 1, text: 'hi', createdAt: 1 }])[0];
    if (!plain || plain.kind !== 'user') throw new Error('kind mismatch');
    expect(plain.imageCount).toBeUndefined();
    expect(plain.fileAttachments).toBeUndefined();

    const imgOnly: Extract<UnifiedMessage, { kind: 'user' }> = {
      kind: 'user',
      id: 'u3',
      turnId: 1,
      text: '图',
      createdAt: 1,
      attachments: ['D:/p/a.webp'],
    };
    const out = toRemoteMessages([imgOnly])[0];
    if (!out || out.kind !== 'user') throw new Error('kind mismatch');
    expect(out.imageCount).toBe(1);
    expect(out.fileAttachments).toBeUndefined();
  });

  it('选区投影：marker 按设置语言预计算（zh/en 分流），快照正文不下发', () => {
    const msg: Extract<UnifiedMessage, { kind: 'user' }> = {
      kind: 'user',
      id: 'u4',
      turnId: 1,
      text: '看这个\nmain.ts#L10-20(D:/p/main.ts)\np 3 行(D:/p)',
      createdAt: 1,
      selections: [
        { id: 's1', path: 'D:/p/main.ts', fileName: 'main.ts', ext: 'ts', startLine: 10, endLine: 20, text: 'const a = 1;' },
        { id: 's2', termId: 't1', cwd: 'D:/p', fileName: 'p', text: 'l1\nl2\nl3' },
      ],
    };
    const zh = toRemoteMessages([msg])[0];
    if (!zh || zh.kind !== 'user') throw new Error('kind mismatch');
    expect(zh.selections?.map((s) => s.marker)).toEqual(['main.ts#L10-20(D:/p/main.ts)', 'p 3 行(D:/p)']);
    expect(zh.selections?.[0]).toMatchObject({ kind: 'code', name: 'main.ts', rangeLabel: '#L10-20', path: 'D:/p/main.ts' });
    // 快照正文不随投影下发（点击经 session.selectionSnapshot 按需拉取）
    expect(JSON.stringify(zh)).not.toContain('const a = 1;');
    expect(JSON.stringify(zh)).not.toContain('l1');

    const en = toRemoteMessages([msg], 'en')[0];
    if (!en || en.kind !== 'user') throw new Error('kind mismatch');
    expect(en.selections?.[1]?.marker).toBe('p 3 lines(D:/p)');
  });

  it('race_artifact 选区投影出 marker/name/rangeLabel/path 且不泄露文本正文', () => {
    const msg: Extract<UnifiedMessage, { kind: 'user' }> = {
      kind: 'user',
      id: 'u-race-1',
      turnId: 2,
      text: '最终方案 v1 (裁判)(race:r1:finalPlan) 请评估',
      createdAt: 2,
      selections: [
        {
          id: 'rs-1',
          kind: 'race_artifact',
          raceId: 'r1',
          artifactKind: 'finalPlan',
          title: '最终方案 v1',
          roleLabel: '裁判',
          text: 'SECRET_RACE_BODY_SHOULD_NOT_LEAK',
        },
      ],
    };
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'user') throw new Error('kind mismatch');
    expect(out.selections).toEqual([
      {
        id: 'rs-1',
        kind: 'race_artifact',
        marker: '最终方案 v1 (裁判)(race:r1:finalPlan)',
        name: '最终方案 v1',
        rangeLabel: ' (裁判)',
        path: 'race:r1:finalPlan',
      },
    ]);
    expect(JSON.stringify(out)).not.toContain('SECRET_RACE_BODY_SHOULD_NOT_LEAK');
  });

  it('webDebugCard 按需透传且缺省不写键；code/terminal 截断标记与 annotation 元信息随选区投影', () => {
    const longText = 'x'.repeat(2500);
    const withCard: Extract<UnifiedMessage, { kind: 'user' }> = {
      kind: 'user',
      id: 'u-dbg',
      turnId: 3,
      text: 'raw debug text',
      createdAt: 3,
      webDebugCard: {
        kind: 'console',
        prompt: '排查报错',
        url: 'https://example.test/app',
        n: 2,
        summary: ['err 1', 'err 2'],
      },
      selections: [
        { id: 'c1', path: '/repo/a.ts', fileName: 'a.ts', ext: 'ts', startLine: 1, endLine: 10, text: longText },
        { id: 't1', termId: 'term-1', cwd: '/repo', fileName: 'repo', text: longText },
        { id: 'a1', kind: 'annotation', instruction: '修对齐', url: 'https://example.test/app', selector: '#hero', attachmentPath: '/tmp/secret.png' },
      ],
    };
    const projected = toRemoteMessages([withCard])[0];
    if (!projected || projected.kind !== 'user') throw new Error('kind mismatch');
    expect(projected.webDebugCard).toEqual(withCard.webDebugCard);
    expect(projected.selections).toEqual([
      { id: 'c1', kind: 'code', marker: 'a.ts#L1-10(/repo/a.ts)', name: 'a.ts', rangeLabel: '#L1-10', path: '/repo/a.ts', truncated: true },
      { id: 't1', kind: 'terminal', marker: 'repo 1 行(/repo)', name: 'repo', rangeLabel: ' 1 行', path: '/repo', truncated: true },
      { id: 'a1', kind: 'annotation', marker: '页面批注：修对齐(https://example.test/app)', name: '页面批注：修对齐', path: 'https://example.test/app', instruction: '修对齐', selector: '#hero' },
    ]);
    expect(JSON.stringify(projected)).not.toContain(longText);
    expect(JSON.stringify(projected)).not.toContain('/tmp/secret.png');

    const plain = toRemoteMessages([{ kind: 'user', id: 'u-plain', turnId: 4, text: 'hello', createdAt: 4 }])[0];
    if (!plain || plain.kind !== 'user') throw new Error('kind mismatch');
    expect('webDebugCard' in plain).toBe(false);
  });
});

/**
 * 大正文**按需下发**（2026-09-26）投影锚点。
 *
 * 背景：局域网（RTT ≤ 200ms）恒走「整段加载、全部到齐才上屏」分支，去截断后
 * 单会话投影可达 80MB ⇒ 首屏随会话体量线性膨胀。修法是把**只在展开时才需要**的
 * 大正文从投影里挪走（终态 + 超 REMOTE_BODY_INLINE_MAX 时只带 `*Deferred` 标记），
 * 展开时经 `session.messageBody` 取回全文。
 *
 * 这里钉住四条**不可回退**的性质：
 *  ① 终态 + 超阈值 → 正文缺席、标记在（否则首屏字节重新膨胀）；
 *  ② 非终态 + 超阈值 → **仍内联**（流式执行中的卡靠随帧正文直播，defer 会让
 *     「正在跑」的卡展开看不到已产出的输出）；
 *  ③ ≤ 阈值 → 内联且**不带标记**（绝大多数卡零新增 RPC）；
 *  ④ task 卡的 detail **恒内联**（手机端 briefOnly 依赖 `summary === taskPrompt`
 *     等值比较，defer 会击穿它）——而过程流三数组照常 defer。
 * 另有 `toRemoteMessageBody` 的「全文可取回」锚点（defer 时代的「不截断」承载者）。
 */
describe('toRemoteMessages 大正文按需下发（defer）', () => {
  const LONG = 'D-HEAD' + 'd'.repeat(6000) + 'D-TAIL'; // 跨过 REMOTE_BODY_INLINE_MAX(4096)

  it('终态 + 超阈值：detail/command 缺席并带标记（首屏字节收口）', () => {
    // toolKind 必须显式非 task：helper 默认 toolKind='task'，而 task 卡的 detail 是
    // 例外（恒内联，见本组第四条用例）。
    const out = toRemoteMessages([
      toolMsg({ status: 'completed', toolKind: 'execute', content: { text: LONG, command: `npx x ${'y'.repeat(5000)}` } }),
    ])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.detail).toBeUndefined();
    expect(out.detailDeferred).toBe(true);
    expect(out.command).toBeUndefined();
    expect(out.commandDeferred).toBe(true);
    // 标记 ≠ 截断：被 defer 的正文**不以任何形式**出现在投影里（含尾截/省略号）。
    expect(JSON.stringify(out).includes('D-TAIL')).toBe(false);
  });

  it('非终态 + 超阈值：仍逐字内联、不带标记（流式直播依赖）', () => {
    // toolMsg helper 默认 status='in_progress'；显式写全两档非终态。
    for (const status of ['in_progress', 'pending'] as const) {
      const out = toRemoteMessages([toolMsg({ status, toolKind: 'execute', content: { text: LONG, command: LONG } })])[0];
      if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
      expect(out.detail).toBe(LONG);
      expect(out.detailDeferred).toBeUndefined();
      expect(out.command).toBe(LONG);
      expect(out.commandDeferred).toBeUndefined();
    }
  });

  it('≤ 阈值：内联且不带标记（约 79% 的卡零新增 RPC）', () => {
    const small = 'x'.repeat(4096); // 边界值：不超阈值 ⇒ 内联
    const out = toRemoteMessages([toolMsg({ status: 'completed', toolKind: 'execute', content: { text: small, command: 'npm test' } })])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.detail).toBe(small);
    expect(out.detailDeferred).toBeUndefined();
    expect(out.command).toBe('npm test');
    expect(out.commandDeferred).toBeUndefined();
  });

  it('task 卡 detail 超过阈值也要 defer，并以 detailMatchesTaskPrompt 保持 briefOnly 等值语义', () => {
    // 终态 task 卡：detail 超阈值同样 defer（避免 128 KiB 投影帧被长结论塞爆），process 流照常 defer；
    // 若 detail === taskPrompt，则额外带 detailMatchesTaskPrompt=true 让手机端未拉回 detail 时也能判 briefOnly。
    const tx = Array.from({ length: 200 }, (_, i) => ({ seq: i, kind: 'text' as const, text: 'B'.repeat(300), ts: i }));
    const out = toRemoteMessages([
      toolMsg({ status: 'completed', toolKind: 'task', toolName: 'task', content: { text: LONG, progress: { line: 'L', transcript: tx } } }),
    ])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.detail).toBeUndefined();
    expect(out.detailDeferred).toBe(true);
    expect(out.task?.detailMatchesTaskPrompt).toBeUndefined();
    expect(out.task?.progress?.transcript).toBeUndefined();
    expect(out.task?.transcriptDeferred).toBe(true);
    // line 恒内联（在途卡进度行依赖），且标记必须与 progress 同帧存在。
    expect(out.task?.progress?.line).toBe('L');

    const rawBriefMatch = toolMsg({
      status: 'completed',
      toolKind: 'task',
      toolName: 'task',
      content: { text: LONG, taskPrompt: LONG, progress: { line: 'L' } },
    });
    const briefMatchOut = toRemoteMessages([rawBriefMatch])[0];
    if (!briefMatchOut || briefMatchOut.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(briefMatchOut.detail).toBeUndefined();
    expect(briefMatchOut.detailDeferred).toBe(true);
    expect(briefMatchOut.task?.detailMatchesTaskPrompt).toBe(true);

    const body = toRemoteMessageBody(rawBriefMatch);
    expect(body.detail).toBe(LONG);
  });

  it('task 卡非终态：过程流全量内联、不带标记', () => {
    const tx = Array.from({ length: 200 }, (_, i) => ({ seq: i, kind: 'text' as const, text: 'B'.repeat(300), ts: i }));
    const out = toRemoteMessages([
      toolMsg({ status: 'in_progress', toolKind: 'task', toolName: 'task', content: { progress: { line: 'L', transcript: tx } } }),
    ])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.task?.progress?.transcript).toHaveLength(200);
    expect(out.task?.transcriptDeferred).toBeUndefined();
  });

  it('已侧车外置的终态 task 卡（仅有 transcriptRef）：投影层直接标 transcriptDeferred=true', () => {
    const out = toRemoteMessages([
      toolMsg({
        status: 'completed',
        toolKind: 'task',
        toolName: 'task',
        content: {
          progress: {
            line: 'done',
            transcriptRef: '0123456789abcdef0123456789abcdef.json',
            transcriptCount: 42,
          },
        },
      }),
    ])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.task?.transcriptDeferred).toBe(true);
    expect(out.task?.progress?.transcript).toBeUndefined();
    expect(out.task?.progress?.line).toBe('done');
  });
});

describe('toRemoteMessageBody — 按需正文全文（defer 时代的「不截断」承载者）', () => {
  it('取回的 detail/command/过程流逐字等于源数据（头尾俱在、无省略号）', () => {
    const LONG = 'D-HEAD' + 'd'.repeat(70000) + 'D-TAIL'; // ≥64KB 哨兵，跨过所有历史刀口
    const tx = Array.from({ length: 150 }, (_, i) => ({
      seq: i,
      kind: 'text' as const,
      text: i === 0 ? LONG : `tx-${i}`,
      input: i === 1 ? LONG : undefined,
      output: i === 2 ? LONG : undefined,
      ts: i,
    }));
    const body = toRemoteMessageBody(
      toolMsg({ status: 'completed', content: { text: LONG, command: LONG, progress: { line: 'L', transcript: tx } } }),
    );
    expect(body.detail).toBe(LONG);
    expect(body.command).toBe(LONG);
    expect(body.detail?.startsWith('D-HEAD')).toBe(true);
    expect(body.detail?.endsWith('D-TAIL')).toBe(true);
    expect(body.detail).not.toContain('…');
    // 过程流同样全文：条数不被砍（旧 slice(-120) ⇒ 必红）、单条不被截。
    expect(body.progress?.transcript).toHaveLength(150);
    expect(body.progress?.transcript?.[0]?.text).toBe(LONG);
    expect(body.progress?.transcript?.[1]?.input).toBe(LONG);
    expect(body.progress?.transcript?.[2]?.output).toBe(LONG);
  });

  it('拆卡 runEpoch / resultSource 随延迟正文下发（消费端据此丢弃旧 run body）', () => {
    const body = toRemoteMessageBody(
      toolMsg({
        status: 'completed',
        content: { subagent: { runEpoch: 2, resultSource: 'preview' }, progress: { line: 'L' } },
      }),
    );
    expect(body.subagent).toEqual({ runEpoch: 2, resultSource: 'preview' });
  });

  it('非 tool_call 消息返回空体（不抛错）', () => {
    const body = toRemoteMessageBody({ kind: 'thinking', id: 'x', turnId: 1, text: 't', createdAt: 1 } as UnifiedMessage);
    expect(body).toEqual({});
  });
});

describe('toRemoteMessages system 消息 detail 投影', () => {
  it('透传切换引擎等系统消息的 detail 字段供手机端查看', () => {
    const out = toRemoteMessages([
      {
        kind: 'system',
        id: 'sys-1',
        turnId: -1,
        text: '⇄ 已切换引擎 Codex → Claude Code · 正文全留',
        detail: '全部 39 轮都在场，较早 13 条工具输出精简。',
        createdAt: 12345,
      },
    ])[0];
    if (!out || out.kind !== 'system') throw new Error('kind mismatch');
    expect(out.text).toBe('⇄ 已切换引擎 Codex → Claude Code · 正文全留');
    expect(out.detail).toBe('全部 39 轮都在场，较早 13 条工具输出精简。');
  });
});

describe('toRemoteMessages 报错卡分层信息投影', () => {
  /**
   * 手机端报错卡与桌面**同构**的信息基础：detail 不透传，手机就永远只能看到
   * 一句话（本次改动的动机之一）。
   */
  it('★ detail 全量透传 source/code/status/raw（契约 331：脱敏在适配层出口完成）', () => {
    const out = toRemoteMessages([
      {
        kind: 'error',
        id: 'err-1',
        turnId: 3,
        message: 'invalid_request_error: temperature must be <= 2',
        createdAt: 1,
        detail: {
          source: 'provider',
          code: 'invalid_request_error',
          status: 400,
          raw: { text: '{"error":{"message":"bad temperature"}}', chars: 34, truncated: false },
        },
      },
    ])[0];
    if (!out || out.kind !== 'error') throw new Error('kind mismatch');
    expect(out.detail).toEqual({
      source: 'provider',
      code: 'invalid_request_error',
      status: 400,
      raw: { text: '{"error":{"message":"bad temperature"}}', chars: 34, truncated: false },
    });
  });

  it('★ 标准错误事实（cause/impact/phase/evidence）原样透传手机端', () => {
    const detail = {
      source: 'engine' as const,
      cause: 'engine-config' as const,
      impact: 'blocking' as const,
      phase: 'config' as const,
      configStage: 'parse' as const,
      evidence: { sourceId: 'claude.state', locator: 'file' as const, displayPath: '~/.claude.json' },
      messageKey: 'errMsgConfigParse',
      code: 'claude.config.corrupt',
    };
    const out = toRemoteMessages([
      { kind: 'error', id: 'err-3', turnId: 1, message: 'Claude Code 读取配置失败', createdAt: 1, detail },
    ])[0];
    if (!out || out.kind !== 'error') throw new Error('kind mismatch');
    expect(out.detail).toEqual(detail);
  });

  it('无 detail 的旧消息不带该字段（手机端维持旧观感）', () => {
    const out = toRemoteMessages([
      { kind: 'error', id: 'err-2', turnId: 1, message: 'boom', createdAt: 1 },
    ])[0];
    if (!out || out.kind !== 'error') throw new Error('kind mismatch');
    expect(out.detail).toBeUndefined();
    expect('detail' in out).toBe(false);
  });
});

describe('toRemoteMessages 赛马结果卡投影（人工放行后手机端必须同构）', () => {
  it('★ 交付态翻案后的卡字段原样带出（手机端不得降级为普通气泡）', () => {
    const out = toRemoteMessages([
      {
        kind: 'user',
        id: 'card-1',
        turnId: 1,
        text: '以下是刚完成的方案赛马结果，请阅读了解，后续我会就方案提问：\n\n【执行结果】审计未通过 · 修复 3 轮 · 已交付（人工放行）',
        createdAt: 1,
        raceResult: {
          raceId: 'race-1',
          prompt: '把闪烁修掉',
          finalPlan: '# 方案\n步骤一',
          version: 1,
          delivered: true,
          overridden: true,
          auditPassed: false,
          repairRound: 3,
        },
      } as UnifiedMessage,
    ])[0];
    if (!out || out.kind !== 'user') throw new Error('kind mismatch');
    // 人工放行的两个字段都要在：手机端 overridden 派生判据依赖它们。
    expect(out.raceResult).toMatchObject({ delivered: true, overridden: true, auditPassed: false, repairRound: 3 });
    // 正文尾行同步翻案（导出/搜索/种子不再与卡片矛盾）。
    expect(out.text).toContain('已交付（人工放行）');
  });
});

describe('toRemoteMessages Monitor 卡投影', () => {
  it('monitor 视图随投影下发；普通工具不携带', () => {
    const msg = toolMsg({
      toolKind: 'other',
      toolName: 'Monitor',
      title: '等待 dev server',
      status: 'in_progress',
      content: {
        monitor: {
          kind: 'command',
          target: 'npm run dev',
          timeoutMs: 300_000,
          eventCount: 2,
          lastEvent: 'VITE ready',
        },
      },
    });
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.monitor).toMatchObject({
      kind: 'command',
      target: 'npm run dev',
      timeoutMs: 300_000,
      eventCount: 2,
      lastEvent: 'VITE ready',
    });

    const plain = toolMsg({ toolKind: 'read', toolName: 'Read' });
    const outPlain = toRemoteMessages([plain])[0];
    if (!outPlain || outPlain.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(outPlain.monitor).toBeUndefined();
  });

  it('★ 运行中耗时由主进程外推；startedAt 不下发（禁止跨机时钟，契约 347）', () => {
    const startedAt = Date.now() - 5_000;
    const out = toRemoteMessages([
      toolMsg({
        toolKind: 'other',
        toolName: 'Monitor',
        status: 'in_progress',
        content: { monitor: { kind: 'command', target: 'npm run dev', timeoutMs: 300_000, startedAt } },
      }),
    ])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.monitor?.elapsedMs).toBeGreaterThanOrEqual(4_000);
    expect(out.monitor && 'startedAt' in out.monitor).toBe(false);
  });

  it('★ 兜底 Monitor 不按当前时间继续外推；保留原始未知事实', () => {
    const out = toRemoteMessages([
      toolMsg({
        toolKind: 'other',
        toolName: 'Monitor',
        status: 'in_progress',
        content: {
          bgFallbackSettled: true,
          monitor: { kind: 'command', target: 'npm run dev', timeoutMs: 300_000, startedAt: Date.now() - 60_000 },
        },
      }),
    ])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.bgFallbackSettled).toBe(true);
    expect(out.monitor?.elapsedMs).toBeUndefined();
    expect(out.monitor && 'startedAt' in out.monitor).toBe(false);
  });

  it('★ 终态耗时用适配器定格值，不按 now − startedAt 重新外推', () => {
    const out = toRemoteMessages([
      toolMsg({
        toolKind: 'other',
        toolName: 'Monitor',
        status: 'completed',
        content: { monitor: { kind: 'command', target: 'x', timeoutMs: 1000, startedAt: Date.now() - 60_000, elapsedMs: 12_000 } },
      }),
    ])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.monitor?.elapsedMs).toBe(12_000);
  });

  it('★ 事件尾部原样下发（不裁剪条数、不截断单条正文）', () => {
    const events = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const long = 'x'.repeat(3_000);
    const out = toRemoteMessages([
      toolMsg({
        toolKind: 'other',
        toolName: 'Monitor',
        status: 'in_progress',
        content: { monitor: { kind: 'command', target: 'x', timeoutMs: 1000, events: [...events, long], lastEvent: long } },
      }),
    ])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.monitor?.events).toHaveLength(31);
    expect(out.monitor?.events?.at(-1)).toBe(long);
  });
});

/**
 * 子代理转录投影 parity（2026-10-19 OMP 子代理体验修复）：
 * 手机端 live 过程流与完整历史共用 RemoteTranscriptEntry；notice/streaming 字段
 * 必须在白名单里显式拷贝（手写拷贝无 parity 守卫，漏了 typecheck 也抓不到）。
 * `sessionFile` 是主进程内部绝对路径，绝不允许投影到手机。
 */
describe('toRemoteMessageBody — 子代理转录 parity', () => {
  it('transcriptIds / streaming / noticeLevel 同帧投影；sessionFile 不外泄', () => {
    const out = toRemoteMessages([
      toolMsg({
        toolKind: 'task',
        toolName: 'task',
        content: {
          subagent: { ids: ['A'], transcriptIds: ['A'], sessionFile: '/secret/Sub.jsonl' },
          progress: {
            transcript: [
              { seq: 1, kind: 'tool_call', toolCallId: 't1', output: 'partial', streaming: true, ts: 1 },
              { seq: 2, kind: 'notice', text: 'Compacting', noticeLevel: 'warning', ts: 2 },
            ],
          },
        },
      }),
    ])[0];
    if (!out || out.kind !== 'tool_call') throw new Error('kind mismatch');
    expect(out.task?.subagent?.transcriptIds).toEqual(['A']);
    expect((out.task?.subagent as Record<string, unknown> | undefined)?.sessionFile).toBeUndefined();
    expect(out.task?.progress?.transcript?.[0]).toMatchObject({ kind: 'tool_call', streaming: true, output: 'partial' });
    expect(out.task?.progress?.transcript?.[1]).toMatchObject({ kind: 'notice', noticeLevel: 'warning', text: 'Compacting' });
  });
});

describe('toRemoteMessages turn_end 后台任务链终态判据投影', () => {
  it('★ backgroundPending / backgroundKind 必须透传（否则手机端无法收口多阶段任务）', () => {
    const msg = {
      kind: 'turn_end',
      id: 'te-bg-run',
      turnId: 1,
      stopReason: 'background',
      backgroundKind: 'goal-idle',
      backgroundPending: false,
      createdAt: 1,
    } as unknown as UnifiedMessage;
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'turn_end') throw new Error('kind mismatch');
    expect(out.backgroundKind).toBe('goal-idle');
    expect(out.backgroundPending).toBe(false);
    expect(out.userStopped).toBeUndefined();
  });

  it('userStopped 必须透传（手机端与桌面共用折叠判据）', () => {
    const msg = {
      kind: 'turn_end',
      id: 'te-user-stop',
      turnId: 1,
      stopReason: 'end_turn',
      userStopped: true,
      createdAt: 1,
    } as unknown as UnifiedMessage;
    const out = toRemoteMessages([msg])[0];
    if (!out || out.kind !== 'turn_end') throw new Error('kind mismatch');
    expect(out.userStopped).toBe(true);
  });
});

/**
 * 用户消息附件投影（2026-10-21 手机端非图片附件）：
 * 手机上传的文档落盘在 `remote-attachments/` 下，手机端读不了磁盘路径 ——
 * 必须单列 `documentCount` / `documentNames`（去 uuid 前缀），且**不得**混进
 * `fileAttachments`（那会被渲染成工作区文件胶囊，点开必然失败）。
 */
describe('toRemoteMessages 用户消息附件投影（图片 / 上传文档 / 工作区文件引用）', () => {
  const U1 = '123e4567-e89b-42d3-a456-426614174000';
  const U2 = '123e4567-e89b-42d3-a456-426614174001';
  const U3 = '123e4567-e89b-42d3-a456-426614174002';

  function userMsg(attachments: string[]): UnifiedMessage {
    return {
      kind: 'user',
      id: 'u-attach',
      turnId: 1,
      text: '看这两个文件',
      createdAt: 1,
      attachments,
    } as UnifiedMessage;
  }

  it('★ 上传文档单列 documentCount/documentNames；fileAttachments 只留真正文件引用', () => {
    const out = toRemoteMessages([
      userMsg([
        `C:/data/remote-attachments/s1/${U1}-季度报告.pdf`,
        `C:/data/remote-attachments/s1/${U2}-数据.xlsx`,
        `C:/data/remote-attachments/s1/${U3}-shot.png`,
        'D:/proj/src/main.ts',
        // 文件名含 `remote-attachments` 子串但不在该目录：仍是工作区文件引用。
        'D:/proj/remote-attachments-report.pdf',
      ]),
    ])[0];
    if (!out || out.kind !== 'user') throw new Error('kind mismatch');
    expect(out.imageCount).toBe(1);
    expect(out.documentCount).toBe(2);
    expect(out.documentNames).toEqual(['季度报告.pdf', '数据.xlsx']);
    expect(out.fileAttachments).toEqual(['D:/proj/src/main.ts', 'D:/proj/remote-attachments-report.pdf']);
  });

  it('没有上传文档时不下发 document* 字段（wire 形状对旧客户端不变）', () => {
    const out = toRemoteMessages([userMsg(['D:/proj/src/main.ts', `C:/data/remote-attachments/s1/${U3}-a.png`])])[0];
    if (!out || out.kind !== 'user') throw new Error('kind mismatch');
    expect(out.documentCount).toBeUndefined();
    expect(out.documentNames).toBeUndefined();
    expect(out.fileAttachments).toEqual(['D:/proj/src/main.ts']);
  });
});

describe('toRemoteRaceDefaults — 赛马设置公开投影', () => {
  it('只下发公开字段与已知角色，公开设置复用同一结果', () => {
    const race = {
      enableRacerC: true,
      defaultPreJudgeMode: 'suggest',
      defaultDesignateStrategy: 'preferB',
      worktreeIsolation: true,
      diffReview: true,
      raceReport: true,
      snapshotReplay: true,
      diffArena: true,
      roleLibrary: true,
      resumeTimeline: true,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-a', effort: 'high', agentPreset: 'minimal', internal: 'hidden' },
        builder: { engine: 'dsh', modelId: 'ds-v3', effort: 'max', agentPreset: 'minimal' },
        auditor: { engine: 'codex', modelId: 'gpt-b', agentPreset: 'minimal' },
        preJudge: { engine: 'claude', modelId: 'sonnet', effort: 'max' },
        mystery: { engine: 'kimi', modelId: 'hidden' },
      },
    } as unknown as AppSettings['race'];
    const expected = {
      enableRacerC: true,
      defaultPreJudgeMode: 'suggest',
      defaultDesignateStrategy: 'preferB',
      defaultMaxRepairRounds: 5,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-a', effort: 'high' },
        builder: { engine: 'dsh', modelId: 'ds-v3', effort: 'max', agentPreset: 'minimal' },
        auditor: { engine: 'codex', modelId: 'gpt-b', effort: undefined },
        preJudge: { engine: 'claude', modelId: 'sonnet', effort: 'max' },
      },
    };

    expect(toRemoteRaceDefaults(race)).toEqual(expected);
    expect(toPublicSettings(legacySettings({ race })).race).toEqual(expected);
    expect(JSON.stringify(toPublicSettings(legacySettings({ race })).race)).not.toContain('worktreeIsolation');
    expect(JSON.stringify(toPublicSettings(legacySettings({ race })).race)).not.toContain('hidden');
  });

  it('旧数据缺少 race 时给出安全默认投影', () => {
    expect(toRemoteRaceDefaults(undefined)).toEqual({
      enableRacerC: false,
      defaultPreJudgeMode: 'off',
      defaultDesignateStrategy: undefined,
      defaultMaxRepairRounds: 5,
      roles: {},
    });
    expect(toPublicSettings(legacySettings()).race.roles).toEqual({});
  });
});

/**
 * P7：清空后的下游一致性。`todos: []` 是引擎的权威清空快照 —— 总控台摘要
 * **以最后一条 plan 为准**，空表必须收起进度环，而不是回落到更早的非空 plan。
 */
describe('digestPlan — 以最后一条 plan 为准（空表清空）', () => {
  const plan = (
    turnId: number,
    entries: Array<{ content: string; status: 'pending' | 'in_progress' | 'completed' }>,
  ): Extract<UnifiedMessage, { kind: 'plan' }> => ({
    kind: 'plan',
    id: `plan-${turnId}-${entries.length}`,
    turnId,
    createdAt: turnId,
    entries,
  });

  it('★ [plan(2), plan(empty)] → undefined（不得回落显示陈旧进度）', () => {
    const stale = plan(1, [
      { content: '已完成', status: 'completed' },
      { content: '进行中', status: 'in_progress' },
    ]);
    const cleared = plan(2, []);
    expect(digestPlan([stale, cleared])).toBeUndefined();
  });

  it('★ [plan(empty), plan(2)] → 最新非空 plan 的完成度', () => {
    const cleared = plan(1, []);
    const fresh = plan(2, [
      { content: '已完成', status: 'completed' },
      { content: '进行中', status: 'in_progress' },
    ]);
    expect(digestPlan([cleared, fresh])).toEqual({ done: 1, total: 2 });
  });

  it('★ [plan(2), plan(empty), plan(3)] → 取最后一条（清空后再起新清单）', () => {
    const first = plan(1, [
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'pending' },
    ]);
    const cleared = plan(2, []);
    const next = plan(3, [
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'completed' },
      { content: 'C', status: 'pending' },
    ]);
    expect(digestPlan([first, cleared, next])).toEqual({ done: 2, total: 3 });
  });

  it('无 plan 消息 → undefined', () => {
    expect(digestPlan([])).toBeUndefined();
  });
});

describe('toRemoteMessages / toRemoteMessageBody — 超大 edit diff/patch 按需下发', () => {
  it('终态超阈值 diff 仅随帧保留 path 与预计算增删统计，展开时由 toRemoteMessageBody 返回全文', async () => {
    const { toRemoteMessages, toRemoteMessageBody, REMOTE_BODY_INLINE_MAX } = await import('./settingsProjection');
    const oldText = Array.from({ length: 300 }, (_, i) => `const line${i} = ${i};`).join('\n');
    const newText = Array.from({ length: 302 }, (_, i) => `const line${i} = ${i === 10 ? 999 : i};`).join('\n');
    expect(oldText.length + newText.length).toBeGreaterThan(REMOTE_BODY_INLINE_MAX);

    const raw: UnifiedMessage = {
      kind: 'tool_call',
      id: 'tc-huge-diff',
      turnId: 1,
      toolCallId: 'call-huge-diff',
      title: 'Edit SessionManager.ts',
      toolKind: 'edit',
      toolName: 'edit',
      status: 'completed',
      createdAt: 1000,
      locations: ['src/SessionManager.ts'],
      content: {
        diff: { path: 'src/SessionManager.ts', oldText, newText },
      },
    };

    const [projected] = toRemoteMessages([raw], 'zh');
    expect(projected?.kind).toBe('tool_call');
    if (projected?.kind === 'tool_call') {
      expect(projected.diffDeferred).toBe(true);
      expect(projected.diff).toEqual({ path: 'src/SessionManager.ts' });
      expect(projected.additions).toBe(3);
      expect(projected.deletions).toBe(1);
    }

    const body = toRemoteMessageBody(raw);
    expect(body.diff).toEqual({ path: 'src/SessionManager.ts', oldText, newText });
  });
});

describe('toRemoteMessages — 交互策略字段逐字段透传', () => {
  it('ask_user / permission 的 background / blocking / persistence 不丢字段（缺省不带键）', () => {
    const ask = {
      kind: 'ask_user',
      id: 'q1',
      turnId: 1,
      requestId: 'q1',
      question: '后台提问？',
      options: [],
      background: true,
      blocking: false,
      persistence: 'session',
      createdAt: 1,
    } as UnifiedMessage;
    const permission = {
      kind: 'permission',
      id: 'p1',
      turnId: 1,
      requestId: 'p1',
      title: '审批',
      options: [],
      blocking: false,
      persistence: 'session',
      createdAt: 1,
    } as UnifiedMessage;
    const plain = {
      kind: 'ask_user',
      id: 'q2',
      turnId: 1,
      requestId: 'q2',
      question: '普通提问',
      options: [],
      createdAt: 1,
    } as UnifiedMessage;

    const out = toRemoteMessages([ask, permission, plain], 'zh');
    expect(out[0]).toMatchObject({ kind: 'ask_user', background: true, blocking: false, persistence: 'session' });
    expect(out[1]).toMatchObject({ kind: 'permission', blocking: false, persistence: 'session' });
    expect(out[1]).not.toHaveProperty('background');
    expect(out[2]).not.toHaveProperty('blocking');
    expect(out[2]).not.toHaveProperty('persistence');
  });

  it('原卡多波次续跑：Wave 1 省略 wave、Wave >= 2 在 toRemoteMessages / toRemoteMessageBody 透传 wave 与 user 转录', async () => {
    const { toRemoteMessageBody } = await import('./settingsProjection');
    const wave1 = {
      kind: 'tool_call',
      id: 'm-w1',
      turnId: 1,
      toolCallId: 'tc-w1',
      toolName: 'task',
      toolKind: 'task',
      title: 'Subagent',
      status: 'completed',
      createdAt: 1,
      content: {
        text: 'Wave 1 report',
        subagent: { transcriptIds: ['c1'] },
      },
    } as UnifiedMessage;
    const wave2 = {
      kind: 'tool_call',
      id: 'm-w2',
      turnId: 1,
      toolCallId: 'tc-w2',
      toolName: 'task',
      toolKind: 'task',
      title: 'Subagent',
      status: 'completed',
      createdAt: 2,
      content: {
        text: 'Wave 2 report',
        subagent: { transcriptIds: ['c1'], wave: 2 },
        progress: {
          transcript: [
            { seq: 1, kind: 'text', text: 'Wave 1 report', ts: 1 },
            { seq: 2, kind: 'user', text: 'Wave 2 prompt', ts: 2 },
            { seq: 3, kind: 'text', text: 'Wave 2 report', ts: 3 },
          ],
        },
      },
    } as UnifiedMessage;

    const remote = toRemoteMessages([wave1, wave2], 'zh');
    expect((remote[0] as Extract<typeof remote[number], { kind: 'tool_call' }>).task?.subagent?.wave).toBeUndefined();
    const r2 = remote[1] as Extract<typeof remote[number], { kind: 'tool_call' }>;
    expect(r2.task?.subagent?.wave).toBe(2);
    expect(r2.task?.progress?.transcript?.[1]).toMatchObject({ kind: 'user', text: 'Wave 2 prompt' });

    const body = toRemoteMessageBody(wave2);
    expect(body.subagent?.wave).toBe(2);
    expect(body.progress?.transcript?.[1]).toMatchObject({ kind: 'user', text: 'Wave 2 prompt' });
  });

  it('toRemoteMessages 与 toRemoteMessageBody 原样透传子代理转录条目的结构化编辑字段并在缺失时不增键', () => {
    const msg = {
      kind: 'tool_call',
      id: 'task-edit-1',
      turnId: 1,
      toolCallId: 'task-edit-1',
      title: 'Subagent',
      toolKind: 'task',
      toolName: 'Agent',
      status: 'completed',
      createdAt: 1,
      content: {
        text: 'done',
        subagent: { agentType: 'coder', stats: { totalTokens: 10, totalToolUseCount: 2 } },
        progress: {
          line: 'done',
          transcript: [
            {
              seq: 1,
              kind: 'tool_call',
              toolCallId: 'e1',
              toolName: 'Edit',
              toolKind: 'edit',
              text: 'Edit src/a.ts',
              locations: ['src/a.ts'],
              diff: { path: 'src/a.ts', oldText: 'old', newText: 'new' },
              patch: '@@ -1 +1 @@\n-old\n+new',
              changeKind: 'modify',
              additions: 1,
              deletions: 1,
              ts: 1,
            },
            { seq: 2, kind: 'text', text: 'ok', ts: 2 },
          ],
        },
      },
    } as UnifiedMessage;

    const remote = toRemoteMessages([msg], 'zh');
    const card = remote[0] as Extract<typeof remote[number], { kind: 'tool_call' }>;
    expect(card.task?.progress?.transcript?.[0]).toMatchObject({
      locations: ['src/a.ts'],
      diff: { path: 'src/a.ts', oldText: 'old', newText: 'new' },
      patch: '@@ -1 +1 @@\n-old\n+new',
      changeKind: 'modify',
      additions: 1,
      deletions: 1,
    });
    expect('diff' in (card.task?.progress?.transcript?.[1] ?? {})).toBe(false);

    const body = toRemoteMessageBody(msg);
    expect(body.progress?.transcript?.[0]).toMatchObject({
      locations: ['src/a.ts'],
      diff: { path: 'src/a.ts', oldText: 'old', newText: 'new' },
      changeKind: 'modify',
    });
  });

  it('toRemoteMessages 透传 text.continuedAfterStop，普通 text 不增加多余键', () => {
    const continued: UnifiedMessage = {
      kind: 'text',
      id: 'txt-cont',
      turnId: 1,
      text: '完整方案',
      streaming: false,
      createdAt: 1,
      continuedAfterStop: 'todo_reminder',
    };
    const plain: UnifiedMessage = {
      kind: 'text',
      id: 'txt-plain',
      turnId: 1,
      text: '普通正文',
      streaming: false,
      createdAt: 2,
    };
    const [r1, r2] = toRemoteMessages([continued, plain], 'zh');
    expect(r1?.kind).toBe('text');
    expect(r2?.kind).toBe('text');
    if (r1?.kind === 'text') expect(r1.continuedAfterStop).toBe('todo_reminder');
    if (r2?.kind === 'text') expect('continuedAfterStop' in r2).toBe(false);
  });

  it('外置侧车转录卡（无 progress.line 或仍处 in_progress）仍正确投影 task.transcriptDeferred=true', () => {
    const noLineDone: UnifiedMessage = {
      kind: 'tool_call',
      id: 'tc-offload-noline',
      turnId: 1,
      toolCallId: 'call-noline',
      title: 'Subagent',
      toolKind: 'task',
      toolName: 'task',
      status: 'completed',
      content: {
        progress: {
          transcriptRef: '0123456789abcdef0123456789abcdef.json',
          transcriptCount: 120,
        },
      },
      createdAt: 1,
    };
    const activeWithRef: UnifiedMessage = {
      ...noLineDone,
      id: 'tc-offload-active',
      toolCallId: 'call-active',
      status: 'in_progress',
    };
    const [r1, r2] = toRemoteMessages([noLineDone, activeWithRef], 'zh');
    expect(r1?.kind === 'tool_call' && r1.task?.transcriptDeferred).toBe(true);
    expect(r1?.kind === 'tool_call' && r1.task?.progress?.transcript).toBeUndefined();
    expect(r2?.kind === 'tool_call' && r2.task?.transcriptDeferred).toBe(true);
  });
});
