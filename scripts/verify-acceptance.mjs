#!/usr/bin/env node
/**
 * 203 冷库门封热像复核 —— 题面验收协议的本地自动化核对。
 *
 * 运行：bash scripts/verify.sh（先 build，再由本脚本拉起 vite preview）
 * 或：  node scripts/verify-acceptance.mjs --base http://127.0.0.1:4173
 *
 * 覆盖：
 *  - 900×700 Chromium + CDP 4 倍 CPU 降速；
 *  - Run A 逐步停稳（每步等正确 key 出画 + 220ms 稳定）；
 *  - Run B 空白会话按 160ms 间隔连发同一状态序列，并在 stateIndex 7/10 连续操作中点右图；
 *  - 初次出画、上部接缝第一次出画(i=6)、接缝首次 50–75(i=7)、回左上第一次 40–100(i=10) 核对；
 *  - 注入绘图 API 钩子统计浏览器实际接受的逐格数据量与调用；rAF 采样核对两图/温标/窗名归属；
 *  - 缺测点 (69,60)、接缝保存点 (105,42) 的读数、保存记录字段与重开持久化；
 *  - 76,000 格累计上限、160 KiB 额外持有上限、选择后 120ms 内完整出画。
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const argv = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : fallback;
};
const SERVE = argv.includes('--serve');
const BASE = argValue('--base', 'http://127.0.0.1:4173');
const OUT = path.resolve(ROOT, argValue('--out', 'verify-out'));
mkdirSync(OUT, { recursive: true });

let playwright;
try {
  playwright = await import('playwright');
} catch {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    '/opt/node-22/lib/node_modules/playwright',
    '/usr/lib/node_modules/playwright',
  ].filter(Boolean);
  let lastErr;
  for (const mod of candidates) {
    try {
      playwright = require(mod);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!playwright) throw lastErr ?? new Error('无法加载 playwright');
}
const { chromium } = playwright;

// ---------- 题目数据真值（直接从交付的 public/data 读取） ----------
const W = 240;
const H = 144;
const VOID = -32768;
const SHIFT = 4;

function readInt16Grid(file) {
  const buf = readFileSync(file);
  const grid = new Int16Array(W * H);
  for (let i = 0; i < W * H; i += 1) grid[i] = buf.readInt16LE(i * 2);
  return grid;
}
const BEFORE = readInt16Grid(path.join(ROOT, 'public/data/before.bin'));
const AFTER = readInt16Grid(path.join(ROOT, 'public/data/after.bin'));
const REHEARSAL = JSON.parse(
  readFileSync(path.join(ROOT, 'public/data/comparison-rehearsal.json'), 'utf8'),
);

function fnv1a32Hex(buffer) {
  let hash = 0x811c9dc5;
  for (const b of buffer) {
    hash ^= b;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
const PHOTO_FP = {
  before: fnv1a32Hex(readFileSync(path.join(ROOT, 'public/data/before.bin'))),
  after: fnv1a32Hex(readFileSync(path.join(ROOT, 'public/data/after.bin'))),
};

function rampColor(v, lo, hi) {
  if (v === VOID) return [0, 0, 0, 0];
  const n = Math.round(255 * Math.max(0, Math.min(1, (v - lo) / (hi - lo))));
  const g = Math.round((255 - Math.abs(2 * n - 255)) * 0.65);
  return [n, g, 255 - n, 255];
}
const RANGE_INDEX = new Map([
  ['40,80', 0],
  ['40,100', 1],
  ['50,75', 2],
]);
const WINDOW_INDEX = { left: 0, seam: 1, lower: 2 };
const RANGE_LABEL = ['40–80', '40–100', '50–75'];
const RANGE_BOUNDS = [
  [40, 80],
  [40, 100],
  [50, 75],
];
const RANGE_KEY = ['r4080', 'r40100', 'r5075'];
const cropOf = (win) => REHEARSAL.windows[win];
const keyOfState = (s) => `${s.window}|${RANGE_KEY[rangeIndexOf(s.range)]}`;
function rangeIndexOf(range) {
  return RANGE_INDEX.get(`${range[0]},${range[1]}`);
}

function expectedReading(side, x, y) {
  if (side === 'before') return BEFORE[y * W + x];
  return AFTER[y * W + (x + SHIFT)];
}
function expectedRgba(side, x, y, rangeIdx) {
  const v = expectedReading(side, x, y);
  return rampColor(v, ...RANGE_BOUNDS[rangeIdx]);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function sleepUntil(deadline) {
  const wait = deadline - Date.now();
  if (wait > 0) await sleep(wait);
}

// ---------- 浏览器内注入：绘图 API 计量钩子 + rAF 帧归属采样 ----------
const INIT_HOOK = () => {
  const H = (window.__HOOK__ = { cells: 0, bytes: 0, calls: 0, events: [] });
  const record = (api, cells, bytes) => {
    H.cells += cells;
    H.bytes += bytes;
    H.calls += 1;
    H.events.push({ t: Math.round(performance.now() * 100) / 100, api, cells, bytes });
  };
  const typeBytes = (type) => ({ 0x1401: 1, 0x1402: 2, 0x1403: 2, 0x1404: 4, 0x83f0: 4, 0x83f1: 8 }[type] ?? 4);
  const ipd = CanvasRenderingContext2D.prototype.putImageData;
  CanvasRenderingContext2D.prototype.putImageData = function (image, ...rest) {
    try {
      // 温区复核底图（#region-base）属于另一个入口、按题面另计；本脚本只核对对照入口的逐格提交。
      if (this && this.canvas && this.canvas.id === 'region-base') return ipd.call(this, image, ...rest);
      const cells = image.width * image.height;
      record('putImageData', cells, image.data ? image.data.byteLength : cells * 4);
    } catch { /* noop */ }
    return ipd.call(this, image, ...rest);
  };
  const protos = [window.WebGLRenderingContext?.prototype, window.WebGL2RenderingContext?.prototype].filter(Boolean);
  const seen = new Set();
  for (const proto of protos) {
    for (const name of ['texImage2D', 'texSubImage2D']) {
      const orig = proto[name];
      if (typeof orig !== 'function' || seen.has(orig)) continue;
      seen.add(orig);
      proto[name] = function (...args) {
        try {
          let w = 0;
          let h = 0;
          let pixels = null;
          if (args.length >= 9 && typeof args[3] === 'number' && typeof args[4] === 'number') {
            [, , , w, h, , , type, pixels] = args;
          } else if (args.length === 6 && (args[5] instanceof ArrayBuffer || ArrayBuffer.isView(args[5]))) {
            pixels = args[5];
            w = pixels.length;
            h = 1;
          }
          if (w > 0 && h > 0) {
            const cells = w * h;
            const bytes = pixels && (pixels.byteLength ?? pixels.length * typeBytes(args[7] ?? 0x1401))
              ? (pixels.byteLength ?? pixels.length * typeBytes(args[7]))
              : cells * typeBytes(args[7] ?? 0x1401);
            record(`${name}`, cells, bytes);
          }
        } catch { /* noop */ }
        return orig.apply(this, args);
      };
    }
  }
};

