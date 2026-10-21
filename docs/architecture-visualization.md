# Cyberslots 架构可视化与速查指南

## 一、核心模块依赖关系（文本可视化）

```mermaid
graph TB
    subgraph Shared["📦 src/shared (205 files - 单一真源)"]
        types["types.ts\n全局类型定义"]
        ipc["ipc.ts\nIPC 契约层"]
        util["工具函数集\n200+ modules"]
        race["race*.ts\n赛马协议转换"]
        session["sessionFamily.ts\n会话家族时间戳推导"]
        engineCap["engineCapabilities.ts\n能力映射表"]
    end
    
    subgraph Main["⚙️ src/main 主进程"]
        subgraph Engine["🧩 Engine Adapters (6 engines)"]
            claude["ClaudeAdapter\n372K LOC ⚠️"]
            codex["CodexAdapter\n~200K LOC"]
            omp["OmpAdapter\n~150K LOC"]
            kimi["KimiAdapter\n~80K LOC"]
            opencode["OpencodeAdapter\n~90K LOC"]
            agy["Antigravity\n冻结状态 ❄️"]
        end
        
        subgraph Core["核心编排"]
            sm["SessionManager\n会话生命周期"]
            msgStore["消息库服务"]
            usage["UsageRecorder\n用量账本"]
        end
        
        subgraph Services["专业服务"]
            browser["BrowserService\n169K LOC ⚠️"]
            computer["ComputerService\n72K LOC"]
            raceMgr["RaceManager\n模型竞速引擎"]
            cron["CronService\n定时任务调度"]
            worktree["WorktreeService\nGit 隔离区"]
        end
    end
    
    subgraph Renderer["🖥️ src/renderer 桌面 UI"]
        components["301 .tsx 组件"]
        hooks["150+ custom hooks"]
        store["Zustand stores\n(chatStore, settingsStore)"]
    end
    
    subgraph Mobile["📱 mobile/src PWA"]
        compMobile["224 .tsx 组件"]
        svcMobile["services/\nSTT, Images, Haptics"]
        rpc["RPC client\n跨端通信"]
    end
    
    subgraph IPC["🔌 IPC Bridge"]
        handlers["~180 handlers\nsrc/main/ipc.ts"]
        channels["双向通道\n主进程 ⇄ 渲染层"]
    end
    
    Shared -->|双端 import | Renderer
    Shared -->|PWA 复用 via alias | Mobile
    Shared -.->|类型约束 | Engine
    
    Renderer -->|IPC call | handlers
    Mobile -->|WebSocket RPC | handlers
    
    handlers -->|inject | sm
    sm -->|create | Engine
    sm -->|coordinate | Services
    
    Engine -->|emit events | msgStore
    Services -->|persist | msgStore
    msgStore -->|broadcast | Renderer
    msgStore -->|rpc emit | Mobile
```

---

## 二、文件结构与规模分析

### 2.1 各模块大小对比

```
┌─────────────────────────────────────────┬──────────┬──────────────┐
│ Module                                  │ Files    │ Estimated    │
│                                         │          │ LOC          │
├─────────────────────────────────────────┼──────────┼──────────────┤
│ src/main/engine/*Adapter.ts             │   6      │ ~900K        │
│ └── ClaudeAdapter                       │   1      │ 372K ⚠️      │
│ src/main/browser/BrowserService         │   1      │ 169K ⚠️      │
│ src/renderer/src/components             │ 301      │ ~60K         │
│ mobile/src/components                   │ 224      │ ~40K         │
│ src/main/ipc.ts                         │   1      │ ~5K          │
│ src/shared                              │ 205      │ ~80K         │
│ src/main/session/SessionManager         │   1      │ ~50K         │
└─────────────────────────────────────────┴──────────┴──────────────┘
```

**警示指标** 🔴：
- **ClaudeAdapter** 单文件 372K LOC → 过高，易造成 PR 冲突
- **BrowserService** 169K LOC → 职责过多，应拆分

---

## 三、跨端重复代码地图

### 3.1 高重复度组件对（建议重构）

```
┌────────────────────────────────────────────────────────────────────┐
│ Component Pair                    │ Desktop File              │     │
├───────────────────────────────────┼───────────────────────┬─────┤
│ SubagentTranscript                │ .../SubagentTranscript │ 85% │
│                                   │ .../SubagentTranscript │     │
│                                   ├───────────────────────┼─────┤
│ RunDetailDisplay                  │ cron/RunDetailModal   │ 75% │
│                                   │ cron/RunDetailSheet   │     │
│                                   ├───────────────────────┼─────┤
│ ApprovalCard                      │ .../ApprovalCard      │ 70% │
│                                   │ .../ApprovalCard      │     │
│                                   ├───────────────────────┼─────┤
│ SessionUsageSheet                 │ .../SessionUsageChip  │ 65% │
│                                   │ mobile/...Sheet       │     │
│                                   ├───────────────────────┼─────┤
│ RaceContextSeedEditor             │ race/RaceSetup        │ 95% │
│                                   │ mobile/RaceFireSheet  │     │
└────────────────────────────────────────────────────────────────────┘
```

