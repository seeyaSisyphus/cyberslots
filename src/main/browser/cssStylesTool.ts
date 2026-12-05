/**
 * cssStylesTool —— `get_css_styles` 工具实现（CSS 级联、覆盖判定与计算样式检查）。
 * 通过 CDP `DOM.pushNodesByBackendIdsToFrontend` + `CSS.getMatchedStylesForNode`
 * + `CSS.getComputedStyleForNode` 检查指定 `uid` 元素的匹配规则、内联样式、
 * 继承链、伪元素、keyframes、at-rule 包装层级（`@media`/`@layer`/`@container`/
 * `@supports`/`@scope`/nesting）以及 `[overloaded]`/`[invalid]`/`[disabled]` 状态。
 */

import type { CDPSession, Page } from "playwright-core";

import { L } from "../i18n";
import { redactUrlForTool } from "../util/urlRedact";
import type { PageRef } from "./pageRef";
import type { BrowserToolDef } from "./policy";
import { PAGE_ID_GUARD_PROP } from "./policyCoreSchemas";
import { textResult, type PageToolResult } from "./toolResult";

export const DEFAULT_CSS_PAGE_SIZE = 150;
export const MAX_CSS_PAGE_SIZE = 500;
const MAX_CSS_VALUE_CHARS = 240;

export const GET_CSS_STYLES_TOOL_DEF: BrowserToolDef = {
  name: "get_css_styles",
  tier: "read",
  description:
    "Inspect matched/overloaded CSS cascade rules, @media/@layer/@container, inline/inherited/pseudo styles, and computed summary for a snapshot uid.",
  inputSchema: {
    type: "object",
    properties: {
      pageId: PAGE_ID_GUARD_PROP,
      uid: {
        type: "number",
        description: "Snapshot element uid.",
      },
      pageSize: {
        type: "number",
        description: "Lines per page (1-500, default 150).",
      },
      pageIdx: {
        type: "number",
        description: "0-based page index (default 0).",
      },
    },
    required: ["uid"],
    additionalProperties: false,
  },
};

export function validateCssStylesArgs(args: Record<string, unknown>): string | undefined {
  if (typeof args.uid !== "number" || !Number.isInteger(args.uid) || args.uid < 1) {
    return L("get_css_styles 需要有效的正整数 uid 参数", "get_css_styles requires a valid positive integer uid");
  }
  if (
    args.pageSize !== undefined &&
    (typeof args.pageSize !== "number" ||
      !Number.isInteger(args.pageSize) ||
      args.pageSize < 1 ||
      args.pageSize > MAX_CSS_PAGE_SIZE)
  ) {
    return L(`pageSize 需为 1-${MAX_CSS_PAGE_SIZE} 的整数`, `pageSize must be an integer between 1 and ${MAX_CSS_PAGE_SIZE}`);
  }
  if (
    args.pageIdx !== undefined &&
    (typeof args.pageIdx !== "number" || !Number.isInteger(args.pageIdx) || args.pageIdx < 0)
  ) {
    return L("pageIdx 需为非负整数", "pageIdx must be a non-negative integer");
  }
  return undefined;
}

export function summarizeCssStylesArgs(args: Record<string, unknown>): string {
  const uid = typeof args.uid === "number" ? `uid=${args.uid}` : "";
  const pageIdx = typeof args.pageIdx === "number" && args.pageIdx > 0 ? ` page=${args.pageIdx}` : "";
  return `${uid}${pageIdx}`.trim();
}

const INHERITED_CSS_PREFIXES = [
  "font",
  "text-",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "word-break",
  "word-wrap",
  "overflow-wrap",
  "white-space",
  "color",
  "visibility",
  "cursor",
  "direction",
  "writing-mode",
  "list-style",
  "quotes",
  "pointer-events",
  "user-select",
  "caret-color",
  "accent-color",
  "tab-size",
  "hyphens",
  "orphans",
  "widows",
  "border-collapse",
  "border-spacing",
  "caption-side",
  "empty-cells",
  "speak",
  "image-rendering",
  "-webkit-font-smoothing",
  "-webkit-text-",
];

