import type { PhotoIdentity } from './data';
import type { RangeDef, Selection, WindowDef } from './model';

/** 保存一条“可比结果”复核记录所需的全部身份与当时读数。 */
export interface SavedRecord {
  id: string;
  savedAt: string;
  app: 'cold-store-thermal-review-203';
  /** 两份照片身份：文件名、字节数、原始字节指纹 */
  photos: { before: PhotoIdentity; after: PhotoIdentity };
  /** 窗口（按维修前图纸记录） */
  window: { key: WindowDef['key']; title: string; crop: [number, number, number, number] };
  /** 保存当时的温标 */
  range: { index: number; key: RangeDef['key']; label: string; lo: number; hi: number };
  /** 统一图纸坐标（维修前定位，从 0 开始） */
  coord: [number, number];
  /** 测点来自哪一张图的点击 */
  sourceSide: 'before' | 'after';
  /** 当时实际读数（整数单位，十分之一摄氏度）；不可比点不会进入本结构 */
  readings: {
    before: number;
    after: number;
    /** 维修后读数在其原生阵列中的坐标（统一坐标 + 右偏 4 格补偿） */
    afterNative: [number, number];
  };
  /** 维修后减维修前 */
  delta: number;
  unit: '0.1°C';
  /** 该读数对应的出画选择键，保证归属同一对图 */
  pairKey: string;
  /** 与旧入口 #record / localStorage('thermal-point') 兼容的单行文本 */
  legacyLine: string;
}

const RECORDS_KEY = 'cold-store-thermal-records-v1';
const LEGACY_KEY = 'thermal-point';

function isRecord(value: unknown): value is SavedRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<SavedRecord>;
  return (
    typeof r.id === 'string' &&
    typeof r.savedAt === 'string' &&
    Array.isArray(r.coord) &&
    r.coord.length === 2 &&
    !!r.readings &&
    typeof r.readings.before === 'number' &&
    typeof r.readings.after === 'number' &&
    !!r.window &&
    !!r.range &&
    !!r.photos?.before?.fingerprint &&
    !!r.photos?.after?.fingerprint
  );
}

export function loadRecords(): SavedRecord[] {
  try {
    const raw = localStorage.getItem(RECORDS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecord);
  } catch {
    return [];
  }
}

/** 追加并持久化；同时写旧入口兼容键，便于重开后任意方式核对。 */
export function appendRecord(record: SavedRecord): SavedRecord[] {
  const list = [record, ...loadRecords()];
  localStorage.setItem(RECORDS_KEY, JSON.stringify(list));
  localStorage.setItem(LEGACY_KEY, record.legacyLine);
  return list;
}

export function clearRecords(): void {
  localStorage.removeItem(RECORDS_KEY);
  localStorage.removeItem(LEGACY_KEY);
}

export function loadLegacyLine(): string {
  try {
    return localStorage.getItem(LEGACY_KEY) ?? '';
  } catch {
    return '';
  }
}

export function makeLegacyLine(
  coord: [number, number],
  before: number,
  after: number,
  delta: number,
): string {
  const label = (v: number): string => (v === -32768 ? '无读数' : String(v));
  const indicator = `${coord[0]},${coord[1]} / ${label(before)} / ${label(after)} / ${delta}`;
  return `维修前/维修后 @ ${coord[0]},${coord[1]} · ${indicator}`;
}

export type { Selection };
