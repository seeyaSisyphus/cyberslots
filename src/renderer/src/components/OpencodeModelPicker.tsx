/**
 * OpencodeModelPicker — opencode 会话专用的完整版模型选择器
 * （openchamber 风格）：搜索 / 收藏 / RECENT / provider 分组 /
 * 底部能力详情条。数据源 = opencodeCatalogGet（/config/providers，
 * 只含已连接+启用的模型；不做「未连接置灰」）。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  Image as ImageIcon,
  RefreshCw,
  Search,
  Star,
} from "lucide-react";

import type { OpencodeModelEntry } from "@shared/types";
import { useChatStore } from "../store/chatStore";
import { useT } from "../i18n";
import { BrandSpinner } from "./brand";
import { useMenuAnimation } from "../hooks/useMenuAnimation";

const RECENT_KEY = "cs.opencodeRecentModels";
const FAV_KEY = "cs.opencodeFavModels";
const RECENT_MAX = 5;

function readList(key: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(raw)
      ? raw.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function writeList(key: string, list: string[]): void {
  localStorage.setItem(key, JSON.stringify(list));
}

export default function OpencodeModelPicker({
  sessionId,
  align = "right",
  portal = false,
  compact = false,
}: {
  sessionId: string;
  align?: "left" | "right";
  portal?: boolean;
  compact?: boolean;
}): JSX.Element | null {
  const t = useT();
  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const uiModels = useChatStore((s) => s.ui[sessionId]?.models);
  const catalog = useChatStore((s) => s.opencodeCatalog);
  const loadCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const setModel = useChatStore((s) => s.setModel);
  const hiddenList = useChatStore((s) => s.settings?.opencodeHiddenModels);

  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const { menuOpen, leaving } = useMenuAnimation(open);
  const [query, setQuery] = useState("");
  const [hover, setHover] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>(() => readList(RECENT_KEY));
  const [favs, setFavs] = useState<string[]>(() => readList(FAV_KEY));

  // 懒加载目录（拉取会按需启动 opencode server —— 与会话启动同一进程，无额外开销）。
  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  const hidden = useMemo(() => new Set(hiddenList ?? []), [hiddenList]);
  // bySlug 用全量目录 — 当前模型即使被隐藏，触发钮/详情卡仍能解析展示名。
  const bySlug = useMemo(
    () => new Map((catalog?.models ?? []).map((m) => [m.slug, m])),
    [catalog],
  );
  // 列表只展示未隐藏的模型（设置 → 引擎 → opencode 卡片可管理黑名单）。
  const models = useMemo(
    () => (catalog?.models ?? []).filter((m) => !hidden.has(m.slug)),
    [catalog, hidden],
  );
  const current = uiModels?.current || meta?.modelId || "";
  // fixed 弹层锚点（bottom-9 同款 36px 上移 + 4px 间隙 → bottom = r.top - 4）。
  // portal=false（主 Composer 场景）走原 absolute bottom-9 定位，行为不变。
  const popupStyle = (): React.CSSProperties => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return {};
    const s: React.CSSProperties = {
      position: "fixed",
      bottom: window.innerHeight - r.top + 4,
    };
    if (align === "left") s.left = r.left;
    else s.right = Math.max(8, window.innerWidth - r.right);
    return s;
  };

  const q = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      q
        ? models.filter(
            (m) =>
              m.slug.toLowerCase().includes(q) ||
              (m.displayName ?? "").toLowerCase().includes(q) ||
              m.providerName.toLowerCase().includes(q),
          )
        : models,
    [models, q],
  );
  /** provider 分组（保持 catalog 顺序）。 */
  const groups = useMemo(() => {
    const out = new Map<string, OpencodeModelEntry[]>();
    for (const m of filtered) {
      const list = out.get(m.providerName) ?? [];
      list.push(m);
      out.set(m.providerName, list);
    }
    return out;
  }, [filtered]);

  if (!current && !bySlug.size && !catalog?.error) {
    // 目录还没加载且无持久化模型 — 显示占位（保持控件条布局稳定）。
    return (
      <button
        className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-ui text-ink-faint"
        disabled
      >
        <BrandSpinner size={12} />
        {t("ocModelLoading")}
      </button>
    );
  }

  const activeEntry = bySlug.get(current);
  const detailSlug = hover ?? current;
  const detail = bySlug.get(detailSlug);

  const pick = (slug: string): void => {
    setOpen(false);
    // 显式带 sessionId — store.setModel 缺省走 activeSessionId，sidechat
    // 面板里会静默切到主会话（同 PermissionSheet 应答的陷阱）。
    void setModel(slug, sessionId);
    const nextRecent = [slug, ...recent.filter((s) => s !== slug)].slice(
      0,
      RECENT_MAX,
    );
    setRecent(nextRecent);
    writeList(RECENT_KEY, nextRecent);
    // 换模型后：已显式选过的思考深度不被新模型支持时重置为其默认档。
    const efforts = bySlug.get(slug)?.efforts;
    const cur = useChatStore.getState().efforts[sessionId];
    if (cur && !(efforts ?? []).includes(cur)) {
      useChatStore.getState().setSessionEffort(sessionId, null);
    }
  };

  const toggleFav = (slug: string): void => {
    const next = favs.includes(slug)
      ? favs.filter((s) => s !== slug)
      : [...favs, slug];
    setFavs(next);
    writeList(FAV_KEY, next);
  };

  const row = (m: OpencodeModelEntry): JSX.Element => (
    <div
      key={m.slug}
      onMouseEnter={() => setHover(m.slug)}
      onMouseLeave={() => setHover(null)}
      className={`group flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-ui transition hover:bg-bg-hover ${
        m.slug === current ? "font-semibold text-accent" : "text-ink"
      }`}
      onClick={() => pick(m.slug)}
    >
      <span className="min-w-0 flex-1 truncate">
        {m.displayName ?? m.modelID}
      </span>
      <span className="flex shrink-0 items-center gap-1 text-[10px] text-ink-faint">
        {m.contextWindow ? fmtCtx(m.contextWindow) : ""}
        {m.inputModalities?.includes("image") && <ImageIcon size={10} />}
      </span>
      <button
        title={favs.includes(m.slug) ? t("ocUnfav") : t("ocFav")}
        onClick={(e) => {
          e.stopPropagation();
          toggleFav(m.slug);
        }}
        className={`shrink-0 rounded p-0.5 transition ${
          favs.includes(m.slug)
            ? "text-warn"
            : "text-ink-faint/40 opacity-0 hover:text-warn group-hover:opacity-100"
        }`}
      >
        <Star
          size={11}
          fill={favs.includes(m.slug) ? "currentColor" : "none"}
        />
      </button>
    </div>
  );

  const favModels = favs
    .map((s) => bySlug.get(s))
    .filter((m): m is OpencodeModelEntry => !!m && filtered.includes(m));
  const recentModels = recent
    .map((s) => bySlug.get(s))
    .filter((m): m is OpencodeModelEntry => !!m && filtered.includes(m));

  const panel = (
    <>
      <div
        className={`fixed inset-0 z-30 ${leaving ? "overlay-out" : "overlay-in"}`}
        onClick={() => setOpen(false)}
      />
      {/* 定位容器无 overflow — 详情卡从弹层右侧浮出（openchamber 同款），
              列表主体锚定不因详情出现/消失而跳动。portal 时 fixed 定位（同
              RightDock dropAt / EffortPicker popupStyle）：sidechat 面板嵌在
              DockReveal overflow-clip 裁剪链里，absolute 会被裁掉；主 Composer
              场景保持原 absolute bottom-9 锚定。 */}
      <div
        style={portal ? popupStyle() : undefined}
        className={`z-40 ${leaving ? "pop-out pointer-events-none" : "pop-in"} ${portal ? "" : `absolute bottom-9 ${align === "left" ? "left-0" : "right-0"}`}`}
      >
        {detail && (
          <div className="absolute bottom-0 left-full ml-2 w-60 rounded-xl border border-line bg-bg-input p-3 shadow-lg">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="min-w-0 truncate text-ui font-semibold text-ink">
                {detail.displayName ?? detail.modelID}
              </span>
            </div>
            <div className="mb-2 truncate font-mono text-[10px] text-ink-faint">
              {detail.slug}
            </div>
            <div className="space-y-1 text-[10.5px] leading-4 text-ink-soft">
              <DetailRow
                k={t("ocDetailCapability")}
                v={
                  [
                    detail.toolCall && "Tool calling",
                    detail.reasoning && "Reasoning",
                    detail.attachment && t("ocDetailAttachment"),
                  ]
                    .filter(Boolean)
                    .join(" · ") || "—"
                }
              />
              <DetailRow
                k={t("ocDetailIO")}
                v={`${(detail.inputModalities ?? ["text"]).join(",")} → ${(detail.outputModalities ?? ["text"]).join(",")}`}
              />
              {/* 不做「免费」判定 — 自定义 provider 的 0/0 只是未定价兜底，只陈述价格事实。 */}
              <DetailRow
                k={t("ocDetailPrice")}
                v={
                  detail.costInput == null && detail.costOutput == null
                    ? t("ocDetailUnpriced")
                    : `In $${detail.costInput ?? "?"} · Out $${detail.costOutput ?? "?"}`
                }
              />
              {detail.contextWindow ? (
                <DetailRow
                  k={t("ocDetailContext")}
                  v={fmtCtx(detail.contextWindow)}
                />
              ) : null}
              {detail.efforts?.length ? (
                <DetailRow
                  k={t("ocDetailEfforts")}
                  v={detail.efforts.join(" / ")}
                />
              ) : null}
            </div>
          </div>
        )}
        <div className="flex w-80 flex-col overflow-hidden rounded-xl border border-line bg-bg-input shadow-lg">
          {/* 搜索框：仅当设置里最终可见模型数 > 8 时展示 */}
          {models.length > 8 ? (
            <div className="flex items-center gap-2 border-b border-line px-3 py-2">
              <Search size={12} className="shrink-0 text-ink-faint" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("ocSearchModel")}
                className="w-full bg-transparent text-ui outline-none placeholder:text-ink-soft"
              />
              <button
                title={t("ocRefreshCatalog")}
                onClick={() => void loadCatalog(true)}
                className="shrink-0 rounded p-0.5 text-ink-faint transition hover:text-ink"
              >
                <RefreshCw size={11} />
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between border-b border-line px-3 py-1.5 text-ui">
              <span className="text-[11px] font-medium text-ink-faint">{t("model")}</span>
              <button
                title={t("ocRefreshCatalog")}
                onClick={() => void loadCatalog(true)}
                className="shrink-0 rounded p-0.5 text-ink-faint transition hover:text-ink"
              >
                <RefreshCw size={11} />
              </button>
            </div>
          )}
          {/* 列表 */}
          <div className="max-h-72 overflow-y-auto py-1">
            {catalog?.error && (
              <div className="px-3 py-2 text-[11px] leading-5 text-err">
                {t("ocCatalogFailed", { err: catalog.error })}
              </div>
            )}
            {!catalog && (
              <div className="flex items-center gap-1.5 px-3 py-2 text-[11px] text-ink-faint">
                <BrandSpinner size={11} /> {t("ocLoading")}
              </div>
            )}
            {favModels.length > 0 && !q && (
              <>
                <GroupTitle label={t("ocGroupFav")} />
                {favModels.map(row)}
              </>
            )}
            {recentModels.length > 0 && !q && (
              <>
                <GroupTitle label={t("ocGroupRecent")} />
                {recentModels.map(row)}
              </>
            )}
            {[...groups.entries()].map(([provider, list]) => (
              <div key={provider}>
                <GroupTitle label={provider} />
                {list.map(row)}
              </div>
            ))}
            {catalog && !filtered.length && !catalog.error && (
              <div className="px-3 py-2 text-[11px] text-ink-faint">
                {t("ocNoMatch")}
              </div>
            )}
          </div>
          {/* provider 引导 + 隐藏模型管理入口（不做连接管理 — 委托 opencode 自身） */}
          <div className="flex items-center gap-2 border-t border-line px-3 py-1.5 text-[10px] text-ink-faint">
            <span className="min-w-0 flex-1 truncate">
              {t("ocConnectMore")}{" "}
              <span className="font-mono">opencode auth login</span>
            </span>
            {hidden.size > 0 && (
              <button
                title={t("ocManageHiddenTitle")}
                onClick={() => {
                  setOpen(false);
                  useChatStore.setState({ settingsOpen: true });
                }}
                className="shrink-0 rounded px-1 py-px transition hover:bg-bg-hover hover:text-ink"
              >
                {t("ocHiddenCount", { n: hidden.size })}
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );

  return (
    <div className="relative min-w-0">
      <button
        ref={btnRef}
        onClick={() => setOpen(!open)}
        title={activeEntry?.displayName ?? current}
        className={`flex h-8 w-full min-w-0 cursor-pointer select-none items-center gap-1.5 rounded-full px-3 text-ui text-ink-soft transition hover:bg-bg-hover hover:text-ink ${compact ? 'max-w-[100px]' : ''}`}
      >
        <span className="min-w-0 truncate font-medium text-ink">
          {activeEntry?.displayName ?? (current || t("ocPickModel"))}
        </span>
      </button>
      {menuOpen && (portal ? createPortal(panel, document.body) : panel)}
    </div>
  );
}

function GroupTitle({ label }: { label: string }): JSX.Element {
  return (
    <div className="px-3 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wider text-ink-faint">
      {label}
    </div>
  );
}

function DetailRow({ k, v }: { k: string; v: string }): JSX.Element {
  return (
    <div className="flex justify-between gap-3">
      <span className="shrink-0 text-ink-faint">{k}</span>
      <span className="min-w-0 truncate text-right">{v}</span>
    </div>
  );
}

function fmtCtx(n: number): string {
  if (n >= 1_000_000)
    return `${n % 1_000_000 === 0 ? n / 1_000_000 : (n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}
