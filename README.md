# 冷库门封热像复核（203 主任务）

维修班长在平板上比对冷库门封更换前后两张合成热像：在左上反光无读数处定位缺测，沿上部接缝在两档温标间往返，分辨“真的变冷”与“颜色看起来不同”。本工程是随题 React 19 + TypeScript + Vite 本地网页的完整实现，已满足题面全部归属、时限与资源约束，并附带可复跑的 Chromium 验收脚本。

- 技术栈：React 19.1 + TypeScript 5.9 + Vite 6.3（构建目标 esnext），渲染使用 WebGL2（R16I 原始读数纹理，一次上传、uniform 换色），含 Canvas2D 正确性兜底。
- 纯前端、无后端、无登录；数据为本地模拟文件，无网络服务依赖。

## 1. 快速启动

### 方式 A：本地开发（容器内预装 Node 22）

```bash
cd /workspace/203
npm ci            # 或 npm install；npm 源已配置为 npmmirror
npm run dev       # http://127.0.0.1:5173/
```

### 方式 B：构建后静态预览（与题目附件根入口一致）

```bash
cd /workspace/203
npm ci
npm run build     # 产物在 dist/，使用相对 base（./），可整体静态托管
npm run preview   # http://127.0.0.1:4173/
```

### 方式 C：Docker 一键启动（交付要求）

```bash
cd /workspace/203
docker compose up --build        # 或 docker build -t cold-store-thermal-review-203 . && docker run -d -p 8080:80 cold-store-thermal-review-203
# 浏览器打开 http://localhost:8080/
docker compose down
```

镜像为多阶段构建（`node:22-alpine` 构建 → `nginx:1.27-alpine` 托管 `dist`），`nginx.conf` 已对 `/assets/` 哈希资源长缓存、对 `/data/` 设 `no-store`，并带健康检查。

> 测试账号：**无**。本应用不提供登录/账号体系，所有数据来自 `public/data/` 的本地离线文件。

## 2. 数据与坐标约定（与随题附件一致）

| 文件 | 说明 |
| --- | --- |
| `public/data/before.bin` | 维修前热像，240×144 小端有符号 int16，单位 0.1℃；无效格 −32768；69,120 字节 |
| `public/data/after.bin` | 维修后热像，同上；**原始阵列相对维修前向右偏 4 格** |
| `public/data/comparison-rehearsal.json` | 题面规定的 12 个选择状态、160ms 快速探针与最终核对点 |

几何对齐（已用数据验证，非主观约定）：

- 两份阵列中同一块反光无效竖条：before 位于 x=67..70（y=10..111，408 格），after 同形竖条位于 x=71..74，且 after 最左 4 列（x=0..3 全高 576 格）全为 −32768；全局平移相关在 dx=+4 处最强。
- 因此**统一图纸坐标 (x,y)（维修前定位）→ 维修后原生阵列取 `after[y*240 + (x+4)]`**；出画时 after 画布按同一映射采样，使两张图的无效条、接缝与标记在同一窗内重合。
- 三个观察窗（`[x,y,w,h]`，按维修前图纸）：左上 `[24,12,96,64]`、上部接缝 `[70,24,96,64]`、门封下部 `[40,55,96,64]`。
- 温标三档（样本整数单位，实际 ℃ = 数值/10）：开场 `40–80`（索引 0）、`40–100`（索引 1）、`50–75`（索引 2）。颜色规则逐位复刻随题 `src/model.ts` 的 `color()`：无效格 `[0,0,0,0]` 透明，有效格 `n=round(255*clamp((v-lo)/(hi-lo)))`，`RGB=[n, round((255-|2n-255|)*0.65), 255-n]`。

固定核对点的真值（脚本内置断言）：

| 统一坐标 | 窗口/温标 | 维修前 | 维修后（对齐原生坐标） | 差值（后−前，0.1℃） |
| --- | --- | --- | --- | --- |
| (105,42) | 上部接缝 · 50–75 | 68（6.8℃） | 59（5.9℃，原生 (109,42)） | **−9（−0.9℃，变冷）** |
| (48,40) | 左上 · 40–100 | 62（6.2℃） | 53（5.3℃，原生 (52,40)） | **−9（−0.9℃）** |
| (69,60) | 左上反光缺测条 | −32768 无读数 | −32768 无读数（对齐原生 (73,60)，同一随移反光条） | 不给差值、不可保存 |

