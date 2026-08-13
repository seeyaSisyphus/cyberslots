// 萌宠帧抠图（资源管线，换图后手动重跑）：
//   resources/slotbot_frame1~4.png（纯绿底） -> resources/slotbot/f1~f4.png（透明，统一画布，脚底对齐）
// 处理：色度键（g-max(r,b) 映射 alpha，20~60 软过渡）+ 去绿溢色 + 帧4按帧1高度归一 + 包围盒贴画布
// 用法：node scripts/key-slotbot.mjs
import { PNG } from 'pngjs';
import fs from 'node:fs';
import path from 'node:path';
const R = path.resolve(import.meta.dirname, '..'), OUT = path.join(R, 'resources', 'slotbot');
const key = (p) => { const d = p.data; for (let i = 0; i < d.length; i += 4) { const r = d[i], g = d[i+1], b = d[i+2], m = Math.max(r, b), o = g - m; let a = 255; if (g > 90 && o > 20) a = o >= 60 ? 0 : Math.round(255*(60-o)/40); d[i+3] = a; if (a > 0 && g > m) d[i+1] = m; } };
const bb = (p) => { const { width: w, height: h, data: d } = p; let a = w, b = -1, c = h, e = -1; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[(y*w+x)*4+3] > 8) { if (x < a) a = x; if (x > b) b = x; if (y < c) c = y; if (y > e) e = y; } if (b < 0) throw new Error('empty frame'); return { a, b, c, e, w: b-a+1, h: e-c+1 }; };
const rs = (p, s) => { const w = p.width, h = p.height, W = Math.round(w*s), H = Math.round(h*s), o = new PNG({ width: W, height: H }); for (let y = 0; y < H; y++) { const Y = Math.min((y+.5)/s-.5, h-1.001), y0 = Math.max(0, Y|0), fy = Y-y0; for (let x = 0; x < W; x++) { const X = Math.min((x+.5)/s-.5, w-1.001), x0 = Math.max(0, X|0), fx = X-x0; for (let c = 0; c < 4; c++) { const A = p.data[(y0*w+x0)*4+c], B = p.data[(y0*w+Math.min(x0+1,w-1))*4+c], C = p.data[(Math.min(y0+1,h-1)*w+x0)*4+c], D = p.data[(Math.min(y0+1,h-1)*w+Math.min(x0+1,w-1))*4+c]; o.data[(y*W+x)*4+c] = Math.round(A*(1-fx)*(1-fy)+B*fx*(1-fy)+C*(1-fx)*fy+D*fx*fy); } } } return o; };
const F = [1,2,3,4].map((n) => { const p = PNG.sync.read(fs.readFileSync(path.join(R, 'resources', `slotbot_frame${n}.png`))); key(p); return p; });
const B = F.map(bb);
const s4 = B[0].h / B[3].h;
if (Math.abs(s4-1) > 0.03) { F[3] = rs(F[3], s4); B[3] = bb(F[3]); console.log(`frame4 x${s4.toFixed(3)}`); }
const W = Math.max(...B.map((b) => b.w)), H = Math.max(...B.map((b) => b.h));
fs.mkdirSync(OUT, { recursive: true });
F.forEach((p, i) => { const b = B[i], o = new PNG({ width: W, height: H, fill: false }), ox = Math.round((W-b.w)/2)-b.a, oy = H-b.h-b.c; for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) { const X = x+ox, Y = y+oy; if (X < 0 || Y < 0 || X >= W || Y >= H) continue; const s = (y*p.width+x)*4, t = (Y*W+X)*4; for (let c = 0; c < 4; c++) o.data[t+c] = p.data[s+c]; } fs.writeFileSync(path.join(OUT, `f${i+1}.png`), PNG.sync.write(o)); console.log(`f${i+1}.png ${W}x${H}`); });
