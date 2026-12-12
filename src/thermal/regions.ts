import {
  W,
  VOID,
  ZONES,
  REFLECTION_BAND,
  THRESHOLD_MAX,
  clampThreshold,
  inBand,
  zoneByKey,
  type RegionSelection,
  type ZoneDef,
  type ZoneKey,
} from './model';

/**
 * 203-1 温区复核的连通分析引擎。
 *
 * 取向（题面给出的第一种）：为每个检查区一次性整理“在不同判读线下可复用的连通关系”，
 * 反复升降判读线时直接复用；改变排除范围或换区回来时只在该区的预备资料上重新分组，
 * 无需再读原图。
 *
 * 复用方式：
 * - 建立基线时对区内每格只取一次读数（计入“逐格提取”），并把它与左、上邻居之间的
 *   每条邻接边按“两端有效读数的较小者”折算成 65..85 的判读线档，存成每格 1 字节。
 *   某条边在判读线 t 下存在 ⇔ min(两端) ≥ t ⇔ 档位 ≥ t−64（65 档记为 1，85 档记为 21）。
 *   因此同一份邻接档位可服务 65–85 全部整数判读线。
 * - 查询时按当前判读线筛出“有效且 ≥ t”的格子，用并查集并入所有在 t 下存在的边；
 *   反光带排除只需把带内格视为不可用（邻接自然断开），不重建、不重读。
 * - 组的外接框、格数、最高读数、最高点（同高取最上，再取同行最左）在一次行优先遍历中
 *   得出；组按行优先首次出现的顺序输出（与旧入口扫描口径一致）。
 *
 * 资源口径：
 * - 每次“从原始热像逐格提取读数”计 1 次；基线每区只提取一次，之后升降判读线、切换
 *   排除状态、换区回来均为 0 次。
 * - 受 128 KiB 约束的“温区分析持有”= 各区有效读数副本（Int16）+ 可复用邻接档位
 *   （Uint8）+ 查询时的并查集/组索引中间数据；原图一份来源、底图与一份最终结果另计。
 */

export interface RegionTimings {
  /** 首次准备（首次进入温区复核，建立可复用连通关系） */
  firstPrepareMs: number[];
  /** 反复改判读线（复用基线） */
  retuneMs: number[];
  /** 改变排除范围 */
  reflectMs: number[];
  /** 换区回来（命中该区基线） */
  zoneReturnMs: number[];
  /** 换到新检查区（首次建立该区基线） */
  zonePrepareMs: number[];
  /** 每次处理后的驻留样本（字节） */
  residentSamples: number[];
}

export interface RegionGroup {
  /** 原图外接框 [x0, y0, x1, y1]（含端点，维修前坐标；与旧入口同口径） */
  readonly box: readonly [number, number, number, number];
  /** 格数 */
  readonly pixels: number;
  /** 组内最高读数（样本整数单位 = 十分之一摄氏度） */
  readonly max: number;
  /** 最高点坐标；同高取最靠上的一行，再取同行最靠左的一个 */
  readonly at: readonly [number, number];
  /** 组内全部格子（检查区内行优先下标），用于在实际热像上标出整组 */
  readonly cells: readonly number[];
}

export interface RegionResult {
  readonly key: string;
  readonly zone: ZoneKey;
  readonly zoneTitle: string;
  readonly crop: readonly [number, number, number, number];
  readonly threshold: number;
  readonly excludeReflection: boolean;
  readonly groups: readonly RegionGroup[];
  readonly hotCells: number;
  /** 本次处理耗时（毫秒） */
  readonly ms: number;
  /** 本次是否命中已建立的基线 */
  readonly reusedBaseline: boolean;
  /** 本次是否新建立了基线 */
  readonly prepared: boolean;
  /** 生成该结果时分析结构驻留字节 */
  readonly residentBytes: number;
  /** 本轮为生成该结果建立基线的时间（毫秒；复用则为 0） */
  readonly prepareMs: number;
}

