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
