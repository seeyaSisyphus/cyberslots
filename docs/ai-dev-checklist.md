# Cyberslots AI 开发者实操手册

> **目标读者**: 正在参与本项目开发的 AI 模型（包括我）  
> **使用方式**: 每次开始新任务前快速浏览，确保不违反核心架构原则

---

## 🎯 一、开工前准备 Checklist

### 1.1 范围声明（强制）

```bash
# Step 1: 初始化 scope 声明（自动生成 session-id）
node scripts/scope-guard.mjs --init

# Step 2: 编辑生成的 .dev/scope-session-*.json
# 填写以下内容：
{
  "task": "用自然语言描述你要做什么",
  "allowed": [
    "允许修改的文件或目录（最小必要）"
  ],
  "acceptance": [
    "验收步骤 1: 点哪里 → 看到什么",
    "验收步骤 2: ..."
  ]
}
```

**❗禁止跳过此步** —— 它会自动捕获你改动了什么，防止越界提交。

### 1.2 阅读相关技能文档

根据任务类型，必读书单：

| 任务类型 | 必读书单（先看后动手） |
|----------|------------------------|
| **改桌面 UI** | `AGENTS.md` #UI 规范 + `docs/agents/ui.md` |
| **改移动端 PWA** | `AGENTS.md` #Mobile 规范 + `docs/agents/mobile.md` |
| **加引擎适配** | `docs/agents/engine.md` + `src/main/engine/EngineAdapter.ts` |
| **调 IPC 通信** | `src/main/ipc.ts` (只看注册表) + `@shared/ipc.ts` |
| **动会话逻辑** | `docs/agents/session.md` + `src/main/engine/SessionManager.*test.ts` |
| **跑赛马环节** | `docs/agents/race.md` + `src/shared/race*.ts` |
| **改 browser/computer** | `docs/agents/browser-computer.md` |

### 1.3 定位现有代码

**❌ 禁止直接猜文件位置**  
**✅ 必须先用工具探索**：

```typescript
// 场景 1: 想找某个功能在哪里实现
find(query="SubagentTranscript rendering", grepKeywords=["SubagentTranscript", "render"])

// 场景 2: 想确认某函数是否已存在
grep(pattern="function formatRaceContextSeed", i="Find race seed formatter")

// 场景 3: 想看组件结构
glob(path="src/renderer/src/components/race/", i="List race components")
```

---

## 🛠️ 二、编码阶段操作指南

### 2.1 双端改动纪律

#### ✅ **正确做法**

```
用户要改"子代理转录卡"的显示逻辑：

Step 1: 检查 @shared 是否已有公共逻辑
  read("@shared/subagentTranscript.ts") → 发现没有
  
Step 2: 在 shared 模块创建通用工具
  write("@shared/subagentTranscript.ts") 
    - export function parseSubagentTranscript(...) { ... }
    - export function getSubagentStatus(...) { ... }
    
Step 3: 桌面端包装
  edit("src/renderer/components/SubagentTranscript.tsx")
    - import { parseSubagentTranscript } from "@shared/subagentTranscript"
    - 只保留样式相关的本地逻辑
    
Step 4: 移动端包装
  edit("mobile/src/components/SubagentTranscript.tsx")
    - 同样 import 从 @shared
    - 仅修改移动端的样式类名和手势处理
```

#### ❌ **禁止行为**

```
❌ 同时在两个地方修改相同逻辑：
   - 改 desktop SubagentTranscript
   - 再手动同步改 mobile SubagentTranscript
   
❌ 在 desktop 组件里写移动端判断：
   const isMobile = window.innerWidth < 768; // ❌ 桌面代码不应关心移动端
```

### 2.2 引擎适配器改动纪律

**前提**: 已知你的任务是针对特定引擎的（如只改 ClaudeAdapter）。

#### ✅ **正确做法**

