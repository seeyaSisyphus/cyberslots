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
