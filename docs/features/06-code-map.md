# 六、代码地图

```
cyberslots/
├ src/shared/          types.ts(统一模型/设置/事件/QueuedMessage排队消息) ipc.ts(通道契约) presets.ts(provider预设)
├ src/main/
│  ├ index.ts          入口：portable data 重定向、窗口(titleBarOverlay)、单实例、防孤儿
│  ├ windowTheme.ts    配色×明暗→原生窗口颜色
│  ├ ipc.ts            IPC 注册（薄胶水，key 掩码在此）
│  ├ outbox.ts         排队队列持久化（userData/outbox.json 原子写，§4.5）
│  ├ config/settings.ts    SettingsStore（safeStorage、迁移、dev seed .dev/secrets.json）
│  ├ config/ConfigWriter.ts kimi-home + codex-home 的 config.toml 生成
│  ├ engine/EngineAdapter.ts 引擎接口（prompt/cancel/setModel/setMode/fork?/compact?/steer?）
│  ├ engine/automatedPromptGuard.ts 自动化输入安全门（user/auto 分流，running/awaiting 拦截 auto 发送，§4.39）
│  ├ engine/SessionManager.ts 会话中枢（fork/forkToEngine/steer/compact/markRead/通知/contextSeed）
│  ├ engine/changeTracker.ts + shadowGit.ts 变更台账与影子 git 快照（接受·回退 + 逐提问 marks 还原点，§4.19）
│  ├ engine/compatAudit.ts 引擎兼容性审计单例（降级点记账：指纹聚合计数+JSONL样本+节流推送，§4.21）
│  ├ engine/kimi/       KimiAdapter.ts resolveKimi.ts thinkSplitter.ts
│  ├ engine/codex/      CodexAdapter.ts rpc.ts(ndjson-rpc) resolveCodex.ts
│  ├ engine/opencode/   OpencodeAdapter.ts OpencodeServerHost.ts OpencodeEventHub.ts resolveOpencode.ts
│  ├ engine/omp/        OmpAdapter.ts(ACP同kimi基建+background回合+命令黑名单) resolveOmp.ts(CLI解析+快照+models目录)
│  ├ race/              RaceOrchestrator.ts(赛马状态机,依赖注入RaceSessionHost) RaceManager.ts(组合根,桥SessionManager+IPC+races.json) racePrompts.ts(各阶段提示词, §4.20)
│  ├ usage/providerQuota.ts 供应商套餐余量/余额（key探测+代查+TTL缓存，§4.16）
│  ├ terminal/TerminalService.ts 内嵌终端后端（@lydell/node-pty 真 PTY，按会话复用）
│  ├ proxy/AiServerHost.ts 内置代理托管（utilityProcess、动态端口、协议槽位）
│  ├ cron/              CronService.ts cronMatch.ts
│  ├ slash/slashService.ts 斜线命令候选扫描（引擎全局+项目级 skills/commands，只读）
│  ├ pet/               PetWindow.ts 桌面萌宠窗（模式切换/拖动跟随/位置持久化，§4.28）
│  └ fs/fsService.ts    工程树/预览/写入(边界检查)/git状态/openIn/拖放导入(importPaths)/粘贴图临时文件(saveTempAttachment)
├ src/renderer/src/
│  ├ i18n.ts            zh/en 字典 + useT()
│  ├ selections.ts      选区引用序列化/截断（selection 块注入 prompt）
│  ├ store/chatStore.ts 唯一状态源（事件折叠/队列/goal/effort/筛选/心跳/opencodeCatalog 懒加载）
│  └ components/        App Sidebar NewSessionView ChatView(含rail+心跳) Composer(功能区全家桶)
│                       ChipInput(contenteditable+文件chip) EngineIcon(引擎品牌SVG,currentColor随主题) SlashMenu(斜线命令补全弹层) OpencodeModelPicker(完整版选择器) SelectionChip(选区卡片+快照预览)
│                       TurnRail(回合导航刻度条, codex同款, §4.15) QuestionPin(顶部钉住当前提问, §4.24)
│                       mission/(MissionControl看板 SessionCard卡面直批 cronNext, §4.18)
│                       UsageView(用量统计大窗, §4.16) UsageQuota(用量入口+悬浮小窗+余量行)
│                       TerminalPanel(xterm内嵌终端) MessageList(工具聚合组+活动指示器, §4.3) MessageItem(思考块/编辑卡/命令条/To-dos卡/FileTypeIcon) MdCodeBlock(代码块语言标签+复制按钮, §4.31) PermissionSheet PlanWidget
│                       UndoConfirmDialog(提问级回退确认弹窗, §4.19)
│                       race/(RaceView赛马全屏视图 RaceCircuit赛程HUD RaceLane泳道 ArtifactsPreview产物预览 JudgePanel裁判台 RaceSetup发起面板 RoleTuneDialog调参 EliminateButton二段确认✂ RaceStatsCard赛后统计卡 modelCatalogs目录hook, §4.20) + store/raceStore.ts
│                       SettingsView(全页) ScheduledView(定时任务管理+绑定态锁定+会话过滤空态, §4.9) WorkspaceDialog ErrorBoundary
│                       cron/(CronBuilder可视化多时间点 TimePicker主题化时间选择 cronFmt多时间点描述, §4.9) CronMigrateDialog(fork/切引擎迁移确认, §4.9)
│                       workspace/(Panel FileTree(拖放导入) FilePreview(划选添加到对话) DiffView)
├ resources/ai-server/  内嵌代理（上游原样 + config.js shim + package.json CJS 标记）
├ resources/slotbot/    桌面萌宠自包含页（pet.html + pet-preload.cjs + f1~f4 帧图，§4.28）
├ scripts/              phase0-verify.mjs probe-fork.mjs probe-endpoints.mjs probe-opencode.mjs 等探针
├ docs/phase0-findings.md
└ electron-builder.yml
```

- 常用命令：`npm run dev`（watch）/ `npm run typecheck` / `npm run pack:dir` / `npm run dist`
- dev 密钥：`.dev/secrets.json`（gitignored，改动后自动重播种 providers）

> [← 返回总览](index.md)