```typescript
// 场景：要给 Claude Adapter 增加一个新能力的支持

Step 1: 在 @shared/engineCapabilities.ts 中添加能力标记
  export const ENGINE_CAPABILITIES: Record<EngineId, EngineCapabilities> = {
    claude: {
      askUserFreeText: true,
      hasNativeFork: true,
      // 新增的能力...
      supportsNewFeatureX: true,
    },
    // 其他引擎不变
  };

Step 2: 只在对应的 Adapter 文件中实现该能力
  edit("src/main/engine/claude/ClaudeAdapter.ts")
    - 添加新方法 or 扩展现有方法
    - 不要动 codex/omp/kimi 的 adapter
    
Step 3: 写单测证明改动有效
  edit("src/main/engine/claude/ClaudeAdapter.newFeature.test.ts")
    - 模拟 wire 帧
    - 验证解析正确
```

#### ❌ **禁止行为**

```
❌ 一次性改多个 adapter 的同一逻辑
  → 会导致难以回滚；一个 adapter 的测试失败可能拖累全部
   
❌ 假设所有引擎都有某个能力
  → 每个适配器都要独立 feature-detect
```

### 2.3 IPC 接口变更纪律

**原则**: IPC 是跨进程契约，必须显式声明。

#### ✅ **正确做法**

```typescript
// Step 1: 先在 @shared/ipc.ts 中声明新命令
export interface IpcCommands {
  // 现有命令...
  
  // 新增命令签名
  'session:batchDelete': (params: { sessionIds: string[] }) => Promise<void>;
}

// Step 2: 主进程注册 handler
edit("src/main/ipc.ts")
  // 注意：不要在 ipc.ts 中放大量业务逻辑！
  // 应该调用 Service 层，然后返回结果
  handleIpc('session:batchDelete', async ({ sessionIds }) => {
    await sessionBatchDeleteCommand.execute({ sessionIds });
  });

// Step 3: 渲染层通过 window.api 调用
// 无需额外操作，TypeScript 会自动推断类型
await window.api.sessionBatchDelete({ sessionIds: [...] });
```

#### ❌ **禁止行为**

```
❌ 直接在 IPC handler 中写 5 个以上的业务逻辑行
  → 应拆分成 Command 对象或 Service 方法
   
❌ 忘记在 shared 中声明类型
  → 会导致 TypeScript 编译错误，且失去类型安全
```

---

## 🔍 三、测试与验证 Checklist

### 3.1 单测编写规则

**每条单测必须能"红"** —— 即如果代码有问题，测试会失败。

#### ✅ **好测试的特征**

```typescript
// Good: test that actually checks behavior
test("SubagentTranscript renders completed status with correct icon", () => {
  render(<SubagentTranscript turnId={1} toolCallId="abc-123" />);
  
  expect(screen.getByText(/结果/i)).toBeInTheDocument();
  expect(screen.queryByText(/执行中/i)).not.toBeInTheDocument();
});

// 修改代码使其失败 → 测试应该 red → 证明测试有效
```

#### ❌ **坏测试的反例**

```typescript
// Bad: placeholder test that always passes
test("SubagentTranscript exists", () => {
  render(<SubagentTranscript turnId={1} toolCallId="abc-123" />);
  expect(true).toBe(true); // 永远绿，无意义
});
```

### 3.2 实测 vs 待实测标记

**区分两种完成度**：

| 状态 | 含义 | 如何报告 |
|------|------|----------|
| ✅ **已实测** | 你在真实环境（开发服务器 / 打包产物）运行过功能 | 附 screenshot / 日志证据 |
| ⏳ **待用户实测** | 功能已完成代码，但无法在本环境验证（需要真机/真 CLI） | 明确写明「⏳ 待用户实测」+ 复现步骤 |

**❌ 禁止虚假声称**：

```
❌ "已完成，可正常编译" → 这只是 typecheck，不是功能验收
❌ "在开发服务器看过" → 不算实测，除非明确说明看到了具体效果
```

**✅ 正确报告**：

```
"功能已完成。桌面端已通过开发服务器验证（附 screenshot），
移动端 PWA 需部署后才能验证，标记为『⏳ 待用户实测』。
复现步骤：
1. npm run dev
2. 打开浏览器控制台 → Network tab
3. 观察 race:create RPC 调用..."
```

