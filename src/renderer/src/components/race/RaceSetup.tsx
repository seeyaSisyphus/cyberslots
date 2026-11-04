/**
 * RaceSetup — 发起赛马的配置对话框：任务描述 + 5 个角色（选手A/B、裁判、
 * Builder、审计）各自独立配置引擎/模型/思考档。发令后立即创建并开跑。
 *
 * 模型为下拉选择并预选各引擎默认值、思考深度默认最大档 —— 目录数据源
 * 见共用 hook `useEngineCatalogs`（与重试调参弹窗 RoleTuneDialog 共用）。
 * 工作目录取当前激活会话的 cwd（work 模式）；纯聊天会话则各角色走草稿目录。
 */

import { Flag, Lock, Paperclip, X } from 'lucide-react';

import { BrandSpinner } from '../brand';
import { IMAGE_RE, ImageThumb, Lightbox, draftLightboxSlots } from '../attachments';
import { FileTypeIcon } from '../MessageItem';
import { RaceHorse } from '../RaceHorse';
import { TREE_NODE_MIME } from '../workspace/FileTree';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { EngineId } from '@shared/types';
import type { RaceAdoptStrategy, RacePreJudgeMode, RaceRole, RaceRoleConfigs } from '@shared/race';
import { RACER_ROLES, RACE_ROLES } from '@shared/race';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import {
  buildSeedItems,
  editSeedItemText,
  hasSeedAssistantContext,
  mergeSeedItems,
  reclassifySeedItems,
  seedReceiverRoles,
  serializeContextSeed,
  setAllSeedItemsChecked,
  toggleSeedItem,
  toggleSeedItemAssistant,
  type RaceSeedItem,
  type RaceSeedMode,
} from '@shared/raceSeed';
import { buildRaceContextRecipe } from '@shared/raceContext';
import { adoptStrategyLabel, raceRoleKey, useT } from '../../i18n';
import { useChatStore, type DraftAttachment } from '../../store/chatStore';
import { showToast } from '../../store/toastStore';
import { needsPiCatalog } from '../../store/piCatalogLoader';
import { useRaceStore } from '../../store/raceStore';
import { ENGINE_LABELS, useEngineOrder } from '../EngineIcon';
import { Tip } from '../Tip';
import { effortLabel } from '@shared/format';
import ContextSeedEditor from './ContextSeedEditor';
import { maxEffort } from '@shared/engineModelCatalog';
import { useEngineCatalogs } from '../../hooks/useEngineCatalogs';
import { withCurrent } from '@shared/modelCatalog';
import { useEscClose } from '../../hooks/useEscClose';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { IconButton } from '../IconButton';
import { Select } from '../Select';
import OverlaySurface from '../OverlaySurface';

interface RoleDraft {
  engine: EngineId;
  modelId: string;
  effort: string;
  /** dsh agent preset（仅 builder 行可选；选手/裁判/审计由主进程硬编码 standard）。 */
  agentPreset?: string;
}

/** modelId/effort 先留空，目录快照到达后由补默认 effect 填入默认模型 + 最大思考档。 */
const DEFAULT_ROLES: Record<RaceRole, RoleDraft> = {
  racerA: { engine: 'codex', modelId: '', effort: '' },
  racerB: { engine: 'kimi', modelId: '', effort: '' },
  racerC: { engine: 'opencode', modelId: '', effort: '' },
  judge: { engine: 'codex', modelId: '', effort: '' },
  builder: { engine: 'codex', modelId: '', effort: '' },
  auditor: { engine: 'codex', modelId: '', effort: '' },
  // 编排器内部临时角色（AI 初审），复用 judge 配置；不在配置 UI 展示。
  preJudge: { engine: 'codex', modelId: '', effort: '' },
};

/**
 * 摘录（contextSeed）不再在此拼装：条目分类/序列化的唯一真源是
 * `@shared/raceSeed`（双端共用），本组件只负责持状态与交互。
 * 默认「仅我的要求」；宿主轮次有助手产出时用户可切「完整对话脉络」。
 */

