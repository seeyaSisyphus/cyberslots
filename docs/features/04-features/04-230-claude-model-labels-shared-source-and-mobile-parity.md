# 4.230 Claude Code 模型友好显示名与网关别名映射单一真源（2026-09-17）

## 1. 背景与用户反馈

用户在移动端 PWA（SessionToolbar / ModelEffortPicker）使用 Claude Code 引擎时反馈模型显示与桌面端存在显著差异：
1. **暴露裸别名，友好名称缺失**：移动端在选择 Claude 模型时直接显示 CLI 别名 `sonnet`、`opus`、`haiku`、`default` 等裸字符串，而没有像桌面端那样展示为 `Claude Sonnet`、`Claude Opus` 等友好品牌名；
2. **网关别名映射完全不生效**：用户在 `~/.claude/settings.json` 或本地配置中通过第三方网关代理将 `sonnet` 重定向映射至特定大模型（如 `deepseek-chat`、`MiniMax` 并附带自定义 label）时，桌面端正常展示为「`deepseek-chat（Sonnet）`」，但移动端仍仅显示裸别名 `sonnet`，且模型搜索无法按自定义模型名称检索；
3. **Default 槽位缺少国际化友好展示**：桌面端 `default` 显示为「`Default（跟随登录）`」，移动端仅显示 `default`。

经排查，该问题属于**Claude Code 模型展示逻辑在桌面与移动端割裂引发的功能设计遗漏与跨端同构收口**：此前桌面端将 `CLAUDE_MODELS`、`CLAUDE_LABELS` 与 `claudeModelLabel` 封装在仅供渲染层内部使用的 `modelCatalogs.ts` 中；移动端由于缺乏该逻辑且主进程下发的远程运行态 `SessionRuntimeView.models` 仅包含裸 ID 数组，移动端无法获知网关映射的自定义名称。

---

## 2. 核心改进

### 2.1 跨端共享单一真源（`@shared/claudeModelLabels.ts`）
* **共享数据与格式化函数**：在跨端共享层新建 `@shared/claudeModelLabels.ts`，导出标准常量与格式化函数：
  ```ts
  export const CLAUDE_MODELS = [
    { value: 'default', label: 'Default（跟随登录）' },
    { value: 'sonnet', label: 'Claude Sonnet' },
    { value: 'opus', label: 'Claude Opus' },
    { value: 'haiku', label: 'Claude Haiku' },
    { value: 'fable', label: 'Claude Fable' },
  ];
  export function claudeModelLabel(alias: string, custom: string | undefined, lang: 'zh' | 'en'): string;
  ```
* **网关别名规范展示**：当存在网关映射的自定义模型名 `custom` 时，统一格式化为「`自定义名（别名短名）`」（例如 `deepseek-chat（Sonnet）`）；无映射时回落内置友好名且不主观猜测模型版本；
* **Default 槽位双语化**：`default` 槽位依据用户语言环境区分展示为 `Default（跟随登录）`（中文）与 `Default (follows login)`（英文）。

### 2.2 主进程 SessionRuntimeView 统一投影（`remoteService.ts`）
* **协议层扩展**：在 `src/shared/remote.ts` 与 `mobile/src/rpc/protocol.ts` 中，为 `SessionRuntimeView.models` 扩充 `labels?: Record<string, string>` 字段；
* **三态同源投影**：主进程 `RemoteService.buildRuntimeView` 在处理 Claude 引擎会话时，无论处于冷态、缓存态还是 SessionManager 运行时快照态，均调用 `readClaudeAliasModelMap()` 读取当前配置的别名重定向表；若存在映射别名（`mapping.label`），提取为 `labels: Record<string, string>` 随会话运行态一同广播下发给移动端；映射被用户移除后即刻恢复纯净，绝不残留旧标签。

### 2.3 移动端 ModelEffortPicker 与 SessionToolbar 全面接入
* **模型选择与展示同构**：移动端 `SessionToolbar.tsx` 的 `modelDisplayLabel` 改写为委托 `@shared/claudeModelLabels` 的 `claudeModelLabel` 处理，注入 `runtime.models?.labels` 与用户当前语言；
* **搜索全字段匹配**：在移动端模型搜索下拉框中，搜索关键词同时匹配原始模型 ID 与格式化后的友好显示名称（`m.toLowerCase().includes(q) || labelModel(m).toLowerCase().includes(q)`），用户无论是搜 `sonnet` 还是搜 `deepseek` 均能准确定位。

