# BP-ENG-042：无界累积缓冲 `slice` 出尾行长期驻留，V8 父串钉住整份历史致堆 OOM

- **症状**：主进程堆在 1–2 分钟内从数百 MB 阶梯式涨到 3 GB 后 V8 OOM 崩溃（`Mark-Compact ... last resort` + `CALL_AND_RETRY_LAST`），而消息库常驻对象总量只有百 MB 级、`external` 也只有几十 MB —— 增长全在被钉住、GC 无法回收的 JS 大字符串里。
- **域**：engine（子代理过程流 / 流式尾行缓冲）。
- **相关**：`BP-ENG-036`（流式每条 delta 对累计全文做前缀比对 / 整串 `trim`，`ConsString` 反复平坦化成 O(L²)）—— 同属「V8 字符串与累加器」族，但根因不同：036 是 CPU 与临时分配，本模式是**父串保留导致的内存不可回收**。`BP-ENG-037`（终态转录 / 入参与结果正文随 adapter 生命期常驻）是另一条独立的驻留链。

## 根因

```ts
card.textBuf += text;                                  // 无界累加
const line = lastLine(card.textBuf.slice(-8192));      // 强制把整份累加扁平化
card.tail.push(line);                                  // 长期驻留
```

V8 的 `slice()` 常返回 `SlicedString`（或经 `split` / `trim` 派生的字符串）**引用父串**。于是每条只显示几十字节的尾行，都各自钉住「当时那一刻」的整份扁平化 `textBuf`：

- 40 条 tail = 40 代父串，体积随累加线性增长；
- 非 ASCII 内容让 `textBuf` 升格为 UTF-16（双字节），父串体量翻倍；
- 大字符串落 `large_object_space`，常规 GC 周期回收不掉。

同版本 Electron 实测：7 张卡累计仅 35 MB 输入、`textBuf` 早已出作用域、强制 GC 后仍驻留 **1704.56 MB**（`large_object_space` 1702.4 MB）；把返回行先剥离父串，同数据只占 **12.26 MB**。逼近现场量级（61.25 MB）12.2s 内复现同款 OOM。

## 正确写法

```ts
// ① 全文只给终态兜底用：只 push、不切、不扁平化
card.fallbackChunks.push(text);

// ② 进度行只读有界滚动窗口（入参先尾段裁剪 + 剥离父串）
card.progressLineBuf = appendBoundedTailWindow(card.progressLineBuf, text, MAX_LINE_TAIL);
const line = cutDetachedText(lastLine(card.progressLineBuf), DISPLAY_MAX);

// ③ 终态按需 join 一次，用完立即清空数组
const summary = needed ? card.fallbackChunks.join('').trim() : undefined;
card.fallbackChunks = [];
```

- `detachDisplayText` 按码元分块用 `String.fromCharCode` 重建：**不劈代理对**，也**不像 UTF-8 编解码那样把孤立代理项改成 U+FFFD**（契约 456 的代理对安全是「切得对」，本模式是「存得轻」，两者都要）。
- 不要用 `(' ' + s).slice(1)` 之类的技巧「指望」V8 扁平化 —— 结果仍可能是带新 parent 的 `SlicedString`，不能作为契约级保证。

## 守卫 / 回归锚点

- 共享原语：`src/shared/text.ts` 的 `detachDisplayText` / `cutDetachedText` / `appendBoundedTailWindow`（契约 778）。
- 判别力用例：`src/main/engine/subagentStream.test.ts` 的 `--expose-gc` 子进程堆探针 —— `detachDisplayText` 退化为恒等返回时 120 条 200 字切片会超阈值转红。
- 同型改写覆盖：`src/main/engine/claude/claudeSubagents.ts` 与 `src/main/engine/codex/codexSubagents.ts` 均把 `textBuf` 拆成 `fallbackChunks` + `progressLineBuf`。

## 排查口诀

**「只要一条字符串是从更大的串里切出来、又要活很久，就先剥离父串再存 —— 否则你保存的不是这一行，是它出生那一刻的全部历史。」**
