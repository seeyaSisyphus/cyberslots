---
name: test-diagnostics
description: 只读分析 CyberSlots Dev Harness 运行产物：错误签名、日志 ACK、raw IPC p50/p95/p99、跨运行趋势、截图、性能摘要和保守 flaky 嫌疑。用户排查测试失败、性能回退、日志缺失或重复运行不稳定时使用。
---

# Test Diagnostics 只读分析

## 怎么跑

```bash
node scripts/harness/analyze.mjs --run <runId>
node scripts/harness/analyze.mjs --selftest
npm run dev:test:selftest
```

分析器位于 `scripts/harness/analyze.mjs`，只读 `.dev/test-runs/<runId>/`，按需生成 `timeline.jsonl` 和 `perf-summary.json`。性能/事故日志的既有分析真源是 `src/main/system/perfLogAnalysis.ts`，不要把窗口聚合值当作原始样本。

## 检查顺序

1. **先读 manifest**：profile、bootId、OS、Electron、Node、dpr、zoom、visibility、CS_LOG_LEVEL、perfStrict、degradedStreams 和 blind。环境签名不同的 run 不直接比较性能。
2. **验证证据可用性**：所有 JSONL 逐行可解析；坏行进入 `badLines`，不得静默忽略。`mobile: unavailable` 表示未观测，不是通过。
3. **看错误**：`errors.ndjson` 的签名已去 ANSI、路径、UUID、hex 和毫秒；`expected:true` 是负向测试，不计入未预期失败。`errorEvidence:no-errors` 表示空文件且证据完整，`missing` 才表示证据缺失；`runOk:false` 时看累计 `failureReasons/failedActions`，不要被后续成功的 `logs:flush` 和 `lastActionOk:true` 误导。`clean-exit` 不算产品崩溃。
4. **看真实 IPC 分布**：`perf-summary.json` 的分位来自每通道 raw ms ring，不用 5 分钟窗口、2 幂分桶或被节流的 `ipc slow` warn 替代。`CS_PERF_STRICT=1` 只表示 payload 卫生探针，且会改变运行时语义，单列 `strictViolations`。
5. **看 ACK 与盲区**：renderer ACK 必须区分 accepted/written/filtered/dropped/failed；`accepted=0` 且预期有日志才是硬失败。 accepted≠written 不自动等于故障。未 attach 的 popup/pet/notify 按 blind 处理。
6. **看现场**：`artifacts/*.png`、`actions.ndjson`、日志分片引用和进程退出核验。截图与正文不要外发；分析输出只引用路径。

## Flaky 归因

只有同 profile、同场景、同环境签名、同窗口状态的至少三次可比运行才允许给出 `suspect`。不同结果只说明值得检查环境与产物；一致结果也保持 `inconclusive`，不能据此证明稳定。禁止仅凭同 SHA 两次结果不同就判 flaky。

## 性能判读

- 优先使用同环境 `history.jsonl` 的趋势和场景基线；单次 p99 不直接定罪。
- 短 run 缺 `perf.main window` 或 `perf.renderer window` 时标 `insufficient-samples`。
- `sessionMessagesTail` 读内存不能证明落盘；落盘结论必须来自 `/session/settle` 或真实写链/ACK。
- `layoutLintCore` 覆盖 D3/D4/A1/A3/A4/A5/A6；A1 仅对显式 `data-column-shell` / `data-scroll-pair` 锚点判定，隐藏页或非 dpr=1/zoom=1 标 blind。
