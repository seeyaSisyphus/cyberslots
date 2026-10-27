# Claude Code 与 DeepSeek Harness 动态工作流（Dynamic Workflow）编排分册

> 在 **Claude Code (`claude`)** 或 **DeepSeek Harness (`dsh`)** 中收到 `/workflow` 指令时，**必须把原生动态工作流工具当作「可编程多代理编排语言（Programmable Agentic DSL）」使用**——根据具体问题的形态现场编写最契合的 JS 编排拓扑（CyberSlots 渲染层以 `WorkflowCard` 实时聚合各 phase 与成员进度），**守住协议物理定律与三大评审底线，绝不把下方编排脚手架当成限制发挥的死模板**。

---

## 1. 两家引擎的协议差异红线（写错即直接崩）

两家引擎的脚本主体原语高度同构（均提供全局 `agent` / `parallel` / `pipeline` / `phase` / `log` / `args`），但**外层包装与入参校验截然相反，绝对严禁混写**：

| 维度 | Claude Code：`Workflow` 工具（首字母大写） | DeepSeek Harness：`workflow` 工具（全小写） |
|---|---|---|
| **工具入参结构** | `Workflow({ script, args? })`（迭代重跑可用 `{ scriptPath, resumeFromRunId?, args? }`；顶层 `name`/`description` 会被忽略） | `workflow({ meta: { name, description, phases }, args?, script, run_in_background? })` |
| **`meta` 声明位置** | **必须在 `script` 首行写纯字面量** `export const meta = { name, description, phases }`（禁变量引用、禁模板插值、禁展开运算符） | **必须作为工具调用的独立 JSON 字段 `meta` 传入**；**`script` 内绝对严禁出现 `export const meta`**（直接抛 `SCRIPT_PARSE` 硬错误！） |
| **脚本语法边界** | 纯 JavaScript 模块（禁 TypeScript 类型注解/interface/泛型） | 纯 JavaScript **异步函数体**（宿主包装为 `(async () => { ... })()`，禁 `import`/`export`、禁 TS 注解） |
| **`agent(prompt, opts)` 合法选项** | `{ label, phase, schema, model, effort, isolation, agentType }`（只读探针/评审可传 `agentType: 'Explore'`） | **仅允许 `{ label, phase, schema, provider, model }`**；**绝对严禁传 `effort` / `isolation` / `agentType`**（宿主显式列为 deferred 项，传入直接抛 `UNSUPPORTED_OPTION` 炸毁整条工作流！） |
| **非确定性内置函数** | **`Date.now()`、`Math.random()`、无参 `new Date()` 会直接抛异常**（破坏断点恢复日志）；如需时间戳由外层 `args` 传入 | 允许，但无需使用 |
| **执行形态与等待纪律** | **恒定异步后台运行**（返回 `{ status: 'async_launched', taskId, runId, scriptPath }` 启动回执）。**拿到回执后主代理必须立即结束当前回合等待 `task_notification` 完成通知**，绝对严禁在工作流后台运行期间由主代理抢跑改文件！ | 默认前台阻塞直至返回结果（推荐默认前台运行，直接拿到结构化返回值）；传 `run_in_background: true` 则转后台作业 |
| **`return` 返回值约束** | JSON 可序列化对象 | **严格无损 JSON**（严禁嵌套 `undefined`、`NaN`、`Infinity`、`BigInt`、`Date`、`Map`、函数或循环引用，否则抛 `RESULT_UNSERIALIZABLE`；缺省值一律用 `null` 或 `""` / `[]`） |
| **子代理失败兜底** | `parallel()` 不抛错，失败/跳过的 `agent()` 返回 `null` → **每次 `parallel()` 后必须检查 null / `.filter(Boolean)`** | 同左：普通子代理失败返回 `null`，钩子参数/schema 违法则直接中止整条脚本 |

> **降级出口**：仅当当前会话的工具列表中确实不存在 `Workflow` / `workflow`（例如 Claude 非 `WORKFLOW_SCRIPTS` 构建，或当前已处于子代理内部禁止递归调用）时，先在回复首行如实说明原因，再降级使用单轮并发 `Agent` / `subagent` 调用逐阶段完成 W1–W6。

---

## 2. 可自由组合的动态编排拓扑（模型按问题形态自主选型与混搭）

动态工作流的核心威力在于**用控制流（`parallel` / `pipeline` / 条件分支 / 循环收敛）表达工程策略**。

