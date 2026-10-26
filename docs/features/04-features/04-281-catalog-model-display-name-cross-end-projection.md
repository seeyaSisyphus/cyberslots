# 4.281 目录型引擎模型展示名跨端投影与移动端同构（omp / opencode / dsh / codex 目录 displayName 跨端下发 · 解决改 name 手机端仍显示裸 slug 缺陷 · SessionRuntimeView models.labels 泛化 · 契约 260）

## 1. 用户诉求与设计根因

用户在 OMP 引擎配置（`~/.omp/agent/models.yml`）中自定义了模型配置，修改了某模型的展示名称（将 `id: "global:deepseek-v4.1-flash"` 的 `name` 由初始名称自定义改写为 `Global DeepSeek Flash`）；随后在桌面端打开会话模型选择器确认已更新为新名称，但在手机端 PWA 会话页点击输入框底栏模型胶囊展开「模型 & 思考深度」抽屉时，标题与当前模型大字依然停留在 `global:deepseek-v4.1-flash`（附手机端实拍截图），提问质问：「为何我omp配置里改了global deepseek的name，cyberslots桌面端模型选择已经更新成新名了，手机端没更新」。

### 根因剖析：功能设计遗漏与跨端展示名通道缺失

经深入排查双端模型展示名的数据流向与解析链，该问题属于典型的**跨端展示名通道设计遗漏（移动端未规划目录型引擎的 displayName 投影，导致客户端退化为纯文本截断兜底）**：

1. **桌面端解析链（直接消费本地完整目录）**：
   - 桌面端主输入框（`Composer.tsx`）中的触发胶囊 `labelFor(activeId)` 与选择器列表项，统一接入 `src/renderer/src/components/race/modelCatalogs.ts` 的 `modelDisplayLabel(engine, id, ctx)`；
   - 桌面端渲染层 `chatStore.ompCatalog` 在应用启动时已通过 IPC `ompCatalogGet` 异步预加载了完整的 OMP 模型目录；
   - 在 `modelDisplayLabel` 内部，针对 `engine === 'omp'` 显式执行 `const ompName = ctx.ompCatalog?.models.find((m) => m.slug === id)?.displayName; if (ompName) return ompName;`；
   - 因此桌面端能够精准拿到 `models.yml` 中配置的 `name`（经 `normalizeCatalog` 归一化为 `displayName: 'Global DeepSeek Flash'`）并直接渲染展示。
2. **移动端解析链（孤立运行、未获目录且通道被单引擎锁死）**：
   - 移动端 PWA 运行于浏览器沙箱内，不持有任何底层 CLI 或本地配置目录（手机端无法 spawn `omp models --json`，亦不起 `opencode serve`）；
   - 会话内模型选择器（`ModelEffortPicker`）的数据源完全依赖主进程通过 WebSocket 推送的 `SessionRuntimeView`（`runtime.models`：`{ current: string, available: string[], labels?: Record<string, string> }`）；
   - 在主进程 `src/main/remote/remoteService.ts` 的 `buildRuntimeView` 中，历史设计**硬编码为仅向 Claude 引擎下发 `models.labels`**（契约 171：`if (meta.engine === 'claude')` 用于下发网关重定向别名映射）；
   - 对于 OMP、Opencode、DSH、Codex 等其余所有目录型引擎，`models.labels` 恒定为 `undefined`，主进程从未将目录中的 `displayName` 投影给移动端；
   - 移动端 `mobile/src/components/SessionToolbar.tsx` 的精简版 `modelDisplayLabel` 调用点原先还硬编码写死了 `engine === 'claude' ? engine : undefined`；其内部在缺失 `labels` 且非 claude 时直接走回落分支 `const slash = id.indexOf('/'); if (slash > 0 && slash < id.length - 1) return id.slice(slash + 1);`；
   - 针对 OMP 模型的完整 selector `workbuddy/global:deepseek-v4.1-flash`，由于没有 `labels` 映射，手机端仅机械地剥除了第一个斜杠前缀 `workbuddy/`，直接将裸技术 ID `global:deepseek-v4.1-flash` 作为展示名渲染上屏，给用户造成了强烈的「桌面改了配置、手机端永远不更新」的陈旧假象与割裂感。

