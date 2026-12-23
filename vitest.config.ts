import { resolve } from 'node:path';

import { configDefaults, defineConfig } from 'vitest/config';

function resolveMaxWorkers(): number | string | undefined {
  const raw = process.env.CS_VITEST_MAX_WORKERS?.trim();
  if (!raw) return process.env.CI ? undefined : '40%';
  if (/^\d+$/u.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n >= 1) return n;
  } else if (/^\d+%$/u.test(raw)) {
    const pct = Number(raw.slice(0, -1));
    if (Number.isSafeInteger(pct) && pct >= 1 && pct <= 100) return `${pct}%`;
  }
  throw new RangeError(`CS_VITEST_MAX_WORKERS 无效：${raw}（应为正整数或 1%–100% 百分比）`);
}

// 仅供 vitest 使用：service 级单测（BrowserService/ComputerService）运行时需要
// 解析 '@shared' 别名（electron.vite.config.ts 的 alias 对 vitest 不生效）。
// 既有 policy/snapshot 纯函数测试不依赖别名，行为不受影响。
//
// '@test' 指向仓库根 test/：`vi.mock` 的工厂里只能用动态 import（工厂被提升到
// 文件顶部，顶层 import 拿不到），而各测试文件的目录深度不一（mobile/src/components
// vs mobile/src/components/cron），写相对路径会随深度变化。别名让 40 余处工厂写法
// 完全一致。仅测试期生效，不影响生产构建。
export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve('src/shared'),
      '@test': resolve('test'),
      // 跨端共享表现层（与 electron.vite.config.ts / mobile/vite.config.ts 同源）
      '@shared-ui': resolve('src/shared-ui'),
    },
    // 共享组件位于仓库根，会解析根 node_modules 的 react/react-dom；移动端测试
    // 解析 mobile/node_modules 的副本 —— 不去重就是两份 React 实例（invalid hook
    // call / useState 不递增）。sharedUiReactSingleton.test.tsx 是这条接线的探针。
    dedupe: ['react', 'react-dom', 'lucide-react'],
  },
  test: {
    // resolve.dedupe 把 react/react-dom 收敛到仓库根副本；但被 externalize 的依赖
    // （zustand 等）走 Node 原生解析，会继续拿 mobile/node_modules/react —— 两份
    // React 在渲染时 invalid hook call。把这些依赖内联进 Vite 管线，它们内部的
    // `import 'react'` 才会经过 dedupe。实测：不内联 zustand 时
    // mobile/src/components/MessageBubble.compactionGuard.test.tsx 直接红。
    server: { deps: { inline: ['zustand'] } },
    // ---------------------------------------------------------------- workers
    // 本地默认限流：8 核机器上 40% ≈ 3 个 worker，给桌面应用/其他进程留核，
    // 同时避免 7 个 fork 同时把内存顶进 swap。实测 6 文件小样本：
    // 1 worker 10.7s / 795MB，3 workers 5.2s / 1.1GB，7 workers 4.7s / 1.4GB ——
    // 3 是拐点；再往上只快约 10%，内存与 CPU 争用却继续涨。
    // CI 保持 vitest 默认（availableParallelism - 1），以最短时间跑完。
    // 本地支持 CS_VITEST_MAX_WORKERS=1|2|50% 按需限流（低配多对话防 swap）；
    // CI 行为 lane 分片只由 scripts/run-gates.mjs 仅对 GATES.test 以 CLI --shard 传入，
    // 不在本配置全局读取 CS_VITEST_SHARD，杜绝串扰接缝包/定向门禁。
    maxWorkers: resolveMaxWorkers(),

    // ---------------------------------------------------------------- coverage
    // 棘轮门的取数口：`npm run test:coverage` 产出 coverage/coverage-final.json，
    // 再由 scripts/coverage-guard.mjs 按顶层目录比对 scripts/coverage-baseline.json。
    //
    // 为什么不在这里写 thresholds：vitest 的 thresholds 是**全局/单文件**两档，
    // 43 万行存量下 per-file 100% 不现实，全局阈值又会随文件增删漂移（新增大量未覆盖
    // 文件反而让全局百分比下降，却看不出是哪个目录退的）。按目录基线 + 只升不降的
    // 棘轮由 guard 自己算，口径写在 scripts/coverage-baseline.json 里可评审。
    coverage: {
      provider: 'v8',
      reporter: ['json', 'text-summary'],
      reportsDirectory: 'coverage',
      // 有用例失败时**仍然**写报告：本仓那批负载敏感用例（真 git 子进程 / 墙钟断言）
      // 在满载下会假红，若报告只在全绿时才产出，覆盖率棘轮就永远拿不到数据 ——
      // 门禁会静默失效。两条信号彼此独立才便于分别诊断。
      reportOnFailure: true,
      // 只统计产品代码；测试自身、构建产物、脚手架不计入分母。
      include: ['src/**/*.{ts,tsx}', 'mobile/src/**/*.{ts,tsx}'],
      exclude: [
        '**/*.test.*',
        '**/*.d.ts',
        'src/**/fixtures/**',
        // 测试专用夹具（src/shared-ui/__fixtures__ 等）不是产品代码。早前只有
        // `fixtures` 一条，`__fixtures__` 匹配不到 → 夹具被计入 src/shared-ui 分区，
        // 把该分区基线「播种」成 100%（真实组件一提取就变成虚假退步）。
        'src/**/__fixtures__/**',
        'mobile/src/**/fixtures/**',
        'mobile/src/**/__fixtures__/**',
      ],
    },

    // .dev/ 是脚手架目录（探针脚本、克隆的引擎 home、全量日志）。默认 include 会把
    // 克隆进来的**外来** *.test.mjs 一并扫到：`.dev/codex-synth/` 是探针克隆的 codex
    // home，里面带了一整包第三方插件测试，一次全量就多出几十个假失败，既污染统计也
    // 掩盖真失败。故**只有这些克隆产物**被排除。
    //
    // 为什么不像原先那样粗排 `.dev/**`：那会把**将来加在 `.dev/` 下的正式仓库测试**
    // 静默漏跑 —— 漏跑无声无息，正是最危险的失败模式。窄排的代价是「新增克隆目录忘了
    // 登记 → 外来失败当场可见」，那是可见噪音，当场就会有人处理。
    // 规则：`.dev/` 下只放脚手架与克隆产物；要在那里加正式测试，先确认下面的排除表
    // 没有覆盖到它。
    exclude: [
      ...configDefaults.exclude,
      // 探针克隆的 codex home（内含 vendored 的插件测试包，31 个外来 *.test.*：
      // 放开这条会一次多出 31 个假失败 —— 已实测）
      '.dev/codex-synth/**',
      // question-jump 重构期的工作备份目录（调试脚本 + 源文件 .bak/.FINAL* 快照）。
      // 里面两份 *.test.tsx 是**孤立旧拷贝**：它们 import 的 ./QuestionPin、./SessionPage
      // 在本目录内不存在（只留了 .bak 变体），必然「Failed to resolve import」而整包
      // 加载失败，每次全量多出 2 个假失败并**阻断 pack:dir**。正式位置的对应测试
      // （src/renderer/src/components/QuestionPin.test.tsx 等）仍在跑，覆盖不受影响。
      '.dev/backup-question-jump/**',
      // omp-rpc 引擎接入期的事实底座：`raw/src/` 下克隆了 4 个第三方 oh-my-pi 客户端
      // 仓库（共 1959 个 *.test.*）。它们是被研究的**外来**产物，不是本仓测试 ——
      // import 的 electron/main/index.ts、linux-tray.js 等相对路径在本目录里不存在，
      // 未登记时会一次多出近两千个必然失败的假红，既淹没真失败也污染统计。
      // 与上面两个克隆目录同因同解（`.dev/` 只放脚手架与克隆产物）。
      '.dev/omp-protocol-research/**',
      // 探针与「改造前快照」目录：p0-borrow-before{,2} / ux-batch-before / revert-backup-*
      // 里是**历史拷贝**的源码与测试，它们 import 的 `../log/logger`、`../subagentStream`
      // 在本目录内已不存在 → 整包加载失败；`.dev/probe-4/` 与
      // `.dev/probe-contextseed-skill.test.ts` 是探针（断言的是**改造前**行为，改造
      // 落地后必然红）。与上面三条同因同解：脚手架目录不承载正式测试。
      // 实测：登记后本地全量少 8 个假失败 + 7 个加载错误。
      '.dev/probe-4/**',
      '.dev/probe-contextseed-skill.test.ts',
      '.dev/revert-backup-20261025/**',
      '.dev/p0-borrow-before/**',
      '.dev/p0-borrow-before2/**',
      '.dev/ux-batch-before/**',
      // 事故恢复期的「打捞碎片」目录（lost-<日期>）：从丢失现场捡回的**部分**文件副本，
      // 里面只有 6 个文件（源文件 + 对应测试），同目录的兄弟模块根本没被捡回来 →
      // 3 个测试包整包加载失败（`Cannot find module './format'` / `Failed to resolve import`）。
      // 它们是恢复用素材，不是正式测试；正式位置的同名用例一直在跑，覆盖不受影响。
      // 2026-11-15 实测：登记后全量少 3 个假失败。
      '.dev/lost-*/**',
      // 独立 git worktree 是**同一批正式测试的另一份拷贝**，不是额外覆盖面；扫进来会
      // 让每个用例跑两遍，并且一边停在旧实现时会出现「同一用例一红一绿」的假冲突。
      '.dev/worktrees/**',
      // 仓库根目录克隆的第三方参考仓库（开源借鉴期整仓 clone，自带 package.json /
      // node_modules 与全量测试）。它的用例 import 自己的相对路径、依赖版本也与本仓
      // 无关，未登记时一次全量多出 22 个文件 / 48 个必然失败的假红（2026-11-10 实测：
      // 30 个失败文件里 22 个来自这里，把真失败淹没在校验输出里）。
      'opencode-antigravity-auth/**',
      // 自动化测试/可视化验收的运行产物目录（截图、日志、临时复制进去的 guest 测试）。
      // 其中的 *.test.ts 是跨机调试副本，相对 import 以副本目录为基准必然加载失败；
      // 它们不是本仓正式测试，正式位置的同名用例仍在跑。
      '.dev/test-runs/**',
      'test/e2e/**',
    ],
    // 关闭 console 拦截：日志由 worker 直接写 stdout，不再经 onUserConsoleLog RPC
    // 转发给主进程。主进程 logger 会镜像程序行为到 console，用例收尾时仍可能有
    // 异步日志在途 —— worker 先关闭（覆盖率 lane 更慢、窗口更大）就会抛
    // EnvironmentTeardownError 并把整条 lane 的退出码打成 1（2026-11-12 实测 13 条）。
    // 关闭拦截后此类错误不再可能发生；测试内部的 console spy 不受影响。
    disableConsoleIntercept: true,
    // setup.ts：React act 标志（全局，node 环境无害）；
    // setup-dom.ts：jsdom 缺失 API 补丁（仅在 DOM 环境生效，node 环境自动跳过）。
    setupFiles: ['test/setup.ts', 'test/setup-dom.ts'],
    // 20s → 60s（2026-09-29）：本套件有一批**真 git / 真文件系统子进程**的用例，
    // 在 8 核满载（~650 文件并发）下 I/O 争用会把健康用例顶到 20s 以上 —— 实测同一
    // 次全量里 changeTracker / WorktreeService / shadowGit / messageStore 的十来条
    // 用例**精确**卡在超时线上（20.0s / 30.0s），而它们隔离运行都是秒级到数十秒。
    // 超时不削弱断言强度（退化实现照样会红），只是不再把「机器忙」误判成「代码坏」。
    testTimeout: 60_000,
    // fakeTimers.toFake 显式钉死 = 升级前（vitest 2）的接管面。
    //
    // vitest 3 起默认 toFake 扩到了「所有可用定时器 API」，比 vitest 2 多接管两项：
    //   · performance.now —— 基线返回**真实**时钟（实测 delta≈0.29ms），升级后跟随
    //     虚拟时钟（推进 1000ms 即 delta=1000）。SessionPage 的滚动定位事务全靠
    //     performance.now 算飞行窗口 / 静默期（JUMP_FLIGHT_MS、VIEW_ANCHOR_QUIET_MS），
    //     被冻结后「推进时间」不再产生真实时间差，定位几何断言整片假红。
    //   · requestAnimationFrame / cancelAnimationFrame —— 基线在 jsdom 下**不**接管
    //     （实测 replaced 列表不含它们），升级后接管，rAF 驱动的贴底跟随/续载节奏随之改变。
    // 两者叠加即 questionJump / forkBack 两个文件在升级后假红、回退 vitest 2 即转绿的根因。
    //
    // 故显式列出基线清单还原语义（vitest 官方 migration 推荐的「保持旧行为」写法），
    // 而不是逐个改测试去迁就新的虚拟时钟 —— 那会把「真实时间流逝」这一被测前提改掉。
    fakeTimers: {
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date'],
    },
  },
});