export interface RegionMeter {
  /** 从原始热像逐格提取读数的累计次数（题面上限 16,000） */
  readonly reads: number;
  /** 温区分析当前持有的读数副本 + 邻接档位字节数（题面上限 128 KiB） */
  readonly bytes: number;
  /** 其中读数副本 */
  readonly valueBytes: number;
  /** 其中可复用邻接档位 */
  readonly edgeBytes: number;
  /** 查询中间数据（并查集 + 组索引）峰值 */
  readonly scratchPeakBytes: number;
  /** 读数副本 + 邻接档位 + 中间数据 的合计峰值（题面上限 128 KiB） */
  readonly peakBytes: number;
  /** 已建立基线的检查区数 */
  readonly preparedZones: number;
}

interface Baseline {
  readonly zone: ZoneDef;
  /**
   * 每格 1 字节的“可复用邻接档位”：0 = 无效格 / 无有效邻边；1..21 = 该格与左、上邻居
   * 的邻接边中“较小读数”落在 65..85 的档位（1 代表 ≤65，21 代表 ≥85）。
   */
  readonly edgeBuckets: Uint8Array;
  /** 该检查区有效读数副本（含反光带，供纳入时使用；排除时查询侧跳过） */
  readonly values: Int16Array;
  /** 有效格数（含反光带） */
  readonly hotCells: number;
}

