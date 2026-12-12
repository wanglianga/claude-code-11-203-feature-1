import { W, H, type WindowKey } from './model';

export type PhotoSide = 'before' | 'after';

export interface PhotoIdentity {
  side: PhotoSide;
  /** 服务器上的原始文件名，即两份照片身份 */
  file: string;
  label: string;
  /** 原始 .bin 字节数 */
  bytes: number;
  /** 对原始字节计算的 FNV-1a 32 位指纹，重开后可核对是否同一份照片 */
  fingerprint: string;
}

export interface ThermalData {
  /** 两张原始读数各一份（题目资源计量中明确另计、不计入 160KiB 额外持有） */
  before: Int16Array;
  after: Int16Array;
  photos: Record<PhotoSide, PhotoIdentity>;
}

function fnv1a32Hex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

async function fetchBin(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`资料不可用：${url}（HTTP ${response.status}）`);
  return response.arrayBuffer();
}

/**
 * 一次性取回两份 240×144 原始读数。之后所有温标/窗口切换都只复用这两份阵列与
 * 已建立的绘图资源，不再向浏览器重复提交逐格数据。
 */
export async function loadThermalData(baseUrl: string): Promise<ThermalData> {
  const dir = baseUrl.endsWith('/') ? baseUrl + 'data/' : baseUrl + '/data/';
  const [beforeBuffer, afterBuffer] = await Promise.all([
    fetchBin(dir + 'before.bin'),
    fetchBin(dir + 'after.bin'),
  ]);
  const before = new Int16Array(beforeBuffer);
  const after = new Int16Array(afterBuffer);
  if (before.length !== W * H || after.length !== W * H) {
    throw new Error(`热像阵列尺寸应为 ${W}×${H}=${W * H}，实际 ${before.length}/${after.length}`);
  }
  const photo = (side: PhotoSide, file: string, label: string, buffer: ArrayBuffer): PhotoIdentity => ({
    side,
    file,
    label,
    bytes: buffer.byteLength,
    fingerprint: fnv1a32Hex(buffer),
  });
  return {
    before,
    after,
    photos: {
      before: photo('before', 'before.bin', '维修前', beforeBuffer),
      after: photo('after', 'after.bin', '维修后', afterBuffer),
    },
  };
}

/** 供验收脚本读取随题操作序列（文件由 public/data 原样托管）。 */
export async function loadRehearsal(baseUrl: string): Promise<RehearsalSpec> {
  const dir = baseUrl.endsWith('/') ? baseUrl + 'data/' : baseUrl + '/data/';
  const response = await fetch(dir + 'comparison-rehearsal.json', { cache: 'no-store' });
  if (!response.ok) throw new Error('comparison-rehearsal.json 不可用');
  return (await response.json()) as RehearsalSpec;
}

export interface RehearsalState {
  window: WindowKey;
  range: [number, number];
}

export interface RehearsalProbe {
  stateIndex: number;
  side: PhotoSide;
  point: [number, number];
}

export interface FinalProbe {
  window: WindowKey;
  point: [number, number];
  save?: boolean;
  range?: [number, number];
}

export interface RehearsalSpec {
  windows: Record<WindowKey, [number, number, number, number]>;
  windowTitles: Record<WindowKey, string>;
  rapidIntervalMs: number;
  states: RehearsalState[];
  rapidProbes: RehearsalProbe[];
  finalProbes: FinalProbe[];
}
