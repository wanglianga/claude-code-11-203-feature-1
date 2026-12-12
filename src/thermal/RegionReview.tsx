import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  W,
  VOID,
  ZONES,
  REGION_RANGES,
  REFLECTION_BAND,
  THRESHOLD_MIN,
  THRESHOLD_MAX,
  clampThreshold,
  rampColor,
  zoneByKey,
  type RegionRangeKey,
  type ZoneKey,
} from './model';
import type { RegionAnalyzer, RegionGroup, RegionResult, RegionTimings } from './regions';

type Mode = 'compare' | 'region';

interface RegionState {
  zone: ZoneKey;
  threshold: number;
  excludeReflection: boolean;
  visualRange: RegionRangeKey;
}

interface Probe {
  x: number;
  y: number;
  v: number;
}

interface RegionMeterLike {
  reads: number;
  bytes: number;
  valueBytes: number;
  edgeBytes: number;
  scratchPeakBytes: number;
  peakBytes: number;
  preparedZones: number;
}

interface RegionDebugApi {
  getState: () => {
    active: boolean;
    selection: RegionState;
    key: string;
    renderedKey: string;
    groups: number;
    hotCells: number;
    selectedIndex: number | null;
    lastAnalyzeMs: number;
    lastRunMs: number;
    firstReadyAt: number | null;
    meter: RegionMeterLike;
    timings: RegionTimings;
  };
  /** 进入/离开温区复核（等价于点“温区复核”标签） */
  open: () => boolean;
  result: () => RegionResult | null;
  selectGroup: (index: number) => boolean;
  groupsAt: () => Array<{
    box: readonly number[];
    pixels: number;
    max: number;
    at: readonly number[];
    cells: readonly number[];
  }>;
  /** 图上某原图坐标格所属组序号（不在任何组返回 -1） */
  groupAtCell: (x: number, y: number) => number;
  readingAt: (x: number, y: number) => number;
  probe: () => { x: number; y: number; v: number } | null;
  /** 当前选中组的全部格子在原图中的坐标 */
  selectedCells: () => Array<[number, number]>;
}

declare global {
  interface Window {
    __REGION__?: RegionDebugApi;
  }
}

const DEFAULT_STATE: RegionState = {
  zone: 'cross',
  threshold: 67,
  excludeReflection: false,
  visualRange: 't4080',
};

const selectionKeyOf = (s: RegionState): string =>
  `${s.zone}|t${clampThreshold(s.threshold)}|${s.excludeReflection ? 'x' : 'i'}`;

const THRESHOLD_OPTIONS = Array.from(
  { length: THRESHOLD_MAX - THRESHOLD_MIN + 1 },
  (_, i) => THRESHOLD_MIN + i,
);

const ZONE_TITLES: Record<ZoneKey, string> = { cross: '跨接缝', right: '门封右半' };

export interface RegionReviewProps {
  active: boolean;
  analyzer: RegionAnalyzer | null;
  source: Int16Array | null;
  /** 图中主画布（温区复核时为 #image）在本模式下的 id，交给 App 决定以避开与对照画布的冲突 */
  activeCanvasId: string;
  onMode?: (mode: Mode) => void;
}

/**
 * 203-1 温区复核入口：维修前原图、原图坐标、样本十分之一摄氏度单位。
 *
 * 图面 = 所选检查区内的维修前原始热像（底图始终按原读数着色，反光带照常显示原始读数）；
 * 清单 = 当前判读线/排除状态下的 4 邻连通温区。点清单中的一行，就在图上把该组全部格子
 * 标出（只填充组内格，框内空洞与别组格保持可辨）。选择变化后旧组标记立即撤下。
 */