---

## 🚨 四、常见陷阱规避

### 4.1 跨端混淆陷阱

| 场景 | 错误做法 | 正确做法 |
|------|----------|----------|
| **响应式布局** | 桌面组件内写 `if (window.innerWidth < 768)` | 桌面组件保持纯桌面逻辑；移动端走独立路由 |
| **平台特定 API** | 在 `@shared/*.ts` 中引入 `process.platform` | `@shared` 必须是纯 JS，不依赖任何平台 API |
| **组件共享** | 同时维护两份几乎相同的组件 | 将逻辑抽到 `@shared`，各自保留轻量包装组件 |

### 4.2 模块职责越界

| 模块 | 不得承担的职责 | 原因 |
|------|----------------|------|
| **@shared** | DOM API / Electron APIs / Browser-only features | 移动端也 import @shared，这些 API 不存在 |
| **src/main/** | React 组件渲染逻辑 | 主进程是无头进程，不能有 UI 代码 |
| **src/renderer/** | 引擎协议解析细节 | 应委托给 `src/main/engine/*Adapter.ts` |
| **Engine Adapter** | IPC handler 注册 | Adapter 只管协议转换，IPC 由 `ipc.ts` 统一管理 |

### 4.3 ScopeGuard 滥用

**❌ 错误用法**：

```json
{
  "allowed": ["src/**"] // 允许改所有文件 → 毫无意义
}
```

**✅ 正确用法**：

```json
{
  "allowed": [
    "src/main/engine/claude/ClaudeAdapter.ts",
    "src/main/engine/claude/**/*.test.ts",
    "@shared/engineCapabilities.ts",
    "src/renderer/components/SubagentTranscript.tsx"
  ]
}
```

**收尾时必须跑**：
```bash
npm run scope:check  # 如果报错，说明有未声明的改动
```

---

## 🧪 五、性能与安全红线

### 5.1 性能敏感操作警告

以下操作容易引发卡顿，需谨慎评估：

```typescript
// ❌ 大段文本正则替换（在流式渲染路径）
const processed = largeText.replace(/复杂正则/g, replacement);

// ✅ 应改为增量处理或 Web Worker
const processed = await worker.postMessage({ text: largeText });
```

```typescript
// ❌ 高频 re-render（监听滚动事件）
element.addEventListener('scroll', () => setScrollPos(y));

// ✅ 节流或使用 CSS transform
const debounced = debounce((y) => setScrollPos(y), 16);
```

```typescript
// ❌ 在 React 渲染路径中做同步网络请求
function Component() {
  const data = fetchSync('/api/heavy'); // ❌ 会阻塞 UI
}

// ✅ 改用 useEffect + state
const [data, setData] = useState(null);
useEffect(() => { fetch('/api/heavy').then(setData) }, []);
```

### 5.2 安全底线

**绝不落盘的内容**：

```
❌ 图片原始数据 / Base64（除非压缩缓存）
❌ 用户输入的明文密码
❌ 浏览器 DOM 完整副本（>10KB 应截断）
❌ 页面正文完整内容（应摘要而非全文）
```

**日志记录规范**：

```typescript
// ✅ 只记摘要
log.error('scope', 'Attachment processing failed', {
  imageCount: 3,
  durationMs: 2400,
  error: errorMessage // ← 仅错误消息，不含正文
});

// ❌ 严禁记正文
log.error('scope', 'Attachment input dump', {
  images: base64EncodedImages, // ❌ 禁止
  promptText: userPrompt,      // ❌ 禁止
});
```

---

## 📋 六、收尾清单（Before Yielding）

### 6.1 功能性验证

- [ ] **已跑单测**（定向单测覆盖改动路径）
- [ ] **已跑 typecheck** (`npm run typecheck`)
- [ ] **已跑 scope:check**（确认无越界改动）
- [ ] **实测或通过「待用户实测」声明**（非空证）

### 6.2 代码清理

- [ ] 删除临时调试代码（`console.log`, `debugger`）
- [ ] 移除 throwaway 测试脚本（如有）
- [ ] 清理 `.tmp-*`, `patch*.txt` 等脚手架文件

### 6.3 文档同步

**仅在必要时更新文档**：

- [ ] 如果是新功能：更新 `feature_list.md` 简要说明
- [ ] 如果是架构改动：更新 `docs/architecture-audit.md` 对应章节
- [ ] 如果是引擎接入：见 `skill://engine-onboard` 的文档模板