**判据：功能设计遗漏 / 跨端同源展示名通道收口** —— 既往建立了 Claude 网关别名的跨端投影（契约 171），但遗漏了将目录型引擎本地 `displayName` 投影至移动端的功能设计，导致移动端只能回落裸 slug 字符串。

---

## 2. 核心决策与落地方案

针对上述跨端断层，恪守「主进程为权威源（SSOT）、跨端同一展示名」原则，实施跨端展示名通道泛化与移动端消费对齐：

### ① 主进程 RemoteService 扩充引擎级目录展示名缓存（`src/main/remote/remoteService.ts`）

- **数据模型**：`RemoteService` 新增 `modelLabels: Partial<Record<EngineId, Record<string, string>>>`（`engine → slug → displayName`）；
- **落位方法**：提供 `setModelLabels(engine: EngineId, labels: Record<string, string>): void`；空表时执行 `delete this.modelLabels[engine]` 清空旧表，非空时整体更新；
- **容灾与防瞬态抖动**：网络或目录探测异常时不触发清理，保留最后一份有效名字，防止瞬态异常把手机端打回裸技术 ID。

### ② buildRuntimeView 模型展示名泛化投影（`src/main/remote/remoteService.ts`）

- **三态统一汇聚**：在 `buildRuntimeView` 组装 `models` 时，解耦原 Claude 专有分支：
  ```ts
  const labels = meta.engine === 'claude' ? this.claudeAliasLabels() : this.modelLabels[meta.engine];
  if (labels && Object.keys(labels).length) models.labels = labels;
  ```
- **契约保真**：下发与切模型的核心真值恒为 `models.current` 与 `models.available`（原始 slug / id 绝不被篡改）；`labels` 仅作为视觉展示与搜索映射的增量通道；
- **类型注释泛化**：同步更新 `src/shared/remote.ts` 与移动端 `mobile/src/rpc/protocol.ts` 的协议注释，明确 `labels` 为「模型 id/slug → 展示名」的通用展示名覆盖表，满足 check-reuse R3 双端协议同构约束。

### ③ rpcHandler 会话目录水合生命周期覆盖（`src/main/remote/rpcHandler.ts`）

- **生命周期总入口正名**：将原仅负责思考档位的 `hydrateThinkingCatalog` 正名为 `hydrateEngineCatalog`，使其在同一次异步探测中同时完成思考档位与模型展示名的水合；
- **覆盖全量会话入口**：
  1. 会话预热 `sessionWarmUp`（手机端进入会话首帧触发）；
  2. 运行时拉取 `sessionGetRuntime`（增加 `!view.models.labels && CATALOG_LABEL_ENGINES[meta.engine]` 自动补拉兜底）；
  3. 切模型 `sessionSetModel`（切模型后即时刷新新模型所属目录与展示名）；
  4. 分支打开 `sessionFork` 与会话新建 `sessionCreate`；
- **目录展示名归一提取（`modelLabelsFrom`）**：
  - 针对 codex（`snap.codex.catalogModels`）、omp（`fetchOmpCatalogCached`）、opencode（`opencodeHost.getCatalog`）、dsh（`dshCatalog.get`）提取 `slug → displayName`；
  - 增加冗余过滤：当 `displayName === slug`（展示名与技术 ID 逐字相同）时不放入 `labels`，手机端自然回落即可，消除不必要的网络载荷；
- **接入静态矩阵守卫（`CATALOG_LABEL_ENGINES`）**：
  - 声明 `const CATALOG_LABEL_ENGINES: Record<EngineId, boolean>`，强制新引擎在编译期表态是否具备目录展示名面，从根源消灭静默漏配（契约 200）。

