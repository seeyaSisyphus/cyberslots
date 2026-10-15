---
name: browser-computer-errors
description: 扫描 CyberSlots 内置浏览器（browser use）与电脑控制（computer use）工具层的报错日志，聚合去重输出错误签名、次数与最近样本，统一排查这两个模块的故障。当用户要查看、扫描或统计浏览器控制/电脑控制的报错、工具执行失败、Chrome 启动失败、侧车编译失败时使用。
---

# browser/computer 工具层错误扫描

## 何时使用

用户想统一查看、集中排查内置浏览器（browser use）或电脑控制（computer use）模块的报错：
工具执行失败、Chrome 启动/退出/CDP 接管异常、C# 侧车编译或通信失败、面板调用报错、
审批超时等。本 skill 纯只读扫描已有日志，不改任何代码、不写任何文件。

## 怎么跑

扫描脚本 scan.mjs 与本 SKILL.md 同目录。先确定本 skill 目录的绝对路径（即你读到
的这份 SKILL.md 所在目录），再执行：

    node <本skill目录>/scan.mjs [--dir <数据目录或logs目录>] [--days N] [--all] [--json] [--samples N]

参数：

| 参数 | 说明 |
| --- | --- |
| --dir | 显式指定数据目录（或其下的 logs 目录）；缺省自动探测 |
| --days N | 只扫最近 N 天（默认 7） |
| --all | 扫描保留期内全部日志 |
| --json | 输出结构化 JSON；缺省输出人读汇总 |
| --samples N | 每类错误保留的最近样本数（默认 3） |

数据目录自动探测顺序（与主进程 dataDir.ts 对齐；userData 根目录按平台分流：
Windows 为 %APPDATA%，Linux 为 $XDG_CONFIG_HOME（缺省 ~/.config），macOS 为
~/Library/Application Support）：

1. <userData根>/CyberSlots/data-path.json 指针文件（打包版切换过数据目录时）
2. <userData根>/CyberSlots/logs（默认数据目录）
3. 当前工作目录旁的 .data-path.json 指针（开发态）
4. 当前工作目录/logs

## 匹配规则（脚本已内置，供理解输出）

- 模块日志：scope 为 browser / browser.host / computer / computer.host 之一，且
  level 为 warn 或 error，或 data.ok 为 false（工具执行失败记在 info 级，
  必须看 ok 标志，只筛 level=error 会漏掉大多数失败）。
- ipc 逃逸：scope 为 ipc 且 level 为 error 且 channel 以 browser: 或 computer:
  开头（设置页/面板 IPC handler 抛错由 ipc.ts 统一包装记录，scope 不在四模块内）。

## 输出解读与汇报建议

输出按模块分组（browser 工具层 / 受管 Chrome 生命周期 / computer 工具层 /
桌面侧车生命周期 / ipc 逃逸），组内按「错误签名」去重聚合计数，每类带首末时间
与最近样本（时间、工具名、错误文本）。汇报时：

- 次数高且持续到最近的排前面，给出排查方向（对照源码 src/main/browser/ 与
  src/main/computer/ 对应实现）。
- 样本里 tool 字段为空的是生命周期类日志（Chrome 启动/退出、侧车编译等），
  不属于某次工具调用。

## 盲区（如实告知用户）

- 主进程日志仅保留 14 天（logger 的 sweepOldShards 按天清理），更早的查不到；
  需要长期回溯时另行归档 logs 目录。
- 部分校验类失败只作为工具返回值返回给引擎，可能未落日志。
- 渲染层无 browser/computer 专属 scope；面板 UI 自身崩溃记录在 renderer 日志
  的 scope=ui.error，不在本扫描范围。