✅ **已成功复用的例子**：
- `src/shared/sessionFamily.ts` → 双端通过 `@shared` alias 复用
- `src/shared/raceSeed.ts` → 摘录分发逻辑（需加强测试）
- `src/shared/engineCapabilities.ts` → 能力映射统一表

---

## 四、引擎适配器能力矩阵

### 4.1 各引擎特性对比

```
┌───────────────┬────────┬──────────┬─────────┬──────────┬────────────┬──────────┐
│ Capability    │ Claude │ Codex    │ OMP     │ Kimi     │ Opencode   │ Antigrav │
├───────────────┼────────┼──────────┼─────────┼──────────┼────────────┼──────────┤
│ Native Fork   │ ✅     │ ✅       │ ✅      │ ❌       │ ✅         │ ❌       │
│ Ask User      │ ✅     │ ✅       │ ✅      │ ✅       │ ✅         │ ✅       │
│ Subagents     │ ✅     │ ✅*      │ ✅*     │ ✅       │ ✅*        │ ✅       │
│ Plan Mode     │ ✅     │ ✅       │ ✅      │ ✅       │ ✅         │ ✅       │
│ Native Slash  │ ✅     │ ❌       │ ✅      │ ✅       │ ✅         │ ❌       │
│ Context Compress │ ✅  │ ✅       │ ✅      │ ✅       │ ✅         │ ✅       │
│ Background Jobs │ ✅   │ ✅       │ ✅      │ ✅       │ ✅         │ ❌       │
│ Elicitation   │ ✅     │ ❌       │ ❌      │ ❌       │ ❌         │ ❌       │
│ Goal Direct   │ ❌     │ ❌       │ ✅      │ ❌       │ ✅         │ ✅       │
├───────────────┼────────┼──────────┼─────────┼──────────┼────────────┼──────────┤
│ CLI Protocol  │ JSON-RPC│ ACP      │ RPC     │ ACP      │ HTTP JSON  │ Custom   │
│ Port          │ Local  │ Local    │ LAN     │ Local    │ LAN Server │ Local    │
│ Config Path   │ ~/.claude│ ~/.codex│ ~/omp   │ ~/.kimi  │ env vars   │ ~ag       │
└───────────────┴────────┴──────────┴─────────┴──────────┴────────────┴──────────┘
* = 部分支持，需要适配层包装
```

### 4.2 Adapter 复杂度分层建议

```
┌─────────────────────────────────────────────────────────────┐
│ Layer 0: 基类 (EngineAdapter.ts, 266 LOC)                   │
│   - start(), prompt(), cancel(), setModel()                 │
│   - fork?(), compact?(), command?()                         │
├─────────────────────────────────────────────────────────────┤
│ Layer 1: 通用能力混入 (未来规划)                             │
│   - useForkCapability(adapter)                              │
│   - useSubagentManagement(adapter)                          │
│   - useCompactTool(adapter)                                 │
│   - useBackgroundJobTracker(adapter)                        │
├─────────────────────────────────────────────────────────────┤
│ Layer 2: 协议适配层 (待提取)                                │
│   ├── ClaudeProtocolAdapter (JSON-RPC over stdio)          │
│   ├── OpencodeProtocolAdapter (HTTP WebSocket)             │
│   └── KimiProtocolAdapter (ACP protocol)                   │
├─────────────────────────────────────────────────────────────┤
│ Layer 3: 引擎专用扩展                                       │
│   ├── ClaudeAdapter (current 372K → should be ~50K base +  │
│   │                 layer 2 protocols)                      │
│   └── ...                                                   │
└─────────────────────────────────────────────────────────────┘
```

---

## 五、IPC 通信拓扑图

### 5.1 Handler 分布热力图

```
┌─────────────────────────────────────────────────────────────────┐
│ src/main/ipc.ts  (~180 handlers)                                │
├─────────────────────────────────────────────────────────────────┤
│                                                                   │
│  🔴 高频调用 (>10 calls/sec in normal usage)                     │
│      - session:start                                             │
│      - session:prompt                                            │
│      - turn:end                                                  │
│      - tool.upsert                                               │
│      - message.append                                           │
│                                                                   │
│  🟠 中频调用 (1–10 calls/sec)                                    │
│      - session:fork                                              │
│      - session:delete                                            │
│      - settings:update                                           │
│      - cron:schedule                                             │
│      - race:create                                               │
│                                                                   │
│  🟡 低频调用 (<1 calls/sec)                                      │
│      - workspace:list                                            │
│      - worktree:merge                                            │
│      - browser:navigate                                          │
│      - computer:execute                                          │
│      - vision:processImage                                       │
│                                                                   │
└─────────────────────────────────────────────────────────────────┘
```

### 5.2 IPC 职责分离方案