### ④ 移动端 SessionToolbar 恢复全引擎 labels 消费（`mobile/src/components/SessionToolbar.tsx`）

- **`modelDisplayLabel` 优先消费 labels 投影**：
  ```ts
  export function modelDisplayLabel(
    engine: string | undefined,
    id: string,
    labels?: Record<string, string>,
    lang: 'zh' | 'en' = 'zh',
    opts?: { short?: boolean },
  ): string {
    if (!id) return '';
    if (engine === 'claude') return claudeModelLabel(id, labels?.[id], lang, opts);
    const named = labels?.[id];
    if (named) return named; // 目录展示名优先消费
    if (engine === 'kimi' || engine === 'codex') return id;
    const slash = id.indexOf('/');
    if (slash > 0 && slash < id.length - 1) return id.slice(slash + 1);
    return id;
  }
  ```
- **恢复透传真实引擎**：`ModelEffortPicker` 内部 `labelModel` 与 `modelNameShort` 移除原 `engine === 'claude' ? engine : undefined` 限制，全量传递真实 `engine`；
- **全链路自动受益**：底栏幽灵触发胶囊、展开抽屉的主脑大字标题、模型列表各个单项按钮，以及子代理角色可选模型下拉项（`MobileSelect`）全量同步显示目录配置的中文或自定义 `name`。

---

## 3. 研发规范沉淀

沉淀至根目录 `AGENTS.md` 契约 260：

- **目录型引擎模型展示名跨端投影与移动端同构契约（强制）**：桌面端模型选择器（`Composer` / `modelDisplayLabel`）直读本地模型目录（`OmpCatalog`/`OpencodeCatalog`/`DshCatalog`/`CodexCatalog`）的 `displayName`；移动端不持有目录，必须由主进程（`RemoteService.buildRuntimeView`）通过 `models.labels` 同源下发（值域恒为当前会话可见集合，控帧体积）；手机端 `modelDisplayLabel` 优先消费 `labels[id]`，缺条目才回落原始 slug / 去 provider 前缀，严禁无目录数据时将裸技术 ID 暴露为展示名，确保两端改 `models.yml` 等本地配置后模型名同步展示。

---

## 4. 验证与测试

1. **真实 OMP 目录端到端探针验证（真 spawn `omp models --json`）**：
   - 编写一次性探针（`.dev/_probe-omp-model-labels.test.ts`），连接本机真实 OMP CLI 运行环境，执行真实 `session.warmUp` 触发完整水合链路；
   - 实测输出：成功提取 580 条 labels，目标 slug `workbuddy/global:deepseek-v4.1-flash` 的展示名精准捕获为 `Global DeepSeek Flash`；
   - 验证手机端消费逻辑输出：`modelDisplayLabel('omp', slug, labels)` 正确返回 `Global DeepSeek Flash`；同时断言无 labels 投影时回落为 `global:deepseek-v4.1-flash`，确证反例区分度；验证完成后探针脚手架完整清扫。
2. **服务端单元测试（`src/main/remote/remoteService.runtimeLabels.test.ts`）**：
   - 覆盖 OMP 目录展示名按可见集合投影、下发真值保持原始 slug、未水合会话回落无 labels、引擎间展示名严格隔离，以及空表清表自愈 6 项测试全绿。
3. **服务端 RPC 水合测试（`src/main/remote/rpcHandler.modelLabels.test.ts`）**：
   - 覆盖 `session.warmUp` 下发 OMP 目录 displayName 映射、过滤同名无意义项、空目录清表回落原始 slug，以及目录异常失败保留旧表防抖动 3 项测试全绿。
4. **移动端组件测试（`mobile/src/components/SessionToolbar.labels.test.tsx`）**：
   - 覆盖 OMP 会话携带 `labels` 时底栏胶囊与展开抽屉呈现目录名、列表项展示名对齐、点击选项准确透传原始 slug、无 labels 时优雅回落去前缀 slug 4 项测试全绿。