> **防闷头跑偏硬铁律（先亮路线再调 `Workflow` / `workflow`，严禁数小时黑盒静默长跑！）**：
> 1. **点火前必发「开工路线简报」**：主代理在 W0 做完极速定位后、**发起第一次 `Workflow` / `workflow` 工具调用之前，必须先输出一段 5–10 行可见正文**（复述诉求理解、初步切入链路与边界、本次编排拓扑）。CyberSlots 会将该段正文实时悬停在 `WorkflowCard` 上方——用户扫一眼即可确认方向，若理解偏差能在第 1 分钟立即喊停或 steer，避免白烧几小时算力！
> 2. **重任务默认拆两段（Run #1 → 播报定稿 → Run #2）**：尤其在 DSH 前台阻塞模式下，单个 `workflow` 一跑就是几十分钟且期间主代理无正文输出。因此**复杂任务一律优先用「拓扑 A · 两段式编排」**——Run #1 产出权威 spec 后回到主代理，先向对话流输出 **3–6 行「定稿方案与施工简报」**（若发现路线大转向或产品分叉则停下请示），再启动 Run #2 实施工作流！

除保底的探针取证与三/四维对抗评审外，模型可按任务自由选用或组合以下拓扑：

- **拓扑 A · 两段式对抗编排（复杂任务默认首选 —— 兼顾路线透明与边界锁死）**：
  - **W0 主代理亮路线**：极速定位 + 初始化 `scope-guard` + **输出 5–10 行「开工路线简报」**；
  - **Run #1（方案对抗）**：`W1 并行探针 → W2a 起草（或双路竞速）→ W2b 多路盲审（架构复用 + 事实正确性 + 功能清单防误伤/联动/缺陷库 + 专项契约）→ W3 裁决落盘 spec`；
  - **中场播报与闸口**：主代理锁死 `scope-guard` 的 `allowed`，**向对话流输出 3–6 行「定稿方案与施工简报」**（遇 `plan-only` 或重大产品分叉在此停下请用户拍板）；
  - **Run #2（实施与收敛）**：按切片或模块编排实施、独立红队审查、基于实质收敛的修复闭环，最后过跨阶段终审与门禁验证。
- **拓扑 B · 单次全链路直通编排（仅限改动小、方向 100% 明确且耗时短的中小型任务）**：先在对话流输出「开工路线简报」把拟改方向说透，再单次调用 `Workflow` / `workflow` 跑完；**严禁对方向存疑或跨多子系统的大工程跑长达数小时的单次黑盒脚本**。
- **拓扑 C · 双架构师赛马竞速（Competing Architects Shootout —— 高自由度重构/核心设计推荐）**：
  - 在 `Draft` 阶段用 `parallel()` 同时派出 2 个独立架构师，分别沿不同哲学（例如「最小侵入增量演进」vs「下沉单一真源结构性减法」）独立产出方案 A 与方案 B，再让红队同台交叉盲审，由裁决官择优融合或直接选出完胜方案。
- **拓扑 D · 多假设并发证伪锦标赛（Hypothesis Tournament —— 偶发竞态/深水区疑难 Bug 推荐）**：
  - 先不急着写方案，在 `Probe` 阶段用 `parallel()` 扇出 3–5 路探针，每路各持一个竞争根因假设并编写最小复现/二分探针脚本，谁拿到可复现的实测铁证谁胜出，直接跳过无效猜测。
- **拓扑 E · `pipeline()` 不相交模块高并发流水线（跨多引擎适配器/多组件改造推荐）**：
  - 当权威 spec 已敲定公共接口、剩余工作分散在互不重叠的 N 个独立模块时，直接用 `pipeline(disjointModules, implStage, reviewStage, fixStage)` 无全局屏障并发推进，跑完后再汇合做一次跨模块终审。

---

## 3. 共用结构化 JSON Schema（两家引擎完全兼容）

以下 Schema 仅使用 `type / properties / required / additionalProperties / items / enum` 子集，在 Claude Code 与 DSH 中均 100% 通过校验，且保证无嵌套 `undefined`：

```js
const PLAN_REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    lane: { type: 'string' },
    verdict: { type: 'string', enum: ['pass', 'blocking'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocking', 'major', 'minor'] },
          category: { type: 'string' },
          evidence: { type: 'string' },
          issue: { type: 'string' },
          remediation: { type: 'string' },
        },
        required: ['severity', 'category', 'evidence', 'issue', 'remediation'],
        additionalProperties: false,
      },
    },
    reusableAssets: { type: 'array', items: { type: 'string' } },
    missingProbes: { type: 'array', items: { type: 'string' } },
    breakthroughInsight: { type: 'string' },
  },
  required: ['lane', 'verdict', 'findings', 'reusableAssets', 'missingProbes', 'breakthroughInsight'],
  additionalProperties: false,
};

const CODE_AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['pass', 'blocking'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocking', 'major', 'minor'] },
          file: { type: 'string' },
          line: { type: 'number' },
          issue: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['severity', 'file', 'line', 'issue', 'fix'],
        additionalProperties: false,
      },
    },
    testsRun: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
  },
  required: ['verdict', 'findings', 'testsRun', 'notes'],
  additionalProperties: false,
};
```

