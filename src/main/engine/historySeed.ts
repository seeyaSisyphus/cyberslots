/**
 * historySeed — 跨引擎切换 / fork 降级 / 回退重播的上下文种子序列化。
 *
 * 从 SessionManager 抽出为纯函数模块（可单测）：把会话历史序列化为
 * 「最大保真纯文本」—— 覆盖全部消息类型（工具轨迹/计划/权限决策/错误），
 * 分层压缩（最近回合全保真含工具输出预览、更早回合瘦身、再超预算才整轮省略
 * 并留提问摘要），取代旧版“只留 user/text + 尾部 12k 硬截断”的重度有损序列化。
 * thinking/turn_end 不入种子：内部推理跨模型重放易被模仿且性价比极低，
 * 统计行无信息量 —— 与 oh-my-pi 跨 provider 丢弃 thinking 的取舍一致。
 *
 * 图片增强：历史 user 消息里的图片附件在纯文本种子通道无法原样带过去。
 * 调用方（SessionManager）在序列化前用 transcribeHistoryImages 把白名单
 * 图片批量转写为文字描述，经 imageDescs 参数注入 —— user 行渲染为
 * 【图片 N（文件名，已由视觉模型转写）】描述 块（成功）或
 * 【图片 N（文件名，转写失败）】原因（失败）；未命中/未转写的图片维持
 * 旧行为：只渲染 `附件: path` 路径文本（信息不丢，零网络请求）。
 */

import type { PermissionOptionView, UnifiedMessage } from '@shared/types';
import type { HistoryImageOutcome } from './visionBridge';

export const SEED_MAX_CHARS = 40_000; // 总预算（≈ 1–2 万 token，六引擎窗口均 ≥128k）
export const SEED_RECENT_TURNS = 6; // 最近 N 轮全保真（含工具输出/补丁预览）
export const SEED_FULL_TEXT_CAP = 6_000; // 全保真轮次单条正文上限
export const SEED_TOOL_OUT_CAP = 700; // 工具输出/补丁预览上限（仅全保真轮次）
export const SEED_OLD_TEXT_CAP = 500; // 压缩轮次正文截断
/** 历史图片转写描述单条上限（超出截断；描述已由视觉模型产出，正文保真
 *  优先于完整转存 —— 压缩轮次与全保真轮次同限，防单张长描述撑爆预算）。 */
