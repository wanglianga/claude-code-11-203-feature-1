import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  W,
  H,
  VOID,
  AFTER_SHIFT,
  WINDOWS,
  RANGES,
  selectionKey,
  windowByKey,
  rangeByIndex,
  formatReading,
  tenthsToCelsius,
  type Selection,
  type WindowDef,
  type RangeDef,
} from './thermal/model';
import { loadThermalData, type ThermalData, type PhotoSide } from './thermal/data';
import { createPairRenderer, type PairRendererLike } from './thermal/renderer';
import RegionReview from './thermal/RegionReview';
import { RegionAnalyzer } from './thermal/regions';
import {
  loadRecords,
  appendRecord,
  clearRecords,
  loadLegacyLine,
  makeLegacyLine,
  type SavedRecord,
} from './thermal/records';
import './styles.css';

type Phase = 'loading' | 'ready' | 'error';

interface ProbeResult {
  x: number;
  y: number;
  source: PhotoSide;
  pairKey: string;
  win: WindowDef;
  range: RangeDef;
  before: number;
  after: number;
  afterNative: [number, number];
  beforeMissing: boolean;
  afterMissing: boolean;
  comparable: boolean;
  delta: number | null;
  /** 兼容旧入口 #readout 的单行文本：坐标 / 前读数 / 后读数 / 差值或不可比 */
  legacyText: string;
}

interface TimingEvent {
  kind: 'request' | 'select' | 'painted';
  key: string;
  at: number;
  ms?: number;
}

interface ThermalDebugApi {
  getState: () => {
    phase: Phase;
    selection: Selection;
    selectionKey: string;
    renderedKey: string;
    resultPairKey: string | null;
    canSave: boolean;
  };
  timings: TimingEvent[];
  requests: TimingEvent[];
  readCell: (side: PhotoSide, x: number, y: number) => [number, number, number, number] | null;
  meter: () => PairRendererLike['meter'] | null;
  records: () => SavedRecord[];
}

declare global {
  interface Window {
    __THERMAL__?: ThermalDebugApi;
  }
}

const OPENING: Selection = { win: 'left', range: 0 }; // 开场：左上 · 40–80

function captionText(sel: Selection): string {
  const win = windowByKey(sel.win);
  const range = rangeByIndex(sel.range);
  return `${win.title}窗 ${win.crop.join(',')} · 温标 ${range.label}`;
}