---

## 4. 编排脚手架（Reference Scaffolds —— 按需自由裁剪、重组与扩编）

> **使用原则**：以下两段脚本展示「两家引擎均 100% 合法的语法结构 + 保底评审维度接线」。实战中请根据当前任务的真实复杂度**自由增删探针、切换双架构师竞速、改用 `pipeline()` 并行切片、增派专项安全/性能/UI 红队或简化轻量环节**，切勿生搬硬套。

### 4.1 方案对抗编排脚手架（Run #1：`Probe → Draft → Multi-Lane Critique → Synthesize`）

- **Claude Code 调用方式**：把下方 `META_BLOCK` 拼在 `PLAN_BODY` 顶部作为单个字符串传给 `Workflow({ script, args: { topic, task, domains } })`（在 Claude Code 中可额外给只读 `agent()` 加上 `agentType: 'Explore'`）。
- **DSH 调用方式**：**不要拼 `META_BLOCK`！** 直接调用 `workflow({ meta: { name: 'plan-adversarial', description: '...', phases: [...] }, args: { topic, task, domains }, script: PLAN_BODY })`。

```js
// [仅 Claude Code 需要本段文件头；DSH 绝对严禁包含本段 export 语句！]
export const meta = {
  name: 'cyberslots-plan-adversarial',
  description: 'Probe facts & features, draft plan, run 4-lane critique (arch/reuse, facts, feature-linkage/bug-patterns, contracts), and synthesize spec',
  phases: [
    { title: 'W1 Probe', detail: 'parallel read-only code, feature-list & bug-pattern probes' },
    { title: 'W2a Draft', detail: 'draft candidate plan with linkage & pitfall guards' },
    { title: 'W2b Critique', detail: '4 independent critics incl. feature linkage & bug history' },
    { title: 'W3 Synthesize', detail: 'adversarial adjudication into authoritative spec' },
  ],
};
```