```
┌──────────────────────────────────────────────────────────────────┐
│ Command Router (new layer)                                       │
├──────────────────────────────────────────────────────────────────┤
│                                                                   │
│  SessionCommands                                                 │
│    ├─ start()                                                    │
│    ├─ prompt()                                                   │
│    ├─ fork()                                                     │
│    ├─ delete()                                                   │
│    └─ compact()                                                  │
│                                                                   │
│  CronCommands                                                    │
│    ├─ schedule()                                                 │
│    ├─ cancel()                                                   │
│    └─ runNow()                                                   │
│                                                                   │
│  WorktreeCommands                                                │
│    ├─ merge()                                                    │
│    ├─ diff()                                                     │
│    └─ removeShadow()                                             │
│                                                                   │
│  RaceCommands                                                    │
│    ├─ create()                                                   │
│    ├─ stop()                                                     │
│    └─ stats()                                                    │
│                                                                   │
│  BrowserCommands                                                 │
│    ├─ navigate()                                                 │
│    ├─ interact()                                                 │
│    └─ captureScreen()                                            │
│                                                                   │
│  ComputerCommands                                                │
│    ├─ executeAction()                                            │
│    └─ getScreen()                                                │
│                                                                   │
└──────────────────────────────────────────────────────────────────┘
                            │
                            ▼
              ┌─────────────────────────┐
              │  IPC Glue Layer         │
              │  (thin, just forwards)  │
              └─────────────────────────┘
```

---

## 六、AI 开发红线清单

### 6.1 ⛔ 绝对禁止的行为

```
❌ 在桌面组件中添加 `if (isMobile)` 条件判断
   → 桌面和移动端是独立应用，各自维护自己的组件树
   
❌ 同时修改多个引擎适配器的同一功能
   → 先完成一个 adapter 的改动和测试，再改下一个
   
❌ 在 shared 模块中引入平台特定 API
   → @shared 必须是纯 JS/TS，不能依赖 `window` / `process.platform`
   
❌ 扩大 ScopeGuard 的允许面而不说明理由
   → 每次扩必须写清楚为什么这个改动无法限制在当前模块
   
❌ 声称"已完成"而未实测（没有 screenshot / 日志证据）
   → 除非只是纯类型检查或静态分析的任务
```

### 6.2 ✅ 推荐做法

```
✅ 开工前运行 scope-guard --init
   → 自动生成当前工作区快照，声明允许改动范围
   
✅ 先读 @shared 是否已有现成工具
   → 复用优于重写
   
✅ 用 Contract First 方式设计新接口
   → 先在 shared/ipc.ts 声明，再生成两端实现
   
✅ 每个改动都附带能"红"的测试
   → 证明测试真会 catch bug，不是摆设
   
✅ 收尾前跑 scope:check + 定向单测
   → 确认越界检查和功能回归
```

---

## 七、问题定位快速索引

### 7.1 典型问题的解决路径

**Q1: "我改了一个引擎适配器，结果移动端出错了"**
→ 检查改动是否影响了 `@shared` 的类型定义  
→ 查看 `mobile/vite.config.ts` 的 `@shared` alias 是否正确引用了最新版

**Q2: "桌面端某组件样式在移动端变了"**
→ 这是预期行为！桌面和移动端组件独立  
→ 如果需要同步，应该在 `mobile/src` 单独修改该组件

**Q3: "IPC handler 报错 'target not found'"**
→ 检查 `src/main/ipc.ts` 中对应的 handler 是否已注册  
→ 确认渲染层的 `window.api.<commandName>` 调用名称匹配

**Q4: "新加的引擎适配器启动失败"**
→ 阅读 `EngineAdapter.ts` 基类的所有方法签名  
→ 确保实现了所有必需方法（不含 `?` 的）  
→ 检查 `protocol` 版本与 CLI 是否兼容

**Q5: "赛马组件显示异常，但其他引擎正常"**
→ 查看 `src/shared/raceResultReport.ts` 和 `raceTranscript.ts`  
→ 确认引擎上报的 `turn_end` 格式符合约定  
→ 检查适配器是否正确映射了 `resolvedModel` 字段

---

## 八、文档与技能指引

### 8.1 必读书单（按阅读顺序）

1. **[AGENTS.md](file:///home/user/ai-agent/cyberslots/AGENTS.md)** → 整体规则索引（本文档的前置知识）
2. **`docs/agents/architecture.md`** → 子系统速览
3. **`docs/agents/engine.md`** → 引擎适配层规范
4. **`docs/agents/session.md`** → 会话与消息库设计
5. **`docs/agents/mobile.md`** → 移动端/PWA 专项规范
6. **本文档 (`architecture-audit.md`) ** → 本次审计深度分析

### 8.2 技能链（skill:// 文档）

```bash
# AI 开发通用技能
skill://doc                           # 文档编写规范
skill://commit                        # Conventional Commits 提交
skill://engine-onboard                # 接入新引擎的完整流程

# 特定领域技能
skill://browser-computer-errors       # 排查 browser/computer 报错
skill://perf-diagnostics              # 性能瓶颈诊断
```

---

**最后更新**: 2026-10-20  
**维护者**: Qoder (AI Co-pilot) + Human Review  
**反馈渠道**: 在 [`docs/architecture-audit.md`](docs/architecture-audit.md) 提 PR 补充