const KEY_COMPUTED_PROPERTIES = [
  "display",
  "position",
  "box-sizing",
  "width",
  "height",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "flex-direction",
  "justify-content",
  "align-items",
  "gap",
  "grid-template-columns",
  "grid-template-rows",
  "overflow-x",
  "overflow-y",
  "visibility",
  "opacity",
  "z-index",
  "pointer-events",
  "color",
  "background-color",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "transform",
];

function isInheritedProperty(name: string): boolean {
  if (name.startsWith("--")) return true;
  return INHERITED_CSS_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix));
}

function truncateCssValue(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_CSS_VALUE_CHARS) return compact;
  return `${compact.slice(0, MAX_CSS_VALUE_CHARS)}...(${compact.length} chars)`;
}

export interface SourceRange {
  startLine: number;
  startColumn: number;
  endLine?: number;
  endColumn?: number;
}

export interface CssProperty {
  name: string;
  value: string;
  important?: boolean;
  implicit?: boolean;
  text?: string;
  parsedOk?: boolean;
  disabled?: boolean;
  range?: SourceRange;
  longhandProperties?: CssProperty[];
}

export interface CssStyle {
  styleSheetId?: string;
  cssProperties: CssProperty[];
  range?: SourceRange;
}

export interface CssRule {
  styleSheetId?: string;
  selectorList: {
    text?: string;
    range?: SourceRange;
    selectors?: Array<{ text: string }>;
  };
  nestingSelectors?: string[];
  origin: string;
  style: CssStyle;
  media?: Array<{ text?: string }>;
  containerQueries?: Array<{ text?: string; name?: string }>;
  supports?: Array<{ text?: string }>;
  layers?: Array<{ text?: string }>;
  scopes?: Array<{ text?: string }>;
  ruleTypes?: string[];
}

export interface RuleMatch {
  rule: CssRule;
  matchingSelectors: number[];
}

export interface StyleSheetHeader {
  styleSheetId: string;
  sourceURL: string;
  isInline?: boolean;
  isConstructed?: boolean;
}

export interface MatchedStylesResult {
  inlineStyle?: CssStyle;
  attributesStyle?: CssStyle;
  matchedCSSRules?: RuleMatch[];
  pseudoElements?: Array<{
    pseudoType: string;
    pseudoIdentifier?: string;
    matches: RuleMatch[];
  }>;
  inherited?: Array<{
    inlineStyle?: CssStyle;
    matchedCSSRules?: RuleMatch[];
  }>;
  cssKeyframesRules?: Array<{
    animationName: { text: string };
    keyframes: Array<{ keyText: { text: string }; style: CssStyle }>;
  }>;
}

export interface ComputedStyleProperty {
  name: string;
  value: string;
}

interface WinnerState {
  normal: boolean;
  important: boolean;
}

function effectiveProps(style: CssStyle | undefined, inheritedOnly = false): CssProperty[] {
  if (!style?.cssProperties) return [];
  return style.cssProperties.filter((prop) => {
    if (!prop.name) return false;
    if (prop.implicit && prop.disabled !== true) return false;
    if (inheritedOnly && !isInheritedProperty(prop.name)) return false;
    return true;
  });
}

function expandOverriddenNames(prop: CssProperty): string[] {
  const names = [prop.name];
  if (Array.isArray(prop.longhandProperties)) {
    for (const lh of prop.longhandProperties) {
      if (lh.name && !names.includes(lh.name)) names.push(lh.name);
    }
  }
  return names;
}

function propOverloaded(prop: CssProperty, state: WinnerState): boolean {
  if (prop.parsedOk === false || prop.disabled) return false;
  if (prop.important) return state.important;
  return state.normal || state.important;
}

function recordWinner(
  winners: Map<string, WinnerState>,
  prop: CssProperty,
): void {
  if (prop.parsedOk === false || prop.disabled) return;
  for (const name of expandOverriddenNames(prop)) {
    const cur = winners.get(name) ?? { normal: false, important: false };
    if (prop.important) cur.important = true;
    else cur.normal = true;
    winners.set(name, cur);
  }
}