接缝剖面在对齐后呈现“after = before − 9”的逐格一致冷却，正是题目要分辨的“真变冷”；温标在 40–100 与 50–75 间往返只改颜色，读数与差值不变。

## 3. 操作序列（与 comparison-rehearsal.json 完全对应）

开场：左上 · 40–80（首次出画）。随后依次选择（每题状态一步，序列中相邻步恰好只改一个控件；i=10 从“接缝·50–75”回到“左上·40–100”时窗与温标同时变化，应用会先原子画出中间组合再画目标组合，均在数毫秒内完成）：

| i | 窗口 | 温标 | 备注 |
| --- | --- | --- | --- |
| 1–5 | 左上 | 40–100 → 50–75 → 40–100 → 50–75 → 40–100 | 温标往返 |
| 6 | 上部接缝 | 40–100 | **上部接缝第一次出画**（沿用当前宽尺） |
| 7 | 上部接缝 | 50–75 | **接缝首次切 50–75；连续流程中点右图 (105,42)** |
| 8–9 | 上部接缝 | 40–100 → 50–75 | 往返 |
| 10 | 左上 | 40–100 | **回左上第一次出画；连续流程中点右图 (48,40)** |
| 11 | 左上 | 50–75 | 序列末态 |

最终核对：左上点 (69,60) 缺测对照（不可比、保存禁用）→ 上部接缝切到 50–75、点 (105,42) 有效点 → 保存 → 重开浏览器核对。

## 4. 应用如何满足关键验收口径

- **同一次选择的原子出画**：控件状态是唯一选择源；选择变化在 `useLayoutEffect` 同一个同步任务内画完 `#image`（维修前）与 `#paired`（维修后）两张画布，并一次性写入各自 `data-render-key` 与 `<main data-rendered-key>`、图注窗名/温标。浏览器下一帧看到的两张图、温标、窗名严格属于同一选择；验收脚本的 rAF 采样在两趟共 390 帧中未发现任何归属不一致帧。
- **出画归属闸门**：点击时若 `renderedKey !== selectionKey`（新选择尚未完整出画），`#readout` 显示“出画中/仍为上一对”的等待提示，不产生读数；数据就绪后的正常选择因同步布局提交，点击时新对图必然已出画。
- **点击读数**：按画布 `getBoundingClientRect` 与窗格数做 fractional→cell 映射（与旧入口同口径），点击任一图都得到同一统一坐标；`#readout` 文本保持旧入口兼容格式 `x,y / 前读数 / 后读数 / 差值|不可比`，并在 `data-*` 上给出结构化字段（含维修后原生坐标、双侧缺测标志、pairKey）；下方详情面板给出摄氏度换算与缺测侧说明。
- **缺测不可记为可比**：任一侧为 −32768 即 `comparable=false`，不计算差值，`#sign` 保存按钮禁用；保存逻辑还有 `pairKey === renderedKey` 二次闸门。
- **保存与重开**：保存记录写入 `localStorage["cold-store-thermal-records-v1"]`（JSON 数组）与兼容旧键 `localStorage["thermal-point"]`；每条记录含两份照片身份（文件名、字节数、原始字节 FNV-1a 指纹）、窗口 key/标题/crop、保存时温标、统一坐标、两侧当时实际读数与 after 原生坐标、差值、单位、pairKey、兼容单行文本。页面 `#saved-records` 以 `data-record` 属性渲染完整 JSON；重开后自动列出，`#record` 显示最新兼容行。
- **响应时限**：无防抖、立即出画；选择请求时刻（控件 handler 内 `performance.now()`）到两图 GL 绘制完成的耗时在 900×700、CDP 4 倍 CPU 降速下多次复跑均为个位数毫秒（最近一次完整 `verify.sh`：逐步趟最大 **2.3 ms**、160ms 连发趟最大 **3.0 ms**），远低于“静默 140ms 后 120ms 内完整出画”的上限。
- **绘图数据量 ≤ 76,000 格**：两份原始阵列各只通过一次 `texImage2D(R16I, SHORT)` 提交，共 2×240×144 = **69,120 格 / 2 次调用**；温标与窗口切换只更新 uniform 并 `drawArrays`，不重新提交格数据；整幅 240×144 块（含视窗外格）一次性提交，不存在旧入口每次出画构造 240×144 `ImageData` 并 `putImageData` 两张的重复提交。页面 `#metrics` 实时展示该计数。
- **额外持有 ≤ 160 KiB**：GPU 上两份 R16I 纹理按实际格式各 240×144×2 = 69,120 B，合计 **138,240 B = 135.0 KiB**（验收钩子与应用自报一致）；无额外逐格 CPU 副本、无离屏位图、无着色 LUT 纹理（色带在 shader 内计算）。两张原始 `Int16Array`（各 67.5 KiB）与两块最终可见画布（96×64 后备，CSS 放大并 `image-rendering: pixelated`）按题面另计。