---

## 3. 涉及文件清单

* `src/shared/claudeModelLabels.ts`：新建跨端共享模块，收敛 Claude Code 模型别名、友好标签及网关重定向名称格式化单一真源。
* `src/shared/claudeModelLabels.test.ts`：新建共享层单元测试，覆盖网关映射短名拼装、未映射友好名回落、default 中英双语与未知完整 ID 原样保留。
* `src/renderer/src/components/race/modelCatalogs.ts`：移除原有的重复定义，彻底转为从 `@shared/claudeModelLabels` 导入并重新导出，保证桌面端与共享模块 100% 同源。
* `src/shared/remote.ts` & `mobile/src/rpc/protocol.ts`：扩展 `SessionRuntimeView.models.labels?: Record<string, string>` 远程协议类型定义。
* `src/main/remote/remoteService.ts`：`buildRuntimeView` 接入 `readClaudeAliasModelMap`，为 Claude 引擎同源注入 `models.labels` 投影。
* `src/main/remote/remoteService.runtimeLabels.test.ts`：新建远程运行态投影单元测试，覆盖 Claude 引擎冷态/热态/快照态 `models.labels` 下发、无重定向映射时省略字段回落友好别名、以及非 Claude 引擎零污染。
* `mobile/src/components/SessionToolbar.tsx`：`modelDisplayLabel` 接入 `claudeModelLabel`，全面支持主模型与子代理模型友好显示及即时搜索。
* `mobile/src/components/SessionToolbar.labels.test.tsx`：新建移动端组件测试，覆盖 `models.labels` 投影消费（顶栏胶囊、抽屉主模型大字、模型列表逐行映射且点击仍下发原始别名）、无 labels 时安全回落内置友好别名、以及非 Claude 引擎 raw ID 保持。
* `mobile/src/components/SessionToolbar.subagents.test.tsx`：更新子代理角色候选模型展示名断言（由原始别名 `sonnet`/`opus` 提升为友好显示名 `Claude Sonnet`/`Claude Opus`），同时保真主模型专用 `default` 槽位被过滤排除的既有安全契约。
* `AGENTS.md`：沉淀契约 171「Claude Code 模型友好名与网关别名映射跨端同构契约（强制）」。

---

## 4. 验证与质量保证

1. **全链路自动化单元测试**（4 个测试套件，17 项测试 100% 绿灯 PASS）：
   * `src/shared/claudeModelLabels.test.ts`（4/4 PASS）：验证 `claudeModelLabel` 纯函数短名格式化（如 `deepseek-chat（Sonnet）`）、无映射友好名回落、`default` 中英双语及未知 ID 原样返回；
   * `src/main/remote/remoteService.runtimeLabels.test.ts`（3/3 PASS）：验证主进程 `buildRuntimeView` 在 Claude 引擎下同源提取 `readClaudeAliasModelMap` 重定向并下发 `models.labels`，全空时省略字段；
   * `mobile/src/components/SessionToolbar.labels.test.tsx`（3/3 PASS）：验证移动端 PWA 接收 labels 投影后的展示、搜索与点击选择保真原始别名；
   * `mobile/src/components/SessionToolbar.subagents.test.tsx`（7/7 PASS）：验证角色模型候选展示名同构与 `default` 槽位严格排除。
2. **静态检查与双端类型保障**：
   * `npm run typecheck`（Node + Web 双配置 + 513 个 hooks-guard 文件 + 903 个 check-reuse 文件）零错误通过；
   * `npx tsc --noEmit -p mobile/tsconfig.json` 移动端类型检查零错误通过。
3. **桌面宿主进程生命周期与安全降级机制**（生产运维与故障排查准则）：
   * **主进程生命周期**：打包版客户端（`CyberSlots.exe`）主进程无前端热重载（HMR）；主进程 `remoteService.ts` 变更后，需重启桌面主进程生效 `models.labels` 远程广播；
   * **移动端安全降级**：在桌面端未重启或对接旧版本服务端的过渡期，移动端依据单一真源安全降级，自动回落展示为品牌友好别名（如 `Claude Sonnet`、`Default（跟随登录）`），绝对不展示生硬的 CLI 裸别名，更不会发生渲染异常或白屏；桌面端重启后即刻自动呈现配置的网关别名映射（如 `deepseek-chat（Sonnet）`）。
---

> [← 返回总览](../index.md)