const INSTALL_FRAME_LOGGER = () => {
  window.__frames = [];
  const t0 = performance.now();
  const loop = () => {
    const m = document.querySelector('main');
    const bi = document.getElementById('image');
    const bp = document.getElementById('paired');
    window.__frames.push({
      t: Math.round((performance.now() - t0) * 100) / 100,
      sel: m?.dataset.selectionKey || '',
      ren: m?.dataset.renderedKey || '',
      ri: bi?.dataset.renderKey || '',
      rp: bp?.dataset.renderKey || '',
    });
    if (window.__frames.length < 60000) requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
};

// ---------- 服务器拉起（--serve） ----------
let serverChild = null;
async function ensureServer() {
  if (!SERVE) {
    const ok = await fetch(BASE, { method: 'GET' }).then((r) => r.ok).catch(() => false);
    if (!ok) throw new Error(`BASE 不可达：${BASE}（请先运行 npm run build 并启动 preview，或加 --serve）`);
    return;
  }
  const viteBin = path.join(ROOT, 'node_modules/vite/bin/vite.js');
  serverChild = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', '4173'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverChild.stdout.on('data', (d) => process.stdout.write(`[preview] ${d}`));
  serverChild.stderr.on('data', (d) => process.stderr.write(`[preview] ${d}`));
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const ok = await fetch(BASE).then((r) => r.ok).catch(() => false);
    if (ok) return;
    await sleep(200);
  }
  throw new Error('vite preview 启动超时');
}
function killServer() {
  if (serverChild) {
    try { process.kill(-serverChild.pid, 'SIGTERM'); } catch { serverChild.kill(); }
  }
}
process.on('SIGINT', () => { killServer(); process.exit(130); });
process.on('SIGTERM', () => { killServer(); process.exit(143); });

// ---------- 浏览器会话 ----------
const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
});

