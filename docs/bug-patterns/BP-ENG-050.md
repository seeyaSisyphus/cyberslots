# BP-ENG-050：shell:true 拼接截断含空格的 CLI 路径与参数

- **症状**：Windows 下不可解包的 `.cmd`/`.bat` 位于含空格目录时，子进程在命令启动前退出，`cmd.exe` 报错把路径截断在首个空格前。补丁参数或工作目录含空格时也会出现参数错位；普通启动失败还可能被误记为 `preset-patch-overlay` 兼容降级并重复重试。
- **根因**：`resolveCliEntry` 的不可解包 shim 兜底返回原始 `command`、`args` 和 `shell: true`，Node 在 Windows 上把 `file` 与 `args` 以空格拼接后交给 `cmd.exe /d /s /c`，不会为含空格的可执行路径或参数自动补引号。仅在 resolver 内预转义又会污染后续读取、追加参数的业务 `args`。另外，DSH 的旧 overlay 降级对所有非致命异常做 catch-all，导致路径错误被误记为补丁不支持。
- **修复模式**：
  - 保留 resolver 原始 `command`/`args`，只在最终启动边界用 `prepareCliSpawnSpec` 一次性构造转义后的单条 `command` 并清空 `args`，避免参数被二次读取时与业务数组不一致。
  - `resolveCliEntry` 根据 shim 是否含 `%*` 设置 `windowsCmdPassThrough`，连同 `node_modules/.bin` 判定二次展开；该标记沿 DSH 启动、`spawnProbe` 和 `cliVersionProbe` 的同步/异步路径传递，不在 spawn 热路径同步读 shim。
  - 降级与 `rejected-method` 审计只认明确的 `--patch`/overlay/补丁文件拒绝证据；普通命令/路径/认证失败直接透出。MCP 准备失败走独立分支，只摘除 MCP overlay。
  - 在身份注册等异步步骤前挂接就绪/关闭监听；提前退出等 `close` 排空 stderr，用残行缓冲合并跨 chunk 文本，并独立保留根因和 overlay 证据，避免长栈冲掉判据。
- **错误示例**：`spawn(spec.command, spec.args, { shell: true })`，其中 `spec.command = "E:\\<DIR_WITH_SPACE>\\dsh.cmd"`；或在 resolver 返回前把 `args` 替换为预转义字符串，导致后续代码用 `args.includes('--patch')` 误判。
- **正确实现**：`src/main/platform/cliExecutable.ts` 的 `prepareCliSpawnSpec` 在 `DshServerHost.spawnOnce`、`spawnProbe` 与 `cliVersionProbe` 的最终子进程调用处执行；DSH 错误分类与监听收口在 `src/main/engine/dsh/DshServerHost.ts`。
- **同类现场与计次**：首次为 2026-10-14 npm `--prefix` 含空格经 `shell: true` 被拆成多段（已沉淀契约 408）；本次为 GitHub issue #44 的 DSH `dsh.cmd` 路径含空格。两者同症状、同根因，计为 2 次。
- **回归锚点/守卫**：`src/main/platform/cliExecutable.test.ts`、`src/main/engine/dsh/DshServerHost.error.test.ts`、`src/main/engine/dsh/resolveDsh.node.test.ts`、`src/main/engine/spawnProbe.test.ts`、`src/main/engine/cliVersionProbe.test.ts`；契约 408、652、656；代码提交 `a1319b58`。定向 90/90 通过，完整 `npm run typecheck` 通过；接缝包 424 项测试通过（总命令受其他会话 `devHarness` 基线漂移影响非零退出）。Windows 真实 `cmd.exe` 往返与 `%*` 展开待真机验证。
- **相关**：契约 656 同时记录 overlay 降级证据和 MCP 独立降级要求；overlay 误归因本身不另建 BP（单次且不属于功能设计遗漏）。