export const SEED_IMAGE_DESC_CAP = 1_200;

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…（截断 ${s.length - max} 字）` : s;
}

function optionName(options: PermissionOptionView[], id?: string): string {
  if (!id) return '未回答';
  if (id === '__cancelled__') return '未回答（已取消）';
  return options.find((o) => o.optionId === id)?.name ?? id;
}

/** 单条消息 → transcript 片段；null = 不入种子。lastPlanId：只保留最终计划快照。
 *  imageDescs：path → 转写结果（来自 transcribeHistoryImages）；命中则把图片
 *  渲染为描述块而非路径文本。 */
function seedLine(
  m: UnifiedMessage,
  full: boolean,
  lastPlanId: string | undefined,
  imageDescs?: ReadonlyMap<string, HistoryImageOutcome>,
): string | null {
  switch (m.kind) {
    case 'user': {
      const extras: string[] = [];
      if (m.attachments?.length) {
        const imageBlocks: string[] = [];
        const plain: string[] = [];
        for (const path of m.attachments) {
          const desc = imageDescs?.get(path);
          if (desc) {
            const name = path.split(/[\\/]/).pop() || path;
            imageBlocks.push(
              desc.ok
                ? `【图片 ${imageBlocks.length + 1}（${name}，已由视觉模型转写）】\n${clip(desc.text ?? '', SEED_IMAGE_DESC_CAP)}`
                : `【图片 ${imageBlocks.length + 1}（${name}，转写失败）】${desc.error ?? '未知错误'}`,
            );
          } else {
            plain.push(path);
          }
        }
        if (imageBlocks.length) extras.push(`图片转写:\n${imageBlocks.join('\n\n')}`);
        if (plain.length) extras.push(`附件: ${plain.join(', ')}`);
      }
      if (m.selections?.length)
        extras.push(
          `引用: ${m.selections
            .map((s) => ('termId' in s ? `${s.cwd}（终端 ${s.text.split('\n').length} 行）` : 'path' in s ? `${s.path}#L${s.startLine}-${s.endLine}` : `${s.url}（网页批注）`))
            .join(', ')}`,
        );
      return `【用户】${clip(m.text, full ? SEED_FULL_TEXT_CAP : SEED_OLD_TEXT_CAP)}${extras.length ? `\n（${extras.join('；')}）` : ''}`;
    }
    case 'text':
      return `【助手】${clip(m.text, full ? SEED_FULL_TEXT_CAP : SEED_OLD_TEXT_CAP)}`;
    case 'tool_call': {
      if (m.toolKind === 'think') return null; // 思考类工具对续接无信息量
      const marks: string[] = [];
      if (m.locations?.length) marks.push(`@ ${m.locations.join(', ')}`);
      if (m.content?.changeKind) marks.push({ add: '新增文件', modify: '修改文件', delete: '删除文件' }[m.content.changeKind]);
      if (m.content?.additions !== undefined || m.content?.deletions !== undefined)
        marks.push(`+${m.content?.additions ?? 0}/-${m.content?.deletions ?? 0}`);
      if (m.content?.matches !== undefined) marks.push(`${m.content.matches} 处命中`);
      if (m.content?.exitCode !== undefined && m.content.exitCode !== 0) marks.push(`exit ${m.content.exitCode}`);
      if (m.status === 'failed') marks.push('失败');
      else if (m.status === 'canceled') marks.push('被中断');
      let line = `· [${m.toolName ?? m.toolKind}] ${m.title}${marks.length ? `（${marks.join('，')}）` : ''}`;
      if (full) {
        // 补丁优于输出预览（编辑类工具的 patch 信息密度更高）；命令卡在结果到达前
        // 只有 command（如 dsh 的参数文本），补它作兜底，别让种子丢这一段。
        const out = m.content?.patch ?? m.content?.text ?? m.content?.command;
        if (out?.trim()) line += `\n  ↳ ${clip(out.trim(), SEED_TOOL_OUT_CAP).replace(/\n/g, '\n    ')}`;
      }
      return line;
    }
    case 'plan': {
      if (m.id !== lastPlanId) return null; // 中间态计划被后续快照取代
      const box = { pending: '[ ]', in_progress: '[~]', completed: '[x]' } as const;
      return `【计划】\n${m.entries.map((e) => `  ${box[e.status]} ${e.content}`).join('\n')}`;
    }
    case 'permission':
      return `【权限】${m.title} → ${optionName(m.options, m.answeredOptionId)}`;
    case 'ask_user':
      return `【AI 提问】${clip(m.question, SEED_OLD_TEXT_CAP)} → 用户回答: ${m.answeredNote ?? optionName(m.options, m.answeredOptionId)}`;
    case 'error':
      return `【错误】${clip(m.message, 300)}`;
    case 'system':
      return `【系统】${clip(m.text, 300)}`;
    default:
      return null; // thinking / turn_end
  }
}

/** Maximal-fidelity transcript used as engine-switch / fallback-fork / undo context.
 *  imageDescs：历史图片的转写结果（见 transcribeHistoryImages），可选 ——
 *  缺省/未命中时图片按路径文本渲染（零网络请求的旧行为）。 */
export function serializeHistory(
  messages: UnifiedMessage[],
  imageDescs?: ReadonlyMap<string, HistoryImageOutcome>,
): string {
  // 按用户提问切轮：一轮 = 一条 user 消息到下一条 user 之前（首轮前的引导消息自成一组）。
  const turns: UnifiedMessage[][] = [];
  let cur: UnifiedMessage[] = [];
  for (const m of messages) {
    if (m.kind === 'user' && cur.length) {
      turns.push(cur);
      cur = [];
    }
    cur.push(m);
  }
  if (cur.length) turns.push(cur);

  const lastPlanId = [...messages].reverse().find((m) => m.kind === 'plan')?.id;

  // 会话概览：全程改动过的文件清单 —— 即使早期轮次被省略，这条关键线索也不丢。
  const edited = new Set<string>();
  for (const m of messages) {
    if (m.kind !== 'tool_call') continue;
    const editish = m.content?.changeKind !== undefined || m.content?.additions !== undefined || m.toolKind === 'edit';
    if (editish) for (const loc of m.locations ?? []) edited.add(loc);
  }

  const renderTurn = (turn: UnifiedMessage[], full: boolean): string =>
    turn
      .map((m) => seedLine(m, full, lastPlanId, imageDescs))
      .filter((l): l is string => l !== null)
      .join('\n');

  const recentStart = Math.max(0, turns.length - SEED_RECENT_TURNS);
  let dropped = 0;
  const assemble = (): string => {
    const parts: string[] = [];
    if (dropped > 0) {
      // 被省略轮次不默默蒸发 —— 留提问摘要行，新引擎至少知道聊过什么。
      const qs = turns
        .slice(0, dropped)
        .map((t) => t.find((m) => m.kind === 'user'))
        .filter((m): m is Extract<UnifiedMessage, { kind: 'user' }> => !!m)
        .map((m) => clip(m.text.replace(/\s+/g, ' '), 60));
      parts.push(`…（最早 ${dropped} 轮已省略，其间用户问过：${qs.join(' / ') || '（无提问记录）'}）`);
    }
    for (let i = dropped; i < turns.length; i++) {
      const body = renderTurn(turns[i]!, i >= recentStart);
      if (body) parts.push(body);
    }
    return parts.join('\n\n');
  };

  let transcript = assemble();
  // 超预算：从最早轮次起整轮省略（最近 SEED_RECENT_TURNS 轮保底不丢）。
  while (transcript.length > SEED_MAX_CHARS && dropped < recentStart) {
    dropped++;
    transcript = assemble();
  }
  if (transcript.length > SEED_MAX_CHARS) {
    // 保底轮次仍超预算（单轮超长工具输出等极端情形）— 尾部硬截断兑底。
    transcript = `…（更早内容已截断）\n${transcript.slice(-SEED_MAX_CHARS)}`;
  }

  const overview = edited.size
    ? `本会话此前已改动的文件（磁盘上即当前状态）：\n${[...edited].slice(0, 40).join('\n')}\n\n`
    : '';

  return [
    '以下是本会话此前的对话与执行历史（可能由另一个 AI 引擎执行），请接续上下文继续工作：',
    '<history>',
    overview + transcript,
    '</history>',
    '历史中的工具调用与文件改动都已真实执行完毕，请勿重复执行；磁盘文件以当前实际内容为准。',
    '请基于以上上下文回答用户接下来的消息。',
  ].join('\n');
}