5. **契约 203 可失败性反例自检（逐条破坏验证）**：
   - 破坏 1：在 `SessionToolbar.tsx` 中注释掉 `const named = labels?.[id]; if (named) return named;`，移动端单测立即转红报错（期望 `Global DeepSeek Flash` 收到 `global:deepseek-v4.1-flash`）；
   - 破坏 2：在 `rpcHandler.ts` 中移除同名过滤，水合单测立即转红报错；
   - 破坏 3：在 `rpcHandler.ts` 中将失败分支改为强制清表，防抖单测立即转红报错；
   - 破坏 4：在 `remoteService.ts` 中移除非 Claude 的 labels 挂载，服务端单测立即转红报错；全部复原后全量绿灯。
6. **全量静态门禁与构建**：
   - `npm run typecheck`（Node + Web hooks-guard + check-reuse + ui-guard + Mobile）全量通过；
   - 移动端全量测试 155 个测试套件 / 876 项用例全绿；主进程 remote + omp 38 个测试套件 / 330 项用例全绿；`test/engineParity.test.ts` 24 项全绿；
   - `npm run scope:check` 验证所有改动文件严格位于声明允许面内。

---

## 5. 启动期暂定列表标记 `models.pending`（2026-10-08，功能设计遗漏补齐，契约 380）

### 5.1 用户诉求与根因

用户附手机端实拍截图报障：「桌面端引擎启动中选择模型时是有 loading 效果的，手机端没有」。截图为手机端「模型 & 思考深度」贴底抽屉（OMP 引擎）：provider 分组下**只有一条**带勾选的模型行，看上去像「该引擎只有一个模型」。

**根因（功能设计遗漏：`models` 投影只规划了「权威列表」一种语义，漏了「启动期暂定兜底」）** —— 桌面端 `ModelPicker` 用渲染层自持的引擎目录（`ompCatalog` / `opencodeCatalog`）判 loading（`!catalog || (available 为空 && status ∉ {closed,error})`），而手机端**不持有任何引擎目录**；主进程 `buildRuntimeView` 在无事件缓存与快照时只能回落 `{ current: meta.modelId, available: [meta.modelId] }` 兜底，投影里又没有任何「这份列表是暂定的」信号 —— 手机端无从区分「真单模型引擎」与「meta 兜底」，只能把兜底当真渲染。

### 5.2 改法（主进程判据单一真源 + 手机端纯消费）

- **协议类型两端同形**（`src/shared/remote.ts` 与 `mobile/src/rpc/protocol.ts` 的 `SessionRuntimeView.models`）：新增可选 `pending?: boolean`，语义 = 「`available` 是启动期暂定兜底，不可信」，**缺省 = 权威列表**（不置 `false`，常态 wire 逐字节不变）。
- **主进程 `buildRuntimeView` 计算并置位**（`src/main/remote/remoteService.ts`）：
  ```ts
  const provisional = (!c.models && !snap?.models) || models.available.length === 0;
  if (meta.status === 'starting' && provisional) models.pending = true;
  ```
  `!c.models && !snap?.models` 严格等价于「上面用了 meta 兜底」（`c` 已按引擎变更重置）；第二条覆盖「缓存/快照里 `available` 为空」的形态。**仅 `starting` 门控**：omp 运行时面可能确无 model 项（空值域恒为 `[]`），照桌面「非 closed/error」口径会让空闲会话**永久转圈**；`starting` 是瞬态，成功 `idle` / 失败 `error` / 重启归一 `closed` 三条出口都会清掉它。每次 build 现算，条件不成立时字段**根本不出现**，无残留、无需手工清理；`pushRuntime` 的 JSON 去重不会吞掉清除帧（`session.status` 与 `models.update` 都触发重推）。
