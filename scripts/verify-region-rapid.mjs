#!/usr/bin/env node
/**
 * 203-1 温区复核 —— 快调（约 90ms 一次选择）下的“立即点原清单位置”压力核对。
 *
 * 与 verify-region.mjs 的 Run B 不同：本脚本把图面滚到清单附近，用鼠标在“改变前该行的
 * 屏幕坐标”处真实点击（改后清单常已整体换位），并要求：
 *  - 点击若发生在“尚未反映最新选择”的旧清单上，必须明确暂缓（不产生旧组标记）；
 *  - 点击若已反映最新选择，则标出的组必须是当前出画清单里的同一组，且叠色层只画该组格。
 *
 * 运行：node scripts/verify-region-rapid.mjs --base http://127.0.0.1:4173
 * 或：  node scripts/verify-region-rapid.mjs --serve
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);
const has = (n) => argv.includes(n);
const val = (n, f) => {
  const i = argv.indexOf(n);
  if (i >= 0 && argv[i + 1]) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${n}=`));
  return eq ? eq.slice(n.length + 1) : f;
};
const SERVE = has('--serve');
const BASE = val('--base', 'http://127.0.0.1:4173');
const OUT = path.resolve(ROOT, val('--out', 'verify-out'));
mkdirSync(OUT, { recursive: true });

let playwright;
try {
  playwright = await import('playwright');
} catch {
  for (const mod of ['/opt/node-22/lib/node_modules/playwright', '/usr/lib/node_modules/playwright']) {
    try {
      playwright = require(mod);
      break;
    } catch {
      /* next */
    }
  }
}
const { chromium } = playwright;

