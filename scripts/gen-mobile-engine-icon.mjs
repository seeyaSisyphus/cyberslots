// 一次性脚本：从桌面 EngineIcon.tsx 生成手机端同源拷贝（品牌 SVG 路径太长不宜手抄）。
import { readFileSync, writeFileSync } from 'node:fs';

const src = readFileSync('src/renderer/src/components/EngineIcon.tsx', 'utf8');
const start = src.indexOf('const ENGINE_PATHS');
if (start < 0) throw new Error('ENGINE_PATHS not found');
const body = src.slice(start);
const out = `/**
 * EngineIcon — 引擎品牌字形（桌面 EngineIcon 同源拷贝：codex=OpenAI 结、
 * kimi=K 字、opencode=块状光标、omp=π 渐变、claude=珊瑚橙星、dsh=鲸鱼、
 * antigravity=渐变拱线）。修改桌面端字形时同步此文件。
 */

import { useId } from 'react';

type EngineId = string;

${body}
`;
writeFileSync('mobile/src/components/EngineIcon.tsx', out);
console.log('written', out.length, 'chars');