- **手机端 `ModelEffortPicker` 两处渲染**（`mobile/src/components/SessionToolbar.tsx`）：模型列表视图在「返回/搜索」头下方插一行 `BrandSpinner` + `t('loading')`（镜像桌面下拉底部的「模型加载中…」）；仪表盘主模型名旁插一个 12px `BrandSpinner`（桌面退化态胶囊转圈的手机端对应物）。触发胶囊**不加**（手机端恒有回退名，且该位宽度敏感）。复用既有 `t('loading')` 键，不新增 i18n 词条。

### 5.3 为何不做手机端本地判定

两个调用点（`SessionPage` / `SideChatOverlay`）确实都拿得到会话状态，但判据的另一半「这条单模型列表是真单模型引擎、还是 meta 兜底」只有持有缓存与快照的 `buildRuntimeView` 知道。纯 `status === 'starting'` 会在**列表本就已知**的场景（工作区热重启 `rehomeRuntime`、审批档 respawn）误闪 loading。与契约 260「展示名通道必须由主进程下发」同一纪律。

### 5.4 验证与测试

- `src/main/remote/remoteService.modelPending.test.ts` **9 例**：starting+兜底→`true`；idle / error / closed / running / awaiting→缺省；starting+已喂非空 `models.update`→缺省（热重启形态）；starting+快照已有非空列表→缺省；starting+空值域→`true`；idle+空值域→缺省（**防永久转圈锚点**）；未置位时字段被**省略**而非 `false`。
- `mobile/src/components/SessionToolbar.modelPending.test.tsx` **4 例**：pending 时列表视图出现加载行、仪表盘出现转圈；无 pending 时列表视图**无** spinner（防恒亮）；触发胶囊文本不含加载文案。
- **契约 203 能红自检**：删 `!snap?.models` → 「快照已有非空列表」例精准转红；状态门控放宽到 `running|awaiting` → 对应例精准转红；关掉列表加载行 → 手机端例精准转红；三处还原后全绿（`remoteService.ts` 还原经 sha1 校验逐字节相同）。
- 相邻套件（`SessionToolbar.labels` / `SessionToolbar.subagents` / `remoteService.runtimeLabels`）共 38 例全绿；`npm run typecheck`（node + mobile 段）通过；`node scripts/check-reuse.mjs` 通过（R3 协议 parity 含新字段，`SessionRuntimeView` 原在 allowlist，两端同加字段不新增违规）。

### 5.5 已接受的缺口（如实标注）

冷态 `idle` 且本进程从未启动过该引擎的会话（重启后 `runtimeSnaps` 是内存态已丢、列表为 `[meta.modelId]` 兜底）不显示 loading —— 实际被 `session.warmUp` 翻成 `starting` 覆盖。**不得**为补此缺口把门控放宽到 `running` / `awaiting`（会重新引入 omp 空闲永久转圈）。

### 5.6 待用户实测

手机端打开一个引擎尚未启动的会话（新建会话 / 冷会话），引擎握手期间点开输入框底栏的「模型 & 思考深度」抽屉：仪表盘主模型行旁应有转圈、模型列表顶部应有「加载中…」行；引擎就绪（出现真实多模型）后两处**自动消失**；工作区热重启 / 审批档切换导致引擎重启时，若列表本已加载则**不应**闪 loading。桌面端行为不变（本次未改桌面）。

### 5.7 原地换引擎后补引擎唤醒（2026-10-09，功能设计遗漏收口 —— 补齐 §5.5 的前提）

**用户报障**：手机端「先从其他引擎发个消息再回退，再切换引擎到 omp，就不加载 omp 的模型，就只有配置的引擎默认模型，也没有加载中，输入框也没有引擎启动中」。