**❌ 禁止自动写长文档** —— 这不是本回合的任务。

---

## 🔄 七、异常处理与回退

### 7.1 如果测试突然变红

```
Step 1: 检查是否为已知问题
  read recent changes to the file
  git diff HEAD~10 <filename>
  
Step 2: 看 error message 是否指向你的改动
  vitest output should show which assertion failed
  
Step 3: 如果不确定原因，暂停并报告
  "测试在 X 行失败，怀疑与 Y 改动有关，需人工复核"
```

### 7.2 如果需要大规模重构

**❌ 不在单个回合中做**：

```
❌ "我要把整个引擎适配层重构成微服务架构"
```

**✅ 分步进行**：

```
回合 1: 提取 ProtocolAdapter 抽象层（仅 Claude）
回合 2: 提取 TurnLifecycle 混入（仅 Claude）
回合 3: 迁移 Codex Adapter 到新架构
回合 4: 全量回归测试 + 文档更新
```

每步都可单独 commit 和验证。

---

## 📞 八、求助信号识别

当遇到以下情况时，**停止行动**并向人类开发者报告：

```
🔴 红色警报（立即停止）
   - 测试全部变红（CI break）
   - 启动失败（应用崩溃）
   - 类型检查大面积失败（>100 errors）

🟠 橙色预警（谨慎推进）
   - 单个测试持续失败但原因不明
   - 跨端同步时发现行为不一致
   - 需要修改 >5 个文件的耦合逻辑

🟡 黄色提示（建议咨询）
   - 找到明显的设计矛盾（如 A 文档 vs B 文档冲突）
   - ScopeGuard 反复报警说有越界但实际合理
   - 需要突破现有架构约束才能完成任务
```

---

## 📚 九、关键资源索引

### 9.1 核心文件（必读）

```
AGENTS.md                                 # 整体规则索引（最重要）
docs/agents/engine.md                     # 引擎适配规范
docs/agents/session.md                    # 会话与消息库设计
docs/agents/mobile.md                     # 移动端专项规范
docs/architecture-audit.md                # 本次审计深度分析（新建）
docs/architecture-visualization.md        # 可视化速查（新建）
src/main/engine/EngineAdapter.ts          # 适配器基类定义
@shared/ipc.ts                            # IPC 契约声明
@shared/engineCapabilities.ts             # 引擎能力映射表
```

### 9.2 测试样例（学习写法）

```
src/main/engine/claude/ClaudeAdapter.test.ts          # 复杂适配器测试范例
src/renderer/components/MessageItem.workflowCard.test.tsx    # UI 组件测试范例
src/shared/raceSeed.test.ts                           # 工具函数测试范例
```

### 9.3 门禁脚本（了解机制）

```
scripts/scope-guard.mjs       # ScopeGuard 脚本
scripts/hooks-guard.mjs       # React Hook 静态守卫
scripts/test-policy-guard.mjs # 测试策略守卫
```

---

## ✨ 十、最佳实践口诀（背诵版）

```
开工先声明，ScopeGuard 不可省
Shared 先查，复用优先于重写
平台要隔离，桌面不含移动端判断
引擎逐改动，一次只对一个 adapter
测试要能红，摆设测试毫无意义
实测要标注，不能则说「待用户实测」
收尾必清仓，临时文件不留痕
异常早报告，红色警报立即停
```

---

**版本**: v1.0 (2026-10-20)  
**适用项目**: Cyberslots (Electron + PWA 双端)  
**维护者**: AI Co-pilot + Human Review Team