## 5. 验证方式与本次实际执行结果

仓库自带 Playwright/CDP 验收脚本（不调用任何 Skill，直接由 Node 运行）：

```bash
# 一键：类型检查 + 生产构建 + 自动拉起 vite preview + 两趟浏览器协议
bash scripts/verify.sh

# 或对已运行的预览服务执行（需先 npm run build && npm run preview）
node scripts/verify-acceptance.mjs --base http://127.0.0.1:4173
# npm run verify   等价于 node scripts/verify-acceptance.mjs --serve（脚本自管 preview 进程）
```

脚本固定使用 900×700 视口、`Emulation.setCPUThrottlingRate({rate:4})`，并通过 `addInitScript` 包装 `putImageData` 与 WebGL `texImage2D/texSubImage2D`（WebGL1/2 原型、去重包裹）统计浏览器实际接受的逐格数据；用 rAF 记录每帧 `main/#image/#paired` 的 key；随后：

1. **Run A 逐步停稳**：开场断言 + 11 个状态每步等待正确 key、停稳 220ms、核对两图 key/图注、对每窗 4 个代表格做像素回读并与色带公式逐通道比对（容差 2）、在 i=7/i=10 停稳点右图精确核对读数；
2. **Run B 空白会话**：全新 BrowserContext，按 160ms 锚点连发 11 次选择；在 i=7、i=10 选择后立即按格子中心坐标点 `#paired`，核对“当时实际出画”的 pairKey 与读数（要么精确一致、要么明确等待，绝不接受错邻格读数），停稳后再补点复核；
3. 两趟均执行 (69,60) 缺测核对、(105,42) 保存、记录字段/指纹/localStorage 校验、`reload` 重开核对；
4. 断言 69,120 ≤ 76,000 格、138,240 ≤ 163,840 B、每次选择时延 ≤ 120ms、帧归属零错配、控制台无错误。

**本次环境实际执行结果（2026-12-12，容器内 Node 22.14.0 + 全局 Playwright 1.65.1 自带 Chromium 159 / WebGL2 SwiftShader）：**

- `npm ci`：通过（lockfile 同步，68 包）；`npm run typecheck`：通过；`npm run build`：通过（`dist/assets/index-CtNroemy.js` 210.34 kB / gzip 68.35 kB）。
- `bash scripts/verify.sh`：**退出码 0，总体 PASS**（最近一次复跑，证据即仓库内 `verify-out/`）。
  - Run A（逐步停稳）：**112/112 检查通过**；最大选择→出画 **2.3 ms**；rAF 采样 206 帧归属不一致 0；控制台错误 0。
  - Run B（160ms 连发空白会话）：**50/50 检查通过**；最大时延 **3.0 ms**；rAF 采样 180 帧归属不一致 0；控制台错误 0。
  - 两趟保存时点计量均为 **69,120 格 / 2 次 texImage2D / 138,240 B 额外 GPU 纹理**；快速探针实测：i=7 点右图得 `105,42 / 68 / 59 / -9`（pairKey `seam|r5075`），i=10 得 `48,40 / 62 / 53 / -9`（pairKey `left|r40100`）；缺测 `69,60 / 无读数 / 无读数 / 不可比` 且保存禁用；保存记录字段与照片指纹（before `c580c6dc`、after `6189c6a8`）校验通过；reload 后记录仍在、`#record` 文本可核对。