**根因（功能设计遗漏：预热只规划了 fork 腿、漏了原地换引擎腿）** —— 空白会话换引擎走 `forkToEngineInner` 的**原地腿**（同 id、不产生新会话）：旧引擎被 `close()` 关停后，新引擎停在 `closed` 等首条 prompt 懒启动。fork 腿的新会话会触发客户端**挂载期的 `session.warmUp`**（手机端会话页挂载 effect / 桌面端 `selectSession` 选中预热），而原地腿 sessionId 不变、不重新挂载，这一路预热不会重跑 —— 于是目标引擎一直不启动：模型选择器永远只剩 `meta.modelId` 兜底单条（手机端不持引擎目录，没有 `models.update` 就没有全量列表）、`models.pending` 也进不去（§5.2 的 `starting` 门控）、输入框 `busy=false` 无「引擎启动中」。桌面端因 `selectSession` 的选中预热不受影响。**§5.5 的「实际被 `session.warmUp` 翻成 `starting` 覆盖」对原地腿不成立**，即本条补齐的缺口。

**改法（远程边界补一次唤醒）** —— `rpcHandler.sessionForkToEngine` 在 `inPlace` 时补一次 `void sessions.warmUp(created.id)`（fire-and-forget：引擎启动可达秒级，不拖 RPC 回包；`warmUp` 内部已吞错），与 `sidechatOpen` 的「打开即预热」同语义。唤醒后既有状态机自然接管：`starting` → `models.pending=true`（loading 出现）→ 引擎报 `models.update` → 全量模型列表；输入框同步显示「引擎启动中…（发送后自动投递）」。**`buildRuntimeView` 的门控不动**（§5.2 的 `starting`-only 与 §5.5 的「不得放宽」红线照旧）。

**验证** —— `rpcHandler.engineSwitchPlan.test.ts` 新增 2 条回归锚点（原地换引擎 → `sessions.warmUp` 恰好被调用一次；fork 腿 → 不在此处唤醒）；**契约 203 能红自检（双向）**：① 临时去掉唤醒调用 → 正向例精准转红；② 改成无条件唤醒 → fork 反向例精准转红（各 1 failed / 9 passed），还原后本文件 **10 例全绿**。计数口径以 `npx vitest run --dir src/main/remote rpcHandler.engineSwitchPlan.test.ts` 为准 —— 仓内另有 6 份同名工作树副本会被无过滤的 vitest 一并扫到（曾致「57 例」这类跨副本计数误记，本段按对抗审核意见校正）。`remoteService.modelPending.test.ts` 主仓 **9 例全绿**；`npm run typecheck:node` 零错误。

**对抗审核（2026-10-09，5 路 subagent：链路证伪 / 回归面 / 测试有效性 / 同类路径完备性 / 远程边界安全）** —— 结论：无 blocker/major、修复链路未被证伪；本段计数口径与测试反向边界即按审核意见收口。**两条挂账（既有根因，未在本轮改）**：① `startRuntimeInner` 的 spawn 收尾只校验 adapter 引用身份、不校验**引擎归属** —— 「切 A 后握手期立刻再切 B」可留下跑旧引擎的 adapter（本修复把服务端自发 spawn 引入切换路径，暴露面上升；建议加 `engineStartedFor` 判据，需复现测试与真机可达性核实）；② `sessions.warmUp` 未复检 `undoing`（对比 `session.warmUp` RPC 的 `assertNotUndoing`），与回退竞态残留一次多余/被复活的 spawn（影响有界、状态收敛）。