```js
// [Claude Code 与 DSH 共用的纯 JS 脚本主体 PLAN_BODY]
const topic = String((args && args.topic) || 'feature-task');
const taskDesc = String((args && args.task) || '');
const domainDocs = Array.isArray(args && args.domains) ? args.domains.join(', ') : 'AGENTS.md, docs/agents/process.md';
const draftPath = '.dev/' + topic + '-draft.md';
const specPath = '.dev/' + topic + '-spec.md';

const PLAN_REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    lane: { type: 'string' },
    verdict: { type: 'string', enum: ['pass', 'blocking'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocking', 'major', 'minor'] },
          category: { type: 'string' },
          evidence: { type: 'string' },
          issue: { type: 'string' },
          remediation: { type: 'string' },
        },
        required: ['severity', 'category', 'evidence', 'issue', 'remediation'],
        additionalProperties: false,
      },
    },
    reusableAssets: { type: 'array', items: { type: 'string' } },
    missingProbes: { type: 'array', items: { type: 'string' } },
    breakthroughInsight: { type: 'string' },
  },
  required: ['lane', 'verdict', 'findings', 'reusableAssets', 'missingProbes', 'breakthroughInsight'],
  additionalProperties: false,
};

const SYNTH_SCHEMA = {
  type: 'object',
  properties: {
    specPath: { type: 'string' },
    allowedFiles: { type: 'array', items: { type: 'string' } },
    openQuestions: { type: 'array', items: { type: 'string' } },
    absorbedCount: { type: 'number' },
    summary: { type: 'string' },
  },
  required: ['specPath', 'allowedFiles', 'openQuestions', 'absorbedCount', 'summary'],
  additionalProperties: false,
};

const roHeader = [
  '你是 CyberSlots 仓库只读探针/红队评审专家。严禁修改任何业务源码，严禁修改 docs/features/** 与 docs/bug-patterns/**（仅作只读事实源查阅）！',
  '必读上下文：AGENTS.md、docs/features/04-features/README.md（按需点开命中的 04-XX-*.md 与 grep docs/features/index.md 相关条目，勿整篇硬读 5000+ 行 index.md）、docs/features/05-findings.md、docs/bug-patterns/index.md（命中同域/同症状条目再读同目录 <ID>.md），以及相关领域契约：' + domainDocs,
  '任务目标：' + taskDesc,
].join('\n');

phase('W1 Probe');
const probes = await parallel([
  () => agent([
    roHeader,
    '## 探针 1：全链路入口/出口、既有功能调用方与实测取证',
    '1) 查清与本任务相关的全部源码文件、函数签名、状态流转与全部构造点/消费点（附精确 file:line）。',
    '2) grep 清点拟触及共享函数/组件/Store 字段/IPC·RPC 的全部既有调用方，标出哪些已有功能依赖它们的当前语义或边界特例。',
    '3) 覆盖正常、取消、异常、重启恢复、移动端 RemoteService 投影全部出口；对静态读码不能 100% 确定的事实运行只读探针取证，未实测项标 [INFERENCE]。',
    '直接返回高密度证据清单。',
  ].join('\n'), { label: 'probe:callgraph-facts', phase: 'W1 Probe' }),
  () => agent([
    roHeader,
    '## 探针 2：公共能力复用、项目功能清单联动面与历史缺陷盘点',
    '1) 搜索 src/shared/、src/shared-ui/（scripts/shared-ui-registry.json）、src/main/util/、src/main/infra/ 与引擎共享原语中可直接复用或扩展的能力及半成品；运行 node scripts/check-reuse.mjs --dupes；检查触及大文件的 arch-budget（400/2000/200KB）余量。',
    '2) 查阅 docs/features/04-features/README.md 并精读相关 04-XX-*.md（及 grep docs/features/index.md 近期演进），列出：受波及既有功能清单、必须同步联动的关联功能入口（如主对话/长文框/Sidechat/Cron/赛马/队列/回退/侧栏/总控台/通知/用量/手机投影）、以及关联模块的现有测试文件。',
    '3) 查阅 docs/bug-patterns/index.md（命中开 <ID>.md）与 docs/features/05-findings.md，列出本任务容易重犯的历史缺陷模式与既定修复范式。',
    '直接返回可复用资产表、功能联动与防误伤清单、历史缺陷避坑表。',
  ].join('\n'), { label: 'probe:reuse-features-bugs', phase: 'W1 Probe' }),
]);
const validProbes = probes.filter(Boolean);
if (validProbes.length < 2) throw new Error('W1 read-only probes incomplete');
log('W1 probes finished: ' + validProbes.length);

phase('W2a Draft');
const drafted = await agent([
  '你是 CyberSlots 主架构师。只允许写入方案初稿文件 ' + draftPath + '，严禁修改任何源码或 docs/ 文档。',
  '任务目标：' + taskDesc,
  '必读契约：' + domainDocs,
  '## W1 实测探针、功能清单与缺陷库证据',
  validProbes.join('\n\n---\n\n'),
  '## 架构自主权与防误伤底线',
  '1) 鼓励第一性原理思考：若发现通过调整状态归属或抽取精简原语能「删掉成片复杂度、从根源消灭一类问题」，优先设计更高维的减法方案并与常规方案对比；',
  '2) 核对相关 docs/features/04-features/04-XX-*.md 与 docs/bug-patterns/index.md：保护共享符号既有调用方的行为与特例守卫，逐项理清上下游与兄弟入口联动，严格规避已登记 BP-* 历史缺陷。',
  '## 产出要求',
  '将完整候选方案写入 ' + draftPath + '（章节按问题实质自由组织，须涵盖实证根因、备选方案取舍、精确文件边界、复用设计、全出口状态流转、存量功能防误伤与关联联动清单 + BP-* 防线、可测不变量与测试计划、推荐实施拓扑）。',
].join('\n'), { label: 'draft:candidate-plan', phase: 'W2a Draft' });
if (!drafted) throw new Error('W2a draft failed');

phase('W2b Critique');
const critics = await parallel([
  () => agent([
    roHeader,
    '## 红队评审路 A：代码架构、公共能力复用与减法破局（只读，严禁改任何文件）',
    '请读取候选方案 ' + draftPath + ' 并亲自核查真实源码：',
    '1) 是否重复造轮子或漏用 src/shared/、src/shared-ui/、src/main/util/、src/main/infra/、引擎共享件及既有半成品？是否违反契约 202（半迁移）、契约 455（单向依赖）或契约 448/452（arch-budget 预算）？',
    '2) 破局审视（填入 breakthroughInsight，无则填 ""）：是否存在过度工程，或有更本质的数据结构/架构减法能用一半代码更彻底地解决问题？',
  ].join('\n'), { label: 'critic:arch-reuse', phase: 'W2b Critique', schema: PLAN_REVIEW_SCHEMA }),
  () => agent([
    roHeader,
    '## 红队评审路 B：探针事实依据与全出口正确性挑刺（只读，严禁改任何文件）',
    '请读取候选方案 ' + draftPath + ' 并亲自对账源码与运行探针，默认一切未举证假设为错：',
    '1) 事实审查（契约 282）：方案核心前提是否有真实源码 file:line 或实测探针数据？靠猜处一律判 blocking 并列入 missingProbes！',
    '2) 全出口与并发状态机：核对正常、取消/停止、报错重试、进程退出/会话复位、冷启动恢复、移动端 RemoteService 投影及后台账本/差分记账是否有漏口；若有更高维度的正确性洞察填入 breakthroughInsight（无则填 ""）。',
  ].join('\n'), { label: 'critic:fact-correctness', phase: 'W2b Critique', schema: PLAN_REVIEW_SCHEMA }),
  () => agent([
    roHeader,
    '## 红队评审路 C：项目功能清单防误伤、关联联动与历史缺陷记录挑刺（只读，严禁改任何文件）',
    '请读取候选方案 ' + draftPath + '，并分层查阅 docs/features/04-features/README.md -> 命中 04-XX-*.md（辅以 grep docs/features/index.md）、docs/features/05-findings.md 与 docs/bug-patterns/index.md（命中打开 <ID>.md）：',
    '1) 防误伤既有功能：grep 拟改符号的全部既有调用方，对照功能文档核查是否会破坏其他既有功能或历史特例守卫！',
    '2) 防漏关联功能联动：排查同族入口与上下游子系统（多输入面/Sidechat/Cron/赛马/队列/回退/侧栏/总控台/通知/用量/手机推送+冷启动补拉）有无遗漏联动！',
    '3) 防重犯既有错误：比对 docs/bug-patterns/index.md 与 05-findings.md，拦截重蹈历史缺陷模式或漏跑邻接模块回归单测的设计（额外洞察填入 breakthroughInsight，无则填 ""）。',
  ].join('\n'), { label: 'critic:feature-bug-history', phase: 'W2b Critique', schema: PLAN_REVIEW_SCHEMA }),
  () => agent([
    roHeader,
    '## 红队评审路 D：跨端同构、UI/契约与安全边界挑刺（只读，严禁改任何文件）',
    '请读取候选方案 ' + draftPath + ' 并核对领域契约（' + domainDocs + '）：',
    '1) 双端同构、i18n 四处齐备与占位符一致（契约 206）、桌面 LayerSurface/airspace（契约 445）、顶层无条件 Hook（契约 389）、移动端交互契约；',
    '2) 安全信任边界（路径防穿越、spawn 免 shell 拼接契约 408、敏感脱敏）、SCHEMA_VERSION 迁移备份、Antigravity 冻结区零触碰（额外洞察填入 breakthroughInsight，无则填 ""）。',
  ].join('\n'), { label: 'critic:contracts-security', phase: 'W2b Critique', schema: PLAN_REVIEW_SCHEMA }),
]);
const validCritics = critics.filter(Boolean);
if (validCritics.length < 4) throw new Error('W2b critics incomplete');

phase('W3 Synthesize');
const synthesized = await agent([
  '你是 CyberSlots 首席裁决官。只允许写入最终权威方案 ' + specPath + '（若评审指出缺失探针或两派方案胶着，先运行只读探针拿到实测真值再定夺），严禁修改业务源码或 docs/ 文档。',
  '候选初稿路径：' + draftPath,
  '多路独立红队评审与破局洞察（JSON）：',
  JSON.stringify(validCritics, null, 2),
  '## 裁决与落盘要求',
  '1) 对每条实质问题与 breakthroughInsight 破局建议做证据级裁决（采纳吸收 / 补跑探针实证定夺 / 附精确 file:line 驳回，严禁无证据忽略）。',
  '2) 将权威终稿写入 ' + specPath + '（结构服务于实质，不搞僵化八股，确保涵盖：最终方案与 Alternatives considered、红队吸收结论、精确文件边界、接口与全出口契约、存量功能防误伤与关联联动清单 + BP-* 防线、可测不变量与能红测试设计、推荐实施拓扑与验收步骤）。',
  '3) 返回结构化摘要（allowedFiles 只列本次允许新建/修改的精确路径或目录模式）。',
].join('\n'), { label: 'synth:authoritative-spec', phase: 'W3 Synthesize', schema: SYNTH_SCHEMA });
if (!synthesized) throw new Error('W3 synthesis failed');

return {
  specPath: synthesized.specPath,
  allowedFiles: synthesized.allowedFiles,
  openQuestions: synthesized.openQuestions,
  absorbedCount: synthesized.absorbedCount,
  summary: synthesized.summary,
  critics: validCritics,
};
```

