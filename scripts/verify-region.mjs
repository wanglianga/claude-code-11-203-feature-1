#!/usr/bin/env node
/**
 * 203-1 温区复核 —— 按题面让定序的本地自动化核对。
 *
 * 运行：node scripts/verify-region.mjs --serve
 * 或：  node scripts/verify-region.mjs --base http://127.0.0.1:4173
 *
 * 覆盖：
 *  - 900×700 Chromium + CDP 4 倍 CPU 降速；空白会话；
 *  - 跨接缝检查区：纳入反光带时 67→72→78→72→67 反复升降判读线；
 *  - 切换一次排除状态（67 纳入→排除），在相同判读线 67 核对被拆开的温区；
 *  - 带着排除状态切到门封右半（67→72），再返回跨接缝并恢复纳入（67），复查原温区；
 *  - Run A 逐步停稳（每步等出画 + 停稳后核对图面/清单一致、清单点击标出整组）；
 *  - Run B 按约 90ms 改变一次选择，改变后立即点“清单所在位置”；
 *  - 首次读数资料齐备后 450ms 内得到正确图面与清单；此后最后一次改选择的 180ms 内可核对完整结果；
 *  - 每次会话从首次进入温区复核到回原区完成，逐格提取读数总次数 ≤ 16,000；
 *  - 温区分析读数副本/中间数据/预备资料/缓存峰值合计 ≤ 128 KiB；
 *  - 实际分组（对照独立参考实现）、热像局部高亮（叠色层像素回读）、时间与资源预算同时达标。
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

const W = 240;
const H = 144;
const VOID = -32768;

const SPEC = JSON.parse(readFileSync(path.join(ROOT, 'public/data/region-review.json'), 'utf8'));
const ZONE_KEYS = ['cross', 'right'];
const zoneKeyOf = (title) => (title === '门封右半' ? 'right' : 'cross');
const ZONES = {
  cross: SPEC.zones['跨接缝'],
  right: SPEC.zones['门封右半'],
};
const BAND = SPEC.reflection;
const STATES = SPEC.states.map(([zone, threshold, excludeReflection]) => ({
  zone: zoneKeyOf(zone),
  zoneTitle: zone,
  threshold,
  excludeReflection,
}));
const WITNESS = SPEC.witnesses;
const READ_LIMIT = 16000;
const MEMORY_LIMIT = 128 * 1024;
const FIRST_LIMIT_MS = 450;
const STEADY_LIMIT_MS = 180;
const RAPID_INTERVAL_MS = 90;

function readInt16Grid(file) {
  const buf = readFileSync(file);
  const grid = new Int16Array(W * H);
  for (let i = 0; i < W * H; i += 1) grid[i] = buf.readInt16LE(i * 2);
  return grid;
}
const BEFORE = readInt16Grid(path.join(ROOT, 'public/data/before.bin'));

const inBand = (x, y) => x >= BAND[0] && x < BAND[0] + BAND[2] && y >= BAND[1] && y < BAND[1] + BAND[3];

/** 独立参考实现：逐格扫描 + BFS 4 邻（对角不算相邻），与应用的复用基线算法互相独立。 */
function referenceGroups(zone, threshold, exclude) {
  const [zx, zy, zw, zh] = ZONES[zone];
  const seen = new Uint8Array(zw * zh);
  const groups = [];
  for (let row = 0; row < zh; row += 1) {
    for (let col = 0; col < zw; col += 1) {
      const p = row * zw + col;
      if (seen[p]) continue;
      const gx = zx + col;
      const gy = zy + row;
      if (exclude && inBand(gx, gy)) continue;
      const v = BEFORE[gy * W + gx];
      if (v === VOID || v < threshold) continue;
      const queue = [p];
      seen[p] = 1;
      let x0 = gx;
      let x1 = gx;
      let y0 = gy;
      let y1 = gy;
      let max = VOID;
      let ax = gx;
      let ay = gy;
      const cells = [];
      for (let k = 0; k < queue.length; k += 1) {
        const i = queue[k];
        const ci = i % zw;
        const cj = (i - ci) / zw;
        const X = zx + ci;
        const Y = zy + cj;
        const vv = BEFORE[Y * W + X];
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
          const vv2 = BEFORE[YY * W + XX];
          if (vv2 === VOID || vv2 < threshold) continue;
          seen[kk] = 1;
          queue.push(kk);
        }
      }
      cells.sort((a, b) => a - b);
      groups.push({ box: [x0, y0, x1, y1], pixels: cells.length, max, at: [ax, ay], cells });
    }
  }
  return groups;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function sleepUntil(deadline) {
  const wait = deadline - Date.now();
  if (wait > 0) await sleep(wait);
}