**挂账收口（2026-10-10）** —— ① **判据空洞已修（纯 bug）**：引入 `LiveSession.runtimeGen` 运行时世代号（唯一推进点 `close()`）+ `startRuntimeInner` 三处闸口（`buildAdapter` 后赋值前早检自毁 / 失败收尾纳入判据（`buildAdapter` 直接抛错同样静默丢弃、不冒红错）/ 收尾回写 `status='idle'` 前复检）+ `rehomeRuntime` 重启前复检 —— 比原建议的 `engineStartedFor`（只查引擎归属）更强：原地换引擎 / 回退 / 删除全经 `close()`，世代号同时覆盖「引擎归属变了」与「会话被复位」两类序，含原判据的盲区（close 落在 `s.adapter` 尚未赋值窗口：close 见 `undefined` 为 no-op，随后引用被赋回 → 复位会话复活 + 引擎进程孤儿化 + 状态卡 `starting`）。新增 `SessionManager.startResetRace.test.ts` 锁五序；**契约 203 能红自检实测**：还原修复 → 4 例精准转红（引擎被 spawn / 红错 reject / 状态写回 `idle` / rehome 重启），恢复后 **5/5 全绿**；`SessionManager.*` 全量 **375/376**（1 例负载敏感假红：turnClock 墙钟 `ms` 断言 / checkpoint 清理竞态，身份逐轮漂移，无修复对照下该二例均绿）。沉淀契约 388。
② **`sessions.warmUp` 缺 `undoing` 复检 —— 经核实不构成缺陷（未改）**：远程 undo 在入口即拦 `starting`（`sessionUndo`），能进该窗口的只有桌面 undo；窗口 = 原地腿 `close()` 完成到 `warmUp` 触发之间（同一次 handler 内、ms 级）；即便命中：undo 不改 `meta.engine`（切换已定为 B）→ 唤醒的正是 B、undo 写的 `contextSeed` 保留（下条 prompt 照常重播）、`close` 已置 `closed` 而唤醒把状态收敛为 `idle` —— 无功能性破坏、无孤儿进程（且世代号闸口额外保证「close 落在唤醒 spawn 途中」会自毁）。
③ **另一疑点（`truncZh` / `truncEn` 疑似披露子句丢失）经核实为误报**：该子句由 `@shared/engineSwitch` 的 `formatEngineSwitchDetail` 依调用方传入的 `truncated` 旗标产出（`seed?.truncated` 来自 `serializeHistoryFitted` / `serializeHistoryWithStats`，`historySeed` 会置位），本地那对是重构后遗留的死变量（删除正确）；已补回归钉（`engineSwitch.test.ts`，正/负断言，能红实测后 13/13 全绿）并把注释校正为指向实现位。

**待用户实测** —— 手机端在空白会话（先发一条再回退清空）切换引擎到 omp：模型选择器应出现 loading 并随后列出 omp 全量模型；输入框短暂显示「引擎启动中…（发送后自动投递）」。

---

## 6. 模型列表 provider 分组权威面 `models.providers`（2026-10-26，功能设计遗漏补齐）

### 6.1 用户诉求与根因

用户附手机端实拍截图问：「为何 kimi code 引擎，模型列表中间那块没显示 provider」。截图抽屉为 kimi 会话：`WB` 组头下是 `wb/deepseek-flash` / `wb/g:deepseek-flash`，随后 `GLM 5.3` / `Kimi K3` 两条**没有任何组头**，最后才是 `KIMI` 组头下的 `K3.1 Pro`。

**根因（功能设计遗漏：契约 260 只投影了目录的 `displayName`，漏了同属目录元数据的权威 `provider`）** —— 手机端 `SessionToolbar.groupModels` 的分组键 = 模型 id 的 `provider/` 前缀（`ModelList.modelSlugProvider`）。而 kimi 的模型 id 是 `~/.kimi-code/config.toml` 里的**用户别名键**：`[models."GLM 5.3"]` / `[models."Kimi K3"]` 实际都是 `provider = "wb"`，但键名没有 `/` → 分组键为空 → `ModelList` 对空 group 不渲染组头（该行为本身正确），于是这两条在 `WB` 与 `KIMI` 之间形成「无组头的第三块」。引擎其实在 KAP `GET /api/v1/models` 的每条 item 上都下发了 `provider`，但 `KapServerHost.parseCatalogItems` 只取 `model` / `display_name` / 档位 / 窗口，**把 `provider` 丢了**，手机端只能拿 id 前缀猜。

### 6.2 改法（引擎权威面 → 主进程投影 → 手机端消费）