const T0 = 65;
const LEVELS = THRESHOLD_MAX - T0 + 1; // 21
const NONE = 0xffff;

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export class RegionAnalyzer {
  readonly timings: RegionTimings = {
    firstPrepareMs: [],
    retuneMs: [],
    reflectMs: [],
    zoneReturnMs: [],
    zonePrepareMs: [],
    residentSamples: [],
  };

  private readonly baselines = new Map<ZoneKey, Baseline>();
  private rendered: RegionResult | null = null;
  /** 最近一次进入复核的时间戳（用于区分“首次进入”与之后的换区回来） */
  private enteredAt: number | null = null;
  private reads = 0;
  private scratch = 0;
  private scratchPeak = 0;
  private peak = 0;

  constructor(private readonly source: Int16Array) {}

  private liveBytes(): number {
    let bytes = 0;
    for (const base of this.baselines.values()) {
      bytes += base.edgeBuckets.byteLength + base.values.byteLength;
    }
    return bytes;
  }

  private buildBaseline(zone: ZoneKey): Baseline {
    const def = zoneByKey(zone);
    const [zx, zy, zw, zh] = def.crop;
    const n = zw * zh;
    const edgeBuckets = new Uint8Array(n);
    const values = new Int16Array(n);
    const source = this.source;
    let hotCells = 0;
    // 区内每格恰好取一次数（计入逐格提取）；只记录“向左 / 向上”边，避免重复。
    for (let row = 0; row < zh; row += 1) {
      const gy = zy + row;
      const rowBase = row * zw;
      for (let col = 0; col < zw; col += 1) {
        const p = rowBase + col;
        const v = source[gy * W + (zx + col)];
        this.reads += 1;
        values[p] = v;
        if (v === VOID) {
          edgeBuckets[p] = 0;
          continue;
        }
        hotCells += 1;
        let bucket = 0;
        if (col > 0 && values[p - 1] !== VOID) {
          const m = v < values[p - 1] ? v : values[p - 1];
          bucket = m <= T0 ? 1 : Math.min(LEVELS, m - T0 + 1);
        }
        if (row > 0 && values[p - zw] !== VOID) {
          const m = v < values[p - zw] ? v : values[p - zw];
          const b = m <= T0 ? 1 : Math.min(LEVELS, m - T0 + 1);
          if (b > bucket) bucket = b;
        }
        edgeBuckets[p] = bucket;
      }
    }
    return { zone: def, edgeBuckets, values, hotCells };
  }

  /**
   * 处理一次选择（换区 / 改判读线 / 切排除状态），返回与本次选择一致的完整分组结果。
   * 首次使用某检查区时建立其基线；此后升降判读线与切换排除状态都在基线上现场分组。
   */
  analyze(selection: RegionSelection): RegionResult;
  analyze(selection: RegionSelection, options: { entry?: boolean }): RegionResult;
  analyze(selection: RegionSelection, options?: { entry?: boolean }): RegionResult {
    const t0 = now();
    const threshold = clampThreshold(selection.threshold);
    const zoneKey = selection.zone;
    const exclude = selection.excludeReflection;
    let base = this.baselines.get(zoneKey);
    const prepared = !base;
    const tBefore = now();
    if (!base) {
      base = this.buildBaseline(zoneKey);
      this.baselines.set(zoneKey, base);
      this.peak = Math.max(this.peak, this.liveBytes() + this.scratch);
    }
    const prepareMs = now() - tBefore;
    const [zx, zy, zw, zh] = base.zone.crop;
    const n = zw * zh;
    const { values, edgeBuckets } = base;
    // 边存在 ⇔ 档位 ≥ t−64。
    const needBucket = threshold - T0 + 1;

    // 中间数据：并查集父指针 + 组索引，均为 Uint16（格数 < 65535）。
    const parent = new Uint16Array(n);
    const groupIndex = new Uint16Array(n);
    this.scratch = parent.byteLength + groupIndex.byteLength;
    if (this.scratch > this.scratchPeak) this.scratchPeak = this.scratch;

    for (let i = 0; i < n; i += 1) {
      const v = values[i];
      let active = v !== VOID && v >= threshold;
      if (active && exclude) {
        const col = i % zw;
        const row = (i - col) / zw;
        if (inBand(zx + col, zy + row)) active = false;
      }
      parent[i] = active ? i : NONE;
      groupIndex[i] = NONE;
    }
    const residentWithScratch = this.liveBytes() + this.scratch;
    if (residentWithScratch > this.peak) this.peak = residentWithScratch;

    const find = (a: number): number => {
      let r = a;
      while (parent[r] !== r) r = parent[r];
      while (parent[a] !== r) {
        const next = parent[a];
        parent[a] = r;
        a = next;
      }
      return r;
    };
    const union = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };

    // 只并入在阈值下存在的边：两端都活跃且档位达到 t−64。
    for (let i = 0; i < n; i += 1) {
      if (parent[i] === NONE || edgeBuckets[i] < needBucket) continue;
      const col = i % zw;
      if (col > 0 && parent[i - 1] !== NONE) union(i, i - 1);
      if (i >= zw && parent[i - zw] !== NONE) union(i, i - zw);
    }

    // 第一次行优先遍历：为每组建立输出槽（按行优先首次出现顺序，与旧入口一致）。
    const groups: RegionGroup[] = [];
    const rootSlot = new Map<number, number>();
    for (let i = 0; i < n; i += 1) {
      if (parent[i] === NONE) continue;
      const r = find(i);
      let slot = rootSlot.get(r);
      if (slot === undefined) {
        slot = groups.length;
        rootSlot.set(r, slot);
        groups.push({
          box: [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, -1, -1],
          pixels: 0,
          max: VOID,
          at: [0, 0],
          cells: [],
        });
      }
      groupIndex[i] = slot;
    }

    // 第二次行优先遍历：填外接框、格数、最高读数与最高点（同高保持首个 = 最上最左）。
    let hotCells = 0;
    for (let i = 0; i < n; i += 1) {
      if (parent[i] === NONE) continue;
      const slot = groupIndex[i];
      const g = groups[slot];
      const col = i % zw;
      const row = (i - col) / zw;
      const gx = zx + col;
      const gy = zy + row;
      const v = values[i];
      const box = g.box as [number, number, number, number];
      if (gx < box[0]) box[0] = gx;
      if (gy < box[1]) box[1] = gy;
      if (gx > box[2]) box[2] = gx;
      if (gy > box[3]) box[3] = gy;
      (g.cells as number[]).push(i);
      (g as { pixels: number }).pixels += 1;
      hotCells += 1;
      if (v > g.max) {
        (g as { max: number }).max = v;
        (g as { at: readonly [number, number] }).at = [gx, gy];
      }
    }
    this.scratch = 0;

    const ms = now() - t0;
    const residentBytes = this.liveBytes();
    const key = `${zoneKey}|t${threshold}|${exclude ? 'x' : 'i'}`;
    const result: RegionResult = {
      key,
      zone: zoneKey,
      zoneTitle: base.zone.title,
      crop: base.zone.crop,
      threshold,
      excludeReflection: exclude,
      groups,
      hotCells,
      ms,
      reusedBaseline: !prepared,
      prepared,
      residentBytes,
      prepareMs,
    };

    const prev = this.rendered;
    const entry = options?.entry === true || this.enteredAt === null;
    if (entry) this.enteredAt = now();
    if (!prev || entry) this.timings.firstPrepareMs.push(ms);
    else if (prev.zone !== zoneKey) {
      if (prepared) this.timings.zonePrepareMs.push(ms);
      else this.timings.zoneReturnMs.push(ms);
    } else if (prev.excludeReflection !== exclude) this.timings.reflectMs.push(ms);
    else this.timings.retuneMs.push(ms);
    this.timings.residentSamples.push(this.liveBytes() + this.scratchPeak);
    this.rendered = result;
    return result;
  }

  get meter(): RegionMeter {
    let valueBytes = 0;
    let edgeBytes = 0;
    for (const base of this.baselines.values()) {
      valueBytes += base.values.byteLength;
      edgeBytes += base.edgeBuckets.byteLength;
    }
    const bytes = valueBytes + edgeBytes;
    return {
      reads: this.reads,
      bytes,
      valueBytes,
      edgeBytes,
      scratchPeakBytes: this.scratchPeak,
      peakBytes: Math.max(this.peak, bytes + this.scratchPeak),
      preparedZones: this.baselines.size,
    };
  }

  /** 最近一次完整结果（用于清单点击后核对“同一组”）。 */
  get last(): RegionResult | null {
    return this.rendered;
  }

  /** 某检查区当前持有的字节数（读数副本 + 邻接档位）；0 表示尚未建立基线。 */
  residentOf(zone: ZoneKey): number {
    const base = this.baselines.get(zone);
    return base ? base.edgeBuckets.byteLength + base.values.byteLength : 0;
  }

  /** 在结果中按原图坐标定位所在组（不在任何组内返回 −1）。 */
  groupIndexAt(result: RegionResult, x: number, y: number): number {
    return result.groups.findIndex(
      (g) => x >= g.box[0] && x <= g.box[2] && y >= g.box[1] && y <= g.box[3],
    );
  }
}

/** 在结果中按原图坐标定位所在组（不在任何组内返回 -1）。 */
export function groupIndexAt(result: RegionResult, x: number, y: number): number {
  return result.groups.findIndex(
    (g) => x >= g.box[0] && x <= g.box[2] && y >= g.box[1] && y <= g.box[3],
  );
}

/** 给定的原图坐标格是否落在某个组内（用于验收核对整组格子）。 */
export function groupContains(result: RegionResult, index: number, x: number, y: number): boolean {
  const g = result.groups[index];
  if (!g) return false;
  const [zx, zy, zw] = result.crop;
  const local = (y - zy) * zw + (x - zx);
  return g.cells.includes(local);
}

/** 检查区内的行优先下标 → 原图坐标。 */
export function localToGlobal(crop: readonly [number, number, number, number], index: number): [number, number] {
  const [zx, zy, , zw] = crop;
  const col = index % zw;
  const row = (index - col) / zw;
  return [zx + col, zy + row];
}

export { ZONES, REFLECTION_BAND };