export default function RaceSetup(): JSX.Element | null {
  const t = useT();
  const open = useRaceStore((s) => s.setupOpen);
  const closeSetup = useRaceStore((s) => s.closeSetup);
  const startRace = useRaceStore((s) => s.startRace);
  const activeMeta = useChatStore((s) => s.sessions.find((m) => m.id === s.activeSessionId));
  const parentMessages = useChatStore((s) => (s.activeSessionId ? s.ui[s.activeSessionId]?.messages : undefined));
  const raceDefaults = useChatStore((s) => s.settings?.race);
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const { snap, ocCatalog, dshCatalog, modelOptions, defaultModel, effortOptions } = useEngineCatalogs(open);
  const [prompt, setPrompt] = useState('');
  const [roles, setRoles] = useState<Record<RaceRole, RoleDraft>>(DEFAULT_ROLES);
  const [includeC, setIncludeC] = useState(false);
  const piModels = useChatStore((s) => s.piModels);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  // Pi 角色被选中且目录未就绪 → 懒拉一次（无活会话时主进程一次性只读探针）。
  // 不在面板打开时就 spawn：只有真正把某个角色切到 Pi 才需要这份目录。
  useEffect(() => {
    if (!open || piModels.length > 0) return;
    if (!Object.values(roles).some((r) => needsPiCatalog(r.engine))) return;
    void loadPiCatalog();
  }, [open, roles, piModels.length, loadPiCatalog]);
  const [withContext, setWithContext] = useState(true);
  // 摘录条目（宿主对话里的用户提问）：勾选/编辑后发令时序列化注入。
  const [seedItems, setSeedItems] = useState<RaceSeedItem[]>([]);
  // 摘录模式：默认仅我的要求（防锚定）；有助手产出时用户可切完整脉络。
  const [seedMode, setSeedMode] = useState<RaceSeedMode>('user-only');
  // 用户手动碰过的条目（勾选或编辑）：任务书变化时不再自动翻转其勾选态。
  const seedTouched = useRef<Set<string>>(new Set());
  /** 本次打开是否已经建过摘录（区分「首次打开重建」与「打开期间消息更新合并」）。 */
  const seedOpened = useRef(false);
  /** 供消息更新 effect 读取最新任务书，避免把 prompt 放进依赖导致每次输入重扫消息。 */
  const promptRef = useRef('');
  promptRef.current = prompt;
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const [preJudgeMode, setPreJudgeMode] = useState<RacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RaceAdoptStrategy | undefined>(undefined);
  const [designateComment, setDesignateComment] = useState('');
  const [starting, setStarting] = useState(false);
  // 任务附件（图片缩略图 + 文件胶囊）：粘贴/拖放/系统选文件三条链路，
  // 与 Composer 同款；发令时随双选手规划回合发给引擎。
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [lightbox, setLightbox] = useState<number | null>(null);
  // 图片附件（画廊顺序与缩略图一致）。
  const imageAtts = attachments.filter((a) => a.isImage);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // AI 初审滑动胶囊：测量选中按钮位置，用 transform/宽度过渡实现平移而非瞬移（同新会话页引擎切换）。
  const preJudgeTabRefs = useRef<Partial<Record<RacePreJudgeMode, HTMLButtonElement | null>>>({});
  const [preJudgePill, setPreJudgePill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = preJudgeTabRefs.current[preJudgeMode];
    if (!el) return;
    setPreJudgePill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [preJudgeMode]);

  // 打开时从「设置 → 赛马」预填各角色默认（空模型/空档位由下方
  // 补默认 effect 接管 → 引擎默认模型 + 最大思考档），C 开关也跟设置。
  useEffect(() => {
    if (!open) return;
    setIncludeC(raceDefaults?.enableRacerC ?? false);
    setPreJudgeMode(raceDefaults?.defaultPreJudgeMode ?? 'off');
    // 摘录携带开关与手机端同口径：每场新任务默认携带（不沿用上一场的选择）。
    setWithContext(true);
    // 每场默认「仅我的要求」，避免上一场的完整脉络选择静默沿用。
    setSeedMode('user-only');
    setDesignateStrategy(raceDefaults?.defaultDesignateStrategy);
    setDesignateComment('');
    // 每场赛马任务不同 —— 重开面板时清空上一场的附件草稿。
    setAttachments([]);
    // 摘录条目每次打开重建（宿主对话可能已推进），手动痕迹一并清空。
    seedTouched.current = new Set();
    const rs = raceDefaults?.roles ?? {};
    setRoles(() => {
      const next = { ...DEFAULT_ROLES };
      for (const r of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
        const d = rs[r];
        if (d) {
          const preset = sanitizeRaceRoleAgentPreset(r, d.engine, d.agentPreset);
          next[r] = {
            engine: d.engine,
            modelId: d.modelId ?? '',
            effort: d.effort ?? '',
            ...(r === 'builder' && engineSupportsAgentPreset(d.engine) ? { agentPreset: preset ?? 'standard' } : {}),
          };
        }
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 摘录条目：首次打开重建；打开期间宿主对话仍在流式完成 / 窗口补拉时，
  // 按消息 ID 合并最新助手素材，保留用户已编辑文本、勾选态与单轮助手开关。
  useEffect(() => {
    if (!open) {
      seedOpened.current = false;
      return;
    }
    // 先捕获本次是否为「更新合并」：updater 可能在后续 render 才执行，
    // 若在 setSeedItems 之后再改 ref，重开时会误走 merge 而沿用上一场编辑。
    const shouldMerge = seedOpened.current;
    const fresh = buildSeedItems(parentMessages ?? [], '', lang);
    setSeedItems((prev) => {
      const merged = shouldMerge ? mergeSeedItems(prev, fresh) : fresh;
      return reclassifySeedItems(merged, promptRef.current, seedTouched.current);
    });
    seedOpened.current = true;
  }, [open, parentMessages, lang]);

  // 助手素材消失（消息窗口回退/更新）时，已选的完整脉络必须退回仅我的要求，
  // 否则模式分段消失但 seedMode 仍为 conversation，序列化会谎报「含助手分析」。
  useEffect(() => {
    if (!open) return;
    if (seedMode === 'conversation' && !hasSeedAssistantContext(seedItems)) setSeedMode('user-only');
  }, [open, seedMode, seedItems]);

  // 目录到达后补默认：只填「尚未选择」的模型；思考档无效/为空时取最大档。
  useEffect(() => {
    if (!open) return;
    setRoles((prev) => {
      const next = { ...prev };
      for (const r of [...RACE_ROLES, 'preJudge'] as RaceRole[]) {
        const d = next[r];
        const modelId = d.modelId || defaultModel(d.engine);
        const opts = effortOptions(d.engine, modelId);
        const effort = d.effort && opts.includes(d.effort) ? d.effort : maxEffort(opts);
        next[r] = { ...d, modelId, effort };
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, snap, ocCatalog, dshCatalog, piModels]);

  // 任务书变化 → 重算条目分类与默认勾选态（用户手动碰过的条目保持不动，
  // 否则「与任务重复」的标记会停在上一次任务书的旧状态）。
  useEffect(() => {
    if (!open) return;
    setSeedItems((prev) => reclassifySeedItems(prev, prompt, seedTouched.current));
  }, [open, prompt]);

  useEscClose(open, closeSetup);
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);

  if (!mounted) return null;
  const cwd = activeMeta?.chatMode === 'work' ? activeMeta.cwd : '';
  // 用户此前没有提问 → 不展示摘录选项（没有可带的东西）。
  const hasUserMessages = !!parentMessages?.some((m) => m.kind === 'user');
  // A/B 必选；C 可选（行内开关控制是否参赛）。
  const visibleRoles = RACE_ROLES.filter((r) => r !== 'racerC' || includeC);

  const onEngine = (role: RaceRole, engine: EngineId): void =>
    setRoles((prev) => {
      const modelId = defaultModel(engine);
      const prevPreset = prev[role]?.agentPreset;
      return {
        ...prev,
        [role]: {
          engine,
          modelId,
          effort: maxEffort(effortOptions(engine, modelId)),
          ...(role === 'builder' && engineSupportsAgentPreset(engine)
            ? { agentPreset: prevPreset === 'minimal' ? 'minimal' : 'standard' }
            : {}),
        },
      };
    });
  const onModel = (role: RaceRole, modelId: string): void =>
    setRoles((prev) => {
      const cur = prev[role];
      const opts = effortOptions(cur.engine, modelId);
      const effort = cur.effort && opts.includes(cur.effort) ? cur.effort : maxEffort(opts);
      return { ...prev, [role]: { ...cur, modelId, effort } };
    });

  // ---------------------------------------------------- 摘录条目交互
  const onToggleSeedItem = (id: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => toggleSeedItem(prev, id));
  };

  /** 编辑只改摘录条目，绝不回写宿主对话的原消息。 */
  const onEditSeedItem = (id: string, text: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => editSeedItemText(prev, id, text));
  };

  /** 全选/全不选视为手动决定：标记全部条目，防后续任务书变化翻回默认态。 */
  const onToggleAllSeedItems = (checked: boolean): void => {
    seedTouched.current = new Set(seedItems.map((it) => it.id));
    setSeedItems((prev) => setAllSeedItemsChecked(prev, checked));
  };

  /** 单轮助手分析开关（仅 conversation 模式序列化时生效）。 */
  const onToggleSeedAssistant = (id: string): void => {
    setSeedItems((prev) => toggleSeedItemAssistant(prev, id));
  };

  const addAttachments = (items: DraftAttachment[]): void =>
    setAttachments((prev) => {
      const fresh = items.filter((a) => !prev.some((p) => p.path === a.path));
      return fresh.length ? [...prev, ...fresh] : prev;
    });

  const addFiles = (fileList: File[]): void => {
    const next: DraftAttachment[] = [];
    for (const file of fileList) {
      const path = window.cyberslots.getPathForFile(file);
      if (!path) continue;
      // 图片给缩略图预览；其余文件以胶囊列出，发令时同样作附件发出。
      next.push(IMAGE_RE.test(path)
        ? { path, name: file.name, isImage: true, preview: URL.createObjectURL(file) }
        : { path, name: file.name, isImage: false });
    }
    if (next.length) addAttachments(next);
  };

  const onDrop = (e: React.DragEvent): void => {
    e.preventDefault();
    // 右侧文件树内部拖拽 → 没有 File 对象，读自定义 MIME（只收文件，目录忽略）。
    const rawNode = e.dataTransfer.getData(TREE_NODE_MIME);
    if (rawNode) {
      try {
        const node = JSON.parse(rawNode) as { name: string; path: string; dir: boolean };
        if (!node.dir) addAttachments([{ path: node.path, name: node.name, isImage: IMAGE_RE.test(node.path) }]);
      } catch {
        // 损坏的拖拽数据 → 忽略。
      }
      return;
    }
    addFiles(Array.from(e.dataTransfer.files));
  };

  // 粘贴图片（Ctrl+V）：剪贴板里是原始图像数据（无文件路径），写临时
  // 文件拿到路径再当附件加入；预览直接用 File 生成 object URL。
  const onPaste = (e: React.ClipboardEvent): void => {
    const imageItems = Array.from(e.clipboardData.items).filter((it) => it.type.startsWith('image/'));
    if (!imageItems.length) return;
    e.preventDefault();
    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const preview = URL.createObjectURL(file);
      void file.arrayBuffer().then(async (buf) => {
        const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
        const path = await window.cyberslots.attachmentSaveTemp(new Uint8Array(buf), ext);
        addAttachments([{ path, name: `${t('pastedImage')}.${ext}`, isImage: true, preview }]);
      });
    }
  };

  const removeAttachment = (path: string): void =>
    setAttachments((prev) => {
      const hit = prev.find((a) => a.path === path);
      if (hit?.preview) URL.revokeObjectURL(hit.preview);
      return prev.filter((a) => a.path !== path);
    });

  const fire = async (): Promise<void> => {
    const text = prompt.trim();
    if (!text || starting) return;
    setStarting(true);
    try {
      const cfg = Object.fromEntries(
        visibleRoles.map((r) => [
          r,
          {
            engine: roles[r].engine,
            modelId: roles[r].modelId.trim(),
            effort: roles[r].effort || undefined,
            // dsh agent preset（仅 builder 有 UI 可选；选手/裁判/审计留空，
            // 由主进程 resolveRoleMode 硬编码 standard）。逐字段重建 —— 漏了
            // 则桌面发令时 builder 的模式静默丢失。
            ...(roles[r].agentPreset ? { agentPreset: roles[r].agentPreset } : {}),
          },
        ]),
      ) as unknown as RaceRoleConfigs;
      // AI 初审开启时携带 preJudge 角色配置（独立于 judge，避免上下文污染）
      if (preJudgeMode === 'suggest' || preJudgeMode === 'auto') {
        cfg.preJudge = { engine: roles.preJudge.engine, modelId: roles.preJudge.modelId.trim(), effort: roles.preJudge.effort || undefined };
      }
      // 摘录 = 用户勾选并编辑后的条目（空 → undefined，后端不会拼出空标题）。
      const seed = withContext ? serializeContextSeed(seedItems, lang, seedMode) : '';
      // 与手机同口径：user-only 空窗口省略配方，保留主进程旧兜底；其余选择权威。
      const contextRecipe = (parentMessages?.length ?? 0) > 0 || !withContext || seedMode === 'conversation'
        ? buildRaceContextRecipe(seedItems, withContext, seedMode)
        : undefined;
      const paths = attachments.map((a) => a.path);
      await startRace(text, cwd, cfg, activeMeta?.id, seed || undefined, preJudgeMode, preJudgeMode === 'designate' ? designateStrategy : undefined, preJudgeMode === 'designate' ? designateComment || undefined : undefined, paths.length ? paths : undefined, contextRecipe);
      setPrompt('');
      setAttachments((prev) => {
        for (const a of prev) if (a.preview) URL.revokeObjectURL(a.preview);
        return [];
      });
    } catch (err) {
      // 主进程拒绝（选择失效/快照不可用等）必须可见，不能只剩一次按钮闪烁。
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  return (
    /* 编辑类弹窗：点击空白处不关闭（防误触丢失填了一半的发令配置） */
    <OverlaySurface
      mode="window"
      z="z-40"
      source="race.setup"
      className={`flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex max-h-[86vh] w-[720px] flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="mb-3 flex items-center justify-between">
          <span className="flex items-center gap-2 text-sm font-semibold"><RaceHorse size={16} className="shrink-0" />{t('raceSetupTitle')}</span>
          <button onClick={closeSetup} className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink">
            <X size={16} />
          </button>
        </div>

        <div
          onDrop={onDrop}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
        >
          {/* 附件条：图片缩略图（点击放大，悬停 × 移除）+ 文件胶囊 */}
          {attachments.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-2">
              {attachments.map((a) =>
                a.isImage ? (
                  <ImageThumb key={a.path} att={a} onOpen={() => setLightbox(imageAtts.indexOf(a))} onRemove={() => removeAttachment(a.path)} />
                ) : (
                  <span
                    key={a.path}
                    className="inline-flex max-w-52 items-center gap-1.5 rounded-lg border border-line bg-bg-panel px-2 py-1 text-[11.5px] text-ink-soft"
                  >
                    <FileTypeIcon name={a.name} size={12} />
                    <span className="truncate" title={a.path}>{a.name}</span>
                    <IconButton
                      bare
                      label={t('removeAttachment')}
                      onClick={() => removeAttachment(a.path)}
                      className="flex shrink-0 items-center justify-center rounded-full p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                    >
                      <X size={10} />
                    </IconButton>
                  </span>
                ),
              )}
            </div>
          )}
          <textarea
            autoFocus
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onPaste={onPaste}
            placeholder={t('raceSetupPromptPlaceholder')}
            className="no-scrollbar mb-3 min-h-24 w-full resize-y rounded-xl border border-line bg-bg-input px-3 py-2.5 text-[13px] text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
          />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mb-1.5 grid grid-cols-[88px_1fr_1.4fr_96px] gap-2 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">
            <span>{t('raceColRole')}</span>
            <span>{t('engine')}</span>
            <span>{t('model')}</span>
            <span>{t('effort')}</span>
          </div>
          {visibleRoles.map((role) => {
            const d = roles[role];
            const mOpts = modelOptions(d.engine);
            const effOpts = effortOptions(d.engine, d.modelId);
            // 目录为空时兜底「引擎默认」（哨兵条件保留）；当前值不在目录里时由共享
            // `withCurrent` 补一项避免丢选（排在哨兵之后）。
            const modelItems = withCurrent(
              [
                ...(mOpts.length === 0 ? [{ value: '', label: t('raceEngineDefault') }] : []),
                ...mOpts,
              ],
              d.modelId,
              (value) => ({ value, label: value }),
            );
            // dsh 模式选择只对 Builder 行呈现（选手/裁判/审计由主进程硬编码 standard）。
            const showPreset = role === 'builder' && engineSupportsAgentPreset(d.engine);
            // 只读角色配 dsh 时渲染只读模式行（resolveRoleAgentPreset 硬编码 standard）：
            // 如实告知当前固定标准模式，Tip 说明原因；无下拉，与 Builder 行形态区分。
            const showPresetReadonly = role !== 'builder' && engineSupportsAgentPreset(d.engine);
            return (
              <div key={role}>
              <div className="mb-1.5 grid grid-cols-[88px_1fr_1.4fr_96px] items-center gap-2">
                <span className="text-[12.5px] font-medium text-ink">{t(raceRoleKey(role))}</span>
                <Select
                  value={d.engine}
                  onChange={(v) => onEngine(role, v as EngineId)}
                  className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
                >
                  {engineOrder.map((eng) => (
                    <option key={eng} value={eng} disabled={availability ? !availability[eng] : false}>
                      {ENGINE_LABELS[eng]}
                      {availability && !availability[eng] ? t('raceNotInstalled') : ''}
                    </option>
                  ))}
                </Select>
                <Select
                  value={d.modelId}
                  onChange={(v) => onModel(role, v)}
                  items={modelItems}
                  searchPlaceholder={t('ocSearchModel')}
                  emptyText={t('ocNoMatch')}
                  className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent"
                />
                {effOpts.length === 0 ? (
                  <Select
                    disabled
                    value=""
                    className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-faint opacity-60 outline-none"
                  >
                    <option value="">{t('raceEffortDefault')}</option>
                  </Select>
                ) : (
                  <Select
                    value={d.effort}
                    onChange={(v) => setRoles((prev) => ({ ...prev, [role]: { ...prev[role], effort: v } }))}
                    className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
                  >
                    {effOpts.map((ef) => (
                      <option key={ef} value={ef}>
                        {effortLabel(ef)}
                      </option>
                    ))}
                  </Select>
                )}
              </div>
              {/* dsh 模式（仅 Builder 行、仅 dsh 引擎）：独立一行而非塞进 4 列栅格 ——
                  零栅格回归风险，且中文标签有充裕宽度。发令后不可改（dsh 侧 preset
                  会话级锁定），故 tip 里明示。 */}
              {showPreset && (
                <div className="mb-1.5 grid grid-cols-[88px_1fr] items-center gap-2">
                  <span />
                  <Tip content={t('agentPresetLocked')}>
                    <label className="flex items-center gap-2">
                      <span className="shrink-0 text-[11px] text-ink-faint">{t('agentPreset')}</span>
                      <Select
                        value={d.agentPreset ?? 'standard'}
                        onChange={(v) => setRoles((prev) => ({ ...prev, [role]: { ...prev[role], agentPreset: v } }))}
                        className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
                      >
                        <option value="standard">{t('agentPresetStandard')}</option>
                        <option value="minimal">{t('agentPresetMinimal')}</option>
                      </Select>
                    </label>
                  </Tip>
                </div>
              )}
              {showPresetReadonly && (
                <div className="mb-1.5 grid grid-cols-[88px_1fr] items-center gap-2">
                  <span />
                  <Tip content={t('raceDshPresetLockedWhy')}>
                    <span className="flex w-fit cursor-help items-center gap-2 text-[11px] text-ink-faint">
                      <span className="shrink-0">{t('agentPreset')}</span>
                      <span className="flex items-center gap-1 rounded-md border border-line bg-bg-panel px-2 py-0.5">
                        {t('agentPresetStandard')}
                        <Lock size={10} />
                      </span>
                    </span>
                  </Tip>
                </div>
              )}
              </div>
            );
          })}
        </div>

        <label className="mt-2 flex cursor-pointer select-none items-center gap-2 text-[12px] text-ink-soft">
          <input type="checkbox" checked={includeC} onChange={(e) => setIncludeC(e.target.checked)} />
          {t('raceEnableRacerC')}
        </label>

        {hasUserMessages && seedItems.length > 0 && (
          <ContextSeedEditor
            items={seedItems}
            enabled={withContext}
            recipients={seedReceiverRoles({
              racerC: includeC,
              preJudge: preJudgeMode === 'suggest' || preJudgeMode === 'auto',
            })}
            lang={lang}
            mode={seedMode}
            onToggleEnabled={setWithContext}
            onModeChange={setSeedMode}
            onToggle={onToggleSeedItem}
            onEdit={onEditSeedItem}
            onToggleAll={onToggleAllSeedItems}
            onToggleAssistant={onToggleSeedAssistant}
          />
        )}

        {/* 工作目录 */}
        <div className="mt-3 flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint" title={cwd || t('raceDraftDir')}>
            {t('raceCwdLabel')}{cwd || t('raceCwdNone')}
          </span>
        </div>

        {/* AI 初审 —— 引擎选项卡风格（同新会话页引擎切换动效）+ preJudge 配置行（开启时显示）。
            放最底部紧贴发令按钮，主从关系由分段自然表达。 */}
        <div className="mt-3">
          <div className="mb-2 text-[12px] font-medium text-ink-soft">{t('racePreJudgeLabel')}</div>
          <div className="relative flex items-center gap-1 rounded-xl border border-line bg-bg-panel p-1">
            {preJudgePill && (
              <div
                className="pointer-events-none absolute rounded-lg bg-bg shadow-sm transition-all duration-300 ease-out"
                style={{ left: preJudgePill.left, top: preJudgePill.top, width: preJudgePill.width, height: preJudgePill.height }}
              />
            )}
            {(['off', 'suggest', 'designate', 'auto'] as const).map((mode) => (
              <button
                key={mode}
                ref={(el) => { preJudgeTabRefs.current[mode] = el; }}
                title={t(`racePreJudgeTooltip_${mode}`)}
                onClick={() => setPreJudgeMode(mode)}
                className={`relative flex-1 rounded-lg px-4 py-1.5 text-[12px] transition ${preJudgeMode === mode
                  ? 'font-medium text-ink'
                  : 'text-ink-soft hover:text-ink'
                  }`}
              >
                <span className="grid">
                  <span aria-hidden className="invisible whitespace-nowrap font-medium [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                  <span className="whitespace-nowrap [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                </span>
              </button>
            ))}
          </div>
          {/* preJudge 角色配置行（仅 suggest/auto 显示）—— 引擎/模型/思考深度，同主角色表格列宽 */}
          {(preJudgeMode === 'suggest' || preJudgeMode === 'auto') && (
            <div className="mt-2 grid grid-cols-[88px_1fr_1.4fr_96px] items-center gap-2">
              <span className="text-[12.5px] font-medium text-ink">{t('raceRolePreJudge')}</span>
              <Select
                value={roles.preJudge.engine}
                onChange={(v) => onEngine('preJudge', v as EngineId)}
                className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
              >
                {engineOrder.map((eng) => (
                  <option key={eng} value={eng} disabled={availability ? !availability[eng] : false}>
                    {ENGINE_LABELS[eng]}
                    {availability && !availability[eng] ? t('raceNotInstalled') : ''}
                  </option>
                ))}
              </Select>
              <Select
                value={roles.preJudge.modelId}
                onChange={(v) => onModel('preJudge', v)}
                className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent"
              >
                {(() => {
                  const mOpts = modelOptions(roles.preJudge.engine);
                  return (
                    <>
                      {mOpts.length === 0 && <option value="">{t('raceEngineDefault')}</option>}
                      {roles.preJudge.modelId && !mOpts.some((o) => o.value === roles.preJudge.modelId) && (
                        <option value={roles.preJudge.modelId}>{roles.preJudge.modelId}</option>
                      )}
                      {mOpts.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </>
                  );
                })()}
              </Select>
              {(() => {
                const effOpts = effortOptions(roles.preJudge.engine, roles.preJudge.modelId);
                if (effOpts.length === 0) return (
                  <Select disabled value="" className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-faint opacity-60 outline-none">
                    <option value="">{t('raceEffortDefault')}</option>
                  </Select>
                );
                return (
                  <Select
                    value={roles.preJudge.effort}
                    onChange={(v) => setRoles((prev) => ({ ...prev, preJudge: { ...prev.preJudge, effort: v } }))}
                    className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
                  >
                    {effOpts.map((ef) => (
                      <option key={ef} value={ef}>
                        {effortLabel(ef)}
                      </option>
                    ))}
                  </Select>
                );
              })()}
            </div>
          )}
          {preJudgeMode === 'designate' && (
            <div className="mt-2">
              <div className="mb-1.5 text-[12px] font-medium text-ink-soft">{t('raceDesignateStrategyLabel')}</div>
              <div className={`mb-2 grid gap-2 ${includeC ? 'grid-cols-3' : 'grid-cols-2'}`}>
                {(() => {
                  const letters = RACER_ROLES.filter(r => r !== 'racerC' || includeC)
                    .map(r => ({ racerA: 'A', racerB: 'B', racerC: 'C' })[r]);
                  const strategies: RaceAdoptStrategy[] = [
                    ...letters.map(l => `adopt${l}` as RaceAdoptStrategy),
                    ...letters.map(l => `prefer${l}` as RaceAdoptStrategy),
                  ];
                  return strategies.map(st => (
                    <button key={st} onClick={() => setDesignateStrategy(st)}
                      className={`rounded-xl border px-3 py-2 text-[12px] transition ${designateStrategy === st
                        ? 'border-accent bg-accent-soft font-semibold text-accent'
                        : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'}`}>
                      {adoptStrategyLabel(t, st)}
                    </button>
                  ));
                })()}
              </div>
              <textarea
                value={designateComment}
                onChange={e => setDesignateComment(e.target.value)}
                placeholder={t('raceDesignateCommentPlaceholder')}
                className="min-h-12 w-full resize-y rounded-xl border border-line bg-bg-input px-3 py-2 text-[12px] text-ink outline-none transition placeholder:text-ink-faint focus:border-accent"
              />
            </div>
          )}
        </div>

        <div className="mt-3 flex items-center justify-between">
          {/* 附件入口：系统选文件（粘贴/拖放进输入区同链路） */}
          <div className="flex items-center gap-1.5">
            <IconButton
              bare
              label={t('addFiles')}
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center justify-center rounded-lg p-1.5 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
            >
              <Paperclip size={14} />
            </IconButton>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const list = Array.from(e.target.files ?? []);
                if (list.length) addFiles(list);
                e.target.value = '';
              }}
            />
          </div>
          <button
            disabled={!prompt.trim() || starting || (preJudgeMode === 'designate' && !designateStrategy)}
            onClick={() => void fire()}
            className="flex items-center gap-1.5 rounded-xl bg-accent px-5 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90 disabled:opacity-30"
          >
            {starting ? <BrandSpinner size={13} color="#fff" /> : <Flag size={13} />} {starting ? t('raceFiring') : t('raceFire')}
          </button>
        </div>
        <Lightbox
          srcs={draftLightboxSlots(imageAtts)}
          index={lightbox}
          onIndexChange={setLightbox}
          onClose={() => setLightbox(null)}
        />
      </div>
    </OverlaySurface>
  );
}