function computeOverloadedSet(
  orderedBlocks: CssProperty[][],
  uaBlockCount: number,
): WeakSet<CssProperty> {
  const winners = new Map<string, WinnerState>();
  const overloaded = new WeakSet<CssProperty>();

  // 1) !important 优先级：UA !important > 前序(!important inline/author/attributes)
  const regularCount = orderedBlocks.length - uaBlockCount;
  const uaBlocks = orderedBlocks.slice(regularCount);
  const nonUaBlocks = orderedBlocks.slice(0, regularCount);

  for (const props of [...uaBlocks, ...nonUaBlocks]) {
    for (let i = props.length - 1; i >= 0; i--) {
      const prop = props[i]!;
      if (!prop.important || prop.parsedOk === false || prop.disabled) continue;
      const state = winners.get(prop.name);
      if (state && propOverloaded(prop, state)) {
        overloaded.add(prop);
      } else if (prop.longhandProperties?.length) {
        const allOver = prop.longhandProperties.every((lh) => {
          const st = winners.get(lh.name);
          return st ? propOverloaded({ ...lh, important: true }, st) : false;
        });
        if (allOver) overloaded.add(prop);
      }
      recordWinner(winners, prop);
    }
  }

  // 2) 非 !important 优先级：inline > author rules > attributes > UA rules
  for (const props of orderedBlocks) {
    for (let i = props.length - 1; i >= 0; i--) {
      const prop = props[i]!;
      if (prop.important || prop.parsedOk === false || prop.disabled) continue;
      const state = winners.get(prop.name);
      if (state && propOverloaded(prop, state)) {
        overloaded.add(prop);
      } else if (prop.longhandProperties?.length) {
        const allOver = prop.longhandProperties.every((lh) => {
          const st = winners.get(lh.name);
          return st ? propOverloaded({ ...lh, important: false }, st) : false;
        });
        if (allOver) overloaded.add(prop);
      }
      recordWinner(winners, prop);
    }
  }
  return overloaded;
}

function formatPropertyLine(prop: CssProperty, overloaded: WeakSet<CssProperty>): string {
  const tags: string[] = [];
  if (prop.disabled) tags.push("[disabled]");
  if (prop.parsedOk === false) tags.push("[invalid]");
  if (overloaded.has(prop)) tags.push("[overloaded]");
  const suffix = prop.important ? " !important" : "";
  const flagStr = tags.length > 0 ? ` ${tags.join(" ")}` : "";
  return `${prop.name}: ${truncateCssValue(prop.value)}${suffix};${flagStr}`;
}

function formatSourceLocation(
  rule: CssRule,
  headers: Map<string, StyleSheetHeader>,
): string {
  if (rule.origin === "user-agent") return "user agent stylesheet";
  const header = rule.styleSheetId ? headers.get(rule.styleSheetId) : undefined;
  const line = (rule.selectorList?.range?.startLine ?? rule.style?.range?.startLine ?? 0) + 1;
  const col = (rule.selectorList?.range?.startColumn ?? rule.style?.range?.startColumn ?? 0) + 1;
  if (!header || !header.sourceURL) {
    if (rule.origin === "inspector") return `inspector:${line}:${col}`;
    if (header?.isInline) return `<style>:${line}:${col}`;
    if (header?.isConstructed) return `<CSSStyleSheet>:${line}:${col}`;
    return rule.styleSheetId ? `stylesheet#${rule.styleSheetId}:${line}:${col}` : `${rule.origin}`;
  }
  return `${redactUrlForTool(header.sourceURL)}:${line}:${col}`;
}