- 开发服务器 `npm run dev`（5173）单独冒烟：同一接缝探针读数与计量正确、无 pageerror（`DEV_SMOKE_PASS`）。
- 机器证据与截图：`verify-out/report.json`（全量检查与时序）、`verify-out/VERIFY-REPORT.md`（摘要表）、`verify-out/A-stepwise-*.png` 与 `verify-out/B-rapid-160ms-*.png`（开场、接缝首次出画/探针、回左上首次出画、缺测、保存、重开全页截图）。该目录已在 `.gitignore`/`.dockerignore` 中，不进入镜像。
- 说明：本执行容器内没有 `docker` CLI/守护进程，因此 **Docker 镜像未在本机实际构建**；Dockerfile/compose/nginx 配置按标准多阶段静态托管编写，其构建步骤与已实际验证的 `npm ci` + `npm run build` 完全相同，静态产物已由 `vite preview` 与 Playwright 实际访问验证。

## 6. 下一班重建与静态托管交接

```bash
# 重建（任何装了 Node 22 的机器）
cd /workspace/203
npm ci
npm run build          # 生成 dist/（index.html + assets/ + data/*.bin + data/comparison-rehearsal.json）

# 任意静态服务器托管 dist/ 即可，例如：
npm run preview                       # Vite 预览，127.0.0.1:4173
python3 -m http.server 8080 --directory dist
# 或 nginx：使用仓库自带 nginx.conf（root 指向 dist 拷贝目录）
# 或 Docker：docker compose up --build（宿主 8080 -> 容器 80）
```

注意：

- 必须通过 HTTP(S) 访问（`fetch` 读取 `.bin`），不要用 `file://` 直接打开。
- `base` 设为 `./`，整份 `dist` 可放在域名根或任意子路径下；`data/` 需与 `index.html` 保持同级。
- 浏览器需支持 WebGL2（近十年 Chromium/Edge/Firefox/Safari 均支持；无 WebGL2 时应用自动降级 Canvas2D 逐窗绘制，功能仍正确但逐格提交计数会上升，验收环境为 Chromium + SwiftShader WebGL2）。
- 验收若使用自有脚本，可直接读取同源 `/data/comparison-rehearsal.json` 获取状态序列；DOM 契约保留旧入口 id：`#view`（select，选项 0/1/2 = 左上/上部接缝/门封下部）、`#range`（select，选项 0/1/2 = 40–80/40–100/50–75）、`#image`（维修前画布）、`#paired`（维修后画布）、`#readout`（兼容格式读数 + data-* 结构化字段）、`#sign`（保存按钮）、`#record`（最新保存行）、`#metrics`（计量 data-*）、`#saved-records`（记录卡片）、`main[data-selection-key|data-rendered-key|data-ready]`。
- 调试/核对接口：页面暴露 `window.__THERMAL__`（`getState()`、`requests/timings` 时序环、`readCell(side,x,y)` 实际出画回读、`meter()` 资源计量、`records()`）。

## 7. 目录结构

```
/workspace/203
├── Dockerfile              # 多阶段构建 + nginx 静态托管
├── docker-compose.yml      # 一键启动（8080:80）
├── nginx.conf              # 静态托管/缓存/回退配置
├── .dockerignore
├── package.json / package-lock.json
├── tsconfig.json / vite.config.ts / index.html
├── public/data/
│   ├── before.bin          # 维修前 240×144 int16 读数
│   ├── after.bin           # 维修后（右偏 4 格）
│   └── comparison-rehearsal.json
├── src/
│   ├── main.tsx
│   ├── App.tsx             # 选择状态机、原子出画、点击读数、保存/记录、计量面板
│   ├── styles.css
│   └── thermal/
│       ├── model.ts        # 窗口/温标/偏移/色带约定
│       ├── data.ts         # 一次性加载两份原始读数 + 照片指纹 + 序列类型
│       ├── renderer.ts     # WebGL2 R16I 一次上传渲染器 + Canvas2D 兜底
│       └── records.ts      # localStorage 可比结果持久化
├── scripts/
│   ├── verify.sh           # 一键验收（typecheck+build+harness）
│   └── verify-acceptance.mjs
└── verify-out/             # 本次实际验收证据（report.json / VERIFY-REPORT.md / 截图，gitignore）
```
