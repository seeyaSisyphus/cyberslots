# 十、验证方式

- 运行验证统一用 ComputerUse 子代理真机操作 dev 窗口（electron.exe），要求逐项截图 + 异常逐字记录
- 协议级疑问先写探针脚本定案（scripts/ 下已有范例），不要靠猜
- E2E 涉及真实模型调用：MiniMax-M3 与 kimi-for-coding 均已验证可用（key 在 .dev/secrets.json）
- 引擎测试注意：kimi 回复可能 20 秒内完成，测队列/steer 需用长任务（如写多文件）

> [← 返回总览](index.md)