function collectRuleWrappers(rule: CssRule): string[] {
  const wrappers: string[] = [];
  if (Array.isArray(rule.ruleTypes) && rule.ruleTypes.length > 0) {
    let mediaIdx = 0;
    let containerIdx = 0;
    let supportsIdx = 0;
    let layerIdx = 0;
    let scopeIdx = 0;
    let startingIdx = 0;
    let nestingIdx = 0;
    for (const rt of rule.ruleTypes) {
      if (rt === "MediaRule") {
        const m = rule.media?.[mediaIdx++];
        if (m?.text) wrappers.push(`@media ${m.text}`);
      } else if (rt === "ContainerRule") {
        const c = rule.containerQueries?.[containerIdx++];
        if (c?.text) wrappers.push(`@container ${c.name ? `${c.name} ` : ""}${c.text}`);
      } else if (rt === "SupportsRule") {
        const s = rule.supports?.[supportsIdx++];
        if (s?.text) wrappers.push(`@supports ${s.text}`);
      } else if (rt === "LayerRule") {
        const l = rule.layers?.[layerIdx++];
        if (l?.text) wrappers.push(`@layer ${l.text}`);
      } else if (rt === "ScopeRule") {
        const sc = rule.scopes?.[scopeIdx++];
        if (sc?.text) wrappers.push(`@scope ${sc.text}`);
      } else if (rt === "StartingStyleRule") {
        startingIdx++;
        wrappers.push("@starting-style");
      } else if (rt === "StyleRule") {
        const sel = rule.nestingSelectors?.[nestingIdx++];
        if (sel) wrappers.push(sel);
      }
    }
  } else {
    if (rule.layers) {
      for (const l of rule.layers) if (l.text) wrappers.push(`@layer ${l.text}`);
    }
    if (rule.media) {
      for (const m of rule.media) if (m.text) wrappers.push(`@media ${m.text}`);
    }
    if (rule.containerQueries) {
      for (const c of rule.containerQueries) {
        if (c.text) wrappers.push(`@container ${c.name ? `${c.name} ` : ""}${c.text}`);
      }
    }
    if (rule.supports) {
      for (const s of rule.supports) if (s.text) wrappers.push(`@supports ${s.text}`);
    }
    if (rule.scopes) {
      for (const sc of rule.scopes) if (sc.text) wrappers.push(`@scope ${sc.text}`);
    }
    if (rule.nestingSelectors) {
      for (const sel of rule.nestingSelectors) if (sel) wrappers.push(sel);
    }
  }
  return wrappers.reverse();
}

function formatSelectorList(match: RuleMatch): string {
  const selectors = match.rule.selectorList?.selectors;
  if (!Array.isArray(selectors) || selectors.length === 0) {
    return match.rule.selectorList?.text || "*";
  }
  const matchedSet = new Set(match.matchingSelectors ?? []);
  return selectors
    .map((s, idx) => (matchedSet.has(idx) ? s.text : `${s.text} /* unmatched */`))
    .join(", ");
}

function appendRuleBlock(
  out: string[],
  match: RuleMatch,
  props: CssProperty[],
  overloaded: WeakSet<CssProperty>,
  headers: Map<string, StyleSheetHeader>,
  baseIndent: string,
): void {
  const wrappers = collectRuleWrappers(match.rule);
  let indent = baseIndent;
  for (const w of wrappers) {
    out.push(`${indent}${w} {`);
    indent += "  ";
  }
  const loc = formatSourceLocation(match.rule, headers);
  out.push(`${indent}${formatSelectorList(match)} { /* ${loc} */`);
  for (const prop of props) {
    out.push(`${indent}  ${formatPropertyLine(prop, overloaded)}`);
  }
  out.push(`${indent}}`);
  for (let i = wrappers.length - 1; i >= 0; i--) {
    out.push(`${baseIndent}${"  ".repeat(i)}}`);
  }
}

function sortRulesTopDown(matches: RuleMatch[] | undefined): RuleMatch[] {
  if (!Array.isArray(matches) || matches.length === 0) return [];
  // CDP matchedCSSRules 通常按级联从低到高排列；反转后顶部优先展示高优先级作者规则，底部展示 UA 规则。
  return matches.slice().reverse();
}