- **① 引擎权威面（`src/main/engine/kimi/KapServerHost.ts` / `src/shared/types.ts`）** —— `parseCatalogItems` 解析 wire 的 `provider`（`modelCatalogItemSchema.provider`，恒非空；旧 CLI 未下发时字段缺省、不猜值）；`KimiCatalogModel` 增可选 `provider`。
- **② 跨端投影（`src/main/remote/rpcHandler.ts` / `remoteService.ts` / `src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`）** —— kimi 目录水合时按 `model → provider` 落位引擎级 `modelProviders` 表（`setModelProviders`）；`buildRuntimeView` 只投影**当前可见集合**为 `models.providers`（缺省 = 引擎未提供，常态 wire 逐字节不变）；与 `models.labels` 同源同生命周期：空表清旧表、拉取失败保留旧表防抖。
- **③ 手机端消费（`mobile/src/components/ModelList.tsx` / `SessionToolbar.tsx`）** —— `modelSlugProvider(value, providers?)` 优先权威表、缺条目才回落 `provider/` 前缀；模型抽屉（`groupModels`）、`ModelPicker` 与子代理模型选择器统一传入 `runtime.models?.providers`。
- **④ 下发真值不变** —— `models.current` / `models.available` 仍是唯一选择与下发真值；`providers` 只影响分组展示。

### 6.3 验证与测试

1. **真实 KAP 目录核对**：以本机运行的 kimi web server 拉 `GET /api/v1/models`，按新口径重放分组，输出 `WB: wb/deepseek-flash · wb/g:deepseek-flash · GLM 5.3 · Kimi K3` / `KIMI: K3.1 Pro`，与期望一致。
2. **服务端解析（`src/main/engine/kimi/KapServerHost.test.ts`）**：目录解析用例断言每条 entry 带 `provider`。
3. **投影（`src/main/remote/remoteService.runtimeLabels.test.ts`）**：provider 表进入 `models.providers`、别名 id 同样有组、只投影可见集合、空表清旧表、未水合省略字段、引擎间隔离。
4. **水合接线（`src/main/remote/rpcHandler.modelLabels.test.ts`）**：`session.warmUp` 从 KAP 目录投影 provider；旧 CLI 无 provider 时不调用。
5. **手机端（`mobile/src/components/ModelList.test.tsx` / `SessionToolbar.labels.test.tsx`）**：权威表优先于 id 前缀；kimi 抽屉只剩两个组容器、`GLM 5.3` / `Kimi K3` 落在 `WB` 容器内、`K3.1 Pro` 落在 `KIMI` 容器内。
6. **契约 203 能红自检**：把 `groupModels` 改回不传 providers → 新用例 `list.children` 期望 2 实际 3 精准转红；恢复后绿。
7. **静态检查**：定向 6 文件 **54 例全绿**；`typecheck:mobile` / `typecheck:tests` 通过，`typecheck:node` / `typecheck:web` 的 tsc 段通过；全仓静态门禁链被并发会话在途契约绑定缺口阻断（与本功能无关）。按契约 417 **未跑全量**。

### 6.4 待用户实测

重启桌面客户端（主进程需跑新代码）+ 重新部署手机端 PWA 并刷新后：打开 kimi 会话 → 输入框底栏「模型 & 思考深度」→ 模型列表：`GLM 5.3` / `Kimi K3` 应与 `wb/*` 同处 `WB` 组头下，`KIMI` 组只剩 `K3.1 Pro`，中间不再出现无组头的裸块；点选任一行仍下发原始 id。

### 6.5 已接受的缺口（如实标注）

设置页「引擎默认模型」选择器复用同一 `modelOptionOf` 分组口径，但其数据源 `engine.settingsCatalog` 的 kimi 段目前只下发 `{ value, label, efforts }`、不含 provider，故该处仍按 id 前缀分组（kimi 无前缀别名会在设置页呈现同样的无组头块）。本次按最小改动面未动；补齐需在聚合目录段增 `provider` 字段并接线，属后续独立改动。