export default function RegionReview({ active, analyzer, source, activeCanvasId, onMode }: RegionReviewProps) {
  const [state, setState] = useState<RegionState>(DEFAULT_STATE);
  const [result, setResult] = useState<RegionResult | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [notice, setNotice] = useState('');
  const [probe, setProbe] = useState<Probe | null>(null);
  const [firstReadyAt, setFirstReadyAt] = useState<number | null>(null);
  const [lastAnalyzeMs, setLastAnalyzeMs] = useState(0);
  const [lastRunMs, setLastRunMs] = useState(0);
  const [meter, setMeter] = useState<RegionMeterLike | null>(null);
  const [timings, setTimings] = useState<RegionTimings | null>(null);

  const baseRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef(state);
  const resultRef = useRef<RegionResult | null>(null);
  const selectedRef = useRef<number | null>(null);
  const baseImageRef = useRef<{ key: string; image: ImageData } | null>(null);
  const firstReadyRef = useRef<number | null>(null);
  const activeRef = useRef(active);
  const enteredRef = useRef(false);
  // 界面侧的“处理时间”分类记录（首次准备由分析器记录；其余按每次运行的实际耗时归类）。
  const runTimingsRef = useRef<RegionTimings>(emptyTimings());

  /** 把四类记录的条数写到 main 上，供验收脚本直接读 DOM（避免调试接口序列化时机差异）。 */
  const recordTimingCounts = useCallback(() => {
    const t = runTimingsRef.current;
    const main = document.querySelector('main');
    if (!main) return;
    main.dataset.timingFirst = String(t.firstPrepareMs.length);
    main.dataset.timingRetune = String(t.retuneMs.length);
    main.dataset.timingReflect = String(t.reflectMs.length);
    main.dataset.timingZoneReturn = String(t.zoneReturnMs.length);
    main.dataset.timingZonePrepare = String(t.zonePrepareMs.length);
  }, []);

  // 调试/验收接口里提供“进行中/已选组”等；切换反光带也可由真实复选框事件触发。

  const recordTiming = useCallback(
    (kind: 'retune' | 'reflect' | 'zoneReturn' | 'zonePrepare', ms: number) => {
      const t = runTimingsRef.current;
      const bucket =
        kind === 'retune'
          ? t.retuneMs
          : kind === 'reflect'
            ? t.reflectMs
            : kind === 'zoneReturn'
              ? t.zoneReturnMs
              : t.zonePrepareMs;
      bucket.push(ms);
      if (bucket.length > 64) bucket.shift();
      t.residentSamples.push(analyzer?.meter.bytes ?? 0);
      if (t.residentSamples.length > 128) t.residentSamples.shift();
      recordTimingCounts();
    },
    [analyzer, recordTimingCounts],
  );

  stateRef.current = state;
  resultRef.current = result;
  selectedRef.current = selected;
  activeRef.current = active;

  const meterSnapshot = useCallback((): RegionMeterLike => {
    const m = analyzer?.meter;
    if (!m) {
      return {
        reads: 0,
        bytes: 0,
        valueBytes: 0,
        edgeBytes: 0,
        scratchPeakBytes: 0,
        peakBytes: 0,
        preparedZones: 0,
      };
    }
    return {
      reads: m.reads,
      bytes: m.bytes,
      valueBytes: m.valueBytes,
      edgeBytes: m.edgeBytes,
      scratchPeakBytes: m.scratchPeakBytes,
      peakBytes: m.peakBytes,
      preparedZones: m.preparedZones,
    };
  }, [analyzer]);

  /**
   * 底图：按原读数着色的一块 ImageData（单份缓存 = 题面“底图本身”另计）。
   * 反光带始终按原始读数显示，不因排除而改色。
   */
  const baseImage = useCallback(
    (zone: ZoneKey, visualRange: RegionRangeKey): ImageData | null => {
      const key = `${zone}|${visualRange}`;
      const cached = baseImageRef.current;
      if (cached && cached.key === key) return cached.image;
      const ctx = baseRef.current?.getContext('2d');
      if (!ctx || !source) return null;
      const [zx, zy, zw, zh] = zoneByKey(zone).crop;
      const range = REGION_RANGES.find((r) => r.key === visualRange) ?? REGION_RANGES[0];
      const image = ctx.createImageData(zw, zh);
      for (let row = 0; row < zh; row += 1) {
        for (let col = 0; col < zw; col += 1) {
          const v = source[(zy + row) * W + (zx + col)];
          const [r, g, b, a] = rampColor(v, range.lo, range.hi);
          const p = (row * zw + col) * 4;
          image.data[p] = r;
          image.data[p + 1] = g;
          image.data[p + 2] = b;
          image.data[p + 3] = a;
        }
      }
      baseImageRef.current = { key, image };
      return image;
    },
    [source],
  );

  /** 画底图（检查区原读数 + 反光带边线）。只在换检查区或换显示色标时调用。 */
  const paintBase = useCallback(
    (st: RegionState) => {
      const base = baseRef.current;
      const image = baseImage(st.zone, st.visualRange);
      if (!base || !image) return;
      const [zx, zy, zw, zh] = zoneByKey(st.zone).crop;
      if (base.width !== zw) base.width = zw;
      if (base.height !== zh) base.height = zh;
      const ctx = base.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, zw, zh);
      ctx.putImageData(image, 0, 0);
      // 反光带只描边，不覆盖带内原始读数。
      const [bx, by, bw, bh] = REFLECTION_BAND;
      if (!(bx + bw <= zx || bx >= zx + zw || by + bh <= zy || by >= zy + zh)) {
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 210, 63, 0.9)';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        ctx.strokeRect(bx - zx + 0.5, by - zy + 0.5, Math.max(1, bw - 1), Math.max(1, bh - 1));
        ctx.restore();
      }
    },
    [baseImage],
  );

  /**
   * 画叠色层（组的高亮、外接框、最高点）；没有选中组时清空 = 撤下上一组标记。
   *
   * 叠色只画在“组内格”上：外接框内的空洞、别组格、反光带格都不上色，因此保持可辨。
   * 画布按屏幕放大倍数加色块厚度：放大 >= 6 倍时用 3×3 后备像素的“环”包住单格，
   * 使 1 格在放大图上清楚可见；格心仍只给最高点着色，便于回读“实际出画”的格心。
   */
  const paintOverlay = useCallback((res: RegionResult | null, selectedIndex: number | null) => {
    const overlay = overlayRef.current;
    if (!overlay || !res) return;
    const [zx, zy, zw, zh] = res.crop;
    if (overlay.width !== zw) overlay.width = zw;
    if (overlay.height !== zh) overlay.height = zh;
    const ctx = overlay.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, zw, zh);
    if (selectedIndex == null) {
      overlay.dataset.selectedIndex = '';
      overlay.dataset.filledCells = '0';
      return;
    }
    const g = res.groups[selectedIndex];
    if (!g) {
      overlay.dataset.selectedIndex = '';
      overlay.dataset.filledCells = '0';
      return;
    }
    // 只填充组内格子：框内空洞、别组格、反光带格不上色，保持底图原读数可辨。
    // 画布为 1 格 1 后备像素、屏幕上放大（≥5 倍），单格色块清楚可见。
    ctx.fillStyle = 'rgba(255, 43, 94, 0.62)';
    for (const local of g.cells) {
      const col = local % zw;
      const row = (local - col) / zw;
      ctx.fillRect(col, row, 1, 1);
    }
    // 外接框
    ctx.strokeStyle = 'rgba(255, 236, 120, 0.95)';
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 1]);
    ctx.strokeRect(g.box[0] - zx + 0.5, g.box[1] - zy + 0.5, g.box[2] - g.box[0], g.box[3] - g.box[1]);
    ctx.setLineDash([]);
    // 最高点
    ctx.fillStyle = '#ffe14d';
    ctx.fillRect(g.at[0] - zx, g.at[1] - zy, 1, 1);
    overlay.dataset.selectedIndex = String(selectedIndex);
    overlay.dataset.filledCells = String(g.cells.length);
  }, []);

  /** 处理一次选择：同步重算 → 撤下旧标记 → 画新图 → 换清单与计量。 */
  const run = useCallback(
    (next: RegionState, options?: { entry?: boolean }) => {
      if (!analyzer) return null;
      const t0 = performance.now();
      // 旧组标记立即撤下，避免旧温区的热格停留在新判读线下。
      if (selectedRef.current !== null) {
        selectedRef.current = null;
        setSelected(null);
      }
      setNotice('正在计算，暂缓点选…');
      // 与上一次处理相比，按“变的是检查区 / 排除状态 / 仅判读线”分别计时，供界面与验收核对。
      const prevState = stateRef.current;
      const prevResult = resultRef.current;
      const res = analyzer.analyze(
        {
          zone: next.zone,
          threshold: clampThreshold(next.threshold),
          excludeReflection: next.excludeReflection,
        },
        { entry: options?.entry },
      );
      // 首次准备 = 建立可复用连通关系本身的耗时；仅在首次进入与换到新检查区时非 0。
      if (res.prepareMs > 0) {
        runTimingsRef.current.firstPrepareMs.push(res.prepareMs);
        if (runTimingsRef.current.firstPrepareMs.length > 16) {
          runTimingsRef.current.firstPrepareMs.shift();
        }
      }
      // 底图只在换区/换色标时重画；叠色层每次清空后按新结果画。
      paintBase(next);
      paintOverlay(res, null);
      const t1 = performance.now();
      stateRef.current = next;
      resultRef.current = res;
      setState(next);
      setResult(res);
      const analyzeMs = res.ms;
      const total = t1 - t0;
      setLastAnalyzeMs(analyzeMs);
      setLastRunMs(total);
      setMeter(meterSnapshot());
      setTimings(cloneTimings(runTimingsRef.current));
      if (firstReadyRef.current === null) {
        firstReadyRef.current = performance.now();
        setFirstReadyAt(firstReadyRef.current);
      }
      recordTimingCounts();
      setProbe(null);
      setNotice(
        `已出画：${ZONE_TITLES[next.zone]} · 判读线 ${res.threshold} · ${
          next.excludeReflection ? '排除反光带' : '纳入反光带'
        } · ${res.groups.length} 组`,
      );
      const main = document.querySelector('main');
      if (main) {
        main.dataset.regionKey = res.key;
        main.dataset.regionRenderedKey = res.key;
        main.dataset.regionRunMs = String(Math.round(total * 100) / 100);
      }
      const overlay = overlayRef.current;
      if (overlay) {
        overlay.dataset.renderKey = res.key;
        overlay.dataset.zone = res.zone;
        overlay.dataset.threshold = String(res.threshold);
        overlay.dataset.exclude = String(res.excludeReflection);
        overlay.dataset.groups = String(res.groups.length);
        overlay.dataset.hotCells = String(res.hotCells);
        overlay.dataset.crop = res.crop.join(',');
      }
      // 在处理结束时再对“本次是首次准备 / 改判读线 / 改排除 / 换区回来”分类计时；
      // 与上一次已出画状态比较，保证四类处理都能被记录（即使快调期间中间态被合并）。
      if (prevResult) {
        const kind =
          prevResult.zone !== res.zone
            ? res.prepared
              ? 'zonePrepare'
              : 'zoneReturn'
            : prevResult.excludeReflection !== res.excludeReflection
              ? 'reflect'
              : 'retune';
        recordTiming(kind, total);
        runTimingsRef.current.residentSamples.push(res.residentBytes);
        recordTimingCounts();
        setTimings(cloneTimings(runTimingsRef.current));
      }
      void prevState;
      return res;
    },
    [analyzer, paintBase, paintOverlay, meterSnapshot],
  );

  // 首次进入温区复核：数据齐备后立刻同步给出正确图面与清单（首次准备路径）。
  useLayoutEffect(() => {
    if (!active || !analyzer || enteredRef.current) return;
    enteredRef.current = true;
    run(stateRef.current, { entry: true });
  }, [active, analyzer, run]);

  // 调试/验收接口（不参与业务逻辑）。
  useEffect(() => {
    const api: RegionDebugApi = {
      getState: () => ({
        active: activeRef.current,
        selection: stateRef.current,
        key: selectionKeyOf(stateRef.current),
        renderedKey: resultRef.current?.key ?? '',
        groups: resultRef.current?.groups.length ?? 0,
        hotCells: resultRef.current?.hotCells ?? 0,
        selectedIndex: selectedRef.current,
        lastAnalyzeMs,
        lastRunMs,
        firstReadyAt: firstReadyRef.current,
        meter: meterSnapshot(),
        timings: cloneTimings(runTimingsRef.current),
      }),
      open: () => {
        onMode?.('region');
        return true;
      },
      result: () => resultRef.current,
      selectGroup: (index: number) => {
        const res = resultRef.current;
        if (!res || index < 0 || index >= res.groups.length) return false;
        selectedRef.current = index;
        setSelected(index);
        paintOverlay(res, index);
        return true;
      },
      groupsAt: () =>
        (resultRef.current?.groups ?? []).map((g) => ({
          box: g.box,
          pixels: g.pixels,
          max: g.max,
          at: g.at,
          cells: g.cells,
        })),
      groupAtCell: (x: number, y: number) => {
        const res = resultRef.current;
        if (!res) return -1;
        const [zx, zy, zw] = res.crop;
        if (x < zx || y < zy || x >= zx + zw) return -1;
        const local = (y - zy) * zw + (x - zx);
        return res.groups.findIndex((g) => g.cells.includes(local));
      },
      readingAt: (x: number, y: number) => {
        if (!source || x < 0 || x >= W || y < 0 || y >= 144) return VOID;
        return source[y * W + x];
      },
      probe: () => probeRef.current,
      selectedCells: () => {
        const res = resultRef.current;
        const idx = selectedRef.current;
        if (!res || idx == null || !res.groups[idx]) return [];
        const [zx, zy, zw] = res.crop;
        return res.groups[idx].cells.map((local) => {
          const col = local % zw;
          const row = (local - col) / zw;
          return [zx + col, zy + row] as [number, number];
        });
      },
    };
    window.__REGION__ = api;
    return () => {
      if (window.__REGION__ === api) delete window.__REGION__;
    };
  }, [analyzer, lastAnalyzeMs, lastRunMs, meterSnapshot, onMode, paintOverlay, source]);

  const probeRef = useRef<Probe | null>(null);
  probeRef.current = probe;

  const onZone = (event: ChangeEvent<HTMLSelectElement>) => {
    const next = { ...stateRef.current, zone: event.target.value as ZoneKey };
    run(next);
  };
  const onThreshold = (event: ChangeEvent<HTMLSelectElement>) => {
    const next = { ...stateRef.current, threshold: clampThreshold(Number(event.target.value)) };
    run(next);
  };
  const onExclude = (event: ChangeEvent<HTMLInputElement>) => {
    const next = { ...stateRef.current, excludeReflection: event.target.checked };
    run(next);
  };
  /** 供界面按钮与验收脚本调用：切换“排除反光带”。 */
  const toggleExclude = () => {
    const next = { ...stateRef.current, excludeReflection: !stateRef.current.excludeReflection };
    run(next);
  };
  void toggleExclude;
  const onVisualRange = (event: ChangeEvent<HTMLSelectElement>) => {
    const next = { ...stateRef.current, visualRange: event.target.value as RegionRangeKey };
    stateRef.current = next;
    setState(next);
    paintBase(next);
    paintOverlay(resultRef.current, selectedRef.current);
    setNotice(`已换显示色标 ${next.visualRange === 't5080' ? '50–80' : '40–80'}（原始读数与分组不变）`);
  };

  const selectGroup = useCallback(
    (index: number, rowKey: string) => {
      const res = resultRef.current;
      const st = stateRef.current;
      // 归属闸门：清单行必须属于“当前已出画”的结果，且该结果就是当前控件选择；
      // 否则说明新选择尚未反映到图面/清单（例如快调时点了旧清单），明确暂缓而不误标。
      if (!res || rowKey !== res.key || res.key !== selectionKeyOf(st)) {
        setNotice('正在计算，暂缓点选：当前清单尚未反映最新选择。');
        return;
      }
      if (index < 0 || index >= res.groups.length) return;
      const g = res.groups[index];
      selectedRef.current = index;
      setSelected(index);
      paintOverlay(res, index);
      setNotice(
        `已标出第 ${index + 1} 组：外接框 ${g.box.join(',')}，${g.pixels} 格，最高 ${g.max} @ (${g.at.join(',')})`,
      );
    },
    [paintOverlay],
  );

  const onCanvasClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const res = resultRef.current;
    if (!res || !source) return;
    if (res.key !== selectionKeyOf(stateRef.current)) {
      setNotice('正在计算，暂缓点选：当前图面尚未反映最新选择。');
      return;
    }
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    const [zx, zy, zw, zh] = res.crop;
    const col = Math.floor(((event.clientX - rect.left) * zw) / rect.width);
    const row = Math.floor(((event.clientY - rect.top) * zh) / rect.height);
    if (col < 0 || row < 0 || col >= zw || row >= zh) return;
    const x = zx + col;
    const y = zy + row;
    const v = source[y * W + x];
    const p = { x, y, v };
    setProbe(p);
    const local = row * zw + col;
    const hit = res.groups.findIndex((g) => g.cells.includes(local));
    if (hit >= 0) selectGroup(hit, res.key);
  };

  const thresholdValue = clampThreshold(state.threshold);
  const currentKey = selectionKeyOf(state);
  const renderedKey = result?.key ?? '';
  const fresh = renderedKey === currentKey;
  const zoneDef = zoneByKey(state.zone);
  const [zw, zh] = [zoneDef.crop[2], zoneDef.crop[3]];
  // 与清单并排显示：900×700 视口下跨接缝 4 倍（448×320）、门封右半 5 倍（400×410）。
  const scale = zw > 100 ? 4 : 5;
  const selectedGroup: RegionGroup | null = selected != null && result ? result.groups[selected] ?? null : null;

  return (
    <section id="region-review" className="region-review" aria-label="温区复核" data-active={active}>
      <div className="region-head">
        <h2>温区复核 · 维修前原图</h2>
        <p className="region-sub">
          在维修前原图上按检查区找“有效且达到判读线”的上下左右相邻温区（对角相碰不算同一温区）。
          反光带排除时带内格子不参与分组，底图仍按原读数显示。坐标与读数均为原图坐标、样本整数
          （十分之一摄氏度）；点清单里的一组，在图上标出该组全部格子。
        </p>
      </div>

      <nav className="toolbar region-toolbar" aria-label="温区复核选择">
        <label className="control">
          <span>检查区</span>
          <select id="zone" aria-label="检查区" value={state.zone} onChange={onZone}>
            {ZONES.map((z) => (
              <option key={z.key} value={z.key}>
                {z.title}（{z.crop.join(',')}）
              </option>
            ))}
          </select>
        </label>
        <label className="control">
          <span>判读线（{THRESHOLD_MIN}–{THRESHOLD_MAX} 任意整数）</span>
          <select id="threshold" aria-label="判读线" value={thresholdValue} onChange={onThreshold}>
            {THRESHOLD_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <label className="control checkbox-control">
          <span>反光带</span>
          <span className="switch">
            <input
              id="reflect"
              type="checkbox"
              checked={state.excludeReflection}
              onChange={onExclude}
              aria-label="排除反光带"
            />
            <span id="reflect-label">{state.excludeReflection ? '已排除' : '纳入'}</span>
          </span>
        </label>
        <label className="control">
          <span>显示色标（只改颜色）</span>
          <select
            id="region-range"
            aria-label="显示色标"
            value={state.visualRange}
            onChange={onVisualRange}
          >
            {REGION_RANGES.map((r) => (
              <option key={r.key} value={r.key}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        {onMode ? (
          <button type="button" className="btn btn-ghost" onClick={() => onMode('compare')}>
            返回维修前后对照
          </button>
        ) : null}
      </nav>

      <div className="status-bar">
        <div id="region-status" role="status" aria-live="polite" className="render-status">
          {!active
            ? '温区复核未打开'
            : notice || (fresh ? `已出画：${ZONE_TITLES[state.zone]} · 判读线 ${thresholdValue}` : '正在计算…')}
        </div>
        <span id="region-timing" className="render-timing">
          {result ? `本次处理 ${lastRunMs.toFixed(1)} ms（分析 ${lastAnalyzeMs.toFixed(1)} ms）` : ''}
        </span>
      </div>

      <div className="region-body">
        <figure className="shot region-shot">
          <figcaption>
            <span className="shot-name">{zoneDef.title}</span>
            <span className="shot-meta">
              原图 {zoneDef.crop.join(',')} · 判读线 {thresholdValue} ·{' '}
              {state.excludeReflection ? '排除反光带' : '纳入反光带'} · {result?.groups.length ?? 0} 组 /{' '}
              {result?.hotCells ?? 0} 格
            </span>
          </figcaption>
          <div
            className="canvas-wrap region-canvas-wrap"
            style={{ width: `${zw * scale}px`, maxWidth: '100%' }}
          >
            <canvas
              id="region-base"
              ref={baseRef}
              className="region-canvas"
              width={zw}
              height={zh}
              aria-hidden="true"
            />
            <canvas
              id={active ? activeCanvasId : 'region-image'}
              ref={overlayRef}
              className="region-canvas region-overlay"
              width={zw}
              height={zh}
              onClick={onCanvasClick}
              aria-label={`温区复核图 · ${zoneDef.title}`}
              data-role="region-image"
            />
          </div>
          <p className="shot-hint">
            底图：维修前原始读数（{state.visualRange === 't5080' ? '50–80' : '40–80'} 色标，只改颜色）。
            点格子看原图坐标与读数；点清单或直接点某格可整组标出（只填充组内格，空洞与别组保持可辨）。
          </p>
          <output id="region-readout" className="region-readout" data-selected={selected ?? ''}>
            {probe
              ? `${probe.x},${probe.y} / ${probe.v === VOID ? '无读数' : probe.v}`
              : selectedGroup
                ? `第 ${(selected ?? 0) + 1} 组 / 外接框 ${selectedGroup.box.join(',')} / ${selectedGroup.pixels} 格 / 最高 ${selectedGroup.max} @ (${selectedGroup.at.join(',')})`
                : '尚未选择温区'}
          </output>
        </figure>

        <div className="region-list-wrap">
          <div className="region-list-head">
            <h3 id="region-count">温区清单（{result?.groups.length ?? 0} 组）</h3>
            <span id="region-fresh" className="region-list-hint">
              {fresh ? '与图上同一次选择' : '正在计算，暂缓点选'}
            </span>
          </div>
          <div className="region-table-scroll">
            <table
              id="regions"
              data-key={renderedKey}
              data-threshold={thresholdValue}
              data-zone={state.zone}
              data-exclude={String(state.excludeReflection)}
            >
              <thead>
                <tr>
                  <th>#</th>
                  <th>原图外接框</th>
                  <th>格数</th>
                  <th>最高读数</th>
                  <th>最高点坐标</th>
                </tr>
              </thead>
              <tbody>
                {(result?.groups ?? []).map((g, i) => (
                  <tr
                    key={`${renderedKey}-${i}-${g.box.join('_')}`}
                    id={`region-row-${i}`}
                    className={selected === i ? 'region-row is-selected' : 'region-row'}
                    data-index={i}
                    data-box={g.box.join(',')}
                    data-pixels={g.pixels}
                    data-max={g.max}
                    data-at={g.at.join(',')}
                    data-key={renderedKey}
                    data-cells={g.cells.length}
                    onClick={() => selectGroup(i, renderedKey)}
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        selectGroup(i, renderedKey);
                      }
                    }}
                  >
                    <td className="col-index">{i + 1}</td>
                    <td className="col-box">{g.box.join(',')}</td>
                    <td className="col-pixels">{g.pixels}</td>
                    <td className="col-max">{g.max}</td>
                    <td className="col-at">{g.at.join(',')}</td>
                  </tr>
                ))}
                {result && result.groups.length === 0 ? (
                  <tr className="region-empty-row">
                    <td colSpan={5}>当前判读线下没有达到判读线的有效温区。</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
          {selectedGroup ? (
            <p className="region-selected-note">
              已标出第 {(selected ?? 0) + 1} 组全部 {selectedGroup.pixels} 格（原图坐标；含反光带判定）。
            </p>
          ) : null}
        </div>
      </div>

      <section className="region-budget" aria-label="温区复核时间与资源">
        <output
          id="region-metrics"
          data-reads={meter?.reads ?? 0}
          data-reads-limit="16000"
          data-bytes={meter?.bytes ?? 0}
          data-peak-bytes={meter?.peakBytes ?? 0}
          data-bytes-limit={128 * 1024}
          data-value-bytes={meter?.valueBytes ?? 0}
          data-edge-bytes={meter?.edgeBytes ?? 0}
          data-scratch-peak-bytes={meter?.scratchPeakBytes ?? 0}
          data-prepared-zones={meter?.preparedZones ?? 0}
          data-first-ready-at={firstReadyAt ?? ''}
          data-last-analyze-ms={lastAnalyzeMs}
          data-last-run-ms={lastRunMs}
        >
          {meter
            ? `逐格提取累计 ${meter.reads.toLocaleString('en-US')} / 16,000 次；` +
              `温区分析持有 ${(meter.bytes / 1024).toFixed(1)} KiB（合计峰值 ${(meter.peakBytes / 1024).toFixed(
                1,
              )} KiB）/ 128 KiB（读数副本 ${(meter.valueBytes / 1024).toFixed(1)} KiB + 可复用邻接档位 ${(
                meter.edgeBytes / 1024
              ).toFixed(1)} KiB + 查询中间 ${(meter.scratchPeakBytes / 1024).toFixed(1)} KiB 峰值）；` +
              `已建基线检查区 ${meter.preparedZones} 个。原图一份来源、底图与当前结果另计。`
            : '温区分析计量初始化中…'}
        </output>
        {timings ? (
          <details className="region-timings" open>
            <summary>处理时间与驻留记录（毫秒 / 字节）</summary>
            <ul>
              <li>首次准备：{fmtList(timings.firstPrepareMs)} ms</li>
              <li>反复改判读线（复用基线）：{fmtList(timings.retuneMs)} ms</li>
              <li>改变排除范围：{fmtList(timings.reflectMs)} ms</li>
              <li>换区回来：{fmtList(timings.zoneReturnMs)} ms</li>
              <li>换到新检查区（首次准备）：{fmtList(timings.zonePrepareMs)} ms</li>
              <li>驻留样本峰值：{Math.max(0, ...timings.residentSamples)} B</li>
            </ul>
          </details>
        ) : null}
      </section>
    </section>
  );
}

function cloneTimings(t: RegionTimings): RegionTimings {
  return {
    firstPrepareMs: [...t.firstPrepareMs],
    retuneMs: [...t.retuneMs],
    reflectMs: [...t.reflectMs],
    zoneReturnMs: [...t.zoneReturnMs],
    zonePrepareMs: [...t.zonePrepareMs],
    residentSamples: [...t.residentSamples],
  };
}

function emptyTimings(): RegionTimings {
  return {
    firstPrepareMs: [],
    retuneMs: [],
    reflectMs: [],
    zoneReturnMs: [],
    zonePrepareMs: [],
    residentSamples: [],
  };
}

function fmtList(values: readonly number[]): string {
  if (!values.length) return '—';
  return values
    .slice(-6)
    .map((v) => v.toFixed(1))
    .join(' / ');
}