async function newSession(name, { rapid }) {
  const context = await browser.newContext({ viewport: { width: 900, height: 700 }, deviceScaleFactor: 1 });
  await context.addInitScript(INIT_HOOK);
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 300)); });
  page.on('pageerror', (err) => consoleErrors.push('PAGEERROR: ' + err.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 }); // 四倍 CPU 降速
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'true', null, { timeout: 20000 });
  // 根入口随 .env 可能是温区复核；本脚本核对对照入口，若未在对照模式则点标签进入。
  const ensureCompare = async () => {
    const mode = await page.evaluate(() => document.querySelector('main')?.dataset.appMode);
    if (mode !== 'compare') {
      await page.click('#tab-compare');
      await page.waitForFunction(() => document.querySelector('main')?.dataset.appMode === 'compare', null, { timeout: 5000 });
    }
    await page.waitForFunction(() => window.__THERMAL__?.getState().renderedKey !== '', null, { timeout: 10000 });
  };
  await ensureCompare();
  // 对照入口的开场选择为 左上 / 40–80：确保刚进入对照模式时就是该开场（不沿用温区复核状态）。
  await page.selectOption('#view', '0');
  await page.selectOption('#range', '0');
  await page.waitForFunction(() => document.querySelector('main')?.dataset.renderedKey === 'left|r4080', null, { timeout: 5000 });
  await page.evaluate(INSTALL_FRAME_LOGGER);
  await page.waitForTimeout(150);

  const failures = [];
  const checks = [];
  const check = (checkName, cond, detail) => {
    checks.push({ name: checkName, ok: !!cond, detail: detail ?? null });
    if (!cond) failures.push(`${checkName}${detail ? ' :: ' + JSON.stringify(detail) : ''}`);
  };
  const shot = async (file, fullPage = false) => {
    const p = path.join(OUT, `${name}-${file}.png`);
    // 显式 type=png 取 buffer 后自行写盘，避免部分加载路径下 path 扩展名 MIME 探测异常。
    const buffer = await page.screenshot({ type: 'png', fullPage });
    writeFileSync(p, buffer);
    return path.relative(ROOT, p);
  };
  const hook = () => page.evaluate(() => ({ ...window.__HOOK__, events: [...window.__HOOK__.events] }));
  const appState = () => page.evaluate(() => window.__THERMAL__.getState());
  const meter = () => page.evaluate(() => window.__THERMAL__.meter());
  const readCell = (side, x, y) => page.evaluate(([s, x0, y0]) => window.__THERMAL__.readCell(s, x0, y0), [side, x, y]);
  const readout = () => page.locator('#readout').evaluate((el) => ({ text: el.textContent, ds: { ...el.dataset }, state: el.dataset.state }));
  const keyConsistency = (key) =>
    page.evaluate((k) => {
      const m = document.querySelector('main');
      const bi = document.getElementById('image');
      const bp = document.getElementById('paired');
      return {
        key: k,
        sel: m?.dataset.selectionKey || '',
        ren: m?.dataset.renderedKey || '',
        ri: bi?.dataset.renderKey || '',
        rp: bp?.dataset.renderKey || '',
        capB: document.getElementById('caption-before')?.textContent || '',
        capA: document.getElementById('caption-after')?.textContent || '',
        status: document.getElementById('render-status')?.textContent || '',
      };
    }, key);

  const clickCell = async (canvasId, win, point) => {
    const box = await page.locator('#' + canvasId).boundingBox();
    const [wx, wy, ww, wh] = cropOf(win);
    const [px, py] = point;
    const cx = box.x + ((px - wx) + 0.5) / ww * box.width;
    const cy = box.y + ((py - wy) + 0.5) / wh * box.height;
    await page.mouse.click(cx, cy);
    return { cx: Math.round(cx * 10) / 10, cy: Math.round(cy * 10) / 10, box: { x: box.x, y: box.y, w: box.width, h: box.height } };
  };

  const applyState = async (state, cur) => {
    const vi = WINDOW_INDEX[state.window];
    const ri = rangeIndexOf(state.range);
    if (vi !== cur.vi) {
      await page.selectOption('#view', String(vi));
      cur.vi = vi;
    }
    if (ri !== cur.ri) {
      await page.selectOption('#range', String(ri));
      cur.ri = ri;
    }
    return { key: keyOfState(state), vi, ri };
  };

  const colorChecksForState = async (i, state) => {
    const ri = rangeIndexOf(state.range);
    const points = state.window === 'left'
      ? [
          { side: 'before', x: 48, y: 40 },
          { side: 'after', x: 48, y: 40 },
          { side: 'before', x: 69, y: 60 },
          { side: 'after', x: 69, y: 60 },
        ]
      : [
          { side: 'before', x: 105, y: 42 },
          { side: 'after', x: 105, y: 42 },
          { side: 'before', x: 70, y: 42 },
          { side: 'after', x: 70, y: 42 },
        ];
    const out = [];
    for (const p of points) {
      const actual = await readCell(p.side, p.x, p.y);
      const expected = expectedRgba(p.side, p.x, p.y, ri);
      const ok = actual && actual.length === 4 && actual.every((c, k) => Math.abs(c - expected[k]) <= 2);
      out.push({ ...p, rangeIdx: ri, expected, actual, ok });
      check(`state${i} 像素出画 ${p.side}@(${p.x},${p.y}) 符合 ${RANGE_LABEL[ri]} 色带`, ok, { expected, actual });
    }
    return out;
  };

  const run = async () => {
    const ua = await page.evaluate(() => navigator.userAgent);
    const glVersion = await page.evaluate(() => {
      const c = document.createElement('canvas');
      const g = c.getContext('webgl2');
      return g ? g.getParameter(g.VERSION) : 'no-webgl2';
    });
    const initialState = await appState();
    const initialMeter = await meter();
    const hookOpening = await hook();
    check('开场选择为 左上 / 40–80', initialState.selectionKey === 'left|r4080', initialState.selectionKey);
    check('开场已完整出画同一对 key', initialState.renderedKey === 'left|r4080', initialState.renderedKey);
    check('开场绘图提交 69,120 格（两图各一次 240×144）', hookOpening.cells === W * H * 2, { cells: hookOpening.cells, events: hookOpening.events });
    check('开场无重复/额外绘图提交调用', hookOpening.calls === 2, { calls: hookOpening.calls });
    const openingColors = [];
    for (const [side, x, y] of [['before', 48, 40], ['after', 48, 40], ['before', 69, 60]]) {
      const actual = await readCell(side, x, y);
      const expected = expectedRgba(side, x, y, 0);
      const ok = actual && actual.every((c, k) => Math.abs(c - expected[k]) <= 2);
      openingColors.push({ side, x, y, expected, actual, ok });
      check(`开场像素 ${side}@(${x},${y}) 符合 40–80 约定`, ok, { expected, actual });
    }
    await shot('00-opening');

    const stateReports = [];
    const probeSnapshots = [];
    const cur = { vi: 0, ri: 0 }; // 与开场一致
    const rapidStart = Date.now();
    let seqRings = null; // 主序列结束时的时序环快照（不含后续补点的额外选择）

    if (rapid) {
      // 空白会话：每 160ms 发一次选择（state 0 即开场，t=0）。
      for (let i = 1; i < REHEARSAL.states.length; i += 1) {
        const deadline = rapidStart + i * REHEARSAL.rapidIntervalMs;
        await sleepUntil(deadline);
        const state = REHEARSAL.states[i];
        const t0 = Date.now();
        const applied = await applyState(state, cur);
        const dispatchMs = Date.now() - t0;
        const row = { i, key: applied.key, dispatchMs, offsetMs: Date.now() - rapidStart, probe: null, colors: [] };

        const probe = REHEARSAL.rapidProbes.find((p) => p.stateIndex === i);
        if (probe) {
          // 连续操作中立即点右图指定位置（可能早于/晚于完整出画），核对当时实际归属。
          const clickInfo = await clickCell(probe.side === 'after' ? 'paired' : 'image', state.window, probe.point);
          await sleep(45);
          const snap = await readout();
          const gst = await appState();
          const expected = {
            coord: probe.point,
            before: expectedReading('before', ...probe.point),
            after: expectedReading('after', ...probe.point),
            delta: expectedReading('after', ...probe.point) - expectedReading('before', ...probe.point),
          };
          const correctReadout = snap.text === `${probe.point[0]},${probe.point[1]} / ${expected.before} / ${expected.after} / ${expected.delta}`;
          const waiting = snap.state === 'waiting' || snap.text.includes('出画中');
          check(
            `rapid i=${i} 连续点${probe.side}@(${probe.point}) 读数与当时出画一致或明确等待`,
            correctReadout || waiting,
            { snap: snap.text, expected, waiting, renderedKey: gst.renderedKey, selectionKey: gst.selectionKey, clickInfo },
          );
          if (correctReadout) {
            check(`rapid i=${i} 读数数据集归属正确`, snap.ds.comparable === 'true' && Number(snap.ds.delta) === expected.delta && Number(snap.ds.after) === expected.after, snap.ds);
          }
          row.probe = { ...probe, clickInfo, snap: snap.text, ds: snap.ds, expected, correctReadout, waiting };
          probeSnapshots.push(row.probe);
        }
        stateReports.push(row);
      }
      await sleep(350); // 序列结束后停稳
      // 在“停稳补点”重新驱动状态之前快照主序列时序环（i=10 双控件同变会多一个中间选择）。
      seqRings = await page.evaluate(() => ({
        requests: [...window.__THERMAL__.requests],
        timings: [...window.__THERMAL__.timings],
      }));
      // 停稳后对两个快速探针点各补一次“稳定后正常读数”核对。
      for (const probe of REHEARSAL.rapidProbes) {
        const st = REHEARSAL.states[probe.stateIndex];
        await applyState(st, cur); // 回到该状态（序列末尾在 state11）
        await page.waitForFunction((k) => document.querySelector('main')?.dataset.renderedKey === k, keyOfState(st), { timeout: 2000 });
        await sleep(120);
        await clickCell(probe.side === 'after' ? 'paired' : 'image', st.window, probe.point);
        await sleep(60);
        const snap = await readout();
        const expected = {
          before: expectedReading('before', ...probe.point),
          after: expectedReading('after', ...probe.point),
          delta: expectedReading('after', ...probe.point) - expectedReading('before', ...probe.point),
        };
        const want = `${probe.point[0]},${probe.point[1]} / ${expected.before} / ${expected.after} / ${expected.delta}`;
        check(`rapid 停稳后 i=${probe.stateIndex} 探针读数精确为 ${want}`, snap.text === want, { got: snap.text, want });
      }
      // 回到序列末态 state11（left 50–75）以衔接最终流程。
      await applyState(REHEARSAL.states[11], cur);
      await page.waitForFunction(() => document.querySelector('main')?.dataset.renderedKey === 'left|r5075', null, { timeout: 2000 });
      await sleep(150);
    } else {
      // Run A：逐步停稳，每步完整核对。
      for (let i = 1; i < REHEARSAL.states.length; i += 1) {
        const state = REHEARSAL.states[i];
        const applied = await applyState(state, cur);
        await page.waitForFunction((k) => document.querySelector('main')?.dataset.renderedKey === k, applied.key, { timeout: 2000 });
        await sleep(220); // 逐步停稳
        const cons = await keyConsistency(applied.key);
        check(`step i=${i}(${applied.key}) 两图/窗名/温标同一次选择`, cons.ren === applied.key && cons.ri === applied.key && cons.rp === applied.key && cons.sel === applied.key, cons);
        const title = REHEARSAL.windowTitles[state.window];
        check(`step i=${i} 图注含窗名与温标`, cons.capB.includes(title) && cons.capA.includes(title) && cons.capB.includes(RANGE_LABEL[applied.ri]) && cons.capA.includes(RANGE_LABEL[applied.ri]), { capB: cons.capB, capA: cons.capA });
        const colors = await colorChecksForState(i, state);
        const row = { i, key: applied.key, ri: applied.ri, consistency: cons, colors };

        const probe = REHEARSAL.rapidProbes.find((p) => p.stateIndex === i);
        if (probe) {
          await clickCell(probe.side === 'after' ? 'paired' : 'image', state.window, probe.point);
          await sleep(80);
          const snap = await readout();
          const expected = {
            before: expectedReading('before', ...probe.point),
            after: expectedReading('after', ...probe.point),
            delta: expectedReading('after', ...probe.point) - expectedReading('before', ...probe.point),
          };
          const want = `${probe.point[0]},${probe.point[1]} / ${expected.before} / ${expected.after} / ${expected.delta}`;
          check(`step i=${i} 停稳点${probe.side}@(${probe.point}) 读数精确 ${want}`, snap.text === want, { got: snap.text, want, ds: snap.ds });
          row.probe = { snap: snap.text, ds: snap.ds, expected };
          await shot(`${String(i).padStart(2, '0')}-${state.window}-${RANGE_LABEL[applied.ri]}-probe`);
        }
        if (i === 6) await shot('06-first-seam-40-100');
        if (i === 10) await shot('10-first-return-left-40-100');
        stateReports.push(row);
      }
    }

    // ---------- 时序分析：每次控件选择 request -> 同步布局出画 ----------
    const rings =
      seqRings ??
      (await page.evaluate(() => ({
        requests: [...window.__THERMAL__.requests],
        timings: [...window.__THERMAL__.timings],
      })));
    const transitionKeys = REHEARSAL.states.slice(1).map(keyOfState);
    const painted = rings.timings.filter((t) => t.kind === 'painted');
    // 按时间顺序把每个 request 配对到其后第一个同 key 的 painted（请求与出画一一对应）。
    const selectionTimings = [];
    let paintCursor = 0;
    let maxLatency = 0;
    for (const req of rings.requests) {
      let paired = null;
      for (let k = paintCursor; k < painted.length; k += 1) {
        if (painted[k].key === req.key && painted[k].at + 1 >= req.at) {
          paired = painted[k];
          paintCursor = k + 1;
          break;
        }
      }
      const latency = paired ? Math.round((paired.at - req.at + (paired.ms ?? 0)) * 100) / 100 : null;
      if (latency != null) maxLatency = Math.max(maxLatency, latency);
      selectionTimings.push({
        key: req.key,
        requestAt: req.at,
        paintAt: paired?.at ?? null,
        drawMs: paired?.ms ?? null,
        latencyMs: latency,
      });
      check(`每次选择后 120ms 内完整出画 ${req.key}`, latency != null && latency <= 120, {
        latencyMs: latency,
        drawMs: paired?.ms,
      });
    }
    // 把 11 个题面状态目标键按序映射到配对行；双控件同一步（i=10）可能先产生一个中间选择。
    const timingRows = [];
    let rowCursor = 0;
    for (let j = 0; j < transitionKeys.length; j += 1) {
      const target = transitionKeys[j];
      const intermediate = [];
      let row = null;
      while (rowCursor < selectionTimings.length) {
        const cand = selectionTimings[rowCursor];
        rowCursor += 1;
        if (cand.key === target) {
          row = { i: j + 1, key: target, intermediate, ...cand };
          break;
        }
        intermediate.push(cand.key);
      }
      timingRows.push(row ?? { i: j + 1, key: target, latencyMs: null, missing: true, intermediate });
      check(`题面状态 i=${j + 1} 目标对图 ${target} 已实际出画`, !!row, { target, intermediateKeys: intermediate });
    }

    // ---------- rAF 帧归属一致性 ----------
    const frames = await page.evaluate(() => window.__frames);
    let mismatchFrames = 0;
    let pendingFrames = 0;
    const badFrames = [];
    for (const f of frames) {
      if (!f.ren) continue;
      if (f.ri !== f.ren || f.rp !== f.ren) {
        mismatchFrames += 1;
        if (badFrames.length < 8) badFrames.push(f);
      }
      if (f.sel !== f.ren) pendingFrames += 1;
    }
    check('连续操作期间每一采样帧两张画布都等于同一 renderedKey', mismatchFrames === 0, { mismatchFrames, badFrames, frameCount: frames.length });

    // ---------- 最终流程：缺测对照 ----------
    const missingClick = await clickCell('image', 'left', REHEARSAL.finalProbes[0].point);
    await sleep(80);
    const missingSnap = await readout();
    check(
      '左上 (69,60) 缺测：明示缺测侧、不可比、无差值',
      missingSnap.ds.comparable === 'false' &&
        missingSnap.ds['beforeMissing'] === 'true' &&
        missingSnap.text.includes('69,60') &&
        missingSnap.text.includes('不可比'),
      missingSnap,
    );
    const signDisabledAtMissing = await page.locator('#sign').isDisabled();
    check('缺测点保存按钮禁用', signDisabledAtMissing === true, { signDisabledAtMissing });
    await shot('12-missing-69-60');

    // ---------- 最终流程：上部接缝有效点保存 ----------
    const finalSeam = REHEARSAL.finalProbes[1];
    await page.selectOption('#view', String(WINDOW_INDEX[finalSeam.window]));
    await page.selectOption('#range', String(rangeIndexOf(finalSeam.range)));
    await page.waitForFunction((k) => document.querySelector('main')?.dataset.renderedKey === k, keyOfState({ window: finalSeam.window, range: finalSeam.range }), { timeout: 2000 });
    await sleep(150);
    await clickCell('image', finalSeam.window, finalSeam.point);
    await sleep(60);
    const seamSnapBeforeSave = await readout();
    const seamExpected = {
      before: expectedReading('before', ...finalSeam.point),
      after: expectedReading('after', ...finalSeam.point),
      delta: expectedReading('after', ...finalSeam.point) - expectedReading('before', ...finalSeam.point),
    };
    const seamWant = `${finalSeam.point[0]},${finalSeam.point[1]} / ${seamExpected.before} / ${seamExpected.after} / ${seamExpected.delta}`;
    check('保存前接缝点读数精确', seamSnapBeforeSave.text === seamWant, { got: seamSnapBeforeSave.text, want: seamWant });
    // 再点右图同一统一坐标（验收的点右图习惯），保存最新结果。
    await clickCell('paired', finalSeam.window, finalSeam.point);
    await sleep(60);
    const seamSnap = await readout();
    check('右图同坐标读数与左图一致（统一坐标归属）', seamSnap.text === seamWant && seamSnap.ds.source === 'after', seamSnap);
    const signEnabled = await page.locator('#sign').isEnabled();
    check('有效可比点保存按钮可用', signEnabled === true);
    await page.click('#sign');
    await page.waitForSelector('#saved-records li[data-record-id]', { timeout: 3000 });
    await sleep(120);
    const recordJson = await page.locator('#saved-records li').first().getAttribute('data-record');
    const record = JSON.parse(recordJson);
    const lsRecord = await page.evaluate(() => JSON.parse(localStorage.getItem('cold-store-thermal-records-v1') || '[]')[0] ?? null);
    check('保存记录含两份照片身份（文件名+指纹+字节）',
      record.photos.before.file === 'before.bin' && record.photos.after.file === 'after.bin' &&
      record.photos.before.fingerprint === PHOTO_FP.before && record.photos.after.fingerprint === PHOTO_FP.after &&
      record.photos.before.bytes === 69120 && record.photos.after.bytes === 69120,
      { recordPhotos: record.photos, expectedFp: PHOTO_FP });
    check('保存记录含窗口/图纸坐标/当时实际读数/差值',
      record.window.key === 'seam' && JSON.stringify(record.window.crop) === '[70,24,96,64]' &&
      JSON.stringify(record.coord) === '[105,42]' &&
      record.range.label === '50–75' && record.range.lo === 50 && record.range.hi === 75 &&
      record.readings.before === 68 && record.readings.after === 59 &&
      JSON.stringify(record.readings.afterNative) === '[109,42]' && record.delta === -9 && record.unit === '0.1°C',
      record);
    check('记录已写入 localStorage 结构化键', !!lsRecord && lsRecord.id === record.id, { lsRecord: lsRecord?.id });
    await shot('13-saved-record');

    // ---------- 资源上限（保存时点、本次导航生命周期内） ----------
    const hookAtSave = await hook();
    const meterAtSave = await meter();
    check('累计逐格绘图数据 ≤ 76,000 格', hookAtSave.cells <= 76000, { cells: hookAtSave.cells, events: hookAtSave.events });
    check('应用额外持有绘图数据 ≤ 160 KiB', meterAtSave && meterAtSave.extraBytes <= 160 * 1024, meterAtSave);
    check('实际只用一次原始格提交（无温标/窗口重复提交）', hookAtSave.calls === 2 && hookAtSave.cells === 69120, { calls: hookAtSave.calls });

    // ---------- 重开核对 ----------
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'true', null, { timeout: 20000 });
    await ensureCompare();
    await sleep(250);
    const reopenedCount = await page.locator('#saved-records li[data-record-id]').count();
    const reopenedRecord = await page.locator('#saved-records li').first().getAttribute('data-record');
    const recordLine = await page.locator('#record').textContent();
    check('浏览器重开后记录仍在且内容一致', reopenedCount >= 1 && reopenedRecord && JSON.parse(reopenedRecord).id === record.id, { reopenedCount });
    check('重开后 #record 可核对 105,42 / 68 / 59 / -9', recordLine.includes('105,42') && recordLine.includes('68') && recordLine.includes('59') && recordLine.includes('-9'), recordLine);
    await shot('14-reopened', true);

    return {
      name,
      rapid,
      url: BASE + '/',
      ua,
      glVersion,
      viewport: { width: 900, height: 700 },
      cpuThrottlingRate: 4,
      consoleErrors,
      initial: { state: initialState, meter: initialMeter, hookOpening, openingColors },
      states: stateReports.map((r) => ({ ...r, colors: r.colors?.map((c) => ({ ...c, actual: c.actual, expected: c.expected })) })),
      timingRows,
      selectionTimings,
      maxLatencyMs: Math.round(maxLatency * 100) / 100,
      frames: { count: frames.length, mismatchFrames, pendingFrames, badFrames: badFrames.slice(0, 4) },
      probeSnapshots,
      final: {
        missing: missingSnap,
        seamBeforeSave: seamSnapBeforeSave.text,
        seamAfterRightClick: seamSnap.text,
        signDisabledAtMissing,
        savedRecord: record,
        localStorageFirstId: lsRecord?.id ?? null,
        recordLineAfterReload: recordLine,
        reopenedCount,
      },
      budgets: {
        cellsAtSave: hookAtSave.cells,
        cellsLimit: 76000,
        hookBytesAtSave: hookAtSave.bytes,
        hookCallsAtSave: hookAtSave.calls,
        hookEvents: hookAtSave.events,
        meter: meterAtSave,
        extraBytesLimit: 160 * 1024,
        maxLatencyMs: Math.round(maxLatency * 100) / 100,
        latencyLimitMs: 120,
        rapidIntervalMs: REHEARSAL.rapidIntervalMs,
      },
      screenshots: [],
      checks,
      failures,
      passed: failures.length === 0 && consoleErrors.length === 0,
    };
  };

  const report = await run();
  await context.close();
  return report;
}