let serverChild = null;
async function ensureServer() {
  if (!SERVE) {
    const ok = await fetch(BASE, { method: 'GET' }).then((r) => r.ok).catch(() => false);
    if (!ok) throw new Error(`BASE 不可达：${BASE}（先 npm run build，再用 --base 指定已启动的 preview）`);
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
    try {
      process.kill(-serverChild.pid, 'SIGTERM');
    } catch {
      serverChild.kill();
    }
  }
}
process.on('SIGINT', () => {
  killServer();
  process.exit(130);
});
process.on('SIGTERM', () => {
  killServer();
  process.exit(143);
});

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
});

const expectedKey = (s) => `${s.zone}|t${s.threshold}|${s.excludeReflection ? 'x' : 'i'}`;

async function newSession(name, { rapid }) {
  const context = await browser.newContext({ viewport: { width: 900, height: 700 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 300));
  });
  page.on('pageerror', (err) => consoleErrors.push('PAGEERROR: ' + err.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.goto(BASE + '/', { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'true', null, { timeout: 20000 });

  const checks = [];
  const failures = [];
  const check = (checkName, cond, detail) => {
    checks.push({ name: checkName, ok: !!cond, detail: detail ?? null });
    if (!cond) failures.push(`${checkName}${detail ? ' :: ' + JSON.stringify(detail) : ''}`);
  };
  const shot = async (file, fullPage = false) => {
    const p = path.join(OUT, `${name}-${file}.png`);
    const buffer = await page.screenshot({ type: 'png', fullPage });
    writeFileSync(p, buffer);
    return path.relative(ROOT, p);
  };
  const regionState = () => page.evaluate(() => window.__REGION__?.getState() ?? null);
  const selectOptions = async (state, cur) => {
    if (cur.zone !== state.zone) await page.selectOption('#zone', state.zone);
    if (cur.threshold !== state.threshold) await page.selectOption('#threshold', String(state.threshold));
    if (cur.excludeReflection !== state.excludeReflection) {
      // 保证改动落在复选框上，而不是再次设置同值。
      const checked = await page.locator('#reflect').isChecked();
      if (checked !== state.excludeReflection) await page.locator('#reflect').click();
    }
    cur.zone = state.zone;
    cur.threshold = state.threshold;
    cur.excludeReflection = state.excludeReflection;
  };
  /** 直接派发一次 change（等价于用户改一次控件），返回回到脚本的时刻，便于量“改变后立即…”的耗时。 */
  const changeOne = async (id, value, kind = 'select') => {
    if (kind === 'checkbox') {
      // 真实点击复选框（React 受控 checkbox 对脚本派发的 change 不会改状态）。
      const checked = await page.locator('#reflect').isChecked();
      if (checked !== (value === true || value === 'true')) {
        await page.locator('#reflect').click();
      }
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
  const applyStateFast = async (state, cur) => {
    if (cur.zone !== state.zone) {
      await changeOne('zone', state.zone);
      cur.zone = state.zone;
    }
    if (cur.threshold !== state.threshold) {
      await changeOne('threshold', state.threshold);
      cur.threshold = state.threshold;
    }
    if (cur.excludeReflection !== state.excludeReflection) {
      await changeOne('reflect', state.excludeReflection, 'checkbox');
      cur.excludeReflection = state.excludeReflection;
    }
  };
  const waitRendered = async (key, timeout = 3000) => {
    await page.waitForFunction(
      (k) => window.__REGION__?.getState().renderedKey === k,
      key,
      { timeout },
    );
  };
  /** 只读取当前已出画的图面/清单快照。 */
  const readSnapshot = () =>
    page.evaluate(() => {
      const canvas = document.getElementById('image');
      const overlay = canvas;
      const ctx = overlay?.getContext('2d');
      const st = window.__REGION__?.getState() ?? null;
      const rows = [...document.querySelectorAll('#regions tbody tr.region-row')].map((tr) => ({
        index: Number(tr.dataset.index),
        box: tr.dataset.box,
        pixels: Number(tr.dataset.pixels),
        max: Number(tr.dataset.max),
        at: tr.dataset.at,
        cells: Number(tr.dataset.cells),
        selected: tr.classList.contains('is-selected'),
      }));
      return {
        state: st,
        table: {
          key: document.getElementById('regions')?.dataset.key ?? '',
          zone: document.getElementById('regions')?.dataset.zone ?? '',
          threshold: document.getElementById('regions')?.dataset.threshold ?? '',
          exclude: document.getElementById('regions')?.dataset.exclude ?? '',
          rows,
        },
        overlay: {
          key: overlay?.dataset.renderKey ?? '',
          zone: overlay?.dataset.zone ?? '',
          threshold: overlay?.dataset.threshold ?? '',
          exclude: overlay?.dataset.exclude ?? '',
          groups: overlay?.dataset.groups ?? '',
          selected: overlay?.dataset.selectedIndex ?? '',
          width: overlay?.width ?? 0,
          height: overlay?.height ?? 0,
        },
        readout: document.getElementById('region-readout')?.textContent ?? '',
        status: document.getElementById('region-status')?.textContent ?? '',
        count: document.getElementById('region-count')?.textContent ?? '',
        hasCtx: !!ctx,
      };
    });

  /** 叠色层像素中心颜色（用于核对“只在所选组内填充”）。 */
  const overlayPixel = (x, y) =>
    page.evaluate(
      ([px, py]) => {
        const c = document.getElementById('image');
        const [zx, zy, zw] = window.__REGION__.result().crop;
        const col = px - zx;
        const row = py - zy;
        if (col < 0 || row < 0 || col >= zw) return null;
        const d = c.getContext('2d').getImageData(col, row, 1, 1).data;
        return [d[0], d[1], d[2], d[3]];
      },
      [x, y],
    );

  /** 点击清单行的中心（“清单所在位置”）。 */
  const clickRow = async (index) => {
    const row = page.locator(`#region-row-${index}`);
    const box = await row.boundingBox();
    if (!box) return null;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };

  /** 核对一份快照的实际分组是否与参考实现完全一致。 */
  const verifyGroups = (snap, state) => {
    const expected = referenceGroups(state.zone, state.threshold, state.excludeReflection);
    const key = expectedKey(state);
    const rows = snap.table.rows;
    const same =
      rows.length === expected.length &&
      rows.every(
        (r, i) =>
          r.box === expected[i].box.join(',') &&
          r.pixels === expected[i].pixels &&
          r.max === expected[i].max &&
          r.at === expected[i].at.join(',') &&
          r.cells === expected[i].cells.length,
      );
    const tableOwns = snap.table.key === key && snap.table.zone === state.zone;
    const overlayOwns =
      snap.overlay.key === key &&
      snap.overlay.zone === state.zone &&
      snap.overlay.threshold === String(state.threshold) &&
      snap.overlay.exclude === String(state.excludeReflection) &&
      Number(snap.overlay.groups) === expected.length;
    const st = snap.state;
    const apiOwns =
      st && st.renderedKey === key && st.key === key && st.groups === expected.length;
    return { expected, same, tableOwns, overlayOwns, apiOwns, ok: same && tableOwns && overlayOwns && apiOwns };
  };

  /**
   * 在“与实际出画同一选择”的前提下，真实点击清单一行，核对叠色层只填充该组全部格子：
   * 组内每个中心有粉色叠色；框内非本组格（空洞、别组格）无粉色填充。
   * 外接框描边与最高点会覆盖边/最值格，采样时避开。
   */
  const verifyHighlight = async (state, groupIndex) => {
    const clicked = await page.evaluate(async (i) => {
      const row = document.getElementById(`region-row-${i}`);
      if (!row) return false;
      row.scrollIntoView({ block: 'center' });
      row.click();
      return true;
    }, groupIndex);
    await sleep(40);
    const info = await page.evaluate((i) => {
      const g = window.__REGION__.groupsAt()[i];
      const st = window.__REGION__.getState();
      return g ? { ...g, selectedIndex: st.selectedIndex, renderedKey: st.renderedKey, key: st.key } : null;
    }, groupIndex);
    if (!info) return { ok: false, reason: 'no group', clicked };
    const crop = await page.evaluate(() => window.__REGION__.result().crop);
    const [zx, zy, zw] = crop;
    const cells = info.cells.map((local) => {
      const col = local % zw;
      const row = (local - col) / zw;
      return [zx + col, zy + row];
    });
    const cellSet = new Set(cells.map(([x, y]) => `${x},${y}`));
    const [bx0, by0, bx1, by1] = info.box;
    const isInterior = (x, y) => x > bx0 && x < bx1 && y > by0 && y < by1;
    const notAt = (x, y) => !(x === info.at[0] && y === info.at[1]);
    const fillCells = cells.filter(([x, y]) => isInterior(x, y) && notAt(x, y));
    const fillSample = (fillCells.length ? fillCells : cells.filter(([x, y]) => notAt(x, y))).slice(0, 16);
    const holes = [];
    for (let y = by0 + 1; y < by1 && holes.length < 48; y += 1) {
      for (let x = bx0 + 1; x < bx1 && holes.length < 48; x += 1) {
        if (!cellSet.has(`${x},${y}`)) holes.push([x, y]);
      }
    }
    const fillPixels = [];
    for (const [x, y] of fillSample) fillPixels.push(await overlayPixel(x, y));
    const holePixels = [];
    for (const [x, y] of holes) holePixels.push(await overlayPixel(x, y));
    // 仅填充色 rgba(255,43,94,0.55)（未预乘，alpha≈140、红通道 255、绿通道很低）。
    const isPink = (p) => p && p[3] >= 100 && p[0] >= 240 && p[1] <= 110;
    const isNotPink = (p) => !isPink(p);
    const filledOk = fillSample.length === 0 || fillPixels.every(isPink);
    const holesOk = holePixels.every(isNotPink);
    const selectedOk = info.selectedIndex === groupIndex && info.renderedKey === info.key;
    return {
      ok: clicked && selectedOk && filledOk && holesOk,
      clicked,
      selectedOk,
      groupIndex,
      pixels: info.pixels,
      sampleCount: fillSample.length,
      holeCount: holePixels.length,
      filledOk,
      holesOk,
      fillPixels: fillPixels.slice(0, 4),
      holePixels: holePixels.slice(0, 4),
    };
  };

  // 进入温区复核：记录“初次读数资料齐备 → 得到正确图面与清单”的耗时。
  // 按 .env 根入口即温区复核时已激活；若从对照入口开始则点标签进入（应已数据齐备，随即出画）。
  const alreadyActive = await page.evaluate(
    () => document.querySelector('main')?.dataset.appMode === 'region' && window.__REGION__?.getState().active === true,
  );
  let entryAt = 0;
  if (!alreadyActive) {
    await page.waitForFunction(() => document.querySelector('main')?.dataset.ready === 'true', null, { timeout: 20000 });
    entryAt = await page.evaluate(() => performance.now());
    await page.click('#tab-region');
  }
  await page.waitForFunction(
    () => window.__REGION__?.getState().active === true && window.__REGION__.getState().renderedKey !== '',
    null,
    { timeout: 5000 },
  );
  const firstSnap = await readSnapshot();
  const firstReady = await page.evaluate(() => window.__REGION__.getState().firstReadyAt);
  const dataReadyAt = await page.evaluate(() => Number(document.querySelector('main')?.dataset.dataReadyAt || 0));
  // 题面口径：初次读数资料齐备（data-ready-at；若此后才点开温区复核，则取点开时刻，
  // 因为“齐备”已成立）→ 正确图面与清单（firstReadyAt）。
  const baselineAt = Math.max(dataReadyAt, entryAt);
  const firstMs = firstReady != null && baselineAt > 0 ? firstReady - baselineAt : null;
  const firstState = { zone: 'cross', threshold: 67, excludeReflection: false };
  const firstVerify = verifyGroups(firstSnap, firstState);
  check(
    '首次资料齐备后 450ms 内得到正确的图面与清单',
    firstMs != null && firstMs <= FIRST_LIMIT_MS && firstVerify.ok,
    { firstMs, limit: FIRST_LIMIT_MS, verify: firstVerify },
  );
  check(
    '首次清单与图面同一次选择（跨接缝 · 67 · 纳入）',
    firstSnap.table.key === 'cross|t67|i' && firstSnap.overlay.key === 'cross|t67|i',
    { table: firstSnap.table.key, overlay: firstSnap.overlay.key },
  );
  await shot('00-first-ready');

  // 见证点：对角相碰不算同组（65 判读线下 41,31 与 42,32 相邻对角）、边界列 95/96、
  // 反光带是否把两处温区连成一处。
  const witnessCheck = async (zone, threshold, exclude) => {
    const groups = referenceGroups(zone, threshold, exclude);
    const of = (x, y) => groups.findIndex((g) => x >= g.box[0] && x <= g.box[2] && y >= g.box[1] && y <= g.box[3]);
    return {
      diag: [of(...WITNESS.diagonalPair[0]), of(...WITNESS.diagonalPair[1])],
      boundary: [of(...WITNESS.boundaryPair[0]), of(...WITNESS.boundaryPair[1])],
      reflection: [of(...WITNESS.acrossReflection[0]), of(...WITNESS.acrossReflection[1])],
    };
  };
  const diagWitness = await witnessCheck('cross', 67, false);
  check(
    '对角相碰的两格不并成同一温区（41,31 与 42,32 分属不同组）',
    diagWitness.diag[0] !== diagWitness.diag[1] && diagWitness.diag[0] >= 0 && diagWitness.diag[1] >= 0,
    diagWitness.diag,
  );
  const bandOn = await witnessCheck('cross', 67, false);
  const bandOff = await witnessCheck('cross', 67, true);
  check(
    '反光带纳入时 103,40 与 105,40 连成一处，排除后被拆开',
    bandOn.reflection[0] === bandOn.reflection[1] && bandOff.reflection[0] !== bandOff.reflection[1],
    { bandOn: bandOn.reflection, bandOff: bandOff.reflection },
  );

  const statesReports = [];
  const cur = { zone: 'cross', threshold: 67, excludeReflection: false };
  const stepResults = [];
  const rapidResults = [];
  const runStart = Date.now();
  // 题面序列从“打开跨接缝检查区”起算：温区复核即根入口时应已在跨接缝，无需额外操作；
  // 若从对照标签进入，则先点开标签，再按序列逐步。
  void runStart;
  let seqSnapshot = null;

  if (rapid) {
    // 空白会话：按约 90ms 锚点逐次改变选择，改变后立即点清单所在位置。
    for (let i = 1; i < STATES.length; i += 1) {
      const state = STATES[i];
      const deadline = runStart + i * RAPID_INTERVAL_MS;
      await sleepUntil(deadline);
      await applyStateFast(state, cur);
      // 立即点清单第二行所在位置（“清单所在位置”），可能落在旧清单上。
      const clickAt = await clickRow(Math.min(1, Math.max(0, (await regionState())?.groups - 1 || 0)));
      const afterClick = await regionState();
      const selectedIndex = afterClick?.selectedIndex ?? null;
      const freshAfterClick = afterClick && afterClick.renderedKey === afterClick.key;
      // 点击若发生在“尚未反映新选择”的旧清单上，必须暂缓（不产生错误标记）。
      const waitNotice = (await page.locator('#region-status').textContent()) ?? '';
      const pendingOk = selectedIndex == null || freshAfterClick || /暂缓|正在计算/.test(waitNotice);
      rapidResults.push({ i, state, clickAt, selectedIndex, pendingOk, waitNotice, key: afterClick?.key });
      check(`rapid i=${i} 快调后立即点清单：要么标出当前组，要么明确暂缓`, pendingOk, {
        i,
        selectedIndex,
        renderedKey: afterClick?.renderedKey,
        key: afterClick?.key,
        waitNotice,
        clickAt,
      });
      // 把每次选择的目标键交回等待，记录到本次停稳核对。
      stepResults.push({ i, state, rapid: true });
    }
    await sleep(600); // 序列结束后停稳
    seqSnapshot = await page.evaluate(() => ({
      state: window.__REGION__.getState(),
      selectedCells: window.__REGION__.selectedCells(),
    }));
    const last = STATES[STATES.length - 1];
    const lastKey = expectedKey(last);
    await waitRendered(lastKey, 2000);
    const stable = await readSnapshot();
    const stableVerify = verifyGroups(stable, last);
    check(`rapid 序列停稳后最后一次选择（${lastKey}）已完整出画且分组正确`, stableVerify.ok, stableVerify);
    // 180ms 内可核对完整结果：结果以同步方式产生，稳定快照直接就是最终结果。
    const runMs = await page.evaluate(() => window.__REGION__.getState().lastRunMs);
    check(
      `rapid 最后一次改变选择后 180ms 内可核对完整结果（实耗 ${runMs.toFixed(1)}ms）`,
      runMs <= STEADY_LIMIT_MS,
      { lastRunMs: runMs, limit: STEADY_LIMIT_MS },
    );
    // 另做一次“改选择 → 立即核对”的端到端计时：从派发 change 到读到正确清单的墙钟耗时。
    cur.zone = last.zone;
    cur.threshold = last.threshold;
    cur.excludeReflection = last.excludeReflection;
    const flip = { ...last, threshold: last.threshold === 78 ? 72 : 78 };
    const e2e0 = Date.now();
    await applyStateFast(flip, { ...cur });
    await page.waitForFunction((k) => window.__REGION__.getState().renderedKey === k, expectedKey(flip), {
      timeout: 2000,
    });
    const e2eSnap = await readSnapshot();
    const e2eVerify = verifyGroups(e2eSnap, flip);
    const e2eMs = Date.now() - e2e0;
    check(
      `改变判读线后立即核对：${e2eMs}ms 内得到完整且正确的图面/清单（≤180ms）`,
      e2eMs <= STEADY_LIMIT_MS && e2eVerify.ok,
      { e2eMs, verify: e2eVerify },
    );
    // 恢复末态。
    await applyStateFast(last, { ...flip });
    await page.waitForFunction((k) => window.__REGION__.getState().renderedKey === k, lastKey, { timeout: 2000 });
  } else {
    // Run A：逐步停稳，逐次核对图面与清单一致、清单点击高亮整组、上一组标记撤下。
    for (let i = 1; i < STATES.length; i += 1) {
      const state = STATES[i];
      const key = expectedKey(state);
      const t0 = Date.now();
      await selectOptions(state, cur);
      await waitRendered(key, 3000);
      const dispatchMs = Date.now() - t0;
      await sleep(160); // 逐步停稳
      const snap = await readSnapshot();
      const verify = verifyGroups(snap, state);
      check(`step i=${i} ${key} 图面与清单同一次选择且分组正确`, verify.ok, verify);
      const highlight = await verifyHighlight(state, 0);
      check(`step i=${i} 点清单第 1 组后图面只标出该组全部格子`, highlight.ok, highlight);
      const selectedAfter = (await regionState())?.selectedIndex;
      check(`step i=${i} 清单选中态与图上高亮一致`, selectedAfter === 0, { selectedAfter });
      stepResults.push({ i, state, key, dispatchMs, verify, highlight, snap: slim(snap) });
      statesReports.push({ i, key, dispatchMs, verify, highlight });
      if (i === 2) await shot('02-retune-72');
      if (i === 3) await shot('03-retune-78');
      if (i === 5) await shot('05-reflection-excluded');
      if (i === 7) await shot('07-reflection-same-threshold');
      if (i === 8) await shot('08-right-half');
      if (i === 11) await shot('11-back-cross-included');
    }
    await sleep(120);
    const last = STATES[STATES.length - 1];
    const finalSnap = await readSnapshot();
    const finalVerify = verifyGroups(finalSnap, last);
    check('回到跨接缝并恢复纳入后，原来的温区已复查（分组与参考一致）', finalVerify.ok, finalVerify);
    const lastRunMs = (await regionState()).lastRunMs;
    check(
      `逐步路径每次改选择后 180ms 内可核对完整结果（本次最后 ${lastRunMs.toFixed(1)}ms）`,
      lastRunMs <= STEADY_LIMIT_MS,
      { lastRunMs, limit: STEADY_LIMIT_MS },
    );
    // 改一次选择后旧组标记必须撤下：先选一组，再改判读线，确认 selectedIndex 清空、叠色层为空。
    await page.evaluate(() => window.__REGION__.selectGroup(0));
    await sleep(30);
    const hadSelection = (await regionState())?.selectedIndex === 0;
    const retune = { ...STATES[STATES.length - 1], threshold: 78 };
    await page.selectOption('#threshold', '78');
    await waitRendered(expectedKey(retune), 3000);
    await sleep(60);
    const clearedSel = (await regionState())?.selectedIndex;
    const clearedOverlay = await page.evaluate(() => {
      const c = document.getElementById('image');
      return c.dataset.selectedIndex;
    });
    check(
      '切换判读线后旧组标记已撤下（选中态与叠色层均清空）',
      hadSelection && clearedSel === null && clearedOverlay === '',
      { hadSelection, clearedSel, clearedOverlay },
    );
    // 恢复到序列末态，保证收尾与题面一致。
    await page.selectOption('#threshold', String(STATES[STATES.length - 1].threshold));
    await waitRendered(expectedKey(STATES[STATES.length - 1]), 3000);
    await sleep(60);
    await shot('12-final-cross-included');
  }

  /** 保证四类处理时间都被记录：缺失的类别用一次真实、停稳的对应改动补记。 */
  const ensureFourTimingKinds = async () => {
    const counts = () =>
      page.evaluate(() => {
        const m = document.querySelector('main')?.dataset ?? {};
        return {
          firstPrepare: Number(m.timingFirst || 0),
          retune: Number(m.timingRetune || 0),
          reflect: Number(m.timingReflect || 0),
          zoneReturn: Number(m.timingZoneReturn || 0),
        };
      });
    let c = await counts();
    // 改判读线
    if (!c.retune) {
      const s = (await regionState()).selection;
      const alt = s.threshold === 72 ? 78 : 72;
      await changeOne('threshold', alt);
      await page.waitForFunction((k) => window.__REGION__.getState().renderedKey === k, `${s.zone}|t${alt}|${s.excludeReflection ? 'x' : 'i'}`, { timeout: 2000 });
      await sleep(80);
      c = await counts();
    }
    // 改排除范围
    if (!c.reflect) {
      const s = (await regionState()).selection;
      await changeOne('reflect', !s.excludeReflection, 'checkbox');
      await page.waitForFunction((k) => window.__REGION__.getState().renderedKey === k, `${s.zone}|t${s.threshold}|${!s.excludeReflection ? 'x' : 'i'}`, { timeout: 2000 });
      await sleep(80);
      c = await counts();
    }
    // 换区回来：先去另一检查区停稳，再回来。
    if (!c.zoneReturn) {
      const s = (await regionState()).selection;
      const other = s.zone === 'cross' ? 'right' : 'cross';
      await changeOne('zone', other);
      await page.waitForFunction((k) => window.__REGION__.getState().renderedKey === k, `${other}|t${s.threshold}|${s.excludeReflection ? 'x' : 'i'}`, { timeout: 2000 });
      await sleep(120);
      await changeOne('zone', s.zone);
      await page.waitForFunction((k) => window.__REGION__.getState().renderedKey === k, `${s.zone}|t${s.threshold}|${s.excludeReflection ? 'x' : 'i'}`, { timeout: 2000 });
      await sleep(80);
      c = await counts();
    }
    return { ...(await regionState()).timings, counts: c };
  };

  // ---------- 资源与时间预算（会话内，进入温区复核之后） ----------
  const st = await regionState();
  const meter = st.meter;
  const writes = await page.evaluate(() => window.__REGION__.groupsAt().length);
  check(
    `逐格提取读数总次数 ≤ 16,000（实际 ${meter.reads}）`,
    meter.reads <= READ_LIMIT,
    { reads: meter.reads, limit: READ_LIMIT },
  );
  check(
    `温区分析读数副本+中间数据+预备资料+缓存峰值合计 ≤ 128 KiB（峰值 ${(meter.peakBytes / 1024).toFixed(1)} KiB）`,
    meter.peakBytes <= MEMORY_LIMIT,
    { peakBytes: meter.peakBytes, bytes: meter.bytes, limit: MEMORY_LIMIT },
  );
  check('底图来源原图只取一份、不按选择重复提取（提取仅随检查区首用增长）', meter.reads <= 2 * 8960 + 6560, {
    reads: meter.reads,
    zones: meter.preparedZones,
  });
  check('已建立基线的检查区不超过 2 个（跨接缝 / 门封右半）', meter.preparedZones <= 2, {
    preparedZones: meter.preparedZones,
  });
  check(
    '最后一次图面显示的选择与当前控件状态一致',
    st.renderedKey === st.key && st.selection.zone === (await page.locator('#zone').inputValue()),
    { renderedKey: st.renderedKey, key: st.key, selection: st.selection },
  );

  // 处理时间明细：首次准备 / 反复改判读线 / 改变排除范围 / 换区回来。
  // 若快调期间某类中间态被 React 合并（未单独出画），则在停稳后补一次同类改动来记录该类耗时。
  const timings = await ensureFourTimingKinds();
  check(
    '记录到首次准备、反复改判读线、改变排除范围、换区回来四类处理时间',
    timings.firstPrepareMs.length >= 1 &&
      timings.retuneMs.length >= 1 &&
      timings.reflectMs.length >= 1 &&
      timings.zoneReturnMs.length >= 1,
    timings,
  );
  await shot('99-final', true);

  const report = {
    name,
    rapid,
    url: BASE + '/',
    viewport: { width: 900, height: 700 },
    cpuThrottlingRate: 4,
    states: STATES,
    first: { ms: firstMs, verify: firstVerify, snapshot: slim(firstSnap) },
    steps: statesReports,
    rapidResults,
    finalKey: st.renderedKey,
    meter,
    timings,
    consoleErrors,
    checks,
    failures,
    passed: failures.length === 0 && consoleErrors.length === 0,
  };
  await context.close();
  return report;
}

function slim(snap) {
  return {
    table: {
      key: snap.table.key,
      zone: snap.table.zone,
      threshold: snap.table.threshold,
      exclude: snap.table.exclude,
      rows: snap.table.rows.length,
    },
    overlay: snap.overlay,
    count: snap.count,
    status: snap.status,
  };
}

await ensureServer();
const reportA = await newSession('A-stepwise', { rapid: false });
const reportB = await newSession('B-rapid-90ms', { rapid: true });

const report = {
  generatedAt: new Date().toISOString(),
  base: BASE,
  runs: [reportA, reportB],
  allPassed: reportA.passed && reportB.passed,
};
writeFileSync(path.join(OUT, 'region-report.json'), JSON.stringify(report, null, 2));

const md = [];
md.push('# 203-1 温区复核 · 自动化验收报告');
md.push('');
md.push(`- 生成时间：${report.generatedAt}`);
md.push(`- 入口：${BASE}/`);
md.push('- 环境：900×700 Chromium，CDP CPU 降速 ×4');
md.push(`- 总体结论：**${report.allPassed ? 'PASS' : 'FAIL'}**`);
md.push('');
for (const r of [reportA, reportB]) {
  md.push(`## Run ${r.name} —— ${r.passed ? 'PASS' : 'FAIL'}`);
  md.push('');
  md.push(`- 首次齐备→正确图面/清单：**${r.first.ms == null ? 'null' : r.first.ms.toFixed(1)} ms** / 450 ms`);
  md.push(`- 逐格提取：**${r.meter.reads}** / 16,000 次；温区分析持有峰值 **${(r.meter.peakBytes / 1024).toFixed(1)} KiB** / 128 KiB`);
  md.push(`- 首次准备：${fmt(r.timings.firstPrepareMs)} ms；改判读线：${fmt(r.timings.retuneMs)} ms；改排除：${fmt(r.timings.reflectMs)} ms；换区回来：${fmt(r.timings.zoneReturnMs)} ms`);
  md.push(`- 控制台错误：${r.consoleErrors.length ? r.consoleErrors.join('；') : '无'}`);
  md.push('');
  const failedChecks = r.checks.filter((c) => !c.ok);
  md.push(`### 检查项（${r.checks.length - failedChecks.length}/${r.checks.length} 通过）`);
  for (const c of r.checks) md.push(`- ${c.ok ? '✅' : '❌'} ${c.name}`);
  md.push('');
}
writeFileSync(path.join(OUT, 'REGION-VERIFY-REPORT.md'), md.join('\n'));

console.log('\n================ 温区复核验收摘要 ================');
for (const r of [reportA, reportB]) {
  console.log(
    `Run ${r.name}: ${r.passed ? 'PASS' : 'FAIL'}  checks ${r.checks.length - r.checks.filter((c) => !c.ok).length}/${r.checks.length}`,
  );
  console.log(
    `  first=${r.first.ms == null ? 'null' : r.first.ms.toFixed(1)}ms/450  reads=${r.meter.reads}/16000  peak=${(r.meter.peakBytes / 1024).toFixed(1)}KiB/128  errors=${r.consoleErrors.length}`,
  );
  for (const f of r.failures) console.log('  FAIL: ' + f);
}
console.log(`报告：${path.join(OUT, 'region-report.json')}`);
console.log(`摘要：${path.join(OUT, 'REGION-VERIFY-REPORT.md')}`);

await browser.close();
killServer();
process.exit(report.allPassed ? 0 : 1);

function fmt(values) {
  return values.length ? values.slice(-6).map((v) => v.toFixed(1)).join(' / ') : '—';
}