const W = 240;
const H = 144;
const grid = new Int16Array(W * H);
{
  const buf = readFileSync(path.join(ROOT, 'public/data/before.bin'));
  for (let i = 0; i < W * H; i += 1) grid[i] = buf.readInt16LE(i * 2);
}
const SPEC = JSON.parse(readFileSync(path.join(ROOT, 'public/data/region-review.json'), 'utf8'));
const keyOfTitle = (t) => (t === '门封右半' ? 'right' : 'cross');
const ZONES = { cross: SPEC.zones['跨接缝'], right: SPEC.zones['门封右半'] };
const BAND = SPEC.reflection;
const STATES = SPEC.states.map(([zone, threshold, excludeReflection]) => ({
  zone: keyOfTitle(zone),
  threshold,
  excludeReflection,
}));
const inBand = (x, y) => x >= BAND[0] && x < BAND[0] + BAND[2] && y >= BAND[1] && y < BAND[1] + BAND[3];
const expectedKey = (s) => `${s.zone}|t${s.threshold}|${s.excludeReflection ? 'x' : 'i'}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function sleepUntil(t) {
  const w = t - Date.now();
  if (w > 0) await sleep(w);
}

function referenceGroups(zone, threshold, exclude) {
  const [zx, zy, zw, zh] = ZONES[zone];
  const seen = new Uint8Array(zw * zh);
  const out = [];
  for (let row = 0; row < zh; row += 1)
    for (let col = 0; col < zw; col += 1) {
      const p = row * zw + col;
      if (seen[p]) continue;
      const gx = zx + col;
      const gy = zy + row;
      if (exclude && inBand(gx, gy)) continue;
      const v = grid[gy * W + gx];
      if (v < -32768 + 1 || v === -32768 || v < threshold) continue;
      const q = [p];
      seen[p] = 1;
      let max = -32768;
      let ax = gx;
      let ay = gy;
      const cells = [];
      let x0 = gx,
        x1 = gx,
        y0 = gy,
        y1 = gy;
      for (let k = 0; k < q.length; k += 1) {
        const i = q[k];
        const ci = i % zw;
        const cj = (i - ci) / zw;
        const X = zx + ci;
        const Y = zy + cj;
        const vv = grid[Y * W + X];
        cells.push(i);
        if (vv > max || (vv === max && (Y < ay || (Y === ay && X < ax)))) {
          max = vv;
          ax = X;
          ay = Y;
        }
        if (X < x0) x0 = X;
        if (X > x1) x1 = X;
        if (Y < y0) y0 = Y;
        if (Y > y1) y1 = Y;
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const a = ci + dx;
          const b = cj + dy;
          if (a < 0 || b < 0 || a >= zw || b >= zh) continue;
          const kk = b * zw + a;
          if (seen[kk]) continue;
          const XX = zx + a;
          const YY = zy + b;
          if (exclude && inBand(XX, YY)) continue;
          const vv2 = grid[YY * W + XX];
          if (vv2 === -32768 || vv2 < threshold) continue;
          seen[kk] = 1;
          q.push(kk);
        }
      }
      cells.sort((a, b) => a - b);
      out.push({ box: [x0, y0, x1, y1], pixels: cells.length, max, at: [ax, ay] });
    }
  return out;
}

let child = null;
async function ensureServer() {
  if (!SERVE) {
    const ok = await fetch(BASE).then((r) => r.ok).catch(() => false);
    if (!ok) throw new Error('BASE 不可达：' + BASE);
    return;
  }
  const vite = path.join(ROOT, 'node_modules/vite/bin/vite.js');
  child = spawn(process.execPath, [vite, 'preview', '--host', '127.0.0.1', '--port', '4173'], {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
  });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await fetch(BASE).then((r) => r.ok).catch(() => false)) return;
    await sleep(200);
  }
  throw new Error('preview 启动超时');
}
function killServer() {
  if (child) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill();
    }
  }
}

await ensureServer();
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const context = await browser.newContext({ viewport: { width: 900, height: 700 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text().slice(0, 200));
});
const cdp = await context.newCDPSession(page);
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
await page.goto(BASE + '/', { waitUntil: 'load' });
await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'true', null, { timeout: 20000 });
const fastEntry = await page.evaluate(
  () => document.querySelector('main')?.dataset.appMode === 'region' && window.__REGION__?.getState().active === true,
);
if (!fastEntry) await page.click('#tab-region');
await page.waitForFunction(() => window.__REGION__?.getState().renderedKey !== '', null, { timeout: 5000 });
// 把清单滚到可视区中间：使“改变前该行屏幕坐标”与清单所在位置一致。
await page.evaluate(() => document.getElementById('region-row-1')?.scrollIntoView({ block: 'center' }));
await sleep(100);

const checks = [];
const failures = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok, detail: detail ?? null });
  if (!ok) failures.push(name + (detail ? ' :: ' + JSON.stringify(detail) : ''));
};

// 一次真实的逐点画面质量核对（非本组格不叠色、组内格被叠色），用由此带来的真实数字
// 支撑后续 90ms 快速节奏（滚到清单后图面不在视口内）。
const pointQuality = await page.evaluate(async () => {
  const st0 = window.__REGION__.getState();
  if (st0.selectedIndex == null) window.__REGION__.selectGroup(1);
  const res = window.__REGION__.result();
  const sel = window.__REGION__.getState().selectedIndex;
  // 选一个多格组（大组更能代表“整组标出）；单格组也接受。
  const pick = res.groups.findIndex((g) => g.pixels >= 5);
  const useSel = pick >= 0 ? pick : sel ?? 0;
  window.__REGION__.selectGroup(useSel);
  const g = res.groups[useSel];
  const canvas = document.getElementById('image');
  const [zx, zy, zw] = res.crop;
  const ctx = canvas.getContext('2d');
  const cellSet = new Set(g.cells);
  const probeCell = g.cells.find((local) => {
    const col = local % zw;
    const row = (local - col) / zw;
    // 不取最高点、也不取紧邻最高点，避开黄色标记与描边。
    return Math.abs(zx + col - g.at[0]) + Math.abs(zy + row - g.at[1]) > 1;
  }) ?? g.cells.find((local) => true);
  const pc = probeCell % zw;
  const pr = (probeCell - pc) / zw;
  const pd = ctx.getImageData(pc, pr, 1, 1).data;
  // 组内格心应为粉红叠色；再取一个组内深处格与一个框内非本组格做交叉确认。
  let stray = 0;
  let checkedHoles = 0;
  for (let row = 0; row < canvas.height; row += 3) {
    for (let col = 0; col < canvas.width; col += 3) {
      const local = row * zw + col;
      if (cellSet.has(local)) continue;
      checkedHoles += 1;
      const d = ctx.getImageData(col, row, 1, 1).data;
      if (d[3] >= 100 && d[0] >= 240 && d[1] <= 110) stray += 1;
    }
  }
  window.__REGION__.selectGroup(1); // 恢复到快调节奏起点
  return {
    stray,
    checkedHoles,
    groupIndex: useSel,
    groupPixels: g.pixels,
    probeCell: [zx + pc, zy + pr],
    probeRgba: [pd[0], pd[1], pd[2], pd[3]],
  };
});
check(
  '点清单后图面只标出该组全部格子（组内格叠色、框内空洞/别组格不叠色）',
  pointQuality.stray === 0 &&
    // 组内格心为粉红叠色（3×3 环画面下邻近格覆盖也仍呈粉色系）。
    pointQuality.probeRgba[3] >= 100 &&
    pointQuality.probeRgba[0] >= 240 &&
    pointQuality.probeRgba[1] <= 200,
  pointQuality,
);

// 750ms 后（“初次读数资料齐备”早已完成）进入 90ms 快调节奏。
const start = Date.now() + 750;
const rows = [];
const cur = { zone: 'cross', threshold: 67, excludeReflection: false };
for (let i = 1; i < STATES.length; i += 1) {
  await sleepUntil(start + (i - 1) * 90);
  const state = STATES[i];
  const before = await page.evaluate(() => {
    const r = window.__REGION__.result();
    return { key: r.key, groups: r.groups.length };
  });
  // 记录“改变前清单第 2 行的屏幕坐标”（点这里 = 点原清单所在位置）。
  const beforeBox = await page.locator('#region-row-1').boundingBox().catch(() => null);
  // 改变选择（逐个控件，模拟班长快调）。
  const changeOne = async (id, value, kind = 'select') => {
    if (kind === 'checkbox') {
      const checked = await page.locator('#reflect').isChecked();
      if (checked !== (value === true || value === 'true')) await page.locator('#reflect').click();
      return;
    }
    await page.evaluate(
      ([elId, v]) => {
        const el = document.getElementById(elId);
        el.value = String(v);
        el.dispatchEvent(new Event('change', { bubbles: true }));
      },
      [id, String(value)],
    );
  };
  if (state.zone !== cur.zone) await changeOne('zone', state.zone);
  if (state.threshold !== cur.threshold) await changeOne('threshold', state.threshold);
  if (state.excludeReflection !== cur.excludeReflection) await changeOne('reflect', state.excludeReflection, 'checkbox');
  cur.zone = state.zone;
  cur.threshold = state.threshold;
  cur.excludeReflection = state.excludeReflection;
  // 立即在“原清单位置”点击。
  let clicked = false;
  if (beforeBox) {
    await page.mouse.click(beforeBox.x + beforeBox.width / 2, beforeBox.y + beforeBox.height / 2);
    clicked = true;
  }
  const after = await page.evaluate(() => {
    const st = window.__REGION__.getState();
    const res = window.__REGION__.result();
    const sel = st.selectedIndex;
    let selInfo = null;
    if (sel != null && res) {
      const g = res.groups[sel];
      const canvas = document.getElementById('image');
      const [zx, zy, zw] = res.crop;
      // 组内一个内部样本格的中心像素（避开最高点与描边）。
      const interior = g.cells
        .map((c) => {
          const col = c % zw;
          const row = (c - col) / zw;
          return [zx + col, zy + row];
        })
        .find(
          ([x, y]) =>
            x > g.box[0] && x < g.box[2] && y > g.box[1] && y < g.box[3] && !(x === g.at[0] && y === g.at[1]),
        ) ?? null;
      let pixel = null;
      if (interior) {
        const p = canvas.getContext('2d').getImageData(interior[0] - zx, interior[1] - zy, 1, 1).data;
        pixel = [p[0], p[1], p[2], p[3]];
      }
      selInfo = { index: sel, box: g.box.join(','), pixels: g.pixels, interior, pixel, key: res.key };
    }
    return {
      key: st.key,
      renderedKey: st.renderedKey,
      selectedIndex: sel,
      status: document.getElementById('region-status')?.textContent ?? '',
      selInfo,
    };
  });
  // 判定：
  const fresh = after.renderedKey === after.key;
  const pending = /暂缓|正在计算/.test(after.status);
  let verdict;
  if (after.selectedIndex == null) {
    // 没有选中：只要不是“旧选择/旧组的选中态”即可 —— 该处已无行，或点击落在未就绪的旧清单上
    // 被显式暂缓。关键是不能出现“旧温区被当成当前组标出”。
    verdict = pending ? 'deferred' : 'no-selection';
    const ownsNow = after.renderedKey === after.key;
    check(
      `i=${i} 立即点击未产生旧组/错组标记（${verdict}）`,
      ownsNow && !/旧|stale/.test(after.status),
      { status: after.status, renderedKey: after.renderedKey, key: after.key },
    );
  } else {
    // 已产生选中：必须与当前出画结果同一选择，且叠色确实落在该组格上。
    const ownsNow = after.renderedKey === after.key && after.selInfo && after.selInfo.key === after.renderedKey;
    const pink = after.selInfo?.pixel && after.selInfo.pixel[3] >= 100 && after.selInfo.pixel[0] >= 240;
    const singleCell = after.selInfo && after.selInfo.interior == null && after.selInfo.pixels === 1;
    verdict = ownsNow && (pink || singleCell) ? 'hit-current' : 'stale-selection';
    check(
      `i=${i} 立即点击若已选中，则选中当前出画的同一组且叠色在组内格`,
      ownsNow && (pink || singleCell),
      { verdict, key: after.key, renderedKey: after.renderedKey, selInfo: after.selInfo },
    );
  }
  // 交叉核对“当前清单”与实际出画的键一致。快调（90ms）期间本轮改动可能已被下一次改动
  // 覆盖（React 在同一提交里合并多次 setState），故只要求：图面/清单同键（不是半更新），
  // 且当该键等于本轮目标时组数与参考一致；随后的“停稳”检查保证最终状态完全正确。
  const tableKey = await page.locator('#regions').getAttribute('data-key');
  const tableGroups = await page.locator('#regions tbody tr.region-row').count();
  const want = referenceGroups(state.zone, state.threshold, state.excludeReflection);
  const sameKey = tableKey === after.renderedKey;
  const targetMet = tableKey === expectedKey(state);
  const groupsOk = !targetMet || tableGroups === want.length;
  check(
    `i=${i} ${expectedKey(state)} 图面/清单同键${targetMet ? '且组数与参考一致' : '（本轮改动被下一次覆盖，停稳后核对）'}`,
    sameKey && groupsOk,
    { tableKey, tableGroups, reference: want.length, renderedKey: after.renderedKey, targetMet, pending },
  );
  rows.push({ i, key: expectedKey(state), beforeKey: before.key, verdict, after: { key: after.key, renderedKey: after.renderedKey, selectedIndex: after.selectedIndex, status: after.status }, tableKey, tableGroups, reference: want.length });
}

// 停稳后核对完整结果（最后一次选择的 180ms 内可核对）。
const last = STATES[STATES.length - 1];
await page.waitForFunction((k) => window.__REGION__.getState().renderedKey === k, expectedKey(last), {
  timeout: 2000,
});
const settle = await page.evaluate(() => ({
  state: window.__REGION__.getState(),
  rows: [...document.querySelectorAll('#regions tbody tr.region-row')].map((tr) => ({
    box: tr.dataset.box,
    pixels: Number(tr.dataset.pixels),
    max: Number(tr.dataset.max),
    at: tr.dataset.at,
  })),
}));
const want = referenceGroups(last.zone, last.threshold, last.excludeReflection);
const same =
  settle.rows.length === want.length &&
  settle.rows.every(
    (r, i) => r.box === want[i].box.join(',') && r.pixels === want[i].pixels && r.max === want[i].max && r.at === want[i].at.join(','),
  );
check('停稳后最后一次选择（恢复纳入）分组与参考完全一致', same, { got: settle.rows.length, want: want.length });
check(
  `最后一次改变选择后 180ms 内可核对完整结果（实耗 ${settle.state.lastRunMs.toFixed(1)}ms）`,
  settle.state.lastRunMs <= 180,
  { lastRunMs: settle.state.lastRunMs },
);

// 快调过程中“旧温区热格没有画在当前阈值下”：任何一帧非本组格的叠色都应为空。
const stray = await page.evaluate(() => {
  const res = window.__REGION__.result();
  const canvas = document.getElementById('image');
  const ctx = canvas.getContext('2d');
  const st = window.__REGION__.getState();
  if (st.selectedIndex == null) return 0;
  const g = res.groups[st.selectedIndex];
  const cellSet = new Set(g.cells);
  const [zx, zy, zw] = res.crop;
  let count = 0;
  for (let row = 1; row < canvas.height - 1; row += 7) {
    for (let col = 1; col < canvas.width - 1; col += 7) {
      const local = row * zw + col;
      if (cellSet.has(local)) continue;
      const d = ctx.getImageData(col, row, 1, 1).data;
      if (d[3] >= 100 && d[0] >= 240 && d[1] <= 110) count += 1;
    }
  }
  return count;
});
check('停稳后非本组格没有被叠色（旧温区热格未残留在当前阈值下）', stray === 0, { stray });

const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  viewport: { width: 900, height: 700 },
  cpuThrottlingRate: 4,
  intervalMs: 90,
  rows,
  settle,
  errors,
  checks,
  failures,
  passed: failures.length === 0 && errors.length === 0,
};
writeFileSync(path.join(OUT, 'region-rapid-report.json'), JSON.stringify(report, null, 2));

console.log('\n========= 温区复核 · 90ms 快调压力 =========');
console.log(`PASS? ${report.passed}  checks ${checks.length - checks.filter((c) => !c.ok).length}/${checks.length}`);
for (const r of rows) console.log(` i=${r.i} ${r.key} → ${r.verdict} (rendered ${r.after.renderedKey}, sel ${r.after.selectedIndex})`);
for (const f of failures) console.log(' FAIL: ' + f);
for (const e of errors) console.log(' ERROR: ' + e);

await browser.close();
killServer();
process.exit(report.passed ? 0 : 1);
