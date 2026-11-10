# 官网定价页 fixtures

`pricing-check` 巡检的解析层回归夹具：5 家厂商**真实抓取**的最终页快照 + 3 个结构突变
片段。解析器 `src/main/usage/pricingPages.ts` 是纯函数，只吃这里的字符串；测试
`src/main/usage/pricingPages.test.ts` 用它们钉住 §1.1 的实测结构与数值。

## 文件

| 文件 | 来源 | 说明 |
|---|---|---|
| `kimi.html` | `https://platform.kimi.com/docs/pricing/chat` | 整页；价格在 `<template data-mint="manifest">` 的 `columns:[`/`rows:[[` 里（页面 `<table>` 数为 0） |
| `deepseek.md` | `https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md` | 转置表；6 行价格 × 2 模型，指标单元格含 `百万tokens输入 / （缓存命中）` |
| `minimax.md` | `https://platform.minimaxi.com/docs/pricing/overview.md` | 302 → `platform.minimax.cn`；基础表 + `> [tab] 标准` + `> [tab] 优先` |
| `zhipu.md` | `https://docs.bigmodel.cn/cn/guide/start/pricing.md` | 5 张价格表 44 行；2 张在 `> [accordion]` 引用块内 |
| `volc.md` | `https://docs.volcengine.com/docs/zh/ark/model-pricing.md` | 只取 `## 在线推理（常规）` 段：31 行（含 2 行「调整前价格」声明跳过） |
| `mutations/zhipu-unit.md` | `zhipu.md` | 折叠表表头 `元/百万 Tokens` → `元/千 Tokens`（其它表保留原单位，身份断言仍通过） |
| `mutations/volc-drop-offpeak.md` | `volc.md` | 删除 `deepseek-v4-1-flash` 的高峰行 → 峰谷对不闭合 |
| `mutations/kimi-drop-rows.md` | `kimi.html` | 删除 K3 表 `kimi-k3` 一行；剩 5 行仍 > `minRows=3` |
| `expected.json` | 解析器实测输出 | 每源完整 `rows`/`accounting`/`warnings` + 突变期望（`stale` + reason） |
| `manifest.json` | 抓取记录 | url / finalUrl / httpStatus / bytes / sha256 / fetchedAt / UA / 脱敏审查 |

`manifest.json` 里的 `bytes`/`sha256` 必须与磁盘一致；`expected.json` 只放**行为期望**，
不放原始页正文。

## 刷新命令

```bash
cd test/fixtures/pricing
UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
curl -sSL --max-time 30 -A "$UA" -o kimi.html     https://platform.kimi.com/docs/pricing/chat
curl -sSL --max-time 30 -A "$UA" -o deepseek.md   https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md
curl -sSL --max-time 30 -A "$UA" -o minimax.md    https://platform.minimaxi.com/docs/pricing/overview.md   # 跟随 302
curl -sSL --max-time 30 -A "$UA" -o zhipu.md      https://docs.bigmodel.cn/cn/guide/start/pricing.md
curl -sSL --max-time 30 -A "$UA" -o volc.md       https://docs.volcengine.com/docs/zh/ark/model-pricing.md
```

突变片段从对应原页**手工派生**（保持其余字节不变），不要整页重抓后再拼。刷新后：

1. 重算 `manifest.json` 的 `bytes`/`sha256`（`sha256sum *`）；
2. 先看 `npx vitest run src/main/usage/pricingPages.test.ts` 的 diff，**判断是页面真的变了，
   还是解析器漏了**，再决定改代码还是刷新 `expected.json`；
3. 只有确认新行为正确时才更新 `expected.json`，并在 `manifest.json` 的 `fetchedAt` 记录日期。

## 刷新协议

- **先看 diff 再决定**：不要为了让测试变绿直接改 `expected.json`。价格变化是产品事实
  （应进报告 drift），结构变化才需要改解析器/刷新快照。
- **身份断言优先**：5 家的 `identity` 全命中才算「还是这一页」。HTTP 200 不是成功证据
  （Kimi 的假 200 会跳到别的文档）。
- **单位是硬断言**：价格列表头/金额单元格必须是 `元/百万`（MTok）口径；改成 `元/千`
  必须 `structure` stale，否则会出 1000 倍假价。
- **账目守恒**：`数据行数 === 解析行数 + 声明跳过行数`；每张价格形状表都必须被消费或
  声明忽略。`minRows` 只是 sanity floor。
- **结构下限**（`§1.1` 实测值的锚点）：Kimi 6 行 / DeepSeek 6 行 / MiniMax 5 行 /
  智谱 44 行 / 火山 31 行。删整表或删行会落到下限以下 → `structure` stale。
- **业务不变量只警告**：DeepSeek 空闲应为高峰一半、MiniMax 优先应为标准 1.5 倍；不满足
  只进 `warnings[]`，不把整源判 stale。

## 脱敏

页面均为公开定价文档，不含 Cookie、Authorization、账号 ID、内网地址或用户数据。
`manifest.json` 记录了本轮人工脱敏审查结论；重新抓取后需再审查一次。
