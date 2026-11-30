# BP-ENG-034：默认值回填无条件覆盖调用方显式入参

- **症状**：用户明确指定的模型 / 思考深度在保存或切引擎后被引擎设置默认值静默换掉；界面显示的与真正下发的不是同一个值。2026-11-30 一次会话内出现两处同类现场：`chatStore.createSession` 在 `settings.engineDefaults[engine].effort` 存在时无条件覆盖调用方传入的 `req.effort`；`chatStoreSessionActions.forkToEngine` 成功后再次 `setSessionEffort(engineDefaults.effort)`，把调用方 `opts.effort` 与主进程权威回包 `meta.effort` 一起冲掉。
- **根因**：渲染层把「补默认值」写成「写默认值」——回填逻辑没有先判断入参是否已显式给出；切引擎/建会话这类**主进程已有权威回包**的路径，渲染层又各自二次盖章。主进程侧本身的优先级是正确的（`req.effort` 优先于 `engineDefaults.effort`），故症状只体现在渲染层与持久化结果上，容易漏测。
- **正确做法**：
  - 默认值只在**入参缺省**时补：`!req.effort && engineDef?.effort ? { ...req, effort: engineDef.effort } : req`；思考深度、模型、DSH 模式一律同口径。
  - 主进程有回包（`meta.modelId` / `meta.effort` / `meta.agentPreset`）的路径**以回包为准**同步本地展示态，不再追加一次写请求；需要展示态修正时按「请求代次 + 最后一次权威值」计算，禁止用乐观中间值当回滚目标（`O → A → B` 且 B 失败应回 `O`，不是未生效的 `A`）。
  - 默认值解析统一走 `@shared/engineTargetDefaults`（契约 734）：显式覆盖在最前，缺省才逐级回落。
- **回归锚点**：`src/renderer/src/store/chatStore.engineSwitch.test.ts`（显式 `req.effort` 不被 `engineDefaults.effort` 覆盖 / `forkToEngine` 以 `meta.effort` 同步槽位且不二次写）、`src/renderer/src/store/chatStore.transientToast.test.ts`（连续切模型失败回滚到爆发前权威值）、`src/shared/engineTargetDefaults.test.ts`（显式覆盖优先级）。
- **相关**：BP-ENG-021（同类家族，但根因在适配器启动期广播，见该条）。