export function formatCssStylesOutput(args: {
  matched: MatchedStylesResult;
  computed?: ComputedStyleProperty[];
  headers: Map<string, StyleSheetHeader>;
  nodeLabel?: string;
}): string[] {
  const lines: string[] = [];
  if (args.nodeLabel) {
    lines.push(`Element: ${args.nodeLabel}`);
  }

  const matchedTopDown = sortRulesTopDown(args.matched.matchedCSSRules);
  const inlineProps = effectiveProps(args.matched.inlineStyle);
  const regularRules = matchedTopDown.filter((m) => m.rule.origin !== "user-agent");
  const uaRules = matchedTopDown.filter((m) => m.rule.origin === "user-agent");
  const attrProps = effectiveProps(args.matched.attributesStyle);

  const regularEntries = regularRules.map((match) => ({
    match,
    props: effectiveProps(match.rule.style),
  }));
  const uaEntries = uaRules.map((match) => ({
    match,
    props: effectiveProps(match.rule.style),
  }));

  const nonUaElementBlocks: CssProperty[][] = [
    inlineProps,
    ...regularEntries.map((e) => e.props),
    attrProps,
  ];
  const uaElementBlocks = uaEntries.map((e) => e.props);
  const elementOverloaded = computeOverloadedSet(
    [...nonUaElementBlocks, ...uaElementBlocks],
    uaElementBlocks.length,
  );

  // 已在本元素或更近祖先生效的可继承属性名：更远祖先上的同名属性在子元素侧视为 [overloaded]
  const settledInheritedNames = new Set<string>();
  for (const props of [...nonUaElementBlocks, ...uaElementBlocks]) {
    for (const p of props) {
      if (p.parsedOk !== false && !p.disabled) {
        for (const name of expandOverriddenNames(p)) settledInheritedNames.add(name);
      }
    }
  }

  if (inlineProps.length > 0) {
    lines.push("## Inline Style");
    lines.push("element.style {");
    for (const p of inlineProps) lines.push(`  ${formatPropertyLine(p, elementOverloaded)}`);
    lines.push("}");
  }

  const authorVisible = regularEntries.filter((e) => e.props.length > 0);
  const uaVisible = uaEntries.filter((e) => e.props.length > 0);
  if (authorVisible.length > 0 || uaVisible.length > 0) {
    lines.push("## Matched CSS Rules");
    for (const entry of authorVisible) {
      appendRuleBlock(lines, entry.match, entry.props, elementOverloaded, args.headers, "");
    }
    for (const entry of uaVisible) {
      appendRuleBlock(lines, entry.match, entry.props, elementOverloaded, args.headers, "");
    }
  }

  if (attrProps.length > 0) {
    lines.push("## Attributes Style");
    lines.push("element[attributes] {");
    for (const p of attrProps) lines.push(`  ${formatPropertyLine(p, elementOverloaded)}`);
    lines.push("}");
  }

  const inherited = args.matched.inherited ?? [];
  const inheritedSections: string[] = [];
  for (let i = 0; i < inherited.length; i++) {
    const anc = inherited[i]!;
    const ancInline = effectiveProps(anc.inlineStyle, true);
    const ancAllRules = sortRulesTopDown(anc.matchedCSSRules);
    const ancRegular = ancAllRules
      .filter((m) => m.rule.origin !== "user-agent")
      .map((match) => ({ match, props: effectiveProps(match.rule.style, true) }));
    const ancUa = ancAllRules
      .filter((m) => m.rule.origin === "user-agent")
      .map((match) => ({ match, props: effectiveProps(match.rule.style, true) }));

    const ancLocalBlocks = [
      ancInline,
      ...ancRegular.map((e) => e.props),
      ...ancUa.map((e) => e.props),
    ];
    const ancLocalOverloaded = computeOverloadedSet(ancLocalBlocks, ancUa.length);
    const ancOverloaded = new WeakSet<CssProperty>();
    const newWinnersThisAncestor = new Set<string>();
    for (const props of ancLocalBlocks) {
      for (const p of props) {
        if (ancLocalOverloaded.has(p) || settledInheritedNames.has(p.name)) {
          ancOverloaded.add(p);
        }
        if (p.parsedOk !== false && !p.disabled) {
          for (const name of expandOverriddenNames(p)) newWinnersThisAncestor.add(name);
        }
      }
    }
    for (const name of newWinnersThisAncestor) settledInheritedNames.add(name);

    const visibleAncRules = [...ancRegular, ...ancUa].filter((e) => e.props.length > 0);
    if (ancInline.length === 0 && visibleAncRules.length === 0) continue;
    inheritedSections.push(`### Inherited from ancestor #${i + 1}`);
    if (ancInline.length > 0) {
      inheritedSections.push("element.style {");
      for (const p of ancInline) {
        inheritedSections.push(`  ${formatPropertyLine(p, ancOverloaded)}`);
      }
      inheritedSections.push("}");
    }
    for (const entry of visibleAncRules) {
      appendRuleBlock(
        inheritedSections,
        entry.match,
        entry.props,
        ancOverloaded,
        args.headers,
        "",
      );
    }
  }
  if (inheritedSections.length > 0) {
    lines.push("## Inherited Styles");
    lines.push(...inheritedSections);
  }

  const pseudos = args.matched.pseudoElements ?? [];
  const pseudoLines: string[] = [];
  for (const pseudo of pseudos) {
    const pAll = sortRulesTopDown(pseudo.matches);
    const pRegular = pAll
      .filter((m) => m.rule.origin !== "user-agent")
      .map((match) => ({ match, props: effectiveProps(match.rule.style) }));
    const pUa = pAll
      .filter((m) => m.rule.origin === "user-agent")
      .map((match) => ({ match, props: effectiveProps(match.rule.style) }));
    const pOverloaded = computeOverloadedSet(
      [...pRegular.map((e) => e.props), ...pUa.map((e) => e.props)],
      pUa.length,
    );
    const visibleRules = [...pRegular, ...pUa].filter((e) => e.props.length > 0);
    if (visibleRules.length === 0) continue;
    const label = pseudo.pseudoIdentifier
      ? `::${pseudo.pseudoType}(${pseudo.pseudoIdentifier})`
      : `::${pseudo.pseudoType}`;
    pseudoLines.push(`### ${label}`);
    for (const entry of visibleRules) {
      appendRuleBlock(pseudoLines, entry.match, entry.props, pOverloaded, args.headers, "");
    }
  }
  if (pseudoLines.length > 0) {
    lines.push("## Pseudo Elements");
    lines.push(...pseudoLines);
  }

  const keyframes = args.matched.cssKeyframesRules ?? [];
  if (keyframes.length > 0) {
    lines.push("## Keyframes");
    for (const kf of keyframes) {
      lines.push(`@keyframes ${kf.animationName.text} {`);
      for (const frame of kf.keyframes) {
        const props = effectiveProps(frame.style);
        lines.push(`  ${frame.keyText.text} {`);
        for (const p of props) {
          lines.push(`    ${p.name}: ${truncateCssValue(p.value)};`);
        }
        lines.push("  }");
      }
      lines.push("}");
    }
  }

  const computedMap = new Map<string, string>();
  const customProps: Array<[string, string]> = [];
  for (const item of args.computed ?? []) {
    if (!item?.name) continue;
    computedMap.set(item.name, item.value);
    if (item.name.startsWith("--")) customProps.push([item.name, item.value]);
  }
  if (computedMap.size > 0) {
    lines.push("## Computed Styles Summary");
    for (const name of KEY_COMPUTED_PROPERTIES) {
      const val = computedMap.get(name);
      if (val !== undefined) lines.push(`  ${name}: ${truncateCssValue(val)}`);
    }
    for (const [name, val] of customProps.slice(0, 40)) {
      lines.push(`  ${name}: ${truncateCssValue(val)}`);
    }
    if (customProps.length > 40) {
      lines.push(`  ... (${customProps.length - 40} more custom properties omitted)`);
    }
  }

  return lines;
}

