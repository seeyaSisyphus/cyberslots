/**
 * netShape — 请求/响应体的**结构摘要**（只出键名与类型，**永不输出值**）。
 *
 * 实现已下沉至 `@shared/webBrowser`（满足 `check-deps` D8 browser ⇄ webbrowser 边界，
 * 双模块共享零值结构摘要单一真源）；本文件保留导出以兼容现有 `webbrowser` 引用面。
 */

export { shapeOf } from '@shared/webBrowser';