export default function App() {
  const [sel, setSel] = useState<Selection>(OPENING);
  const [phase, setPhase] = useState<Phase>('loading');
  const [problem, setProblem] = useState('');
  const [result, setResult] = useState<ProbeResult | null>(null);
  const [waiting, setWaiting] = useState('');
  const [records, setRecords] = useState<SavedRecord[]>(() => loadRecords());
  const [legacyLine, setLegacyLine] = useState<string>(() => loadLegacyLine());
  const [savedId, setSavedId] = useState<string | null>(null);
  const [meter, setMeter] = useState<PairRendererLike['meter'] | null>(null);
  // 根入口按随题 .env 的 VITE_THERMAL_CASE 选定（fixture 的 .env 为 1 = 温区复核）。
  // 维修前后对照保留为并列标签（#compare 亦可直达），其 DOM 契约原样保留。
  const [mode, setMode] = useState<'compare' | 'region'>(() => {
    if (typeof window !== 'undefined' && window.location.hash === '#compare') return 'compare';
    return import.meta.env.VITE_THERMAL_CASE === '0' ? 'compare' : 'region';
  });
  const [regionAnalyzer, setRegionAnalyzer] = useState<RegionAnalyzer | null>(null);
  const [dataReadyAt, setDataReadyAt] = useState<number | null>(null);

  const beforeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const afterCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const statusRef = useRef<HTMLDivElement | null>(null);
  const timingRef = useRef<HTMLSpanElement | null>(null);

  const dataRef = useRef<ThermalData | null>(null);
  const rendererRef = useRef<PairRendererLike | null>(null);
  const phaseRef = useRef<Phase>('loading');
  const selRef = useRef<Selection>(sel);
  const renderedKeyRef = useRef('');
  const resultRef = useRef<ProbeResult | null>(null);
  const timingsRef = useRef<TimingEvent[]>([]);
  const requestsRef = useRef<TimingEvent[]>([]);

  phaseRef.current = phase;
  selRef.current = sel;
  resultRef.current = result;

  const pushTiming = useCallback((event: TimingEvent) => {
    const ring = timingsRef.current;
    ring.push(event);
    if (ring.length > 400) ring.shift();
  }, []);

  // 启动：一次性取回两份原始读数并建立两个绘图资源（每幅原始格数据只提交一次）。
  useEffect(() => {
    let live = true;
    loadThermalData(import.meta.env.BASE_URL)
      .then((data) => {
        if (!live || !beforeCanvasRef.current || !afterCanvasRef.current) return;
        dataRef.current = data;
        const renderer = createPairRenderer(beforeCanvasRef.current, afterCanvasRef.current, data);
        rendererRef.current = renderer;
        setMeter({ ...renderer.meter });
        // 同一份维修前原始阵列上建立温区分析器（每区只在首次使用时提取一次读数）。
        setRegionAnalyzer(new RegionAnalyzer(data.before));
        setDataReadyAt(performance.now());
        setPhase('ready');
      })
      .catch((err: unknown) => {
        if (!live) return;
        setProblem(err instanceof Error ? err.message : '原始热像资料不可用');
        setPhase('error');
      });
    return () => {
      live = false;
      rendererRef.current?.dispose();
      rendererRef.current = null;
    };
  }, []);

  // 暴露给验收/自查脚本的只读调试接口（不参与业务逻辑）。
  useEffect(() => {
    window.__THERMAL__ = {
      getState: () => ({
        phase: phaseRef.current,
        selection: selRef.current,
        selectionKey: selectionKey(selRef.current),
        renderedKey: renderedKeyRef.current,
        resultPairKey: resultRef.current?.pairKey ?? null,
        canSave:
          !!resultRef.current?.comparable &&
          resultRef.current.pairKey === renderedKeyRef.current,
      }),
      timings: timingsRef.current,
      requests: requestsRef.current,
      readCell: (side, x, y) => {
        const renderer = rendererRef.current;
        if (!renderer || phaseRef.current !== 'ready') return null;
        return renderer.readback(side, x, y, selRef.current);
      },
      meter: () => rendererRef.current?.meter ?? null,
      records: () => loadRecords(),
    };
    return () => {
      delete window.__THERMAL__;
    };
  }, []);

  // 选择变化（或首次就绪）后，在同一个布局提交内同步画完一对图，
  // 保证浏览器下一帧看到的两张图、温标、窗名严格属于同一次选择。
  useLayoutEffect(() => {
    if (phase !== 'ready' || !rendererRef.current) return;
    const key = selectionKey(sel);
    pushTiming({ kind: 'select', key, at: performance.now() });
    const { ms } = rendererRef.current.renderPair(sel);
    renderedKeyRef.current = key;
    pushTiming({ kind: 'painted', key, at: performance.now(), ms });

    const main = mainRef.current;
    if (main) {
      main.dataset.renderedKey = key;
      main.dataset.ready = 'true';
      main.dataset.lastRenderMs = String(Math.round(ms * 1000) / 1000);
    }
    for (const [cv, side, photo] of [
      [beforeCanvasRef.current, 'before', 'before.bin'],
      [afterCanvasRef.current, 'after', 'after.bin'],
    ] as const) {
      if (!cv) continue;
      const win = windowByKey(sel.win);
      const range = rangeByIndex(sel.range);
      cv.dataset.renderKey = key;
      cv.dataset.side = side;
      cv.dataset.photo = photo;
      cv.dataset.window = win.key;
      cv.dataset.windowTitle = win.title;
      cv.dataset.range = range.label;
      cv.dataset.rangeLo = String(range.lo);
      cv.dataset.rangeHi = String(range.hi);
      cv.setAttribute('aria-label', `${win.title}观察窗·维修${side === 'before' ? '前' : '后'}·温标${range.label}`);
    }
    if (statusRef.current) {
      statusRef.current.textContent =
        `已出画：维修前 + 维修后 · ${captionText(sel)} · 两张图同窗同尺`;
    }
    if (timingRef.current) {
      timingRef.current.textContent = `本次出画 ${ms.toFixed(2)} ms`;
    }
    // 新一对图完整出画后，清掉“出画中”提示。
    setWaiting('');
  }, [sel, phase, pushTiming]);

  const pushRequest = useCallback((event: TimingEvent) => {
    const ring = requestsRef.current;
    ring.push(event);
    if (ring.length > 400) ring.shift();
  }, []);

  const applyWindow = useCallback(
    (index: number) => {
      const win = WINDOWS[index];
      if (!win) return;
      pushRequest({
        kind: 'request',
        key: `${win.key}|${RANGES[selRef.current.range].key}`,
        at: performance.now(),
      });
      setWaiting('新窗口选择已收到，正在出画…');
      setSel((s) => ({ ...s, win: win.key }));
    },
    [pushRequest],
  );

  const applyRange = useCallback(
    (index: number) => {
      if (!RANGES[index]) return;
      pushRequest({
        kind: 'request',
        key: `${selRef.current.win}|${RANGES[index].key}`,
        at: performance.now(),
      });
      setWaiting('新温标选择已收到，正在出画…');
      setSel((s) => ({ ...s, range: index }));
    },
    [pushRequest],
  );

  const toggleScaleRoundTrip = useCallback(() => {
    // 两档复核温标间往返：40–100(index 1) ↔ 50–75(index 2)；开场 40–80 先切到 40–100。
    const next = selRef.current.range === 2 ? 1 : 2;
    pushRequest({ kind: 'request', key: `${selRef.current.win}|${RANGES[next].key}`, at: performance.now() });
    setSel((s) => ({ ...s, range: s.range === 2 ? 1 : 2 }));
    setWaiting('温标往返切换中，正在重绘同一对图（只改颜色）…');
  }, [pushRequest]);

  const handleCanvasClick = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>, source: PhotoSide) => {
      const data = dataRef.current;
      const renderer = rendererRef.current;
      const canvas = event.currentTarget;
      if (phaseRef.current !== 'ready' || !data || !renderer) {
        setWaiting('画面资料仍在载入，请稍候再点选格子。');
        return;
      }
      const current = selRef.current;
      const key = selectionKey(current);
      // 出画归属闸门：只有当前已完整出画的那一对才能接受测点。
      if (renderedKeyRef.current !== key) {
        setResult(null);
        setWaiting(
          `新选择 ${key} 尚未完整出画；屏幕上仍是上一对（${renderedKeyRef.current || '初始画面'}），本次点选不计入读数，请在出画后重试。`,
        );
        return;
      }

      const rect = canvas.getBoundingClientRect();
      const win = windowByKey(current.win);
      const [wx, wy, ww, wh] = win.crop;
      const col = Math.floor(((event.clientX - rect.left) * ww) / rect.width);
      const row = Math.floor(((event.clientY - rect.top) * wh) / rect.height);
      if (col < 0 || row < 0 || col >= ww || row >= wh) return;

      // 统一坐标 = 维修前图纸坐标；点击任一图都落到同一套坐标。
      const x = wx + col;
      const y = wy + row;
      const beforeValue = data.before[y * W + x];
      // 维修后原图右偏 4 格：统一坐标 (x,y) 对应 after 原生 (x+4, y)。
      const afterNativeX = x + AFTER_SHIFT;
      const afterNativeY = y;
      const afterValue =
        afterNativeX >= 0 && afterNativeX < W && afterNativeY >= 0 && afterNativeY < H
          ? data.after[afterNativeY * W + afterNativeX]
          : VOID;

      const beforeMissing = beforeValue === VOID;
      const afterMissing = afterValue === VOID;
      const comparable = !beforeMissing && !afterMissing;
      const delta = comparable ? afterValue - beforeValue : null;
      const legacyText = `${x},${y} / ${formatReading(beforeValue)} / ${formatReading(afterValue)} / ${
        comparable ? String(delta) : '不可比'
      }`;

      setResult({
        x,
        y,
        source,
        pairKey: key,
        win,
        range: rangeByIndex(current.range),
        before: beforeValue,
        after: afterValue,
        afterNative: [afterNativeX, afterNativeY],
        beforeMissing,
        afterMissing,
        comparable,
        delta,
        legacyText,
      });
      setSavedId(null);
      setWaiting('');
    },
    [],
  );

  const handleSave = useCallback(() => {
    const r = resultRef.current;
    const data = dataRef.current;
    if (!r || !data || !r.comparable) return;
    // 只能保存“当前已经出画的这一对”上测得的可比点。
    if (r.pairKey !== renderedKeyRef.current) return;
    const now = new Date();
    const record: SavedRecord = {
      id: `rec-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
      savedAt: now.toISOString(),
      app: 'cold-store-thermal-review-203',
      photos: { before: data.photos.before, after: data.photos.after },
      window: { key: r.win.key, title: r.win.title, crop: [...r.win.crop] as [number, number, number, number] },
      range: {
        index: selRef.current.range,
        key: r.range.key,
        label: r.range.label,
        lo: r.range.lo,
        hi: r.range.hi,
      },
      coord: [r.x, r.y],
      sourceSide: r.source,
      readings: { before: r.before, after: r.after, afterNative: [...r.afterNative] as [number, number] },
      delta: r.delta as number,
      unit: '0.1°C',
      pairKey: r.pairKey,
      legacyLine: makeLegacyLine([r.x, r.y], r.before, r.after, r.delta as number),
    };
    const list = appendRecord(record);
    setRecords(list);
    setLegacyLine(record.legacyLine);
    setSavedId(record.id);
  }, []);

  const handleClearRecords = useCallback(() => {
    clearRecords();
    setRecords([]);
    setLegacyLine('');
    setSavedId(null);
  }, []);

  const viewIndex = Math.max(0, WINDOWS.findIndex((w) => w.key === sel.win));
  const canSave = !!result?.comparable && result.pairKey === selectionKey(sel);
  const marker = result && result.win.key === sel.win ? result : null;
  const setModeWithRefresh = useCallback((next: 'compare' | 'region') => {
    setMode(next);
    // 切回对照时按当前选择重画一次，保证两张图仍是同一次选择。
    if (next === 'compare') setSel((s) => ({ ...s }));
  }, []);

  const markerStyle = marker
    ? {
        left: `${((marker.x - marker.win.crop[0]) / marker.win.crop[2]) * 100}%`,
        top: `${((marker.y - marker.win.crop[1]) / marker.win.crop[3]) * 100}%`,
        width: `${100 / marker.win.crop[2]}%`,
        height: `${100 / marker.win.crop[3]}%`,
      }
    : undefined;

  return (
    <main
      ref={mainRef}
      id="app"
      data-scene="0"
      data-ready={phase === 'ready' ? 'true' : 'false'}
      data-selection-key={selectionKey(sel)}
      data-rendered-key={renderedKeyRef.current}
      data-app-mode={mode}
      data-data-ready-at={dataReadyAt ?? ''}
    >
      <header className="page-head">
        <h1>冷库门封热像复核</h1>
        <div className="mode-tabs" role="tablist" aria-label="复核入口">
          <button
            type="button"
            id="tab-compare"
            role="tab"
            aria-selected={mode === 'compare'}
            className={`mode-tab ${mode === 'compare' ? 'is-active' : ''}`}
            onClick={() => setModeWithRefresh('compare')}
          >
            维修前后对照
          </button>
          <button
            type="button"
            id="tab-region"
            role="tab"
            aria-selected={mode === 'region'}
            className={`mode-tab ${mode === 'region' ? 'is-active' : ''}`}
            onClick={() => setModeWithRefresh('region')}
          >
            温区复核
          </button>
        </div>
        {mode === 'compare' ? (
          <p className="subtitle">
            两份合成热像各 240×144 格，读数单位为 0.1℃（整数为十分之一摄氏度，−32768 为无效格）。
            维修后原图相对维修前向右偏 4 格，已统一按<strong>维修前图纸坐标</strong>对齐出画；
            两图始终共用同一 96×64 观察窗与同一温标，切换温标只改变颜色。
          </p>
        ) : (
          <p className="subtitle">
            维修前原图坐标与样本十分之一摄氏度单位不变。判读线可取 65–85 的任意整数，只在所选检查区内把
            有效且达到判读线的格子按上下左右相邻分组；反光带排除时带内格子不参与分组、底图照常保留原始读数。
          </p>
        )}
      </header>

      <div id="compare-view" className="compare-view" hidden={mode !== 'compare'} aria-hidden={mode !== 'compare'}>
      <nav className="toolbar" aria-label="复核选择">
        <label className="control">
          <span>观察窗（按维修前图纸）</span>
          <select
            id="view"
            aria-label="观察窗"
            value={viewIndex}
            onChange={(e) => applyWindow(Number(e.target.value))}
          >
            {WINDOWS.map((w, i) => (
              <option key={w.key} value={i}>
                {w.title}（{w.crop.join(',')}）
              </option>
            ))}
          </select>
        </label>

        <label className="control">
          <span>温标（样本整数单位）</span>
          <select
            id="range"
            aria-label="温标"
            value={sel.range}
            onChange={(e) => applyRange(Number(e.target.value))}
          >
            {RANGES.map((r, i) => (
              <option key={r.key} value={i}>
                {r.label}
              </option>
            ))}
          </select>
        </label>

        <button id="scale-toggle" type="button" className="btn" onClick={toggleScaleRoundTrip}>
          温标往返 40–100 ↔ 50–75
        </button>
        <button id="sign" type="button" className="btn btn-primary" disabled={!canSave} onClick={handleSave}>
          保存可比结果
        </button>
        <button id="clear-records" type="button" className="btn btn-ghost" onClick={handleClearRecords}>
          清除本机记录
        </button>
      </nav>

      <div className="status-bar">
        <div id="render-status" ref={statusRef} role="status" aria-live="polite" className="render-status">
          {phase === 'loading'
            ? '正在载入 before.bin / after.bin 并建立绘图资源…'
            : phase === 'error'
              ? '原始热像资料不可用'
              : `已出画：维修前 + 维修后 · ${captionText(sel)} · 两张图同窗同尺`}
        </div>
        <span id="render-timing" ref={timingRef} className="render-timing" />
      </div>

      {problem ? <output id="problem" className="problem">{problem}</output> : null}

      <section id="frames" aria-label="维修前后热像对照">
        <figure className="shot">
          <figcaption>
            <span className="shot-name">维修前</span>
            <span id="caption-before" className="shot-meta">
              {captionText(sel)}
            </span>
          </figcaption>
          <div className="canvas-wrap">
            <canvas
              id={mode === 'compare' ? 'image' : 'compare-image'}
              className="thermal"
              ref={beforeCanvasRef}
              onClick={(e) => handleCanvasClick(e, 'before')}
            />
            {markerStyle ? <div className="cell-marker" style={markerStyle} aria-hidden="true" /> : null}
          </div>
          <p className="shot-hint">点击格子：读取该统一坐标的维修前原始读数</p>
        </figure>

        <figure className="shot">
          <figcaption>
            <span className="shot-name">维修后</span>
            <span id="caption-after" className="shot-meta">
              {captionText(sel)}
            </span>
          </figcaption>
          <div className="canvas-wrap">
            <canvas
              id="paired"
              className="thermal"
              ref={afterCanvasRef}
              onClick={(e) => handleCanvasClick(e, 'after')}
            />
            {markerStyle ? <div className="cell-marker" style={markerStyle} aria-hidden="true" /> : null}
          </div>
          <p className="shot-hint">
            点击格子：同一统一坐标；读数取维修后原生格（自动补偿右偏 4 格，当前对应原图 x+4）
          </p>
        </figure>
      </section>

      <section className="readout-panel" aria-label="测点读数">
        <output
          id="readout"
          role="status"
          data-state={result ? (result.comparable ? 'comparable' : 'missing') : waiting ? 'waiting' : 'idle'}
          data-x={result?.x ?? ''}
          data-y={result?.y ?? ''}
          data-source={result?.source ?? ''}
          data-pair-key={result?.pairKey ?? ''}
          data-before={result ? result.before : ''}
          data-after={result ? result.after : ''}
          data-after-native-x={result ? result.afterNative[0] : ''}
          data-after-native-y={result ? result.afterNative[1] : ''}
          data-before-missing={result ? String(result.beforeMissing) : ''}
          data-after-missing={result ? String(result.afterMissing) : ''}
          data-comparable={result ? String(result.comparable) : ''}
          data-delta={result?.delta ?? ''}
        >
          {result
            ? result.legacyText
            : waiting || '点击任一热像上的格子，显示统一坐标、两个原始读数与 维修后−维修前 差值。'}
        </output>

        {result ? (
          <div className={`readout-detail ${result.comparable ? 'is-comparable' : 'is-missing'}`}>
            {result.comparable ? (
              <>
                <p>
                  统一图纸坐标 <strong>({result.x}, {result.y})</strong>（维修前定位，从 0 开始）；
                  维修前读数 <strong>{result.before}</strong>（{tenthsToCelsius(result.before)}℃），
                  维修后对齐读数 <strong>{result.after}</strong>（{tenthsToCelsius(result.after)}℃，
                  取自维修后原生格 ({result.afterNative[0]},{result.afterNative[1]})）。
                </p>
                <p>
                  差值 <strong>维修后 − 维修前 = {result.delta}</strong> 个整数单位
                  （<strong>{tenthsToCelsius(result.delta as number)}℃</strong>，负号表示变冷）；
                  该读数对应已出画选择 <code>{result.pairKey}</code>（{result.range.label}）。
                </p>
              </>
            ) : (
              <>
                <p className="missing-title">
                  统一坐标 ({result.x}, {result.y}) 存在缺测，不给差值，也不能记作可比结果：
                </p>
                <ul className="missing-list">
                  <li className={result.beforeMissing ? 'missing-side' : 'ok-side'}>
                    维修前（坐标 {result.x},{result.y}）：
                    {result.beforeMissing ? `无读数（${VOID}，反光/无效格）` : `有效读数 ${result.before}`}
                  </li>
                  <li className={result.afterMissing ? 'missing-side' : 'ok-side'}>
                    维修后（对齐原生坐标 {result.afterNative[0]},{result.afterNative[1]}）：
                    {result.afterMissing ? `无读数（${VOID}，随照片右移的同一无效条）` : `有效读数 ${result.after}`}
                  </li>
                </ul>
              </>
            )}
            {!canSave && result.comparable ? (
              <p className="stale-note">当前选择已变化，以上读数属于上一对已出画图像；请在当前图上重新点选后再保存。</p>
            ) : null}
          </div>
        ) : waiting ? (
          <p className="waiting-note">{waiting}</p>
        ) : null}

        <output id="record" className="record-line" data-latest-id={savedId ?? records[0]?.id ?? ''}>
          {legacyLine || '尚未保存可比复核点。保存后将留存两份照片身份、窗口、图纸坐标与当时实际读数，浏览器重开可核对。'}
        </output>
      </section>

      <section className="records-panel" aria-label="已保存复核记录">
        <h2>本机复核记录（localStorage，重开可核对）</h2>
        {records.length === 0 ? (
          <p className="records-empty">暂无保存记录。在上部接缝 (105,42) 等有效点点击后，按“保存可比结果”。</p>
        ) : (
          <ol id="saved-records">
            {records.map((r, i) => (
              <li
                key={r.id}
                className="record-card"
                data-record-id={r.id}
                data-record={JSON.stringify(r)}
              >
                <div className="rec-row">
                  <span className="rec-index">#{records.length - i}</span>
                  <strong>{r.window.title}</strong>
                  <span>温标 {r.range.label}</span>
                  <span>图纸坐标 ({r.coord[0]}, {r.coord[1]})</span>
                  <span className="rec-time">{r.savedAt}</span>
                </div>
                <div className="rec-row">
                  <span>
                    照片身份：{r.photos.before.file}
                    <code>#{r.photos.before.fingerprint}</code>（{r.photos.before.bytes} B）
                    {' + '}
                    {r.photos.after.file}
                    <code>#{r.photos.after.fingerprint}</code>（{r.photos.after.bytes} B）
                  </span>
                </div>
                <div className="rec-row">
                  <span>
                    当时读数：维修前 {r.readings.before} / 维修后 {r.readings.after}
                    （原生 ({r.readings.afterNative[0]},{r.readings.afterNative[1]})）
                    {' → '}差值 <strong>{r.delta}</strong>（0.1℃）
                    ；窗口 crop [{r.window.crop.join(',')}]；出画键 {r.pairKey}
                  </span>
                </div>
                <div className="rec-legacy">{r.legacyLine}</div>
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="meter-panel" aria-label="绘图资源计量">
        <output
          id="metrics"
          data-read="0"
          data-writes={meter?.cellsSubmitted ?? 0}
          data-cells-submitted={meter?.cellsSubmitted ?? 0}
          data-submit-calls={meter?.submitCalls ?? 0}
          data-resident-bytes={meter?.extraBytes ?? 0}
          data-renderer={meter?.kind ?? 'pending'}
        >
          {meter
            ? `绘图提交累计 ${meter.cellsSubmitted.toLocaleString('en-US')} 格 / 上限 76,000（${meter.kind}，提交 ${meter.submitCalls} 次，温标/窗口切换不再重复提交）；` +
              `应用额外持有的逐格绘图数据（GPU 纹理按实际格式）≈ ${(meter.extraBytes / 1024).toFixed(1)} KiB / 上限 160 KiB；` +
              `两张原始读数各 ${(W * H * 2 / 1024).toFixed(1)} KiB 与最终可见画布按题面另计。`
            : '绘图资源计量初始化中…'}
        </output>
      </section>
      </div>

      {regionAnalyzer ? (
        <div
          id="region-host"
          className="region-host"
          hidden={mode !== 'region'}
          aria-hidden={mode !== 'region'}
        >
          <RegionReview
            active={mode === 'region'}
            analyzer={regionAnalyzer}
            source={dataRef.current?.before ?? null}
            activeCanvasId="image"
            onMode={setModeWithRefresh}
          />
        </div>
      ) : null}

      <footer className="page-foot">
        固定核对点：左上 (48,40)、左上反光缺测 (69,60)、上部接缝 (105,42)；操作序列见
        <code> data/comparison-rehearsal.json</code>。温区复核的检查区、反光带与操作顺序见
        <code> data/region-review.json</code>。本应用为纯本地前端，无登录账号与网络服务。
      </footer>
    </main>
  );
}