export interface CssStylesToolDeps {
  cdpSession: (ref: PageRef, page: Page) => Promise<CDPSession>;
  spillText?: (text: string) => string;
}

function formatNodeLabel(desc: {
  node?: { localName?: string; nodeName?: string; attributes?: string[] };
} | undefined): string | undefined {
  const n = desc?.node;
  if (!n) return undefined;
  const tag = (n.localName || n.nodeName || "element").toLowerCase();
  const attrs = n.attributes ?? [];
  let id = "";
  let cls = "";
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (attrs[i] === "id" && attrs[i + 1]) id = `#${attrs[i + 1]}`;
    if (attrs[i] === "class" && attrs[i + 1]) {
      cls = attrs[i + 1]!
        .trim()
        .split(/\s+/)
        .slice(0, 4)
        .map((c) => `.${c}`)
        .join("");
    }
  }
  return `<${tag}${id}${cls}>`;
}

export async function runGetCssStylesTool(
  deps: CssStylesToolDeps,
  ref: PageRef,
  page: Page,
  args: Record<string, unknown>,
): Promise<PageToolResult> {
  const uid = args.uid as number;
  const key = ref.uidRegistry.resolve(uid);
  if (!key) {
    return textResult(
      L(
        `uid=${uid} 已失效或不在最近一次 snapshot 中，请先重新调用 snapshot`,
        `uid=${uid} is stale or not in the latest snapshot; call snapshot again`,
      ),
      true,
    );
  }
  const backendNodeId = Number(key.slice(key.lastIndexOf("_") + 1));
  if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) {
    return textResult(
      L(`uid=${uid} 对应的 backendNodeId 无效`, `Invalid backendNodeId for uid=${uid}`),
      true,
    );
  }

  const pageSize =
    typeof args.pageSize === "number" ? args.pageSize : DEFAULT_CSS_PAGE_SIZE;
  const pageIdx = typeof args.pageIdx === "number" ? args.pageIdx : 0;

  const cdp = await deps.cdpSession(ref, page);
  const headers = new Map<string, StyleSheetHeader>();
  const onSheetAdded = (ev: unknown): void => {
    const header = (ev as { header?: StyleSheetHeader } | undefined)?.header;
    if (header?.styleSheetId) headers.set(header.styleSheetId, header);
  };
  cdp.on?.("CSS.styleSheetAdded", onSheetAdded);
  try {
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");

    let pushRes = (await cdp
      .send("DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: [backendNodeId] })
      .catch(() => undefined)) as { nodeIds?: number[] } | undefined;
    let nodeId = pushRes?.nodeIds?.[0];
    if (!nodeId || nodeId <= 0) {
      await cdp.send("DOM.getDocument", { depth: 0 }).catch(() => undefined);
      pushRes = (await cdp
        .send("DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: [backendNodeId] })
        .catch(() => undefined)) as { nodeIds?: number[] } | undefined;
      nodeId = pushRes?.nodeIds?.[0];
    }
    if (!nodeId || nodeId <= 0) {
      return textResult(
        L(
          `uid=${uid} 对应的 DOM 节点已从当前文档移除，请重新 snapshot`,
          `DOM node for uid=${uid} was removed from the document; call snapshot again`,
        ),
        true,
      );
    }

    const [matched, computedRes, descRes] = await Promise.all([
      cdp.send("CSS.getMatchedStylesForNode", {
        nodeId,
      }) as Promise<MatchedStylesResult>,
      cdp
        .send("CSS.getComputedStyleForNode", { nodeId })
        .catch(() => undefined) as Promise<
        { computedStyle?: ComputedStyleProperty[] } | undefined
      >,
      cdp
        .send("DOM.describeNode", { backendNodeId })
        .catch(() => undefined) as Promise<
        { node?: { localName?: string; nodeName?: string; attributes?: string[] } } | undefined
      >,
    ]);

    const lines = formatCssStylesOutput({
      matched: matched ?? {},
      computed: computedRes?.computedStyle,
      headers,
      nodeLabel: formatNodeLabel(descRes),
    });

    if (lines.length === 0) {
      return textResult(L(`uid=${uid} 未返回任何匹配或计算样式`, `No matched or computed styles returned for uid=${uid}`));
    }

    const totalPages = Math.max(1, Math.ceil(lines.length / pageSize));
    const start = pageIdx * pageSize;
    if (start >= lines.length) {
      return textResult(
        L(
          `get_css_styles(uid=${uid}) pageIdx=${pageIdx} 超出范围（共 ${totalPages} 页，${lines.length} 行）`,
          `get_css_styles(uid=${uid}) pageIdx=${pageIdx} is out of range (${totalPages} pages total, ${lines.length} lines)`,
        ),
      );
    }
    const end = Math.min(lines.length, start + pageSize);
    const slice = lines.slice(start, end);
    const header =
      `CSS Styles for uid=${uid} [page ${pageIdx + 1}/${totalPages}, lines ${start + 1}-${end}/${lines.length}]` +
      (end < lines.length ? ` (next: pageIdx=${pageIdx + 1})` : "");
    const raw = `${header}\n${slice.join("\n")}`;
    return textResult(deps.spillText ? deps.spillText(raw) : raw);
  } finally {
    cdp.off?.("CSS.styleSheetAdded", onSheetAdded);
  }
}
