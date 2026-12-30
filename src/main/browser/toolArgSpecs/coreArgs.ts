/**
 * toolArgSpecs/coreArgs —— 核心内置工具的审计面摘要（纯 L0，从 policyCoreSchemas.ts 迁出）。
 */

import { pathBaseName } from "@shared/remote";
import { truncate } from "@shared/text";

import { L, mainLang } from "../../i18n";
import { BUDGET } from "../budget";
import { formatClickSummaryPrefix } from "../inputClickOptions";

/** 动作目标摘要：uid 或 selector（uid 优先，与执行语义一致）。 */
export function formatTarget(args: Record<string, unknown>): string {
  if (typeof args.uid === "number") return `uid=${args.uid}`;
  if (typeof args.selector === "string" && args.selector) return args.selector;
  return L("(无目标)", "(no target)");
}

/** 核心内置工具的审计面摘要。 */
export function summarizeCoreToolArgs(
  tool: string,
  args: Record<string, unknown>,
): string | undefined {
  const target = formatTarget(args);
  switch (tool) {
    case "snapshot": {
      const bits: string[] = [];
      if (typeof args.depth === "number") bits.push(`depth=${args.depth}`);
      if (typeof args.target === "number")
        bits.push(`target=uid${args.target}`);
      if (typeof args.selector === "string" && args.selector.trim())
        bits.push(`selector=${truncate(args.selector.trim(), 60, mainLang())}`);
      if (typeof args.offset === "number" && args.offset > 0)
        bits.push(`offset=${args.offset}`);
      if (typeof args.maxChars === "number")
        bits.push(`maxChars=${args.maxChars}`);
      if (args.interestingOnly === false) bits.push(L("全量", "full"));
      if (args.boxes === true) bits.push("boxes");
      const joined = bits.join(" ");
      return L(
        `快照${bits.length ? `（${joined}）` : ""}`,
        `Snapshot${bits.length ? ` (${joined})` : ""}`,
      );
    }
    case "find": {
      const len = typeof args.query === "string" ? args.query.length : 0;
      return L(
        `查找${args.regex === true ? "正则" : "文本"}（${len} 字符）`,
        `Find ${args.regex === true ? "regex" : "text"} (${len} chars)`,
      );
    }
    case "extract_content":
      return typeof args.selector === "string" && args.selector
        ? L(
            `抽取正文（selector ${truncate(args.selector, 120, mainLang())}）`,
            `Extract content (selector ${truncate(args.selector, 120, mainLang())})`,
          )
        : L("抽取页面正文", "Extract page content");
    case "click": {
      const repBadge =
        typeof args.repeat === "number" && args.repeat > 1
          ? L(` [连点 ×${args.repeat}]`, ` [repeat ×${args.repeat}]`)
          : "";
      return `${formatClickSummaryPrefix("click", args)} ${target}${repBadge}`;
    }
    case "fill": {
      const len = typeof args.value === "string" ? args.value.length : 0;
      return L(`输入 ${target}（${len} 字符）`, `Fill ${target} (${len} chars)`);
    }
    case "fill_form": {
      const fields = Array.isArray(args.fields) ? args.fields : [];
      const targets = fields
        .slice(0, 3)
        .map((f) => formatTarget((f ?? {}) as Record<string, unknown>))
        .join(", ");
      const more = fields.length > 3 ? L(" 等", ", ...") : "";
      return L(
        `批量填写 ${fields.length} 个字段（${targets}${more}）`,
        `Fill form (${fields.length} fields: ${targets}${more})`,
      );
    }
    case "scroll_page": {
      const dir = String(args.direction ?? "down");
      const amt = typeof args.amount === "number" ? args.amount : 600;
      return typeof args.selector === "string" && args.selector.trim()
        ? L(
            `滚动内层容器 ${truncate(args.selector, 80, mainLang())} ${dir} ${amt}px`,
            `Scroll container ${truncate(args.selector, 80, mainLang())} ${dir} ${amt}px`,
          )
        : L(`滚动 ${dir} ${amt}px`, `Scroll ${dir} ${amt}px`);
    }
    case "go_back":
      return L("后退", "Go back");
    case "go_forward":
      return L("前进", "Go forward");
    case "show_page": {
      const pid = typeof args.pageId === "string" ? args.pageId : L("(无效)", "(invalid)");
      return L(`置前台标签页 pageId=${pid}`, `Focus tab pageId=${pid}`);
    }
    case "set_viewport":
      return L(
        `设置视口 ${typeof args.width === "number" ? args.width : "?"}x${typeof args.height === "number" ? args.height : "?"}${args.mobile === true ? " (mobile)" : ""}`,
        `Set viewport ${typeof args.width === "number" ? args.width : "?"}x${typeof args.height === "number" ? args.height : "?"}${args.mobile === true ? " (mobile)" : ""}`,
      );
    case "close_page": {
      const pid = typeof args.pageId === "string" ? args.pageId : L("(无效)", "(invalid)");
      return L(`关闭标签页 pageId=${pid}`, `Close tab pageId=${pid}`);
    }
    case "wait_for": {
      const waitTarget =
        typeof args.selector === "string" && args.selector
          ? args.selector
          : typeof args.text === "string"
            ? L(`文本（${args.text.length} 字符）`, `text (${args.text.length} chars)`)
            : L("(无目标)", "(no target)");
      const st = typeof args.state === "string" ? args.state : "visible";
      return L(`等待 ${waitTarget} (${st})`, `Wait for ${waitTarget} (${st})`);
    }
    case "click_at": {
      const sel = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
      return sel
        ? `${formatClickSummaryPrefix("click_at", args, sel)} ${sel}`
        : `${formatClickSummaryPrefix("click_at", args)} (${typeof args.x === "number" ? args.x : "?"},${typeof args.y === "number" ? args.y : "?"})`;
    }
    case "hover":
      return L(`悬停 ${target}`, `Hover ${target}`);
    case "press_key": {
      const k = typeof args.keys === "string" ? args.keys : L("(无按键)", "(no key)");
      return L(`按键 ${k}`, `Press key ${k}`);
    }
    case "upload_file": {
      if (args.clear === true) {
        return L(
          `清空上传文件 → ${formatTarget(args)}`,
          `Clear uploaded files -> ${formatTarget(args)}`,
        );
      }
      if (typeof args.contentBase64 === "string") {
        return L(
          `上传内联文件（${args.contentBase64.length} base64 字符）→ ${formatTarget(args)}`,
          `Upload inline file (${args.contentBase64.length} base64 chars) -> ${formatTarget(args)}`,
        );
      }
      const len = typeof args.path === "string" ? args.path.length : 0;
      return L(
        `上传文件（${len} 字符路径）→ ${formatTarget(args)}`,
        `Upload file (${len}-char path) -> ${formatTarget(args)}`,
      );
    }
    case "scroll_to_text": {
      const len = typeof args.text === "string" ? args.text.length : 0;
      return L(`滚动到文本（${len} 字符）`, `Scroll to text (${len} chars)`);
    }
    case "evaluate_script": {
      if (args.mode === "dom-probe") {
        return L("页面诊断（dom-probe）", "Inspect page (dom-probe)");
      }
      if (typeof args.scriptPath === "string" && args.scriptPath.trim()) {
        return L(
          `执行脚本文件（${args.scriptPath.length} 字符路径）`,
          `Evaluate script file (${args.scriptPath.length}-char path)`,
        );
      }
      const len = typeof args.script === "string" ? args.script.length : 0;
      return L(`执行脚本（${len} 字符）`, `Evaluate script (${len} chars)`);
    }
    case "get_console_errors":
      return L("读取 console 错误摘要", "Read console error summary");
    case "get_network_errors":
      return L("读取网络错误摘要", "Read network error summary");
    case "clear_console":
      return L(
        `清空调试缓冲（${typeof args.target === "string" ? args.target : "all"}）`,
        `Clear debug buffer (${typeof args.target === "string" ? args.target : "all"})`,
      );
    case "get_console": {
      const limit =
        typeof args.limit === "number"
          ? args.limit
          : BUDGET.devtoolsDefaultLimit;
      return L(
        `读取 console 缓冲（最近 ${limit} 条）`,
        `Read console buffer (last ${limit})`,
      );
    }
    case "get_network": {
      const limit =
        typeof args.limit === "number"
          ? args.limit
          : BUDGET.devtoolsDefaultLimit;
      const flags = [
        args.includeBody === true ? (mainLang() === "en" ? "with body" : "含 body") : "",
        args.includeShape === true ? "shape" : "",
        typeof args.requestId === "string" && args.requestId.trim() ? `id=${args.requestId.trim()}` : "",
        typeof args.responseFilePath === "string" && args.responseFilePath.trim()
          ? `save=${pathBaseName(args.responseFilePath.trim())}`
          : "",
      ].filter(Boolean);
      const zhSuffix = flags.length ? `，${flags.join("，")}` : "";
      const enSuffix = flags.length ? `, ${flags.join(", ")}` : "";
      return L(
        `读取 network 缓冲（最近 ${limit} 条${zhSuffix}）`,
        `Read network buffer (last ${limit}${enSuffix})`,
      );
    }
    case "list_mocks":
      return L("列出 Mock 路由", "List mock routes");
    case "set_mock_enabled": {
      const id = String(args.ruleId ?? L("(无效)", "(invalid)"));
      return args.releasePending === true && args.enabled === undefined
        ? L(`放行挂起的 Mock 响应 ${id}`, `Release pending mock responses ${id}`)
        : args.enabled === true
          ? L(`启用 Mock 规则 ${id}`, `Enable mock rule ${id}`)
          : L(`暂停 Mock 规则 ${id}`, `Pause mock rule ${id}`);
    }
    case "clear_mocks":
      return args.ruleId
        ? L(`删除 Mock 规则 ${String(args.ruleId)}`, `Remove mock rule ${String(args.ruleId)}`)
        : L("清除全部 Mock 路由", "Clear all mock routes");
    case "list_pages":
      return L("列出标签页", "List tabs");
    case "select_page": {
      const pid = typeof args.pageId === "string" ? args.pageId : L("(无效)", "(invalid)");
      return L(`切换标签页 pageId=${pid}`, `Select tab pageId=${pid}`);
    }
    case "downloads": {
      const action = typeof args.action === "string" ? args.action : "list";
      const id = typeof args.id === "string" && args.id.trim() ? args.id.trim() : "";
      if (action === "read") {
        return L(
          `读取下载文件内容（id=${id || "?"}，≤8KB 脱敏文本）`,
          `Read downloaded file contents (id=${id || "?"}, <=8KB redacted text)`,
        );
      }
      if (action === "verify") {
        return L(`校验下载文件（id=${id || "?"}）`, `Verify downloaded file (id=${id || "?"})`);
      }
      if (action === "wait") {
        return id
          ? L(`等待下载完成（id=${id}）`, `Wait for download (id=${id})`)
          : L("等待下一次下载完成（next）", "Wait for next download (next)");
      }
      return L("列出下载记录", "List downloads");
    }
    default:
      return undefined;
  }
}