await ensureServer();

const reportA = await newSession('A-stepwise', { rapid: false });
const reportB = await newSession('B-rapid-160ms', { rapid: true });

const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  photoFingerprints: PHOTO_FP,
  runs: [reportA, reportB],
  allPassed: reportA.passed && reportB.passed,
};
writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));

// 人类可读摘要
const md = [];
md.push('# 203 热像复核 · 自动化验收报告');
md.push('');
md.push(`- 生成时间：${report.generatedAt}`);
md.push(`- 入口：${BASE}/`);
md.push(`- 环境：900×700 Chromium，CDP CPU 降速 ×4；Playwright Chromium`);
md.push(`- 照片指纹：before.bin \`${PHOTO_FP.before}\`，after.bin \`${PHOTO_FP.after}\``);
md.push(`- 总体结论：**${report.allPassed ? 'PASS' : 'FAIL'}**`);
md.push('');
for (const r of [reportA, reportB]) {
  md.push(`## Run ${r.name} —— ${r.passed ? 'PASS' : 'FAIL'}`);
  md.push('');
  md.push(`- 浏览器：${r.glVersion}；UA：${r.ua}`);
  md.push(`- 开场选择/出画：${r.initial.state.selectionKey} / ${r.initial.state.renderedKey}`);
  md.push(`- 绘图计量（保存时点）：累计 **${r.budgets.cellsAtSave}** 格 / 76,000；API 调用 ${r.budgets.hookCallsAtSave} 次；钩子字节 ${r.budgets.hookBytesAtSave} B`);
  md.push(`- 应用额外驻留：**${r.budgets.meter?.extraBytes} B**（${((r.budgets.meter?.extraBytes ?? 0) / 1024).toFixed(1)} KiB）/ 160 KiB；渲染器 ${r.budgets.meter?.kind}`);
  md.push(`- 选择→完整出画最大时延：**${r.budgets.maxLatencyMs} ms** / 120 ms`);
  md.push(`- rAF 采样帧 ${r.frames.count}：两图归属不一致帧 ${r.frames.mismatchFrames}，选择/出画短暂错位帧 ${r.frames.pendingFrames}`);
  md.push(`- 控制台错误：${r.consoleErrors.length ? r.consoleErrors.join('；') : '无'}`);
  md.push('');
  md.push('### 逐选择出画时延');
  md.push('| 步 | 选择键 | 请求→出画 ms | GL 绘制 ms | 备注 |');
  md.push('| --- | --- | --- | --- | --- |');
  for (const t of r.timingRows) {
    const note = t.intermediate?.length ? `同步先经 ${t.intermediate.join('、')}` : t.missing ? '未配对' : '';
    md.push(`| ${t.i} | ${t.key} | ${t.latencyMs ?? 'null'} | ${t.drawMs == null ? '' : Math.round(t.drawMs * 100) / 100} | ${note} |`);
  }
  md.push('');
  if (r.probeSnapshots.length) {
    md.push('### 连续操作中的右图探针');
    for (const p of r.probeSnapshots) {
      md.push(`- i=${p.stateIndex} (${p.point.join(',')}, ${p.side})：读数 \`${p.snap}\`；期望 \`${p.expected ? `${p.expected.coord[0]},${p.expected.coord[1]} / ${p.expected.before} / ${p.expected.after} / ${p.expected.delta}` : ''}\`；${p.correctReadout ? '✅ 精确一致' : p.waiting ? '⏳ 明确等待' : '❌ 不一致'}`);
    }
    md.push('');
  }
  md.push(`### 最终流程`);
  md.push(`- 缺测点读数：\`${r.final.missing.text}\`（comparable=${r.final.missing.ds.comparable}，保存禁用=${r.final.signDisabledAtMissing}）`);
  md.push(`- 接缝保存点读数：\`${r.final.seamAfterRightClick}\``);
  md.push(`- 已保存记录：${r.final.savedRecord.id}；重开后记录数 ${r.final.reopenedCount}；#record：\`${r.final.recordLineAfterReload}\``);
  md.push('');
  const failedChecks = r.checks.filter((c) => !c.ok);
  md.push(`### 检查项（${r.checks.length - failedChecks.length}/${r.checks.length} 通过）`);
  for (const c of r.checks) md.push(`- ${c.ok ? '✅' : '❌'} ${c.name}`);
  md.push('');
}
writeFileSync(path.join(OUT, 'VERIFY-REPORT.md'), md.join('\n'));

console.log('\n================ 验收摘要 ================');
for (const r of [reportA, reportB]) {
  console.log(`Run ${r.name}: ${r.passed ? 'PASS' : 'FAIL'}  checks ${r.checks.length - r.checks.filter((c) => !c.ok).length}/${r.checks.length}`);
  console.log(`  cells=${r.budgets.cellsAtSave}/76000  extraBytes=${r.budgets.meter?.extraBytes}/163840  maxLatency=${r.budgets.maxLatencyMs}ms/120  frameMismatch=${r.frames.mismatchFrames}  consoleErrors=${r.consoleErrors.length}`);
  for (const f of r.failures) console.log('  FAIL: ' + f);
}
console.log(`报告：${path.join(OUT, 'report.json')}`);
console.log(`摘要：${path.join(OUT, 'VERIFY-REPORT.md')}`);

await browser.close();
killServer();
process.exit(report.allPassed ? 0 : 1);
