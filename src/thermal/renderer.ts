import {
  W,
  H,
  VOID,
  AFTER_SHIFT,
  rampColor,
  windowByKey,
  rangeByIndex,
  type RangeDef,
  type Selection,
  type WindowDef,
} from './model';
import type { ThermalData } from './data';

/**
 * 绘图资源计量口径（与题面验收一致）：
 * - cellsSubmitted：通过绘图 API 新提交给浏览器的逐格数据累计格数
 *   （texImage2D / putImageData 的整块格数，含未落入视窗的格，重复提交照计）；
 * - extraBytes：应用同时持有的“额外”逐格绘图数据/位图字节峰值
 *   （GPU 纹理按实际格式字节数计；两张原始 Int16Array 与最终可见画布另计）。
 */
export interface RendererMeter {
  kind: 'webgl2' | 'canvas2d';
  cellsSubmitted: number;
  submitCalls: number;
  extraBytes: number;
  /** 每次出画耗时（毫秒），由调用方按选择记录 */
}

export interface PairRendererLike {
  readonly meter: RendererMeter;
  renderPair(sel: Selection): { ms: number };
  /** 回读当前实际出画中某个统一坐标格的 RGBA（用于验收核对“实际出画”） */
  readback(side: 'before' | 'after', ux: number, uy: number, sel: Selection): [number, number, number, number];
  dispose(): void;
}

