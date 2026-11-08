/**
 * fadeMasks — 内容「顶部渐隐柔化」遮罩的唯一真源（纯常量，零平台依赖）。
 *
 * 为什么收口：同一条 gradient 此前在双端 6 处各写了一遍（思考正文 ×4、工具活动窗
 * 尾部窗口 ×2），连「低浓度 + 宽羽化带，避免半截字硬切」的说明也各抄一份。任何一次
 * 调参（羽化长度、缓冲浓度）都要手动对齐 6 处，漏一处就是双端视觉漂移 —— 与
 * AGENTS 契约 202「公共件提取必须全量收口」同因。
 *
 * 只放**字符串**：DOM 属性名（`WebkitMaskImage` / `maskImage` 必须成对）与启用判据
 * （`hasScrolledTop` / `tail.length > windowRows` 等）仍由各调用点持有 —— 那是各自的
 * 行为，不是共用的样式。
 */

/**
 * 正文顶部渐隐：40px 内由全透过渡到实色，20px 处 22% 浓度缓冲带。
 * 用途 = 思考正文 / 展开的推理正文（限高内滚，向上卷入顶部时柔化）。
 * 低浓度 + 宽羽化是实测口径：高浓度窄带会在浅色主题下显成一条生硬暗带。
 */
export const BODY_TOP_FADE_MASK =
  'linear-gradient(to bottom, transparent 0px, rgba(0, 0, 0, 0.22) 20px, #000 40px, #000 100%)';

/**
 * 尾部窗口顶部渐隐：窗口只有 1~3 行（行高 20px），羽化带必须收紧到 22px ——
 * 套 {@link BODY_TOP_FADE_MASK} 的 40px 会把窗口里整行文字吃掉。
 * 用途 = 工具活动窗折叠态（工具行 / 思考行）尾部窗口。
 */
export const WINDOW_TOP_FADE_MASK = 'linear-gradient(to bottom, transparent 0, #000 22px)';

/**
 * 单行文本右缘渐隐：末尾 48px 内由实色过渡到全透。
 * 用途 = 思考行「流式同行预览」——流式中不用跳动的省略号，右缘柔化提示还有下文；
 * 终态预览不用它（走 `truncate` 省略号）。
 */
export const TEXT_RIGHT_FADE_MASK = 'linear-gradient(to right, #000 0, #000 calc(100% - 48px), transparent 100%)';