---

### 4.2 自适应实施 + 多角度对抗审核编排脚手架（Run #2：`Adaptive Slice/Pipeline → Red-Team → Gate Verify`）

> **灵活编排提示**：若多个切片文件集完全不相交，可将下方串行 `for` 循环直接替换为 `parallel()` 或 `pipeline()` 高并发推进；循环轮次采用**实质收敛判据**（只要阻塞项在减少即可继续推进，卡死不收敛提前暴露），不设僵化一刀切死卡。

- **Claude Code**：在脚本顶部加上纯字面量 `export const meta = { name: 'cyberslots-impl-adversarial', description: '...', phases: [...] }` 后传给 `Workflow({ script, args })`。
- **DSH**：**不加 `export const meta`**，把 `meta` 单独作为 JSON 字段传给 `workflow({ meta, args, script })`。

```js
// [Claude Code 与 DSH 共用的纯 JS 脚本主体 IMPL_BODY]
const SPEC = String((args && args.specPath) || '.dev/task-spec.md');
const SCOPE = String((args && args.scopePath) || '.dev/scope-session-task.json');
const SLICES = Array.isArray(args && args.slices) ? args.slices : [];
const TEST_FILES = Array.isArray(args && args.testFiles) ? args.testFiles : [];
const TOUCHED_MOBILE_OR_SHARED = Boolean(args && args.touchMobileOrShared);
const MAX_FIX_ROUNDS = Number((args && args.maxFixRounds) || 4);
const CODE_AUDIT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['pass', 'blocking'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocking', 'major', 'minor'] },
          file: { type: 'string' },
          line: { type: 'number' },
          issue: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['severity', 'file', 'line', 'issue', 'fix'],
        additionalProperties: false,
      },
    },
    testsRun: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
  },
  required: ['verdict', 'findings', 'testsRun', 'notes'],
  additionalProperties: false,
};

const COMMON = [
  '你是 CyberSlots 仓库资深工程师。',
  '唯一权威设计基线：' + SPEC + '（核对存量功能防误伤、关联联动清单与 BP-* 防线；若实施中实测发现新事实使局部设计需微调，须基于证据对齐而非盲从错误假设）；必读 AGENTS.md 与对应 docs/agents/<域>.md 契约。',
  '功能清单与缺陷记录核查（只读事实源，严禁写入修改）：动手前查阅相关的 docs/features/04-features/04-XX-*.md、docs/features/05-findings.md 与 docs/bug-patterns/index.md（命中打开 <ID>.md）——修改任何共享函数/组件/状态/协议前先核对全仓既有调用方，严禁误伤其他已上线功能或删改既有特例守卫；确保关联功能入口同步联动到位；严格遵循 BP-* 既有修复模式，绝不重犯历史错误！',
  '改动边界硬红线：只能修改 ' + SCOPE + ' 中 allowed 列表内的文件！',
  '共享工作树并发保护（契约 359/368/208）：修改既有文件前必先 Read 最新内容再精确 Edit，绝对严禁整文件 Write 覆盖既有文件；严禁回退或触碰其他并发会话的改动；严禁触碰 antigravity 冻结区与未授权 docs/。',
  '测试纪律（契约 203/417）：只跑定向 npx vitest run <本次新增测试 + 受波及关联功能现有测试>，禁止无参全量 npm test；新增测试必须覆盖全出口并满足「改坏实现必红」。',
].join('\n');

function auditPrompt(stageTitle, lens) {
  return [
    COMMON,
    '## 独立红队对抗审核：' + stageTitle,
    '你是独立红队审核者，【绝对只读，严禁修改任何文件】。',
    '严禁轻信实施者的自述！必须亲自读取 git diff、被改文件及调用方完整上下文、相关 docs/features/04-features/04-XX-*.md 与 docs/bug-patterns/index.md，并亲自运行定向测试核实。',
    '审核视角：' + lens,
    '判据：凡导致功能破损、误伤既有功能、漏掉关联功能联动、重犯 docs/bug-patterns 历史错误、漏出口、静默吞错、重复造轮子/半迁移、违反仓库契约、覆盖他人并发改动、越出 allowed 边界、或测试假绿的问题一律标为 blocking（line 未知填 1）。',
  ].join('\n');
}

function fixPrompt(stageTitle, blockingFindings) {
  return [
    COMMON,
    '## 红队阻塞项精准修复：' + stageTitle,
    '独立红队审核检出以下 blocking 问题（JSON）：',
    JSON.stringify(blockingFindings, null, 2),
    '请逐条做最小精准修复并补齐/修正回归测试；修复时同步核查既有调用方与关联功能入口，严禁修 A 坏 B 或触发 BP-* 历史缺陷；修完跑本切片及关联模块定向 vitest 与对应 typecheck。',
  ].join('\n');
}

async function runSlice(slice) {
  const title = slice.title;
  phase(title);
  log(title + ' — 开始实施');
  const impl = await agent([
    COMMON,
    '## 实施切片：' + title,
    slice.instructions,
    '实施自检：确认未误伤被改符号的其他既有调用方、本切片涉及的关联入口联动已闭合、未犯 docs/bug-patterns/index.md 已登记错误，并同时跑通本切片新增单测与相邻既有模块回归单测。',
    '完成后如实报告修改的文件、关联联动与防误伤核对结果、运行的定向测试与 typecheck 输出。',
  ].join('\n'), { label: title + ' implement', phase: title });
  if (!impl) throw new Error(title + ' implement failed');

  let prevBlockingCount = Infinity;
  for (let round = 0; round < MAX_FIX_ROUNDS; round += 1) {
    const reviews = await parallel([
      () => agent(auditPrompt(title, slice.reviewFocusCorrectness || '正确性/全出口/异常与取消收尾/边界输入/竞态（鼓励跑最小边界验证实验）'), {
        schema: CODE_AUDIT_SCHEMA,
        label: title + ' audit:correctness',
        phase: title,
      }),
      () => agent(auditPrompt(title, slice.reviewFocusArch || '公共能力复用（禁重复造轮子与半迁移）/代码简洁度/领域契约/测试能红/并发改动零误伤'), {
        schema: CODE_AUDIT_SCHEMA,
        label: title + ' audit:arch-contracts',
        phase: title,
      }),
      () => agent(auditPrompt(title, slice.reviewFocusFeatures || '对照 docs/features/04-features/README.md + 相关 04-XX-*.md + docs/bug-patterns/index.md：检查是否误伤既有功能调用方、是否漏掉本切片关联功能联动、是否重犯历史缺陷模式，并实跑相邻功能模块现有单测'), {
        schema: CODE_AUDIT_SCHEMA,
        label: title + ' audit:feature-linkage-bugs',
        phase: title,
      }),
    ]);
    if (!reviews[0] || !reviews[1] || !reviews[2]) throw new Error(title + ' reviewer failed');
    const allFindings = [...reviews[0].findings, ...reviews[1].findings, ...reviews[2].findings];
    const blocking = allFindings.filter((f) => f.severity === 'blocking');
    log(title + ' — 审核轮 ' + (round + 1) + ' blocking=' + blocking.length);
    if (blocking.length === 0) {
      return {
        title,
        verdict: 'pass',
        findings: allFindings,
        testsRun: [...reviews[0].testsRun, ...reviews[1].testsRun, ...reviews[2].testsRun],
      };
    }
    if (round > 0 && blocking.length >= prevBlockingCount) {
      throw new Error(title + ' non-converging blocking issues (stalled at ' + blocking.length + '): ' + JSON.stringify(blocking));
    }
    prevBlockingCount = blocking.length;
    const fixed = await agent(fixPrompt(title, blocking), { label: title + ' fix r' + (round + 1), phase: title });
    if (!fixed) throw new Error(title + ' fix failed');
  }

  const recheck = await agent(
    auditPrompt(title, '收敛复核：确认此前全部 blocking 已真正根治，且未误伤既有功能、未漏关联联动、未引入 BP-* 回归或越界编辑。'),
    { schema: CODE_AUDIT_SCHEMA, label: title + ' final-recheck', phase: title },
  );
  if (!recheck) throw new Error(title + ' final recheck failed');
  const left = recheck.findings.filter((f) => f.severity === 'blocking');
  if (left.length > 0) {
    throw new Error(title + ' still has unresolved blocking issues: ' + JSON.stringify(left));
  }
  return { title, verdict: 'pass', findings: recheck.findings, testsRun: recheck.testsRun };
}

const sliceReports = [];
for (const s of SLICES) {
  sliceReports.push(await runSlice(s));
}

phase('W5 Final Red-Team Audit');
const finalAuditors = await parallel([
  () => agent(auditPrompt('W5 跨阶段终审', '视角 1（端到端正确性与故障注入）：对照 ' + SPEC + ' 全部不变量 I1..In 与用户验收步骤，顺着每个入口走到落盘/IPC/RPC/UI 终点，严查漏出口、静默失败、状态泄漏、旧数据兼容与安全边界。'), {
    schema: CODE_AUDIT_SCHEMA,
    label: 'W5 redteam:e2e-correctness',
    phase: 'W5 Final Red-Team Audit',
  }),
  () => agent(auditPrompt('W5 跨阶段终审', '视角 2（架构复用、契约与并发卫生）：运行 node scripts/check-reuse.mjs 与 node scripts/scope-guard.mjs --scope ' + SCOPE + '；核查是否复用共享真源、有无半迁移、是否满足 arch-budget、git diff HEAD 有无误伤他人并发改动。'), {
    schema: CODE_AUDIT_SCHEMA,
    label: 'W5 redteam:arch-hygiene',
    phase: 'W5 Final Red-Team Audit',
  }),
  () => agent(auditPrompt('W5 跨阶段终审', '视角 3（测试可失败性与跨端同构）：审查全部新增/修改单测是否覆盖每个分支出口、是否满足契约 203（改坏实现真会红，无恒真断言）、契约 204（共享 mock parity）、契约 206（i18n 四处与占位符一致），并实跑定向测试。'), {
    schema: CODE_AUDIT_SCHEMA,
    label: 'W5 redteam:tests-parity',
    phase: 'W5 Final Red-Team Audit',
  }),
  () => agent(auditPrompt('W5 跨阶段终审', '视角 4（项目功能清单防误伤、关联联动与缺陷记录复发审查）：精读 docs/features/04-features/README.md + 命中的 04-XX-*.md（辅以 grep docs/features/index.md）、docs/features/05-findings.md 与 docs/bug-patterns/index.md（命中打开 <ID>.md）；grep 被改动符号的全部既有消费点，严查：① 是否误伤其他既有功能或历史守卫；② 关联功能（多输入面/Sidechat/Cron/赛马/队列/回退/侧栏/总控台/通知/用量/手机投影与补拉）是否漏联动；③ 是否重犯已登记缺陷模式或破坏既有回归锚点，并实跑相邻既有功能的定向单测。'), {
    schema: CODE_AUDIT_SCHEMA,
    label: 'W5 redteam:feature-regression-bugs',
    phase: 'W5 Final Red-Team Audit',
  }),
]);
if (finalAuditors.some((r) => !r)) throw new Error('W5 final red-team auditor failed');

let finalBlocking = finalAuditors.flatMap((r) => (r ? r.findings : [])).filter((f) => f.severity === 'blocking');
if (finalBlocking.length > 0) {
  log('W5 检出 blocking=' + finalBlocking.length + '，启动收口修复与复审');
  const fixed = await agent(fixPrompt('W5 跨阶段终审', finalBlocking), {
    label: 'W5 final-fix',
    phase: 'W5 Final Red-Team Audit',
  });
  if (!fixed) throw new Error('W5 final fix failed');
  const confirm = await agent(
    auditPrompt('W5 修复复审', '逐条复核以下问题是否彻底清零且未引入回归：' + JSON.stringify(finalBlocking)),
    { schema: CODE_AUDIT_SCHEMA, label: 'W5 post-fix-verify', phase: 'W5 Final Red-Team Audit' },
  );
  if (!confirm) throw new Error('W5 post-fix verify failed');
  finalBlocking = confirm.findings.filter((f) => f.severity === 'blocking');
  if (finalBlocking.length > 0) {
    throw new Error('W5 blocking issues remain: ' + JSON.stringify(finalBlocking));
  }
}

phase('W6 Final Gate Verify');
const gateReport = await agent([
  COMMON,
  '## W6 终态门禁验证（只验证与极小必要修正，严禁扩功能）',
  '依次运行并记录真实退出码与摘要：',
  '1) npm run typecheck' + (TOUCHED_MOBILE_OR_SHARED ? ' && npm run typecheck:mobile' : ''),
  TEST_FILES.length ? '2) npx vitest run ' + TEST_FILES.join(' ') : '2) 运行本次新增单测 + 受波及既有功能模块的全部定向 vitest 用例',
  '3) node scripts/scope-guard.mjs --scope ' + SCOPE + '（他人并发改动只点名归属，严禁回退）',
  '4) npm run verify:artifacts',
  '返回各项命令真实结果摘要与未决事项。',
].join('\n'), { label: 'W6 gate-verify', phase: 'W6 Final Gate Verify' });
if (!gateReport) throw new Error('W6 gate verification failed');

return {
  slices: sliceReports,
  finalAudit: finalAuditors.map((r) => ({ verdict: r ? r.verdict : 'blocking', findings: r ? r.findings : [] })),
  gateReport: String(gateReport),
};
```