const VERT_SRC = `#version 300 es
// 不使用顶点缓冲：由 gl_VertexID 生成覆盖整个画布的三角形。
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;
precision highp int;
uniform highp isampler2D uGrid;   // R16I：原始读数（十分之一摄氏度，-32768 无效）
uniform ivec2 uOrigin;      // 观察窗左上角在维修前图纸中的坐标
uniform int uViewH;         // 观察窗高（画布高，=64）
uniform int uShift;          // 维修后右偏补偿（after=+4，before=0）
uniform vec2 uRange;         // 温标 [lo, hi]（样本整数单位）
out vec4 outColor;

float roundHalfUp(float x) { return floor(x + 0.5); }

void main() {
  // 画布后备存储与观察窗同为 w×h，一格对应一个后备像素。
  int localCol = int(gl_FragCoord.x);
  int bottomRow = int(gl_FragCoord.y); // GL 原点在左下
  int topRow = uViewH - 1 - bottomRow;

  int gx = uOrigin.x + localCol + uShift;
  int gy = uOrigin.y + topRow;
  if (gx < 0 || gy < 0 || gx >= ${W} || gy >= ${H}) {
    outColor = vec4(0.0, 0.0, 0.0, 0.0);
    return;
  }
  int v = texelFetch(uGrid, ivec2(gx, gy), 0).r;
  if (v == -32768) {
    // 随题约定：无效格 [0,0,0,0] 全透明，由画布深色底衬出。
    outColor = vec4(0.0, 0.0, 0.0, 0.0);
    return;
  }
  float t = clamp((float(v) - uRange.x) / (uRange.y - uRange.x), 0.0, 1.0);
  int n = int(roundHalfUp(255.0 * t));
  float g = roundHalfUp((255.0 - abs(2.0 * float(n) - 255.0)) * 0.65);
  outColor = vec4(float(n) / 255.0, g / 255.0, float(255 - n) / 255.0, 1.0);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('无法创建 shader');
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown';
    gl.deleteShader(shader);
    throw new Error('shader 编译失败：' + log);
  }
  return shader;
}

class WebGLThermalCanvas {
  readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;
  private readonly texture: WebGLTexture;
  private readonly loc: Record<string, WebGLUniformLocation | null>;
  /** 一份 R16I 纹理：2 字节/格 × 240×144 */
  readonly textureBytes = W * H * 2;

  constructor(
    readonly canvas: HTMLCanvasElement,
    grid: Int16Array,
  ) {
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      // 保留绘图缓冲，便于验收脚本与自查按“实际出画”回读像素。
      preserveDrawingBuffer: true,
      powerPreference: 'low-power',
    });
    if (!gl) throw new Error('当前浏览器不支持 WebGL2');
    this.gl = gl;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    const program = gl.createProgram();
    if (!program) throw new Error('无法创建 WebGL program');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error('program 链接失败：' + (gl.getProgramInfoLog(program) ?? 'unknown'));
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.program = program;

    this.loc = {
      uGrid: gl.getUniformLocation(program, 'uGrid'),
      uOrigin: gl.getUniformLocation(program, 'uOrigin'),
      uViewH: gl.getUniformLocation(program, 'uViewH'),
      uShift: gl.getUniformLocation(program, 'uShift'),
      uRange: gl.getUniformLocation(program, 'uRange'),
    };

    const texture = gl.createTexture();
    if (!texture) throw new Error('无法创建纹理');
    this.texture = texture;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // 关键：原始读数只作为 R16I 逐格数据提交这一次（34,560 格 / 69,120 字节）。
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16I, W, H, 0, gl.RED_INTEGER, gl.SHORT, grid);
  }

  render(win: WindowDef, range: RangeDef, shift: number): void {
    const gl = this.gl;
    const [wx, wy, ww, wh] = win.crop;
    if (this.canvas.width !== ww) this.canvas.width = ww;
    if (this.canvas.height !== wh) this.canvas.height = wh;
    gl.viewport(0, 0, ww, wh);
    gl.useProgram(this.program);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(this.loc.uGrid, 0);
    gl.uniform2i(this.loc.uOrigin, wx, wy);
    gl.uniform1i(this.loc.uViewH, wh);
    gl.uniform1i(this.loc.uShift, shift);
    gl.uniform2f(this.loc.uRange, range.lo, range.hi);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // 温标/窗口变化只改 uniform 与一次绘制，不重新提交任何格数据。
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  readback(win: WindowDef, ux: number, uy: number): [number, number, number, number] {
    const [wx, wy, ww, wh] = win.crop;
    const col = Math.max(0, Math.min(ww - 1, ux - wx));
    const topRow = Math.max(0, Math.min(wh - 1, uy - wy));
    const bottomY = wh - 1 - topRow;
    const buf = new Uint8Array(4);
    this.gl.readPixels(col, bottomY, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, buf);
    return [buf[0], buf[1], buf[2], buf[3]];
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteTexture(this.texture);
    gl.deleteProgram(this.program);
    // 不强制 loseContext：两个画布各自独立上下文，随页面销毁即可。
  }
}

class WebGLPairRenderer implements PairRendererLike {
  readonly meter: RendererMeter;
  private readonly beforeCanvas: WebGLThermalCanvas;
  private readonly afterCanvas: WebGLThermalCanvas;

  constructor(beforeCanvas: HTMLCanvasElement, afterCanvas: HTMLCanvasElement, data: ThermalData) {
    this.beforeCanvas = new WebGLThermalCanvas(beforeCanvas, data.before);
    this.afterCanvas = new WebGLThermalCanvas(afterCanvas, data.after);
    // 两份原始阵列各上传一次：2 × 34,560 = 69,120 格 ≤ 76,000。
    this.meter = {
      kind: 'webgl2',
      cellsSubmitted: W * H * 2,
      submitCalls: 2,
      extraBytes: this.beforeCanvas.textureBytes + this.afterCanvas.textureBytes,
    };
  }

  renderPair(sel: Selection): { ms: number } {
    const win = selectionWindow(sel);
    const range = selectionRange(sel);
    const t0 = performance.now();
    // 同一个同步任务内画完两张，保证任意一帧里两张图、温标、窗名都属于同一次选择。
    this.beforeCanvas.render(win, range, 0);
    this.afterCanvas.render(win, range, AFTER_SHIFT);
    return { ms: performance.now() - t0 };
  }

  readback(side: 'before' | 'after', ux: number, uy: number, sel: Selection) {
    const win = selectionWindow(sel);
    return side === 'before'
      ? this.beforeCanvas.readback(win, ux, uy)
      : this.afterCanvas.readback(win, ux, uy);
  }

  dispose(): void {
    this.beforeCanvas.dispose();
    this.afterCanvas.dispose();
  }
}

/** WebGL2 不可用时的正确性兜底：仅画 96×64 视窗，逐次 putImageData。 */
class Canvas2DPairRenderer implements PairRendererLike {
  readonly meter: RendererMeter = { kind: 'canvas2d', cellsSubmitted: 0, submitCalls: 0, extraBytes: 0 };
  private readonly ctxB: CanvasRenderingContext2D;
  private readonly ctxA: CanvasRenderingContext2D;
  private imageB: ImageData | null = null;
  private imageA: ImageData | null = null;

  constructor(
    private readonly cb: HTMLCanvasElement,
    private readonly ca: HTMLCanvasElement,
    private readonly data: ThermalData,
  ) {
    const b = cb.getContext('2d');
    const a = ca.getContext('2d');
    if (!b || !a) throw new Error('无法创建画布上下文');
    this.ctxB = b;
    this.ctxA = a;
  }

  private paintOne(
    ctx: CanvasRenderingContext2D,
    canvas: HTMLCanvasElement,
    grid: Int16Array,
    sel: Selection,
    shift: number,
  ): void {
    const win = selectionWindow(sel);
    const range = selectionRange(sel);
    const [wx, wy, ww, wh] = win.crop;
    canvas.width = ww;
    canvas.height = wh;
    const image = ctx.createImageData(ww, wh);
    for (let row = 0; row < wh; row += 1) {
      for (let col = 0; col < ww; col += 1) {
        const gx = wx + col + shift;
        const gy = wy + row;
        const v = gx >= 0 && gx < W && gy >= 0 && gy < H ? grid[gy * W + gx] : VOID;
        const [r, g, b, a] = rampColor(v, range.lo, range.hi);
        const p = (row * ww + col) * 4;
        image.data[p] = r;
        image.data[p + 1] = g;
        image.data[p + 2] = b;
        image.data[p + 3] = a;
      }
    }
    ctx.putImageData(image, 0, 0);
    this.meter.cellsSubmitted += ww * wh;
    this.meter.submitCalls += 1;
    if (shift === 0) this.imageB = image;
    else this.imageA = image;
  }

  renderPair(sel: Selection): { ms: number } {
    const t0 = performance.now();
    this.paintOne(this.ctxB, this.cb, this.data.before, sel, 0);
    this.paintOne(this.ctxA, this.ca, this.data.after, sel, AFTER_SHIFT);
    // 兜底路径保留一份当前着色位图用于 readback 计量参考（96×64×4 ×2）。
    this.meter.extraBytes =
      (this.imageB?.data.byteLength ?? 0) + (this.imageA?.data.byteLength ?? 0);
    return { ms: performance.now() - t0 };
  }

  readback(side: 'before' | 'after', ux: number, uy: number, sel: Selection) {
    const win = selectionWindow(sel);
    const [wx, wy, ww, wh] = win.crop;
    const ctx = side === 'before' ? this.ctxB : this.ctxA;
    const col = Math.max(0, Math.min(ww - 1, ux - wx));
    const row = Math.max(0, Math.min(wh - 1, uy - wy));
    const d = ctx.getImageData(col, row, 1, 1).data;
    return [d[0], d[1], d[2], d[3]] as [number, number, number, number];
  }

  dispose(): void {
    this.imageB = null;
    this.imageA = null;
  }
}

function selectionWindow(sel: Selection): WindowDef {
  return windowByKey(sel.win);
}
function selectionRange(sel: Selection): RangeDef {
  return rangeByIndex(sel.range);
}

function webgl2Available(): boolean {
  try {
    const probe = document.createElement('canvas');
    return !!probe.getContext('webgl2');
  } catch {
    return false;
  }
}

export function createPairRenderer(
  beforeCanvas: HTMLCanvasElement,
  afterCanvas: HTMLCanvasElement,
  data: ThermalData,
): PairRendererLike {
  // 先用离屏画布探测 WebGL2：避免在真实画布上取得 webgl 上下文后
  // 再因初始化失败而无法对同一画布改用 Canvas2D 上下文。
  if (webgl2Available()) {
    try {
      return new WebGLPairRenderer(beforeCanvas, afterCanvas, data);
    } catch (err) {
      console.warn('[thermal] WebGL2 渲染初始化失败，改用 Canvas2D 兜底：', err);
    }
  } else {
    console.warn('[thermal] 浏览器无 WebGL2，改用 Canvas2D 兜底');
  }
  return new Canvas2DPairRenderer(beforeCanvas, afterCanvas, data);
}
