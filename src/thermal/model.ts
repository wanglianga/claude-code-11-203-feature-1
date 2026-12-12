// 203 主任务的固定几何与色带约定。
// 数据为 240×144 小端有符号 16 位整数，单位为十分之一摄氏度；-32768 为无效格。
export const W = 240;
export const H = 144;
export const VOID = -32768;

// 维修后原图相对维修前向右偏 4 格（已由两份 .bin 的缺测条位置与剖面比对确认：
// before 反光竖条 x=67..70，after 同形竖条在 x=71..74，且 after 最左 4 列全空）。
// 两图统一按维修前图纸定位：统一坐标 (x,y) 取维修后原生阵列的 (x+AFTER_SHIFT, y)。
export const AFTER_SHIFT = 4;

export type WindowKey = 'left' | 'seam' | 'lower';

export interface WindowDef {
  key: WindowKey;
  title: string;
  /** [原图左上角 x, y, 宽, 高]，坐标均按维修前图纸记录 */
  crop: readonly [number, number, number, number];
}

// 观察窗与随题 model.ts 的 views 完全一致。
export const WINDOWS: readonly WindowDef[] = [
  { key: 'left', title: '左上', crop: [24, 12, 96, 64] },
  { key: 'seam', title: '上部接缝', crop: [70, 24, 96, 64] },
  { key: 'lower', title: '门封下部', crop: [40, 55, 96, 64] },
];

export type RangeKey = 'r4080' | 'r40100' | 'r5075';

export interface RangeDef {
  key: RangeKey;
  /** 控件与复核件使用的样本整数标注（实际温度 = 数值 / 10 ℃） */
  label: string;
  lo: number;
  hi: number;
}

// 索引顺序与随题 ranges 一致：0 = 开场 40–80，1 = 40–100，2 = 50–75。
export const RANGES: readonly RangeDef[] = [
  { key: 'r4080', label: '40–80', lo: 40, hi: 80 },
  { key: 'r40100', label: '40–100', lo: 40, hi: 100 },
  { key: 'r5075', label: '50–75', lo: 50, hi: 75 },
];

export interface Selection {
  win: WindowKey;
  /** RANGES 索引 */
  range: number;
}

export const selectionKey = (s: Selection): string => `${s.win}|${RANGES[s.range].key}`;

export const windowByKey = (key: WindowKey): WindowDef =>
  WINDOWS.find((w) => w.key === key) ?? WINDOWS[0];

export const rangeByIndex = (i: number): RangeDef => RANGES[i] ?? RANGES[0];

/**
 * 与随题 src/model.ts 的 color() 逐位一致的颜色规则：
 * 无效格返回全透明；有效格按 [lo,hi] 线性映射到 n∈[0,255]，
 * RGB = [n, round((255-|2n-255|)*0.65), 255-n]，alpha=255。
 */
export function rampColor(
  value: number,
  lo: number,
  hi: number,
): [number, number, number, number] {
  if (value === VOID) return [0, 0, 0, 0];
  const n = Math.round(255 * Math.max(0, Math.min(1, (value - lo) / (hi - lo))));
  const g = Math.round((255 - Math.abs(2 * n - 255)) * 0.65);
  return [n, g, 255 - n, 255];
}

export const formatReading = (v: number): string => (v === VOID ? '无读数' : String(v));

export const tenthsToCelsius = (v: number): string => (v === VOID ? '—' : (v / 10).toFixed(1));

// ───────────────────────────── 203-1 温区复核 ─────────────────────────────
// 检查区坐标、反光带范围与操作顺序随题由 public/data/region-review.json 给出；
// 这里的常量是该文件的类型化镜像与兜底（坐标均按维修前 240×144 原图，从 0 开始，
// 矩形 = 左上角 x、y、宽、高，含左和上边界）。

export type ZoneKey = 'cross' | 'right';

export interface ZoneDef {
  key: ZoneKey;
  title: string;
  /** [左上角 x, y, 宽, 高]（维修前原图坐标） */
  crop: readonly [number, number, number, number];
}

export const ZONES: readonly ZoneDef[] = [
  { key: 'cross', title: '跨接缝', crop: [40, 30, 112, 80] },
  { key: 'right', title: '门封右半', crop: [88, 30, 80, 82] },
];

/** 反光带范围 [左上角 x, y, 宽, 高]；排除时带内格子不参与分组。 */
export const REFLECTION_BAND: readonly [number, number, number, number] = [104, 35, 1, 25];

/** 判读线取值范围（含端点，整数；样本整数单位 = 十分之一摄氏度）。 */
export const THRESHOLD_MIN = 65;
export const THRESHOLD_MAX = 85;

// 判读线控件：保留随题旧入口的 67/72/78 三档为快捷键，同时允许 65–85 任意整数。
export const THRESHOLD_PRESETS: readonly number[] = [67, 72, 78];

export interface RegionSelection {
  zone: ZoneKey;
  threshold: number;
  excludeReflection: boolean;
}

/** “同一次选择”的键：换检查区、换判读线、切排除状态任一变化都会换键。 */
export const regionKey = (r: RegionSelection): string =>
  `${r.zone}|t${r.threshold}|${r.excludeReflection ? 'x' : 'i'}`;

export const zoneByKey = (key: ZoneKey): ZoneDef =>
  ZONES.find((z) => z.key === key) ?? ZONES[0];

export function clampThreshold(value: number): number {
  if (!Number.isFinite(value)) return THRESHOLD_PRESETS[0];
  return Math.max(THRESHOLD_MIN, Math.min(THRESHOLD_MAX, Math.round(value)));
}

/** 温区复核的可视色标（两档，均不改变原始读数、底图与图纸位置）。 */
export type RegionRangeKey = 't4080' | 't5080';

export interface RegionRangeDef {
  key: RegionRangeKey;
  label: string;
  lo: number;
  hi: number;
}

export const REGION_RANGES: readonly RegionRangeDef[] = [
  { key: 't4080', label: '40–80', lo: 40, hi: 80 },
  { key: 't5080', label: '50–80', lo: 50, hi: 80 },
];

export const regionRangeByIndex = (i: number): RegionRangeDef => REGION_RANGES[i] ?? REGION_RANGES[0];

export function inBand(x: number, y: number): boolean {
  const [bx, by, bw, bh] = REFLECTION_BAND;
  return x >= bx && x < bx + bw && y >= by && y < by + bh;
}
