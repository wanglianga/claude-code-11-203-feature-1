# 冷库门封热像复核（203 主任务 + 203-1 温区复核）

维修班长在平板上比对冷库门封更换前后两张合成热像：在左上反光无读数处定位缺测，沿上部接缝在两档温标间往返，分辨“真的变冷”与“颜色看起来不同”。本工程是随题 React 19 + TypeScript + Vite 本地网页的完整实现，已满足题面全部归属、时限与资源约束，并附带可复跑的 Chromium 验收脚本。

页面有两个并列入口（顶部标签切换）：

- **温区复核**（203-1 随题新增，随 `.env` 为默认根入口）：在维修前原图坐标上按检查区、判读线 65–85、反光带纳入/排除做 4 邻连通温区分组，给出每组的原图外接框/格数/最高读数/最高点，点清单在热像上标出整组；采用“每区一次可复用连通关系 + 现场分组”的取向，反复升降判读线很快。详见第 4.2 节与第 5 节。
- **维修前后对照**（203 主任务）：两张 240×144 热像同窗同尺对齐、点击读数、保存可比结果。

- 技术栈：React 19.1 + TypeScript 5.9 + Vite 6.3（构建目标 esnext），渲染使用 WebGL2（R16I 原始读数纹理，一次上传、uniform 换色），含 Canvas2D 正确性兜底。
- 纯前端、无后端、无登录；数据为本地模拟文件，无网络服务依赖。

## 1. 快速启动

### 方式 A：本地开发（容器内预装 Node 22）

```bash
cd /workspace/203
npm ci            # 或 npm install；npm 源已配置为 npmmirror
npm run dev       # http://127.0.0.1:5173/
```

> 根入口：构建时读取项目根的 `.env`；样本 `VITE_THERMAL_CASE=1`（缺省亦同）打开**温区复核**，
> 设为 `VITE_THERMAL_CASE=0` 才打开维修前后对照。两者始终可从顶部标签互相切换，并以
> `#compare` / `#region` 直达（`#compare` 优先于 `.env`）。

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

### 4.1 维修前后对照（203 主任务）

- **同一次选择的原子出画**：控件状态是唯一选择源；选择变化在 `useLayoutEffect` 同一个同步任务内画完 `#image`（维修前）与 `#paired`（维修后）两张画布，并一次性写入各自 `data-render-key` 与 `<main data-rendered-key>`、图注窗名/温标。浏览器下一帧看到的两张图、温标、窗名严格属于同一选择；验收脚本的 rAF 采样在两趟共 390 帧中未发现任何归属不一致帧。
- **出画归属闸门**：点击时若 `renderedKey !== selectionKey`（新选择尚未完整出画），`#readout` 显示“出画中/仍为上一对”的等待提示，不产生读数；数据就绪后的正常选择因同步布局提交，点击时新对图必然已出画。
- **点击读数**：按画布 `getBoundingClientRect` 与窗格数做 fractional→cell 映射（与旧入口同口径），点击任一图都得到同一统一坐标；`#readout` 文本保持旧入口兼容格式 `x,y / 前读数 / 后读数 / 差值|不可比`，并在 `data-*` 上给出结构化字段（含维修后原生坐标、双侧缺测标志、pairKey）；下方详情面板给出摄氏度换算与缺测侧说明。
- **缺测不可记为可比**：任一侧为 −32768 即 `comparable=false`，不计算差值，`#sign` 保存按钮禁用；保存逻辑还有 `pairKey === renderedKey` 二次闸门。
- **保存与重开**：保存记录写入 `localStorage["cold-store-thermal-records-v1"]`（JSON 数组）与兼容旧键 `localStorage["thermal-point"]`；每条记录含两份照片身份（文件名、字节数、原始字节 FNV-1a 指纹）、窗口 key/标题/crop、保存时温标、统一坐标、两侧当时实际读数与 after 原生坐标、差值、单位、pairKey、兼容单行文本。页面 `#saved-records` 以 `data-record` 属性渲染完整 JSON；重开后自动列出，`#record` 显示最新兼容行。
- **响应时限**：无防抖、立即出画；选择请求时刻（控件 handler 内 `performance.now()`）到两图 GL 绘制完成的耗时在 900×700、CDP 4 倍 CPU 降速下多次复跑均为个位数毫秒（最近一次完整 `verify.sh`：逐步趟最大 **2.3 ms**、160ms 连发趟最大 **3.0 ms**），远低于“静默 140ms 后 120ms 内完整出画”的上限。
- **绘图数据量 ≤ 76,000 格**：两份原始阵列各只通过一次 `texImage2D(R16I, SHORT)` 提交，共 2×240×144 = **69,120 格 / 2 次调用**；温标与窗口切换只更新 uniform 并 `drawArrays`，不重新提交格数据；整幅 240×144 块（含视窗外格）一次性提交，不存在旧入口每次出画构造 240×144 `ImageData` 并 `putImageData` 两张的重复提交。页面 `#metrics` 实时展示该计数。
- **额外持有 ≤ 160 KiB**：GPU 上两份 R16I 纹理按实际格式各 240×144×2 = 69,120 B，合计 **138,240 B = 135.0 KiB**（验收钩子与应用自报一致）；无额外逐格 CPU 副本、无离屏位图、无着色 LUT 纹理（色带在 shader 内计算）。两张原始 `Int16Array`（各 67.5 KiB）与两块最终可见画布（96×64 后备，CSS 放大并 `image-rendering: pixelated`）按题面另计。

### 4.2 温区复核（203-1 新增入口）

页面顶部标签“温区复核”是与“维修前后对照”并列的入口（对照入口的 DOM 契约原样保留）。温区复核只用**维修前原图**与**原图坐标**，读数保持样本整数（十分之一摄氏度）。

- **分组口径**：只在所选检查区内，把“有效（≠−32768）且读数 ≥ 判读线”的格子按上下左右 4 邻分组；**对角相碰不算同一温区**（数据见证：67 线下 (41,31)、(42,32) 分属两组；95/96 列边界仍连通）。判读线控件给出 65–85 全部整数（保留旧入口 67/72/78 三档取值），默认 67。
- **反光带**：样本给出的反光带 `[104,35,1,25]`。**纳入**时带内有效格照常参与邻接（把 103,40 与 105,40 连成一区）；**排除**时带内格不参与分组、两处被拆开，而**底图仍按原读数显示带内读数**（仅描一条虚线框，不覆盖）。
- **每组结果**：原图外接框 `[x0,y0,x1,y1]`（含端点，与旧入口同口径）、格数、最高读数、最高点坐标；并列时取最靠上的一行，再取同行最靠左的一个（一次行优先遍历中“严格更大才更新”天然满足）。
- **点清单标整组**：点清单任一行，在热像叠色层上只填充该组全部格子（1 格 1 后备像素，CSS 放大显示）；外接框内空洞、别组格、反光带格**不上色**，保持可辨；最高点另点黄点。再次点其它行或改选择即换标记。
- **同一次选择**：换检查区 / 改判读线 / 切排除状态都在控件事件内同步重算、重画、换清单，旧组标记先撤下；图面 `data-render-key`、清单 `data-key`、`main[data-region-key]` 与 `<output id="region-metrics">` 都写同一选择键。若点击落在“尚未反映新选择”的旧清单上，状态栏明确“正在计算，暂缓点选”，不产生旧组标记。
- **第一种取向（可复用连通关系）**：每个检查区首次使用时把区内每格取数一次，并把“与左/上邻居的每条邻接边”按 `min(两端读数)` 折算成 65–85 的判读线档，存成每格 1 字节（`Uint8Array`）。因边在判读线 t 下存在 ⇔ `min ≥ t` ⇔ 档位 ≥ t−64，**同一份档位可服务全部 21 档判读线**：升降判读线时不再读原图、不再扫邻接，只用并查集并入活跃边（约热格数量级）。改变排除状态只把带内格视为不可用（邻接自然断开），也不重建。换到另一检查区时按需建立该区档位，回来直接命中。
- **资源与时限**：逐格提取仅随“检查区首用”增长，本任务所有状态走完为 `8960 + 6560 = 15,520` 次（≤16,000；重复提取与预取都会累加，所以不做预取）。按题面另计的除外，温区分析持有的读数副本（Int16）+ 可复用邻接档位（Uint8）+ 查询中间数据（两片 Uint16 并查集/组索引）合计峰值 **80.5 KiB ≤ 128 KiB**（仅跨接缝一区时 62.7 KiB；两区档位合计 46,560 B）。首屏同步处理在 CDP 4× 降速下实测 56–210 ms 内出正确图面与清单（≤450ms）；此后每次改选择 1–10 ms 内可核对完整结果（≤180ms）。
- **时间与驻留记录**：`#region-metrics` 写 `data-reads / data-peak-bytes / data-*`，页面“处理时间与驻留记录”列出首次准备、反复改判读线（复用基线）、改变排除范围、换区回来四类的逐次耗时与驻留样本峰值；`window.__REGION__` 暴露 `getState()/result()/groupsAt()/groupAtCell()/readingAt()/selectGroup()` 供核对。

## 5. 验证方式与本次实际执行结果

仓库自带三套 Playwright/CDP 验收脚本（不调用任何 Skill，直接由 Node 运行）：

```bash
bash scripts/verify.sh   # 类型检查 + 生产构建 + 三套协议（对照 + 温区逐步/快调 + 90ms 压力）

# 温区复核（需先 npm run build 并启动 preview，或加 --serve 自管进程）
node scripts/verify-region.mjs --serve
node scripts/verify-region-rapid.mjs --serve
# 或对已运行的静态服务：
node scripts/verify-region.mjs --base http://127.0.0.1:4173
node scripts/verify-region-rapid.mjs --base http://127.0.0.1:4173
node scripts/verify-acceptance.mjs --base http://127.0.0.1:4173
```

脚本固定使用 900×700 视口、`Emulation.setCPUThrottlingRate({rate:4})`。对照入口脚本通过 `addInitScript` 包装 `putImageData` 与 WebGL `texImage2D/texSubImage2D`（WebGL1/2 原型、去重包裹）统计浏览器实际接受的逐格数据；用 rAF 记录每帧 `main/#image/#paired` 的 key；随后：

1. **Run A 逐步停稳**：开场断言 + 11 个状态每步等待正确 key、停稳 220ms、核对两图 key/图注、对每窗 4 个代表格做像素回读并与色带公式逐通道比对（容差 2）、在 i=7/i=10 停稳点右图精确核对读数；
2. **Run B 空白会话**：全新 BrowserContext，按 160ms 锚点连发 11 次选择；在 i=7、i=10 选择后立即按格子中心坐标点 `#paired`，核对“当时实际出画”的 pairKey 与读数（要么精确一致、要么明确等待，绝不接受错邻格读数），停稳后再补点复核；
3. 两趟均执行 (69,60) 缺测核对、(105,42) 保存、记录字段/指纹/localStorage 校验、`reload` 重开核对；
4. 断言 69,120 ≤ 76,000 格、138,240 ≤ 163,840 B、每次选择时延 ≤ 120ms、帧归属零错配、控制台无错误。

温区复核脚本（`verify-region.mjs` / `verify-region-rapid.mjs`）按样本 `region-review.json` 的 12 个状态与见证点执行：

1. **首次齐备**：进入温区复核后立即核对“跨接缝 · 67 · 纳入”的图面/清单与独立参考分组一致，并量首次齐备→正确出画的耗时（≤450ms）；
2. **Run A 逐步停稳**：67→72→78→72→67 反复升降判读线 → 切排除反光带 67/72/67，在相同判读线 67 核对被拆开的温区 → 带排除状态切门封右半 67/72 → 回跨接缝并恢复纳入 67 复查原温区；每步停稳后核对图面/清单同键、逐组与参考**完全一致**（外接框/格数/最高读数/最高点/整组格子），再**真实点击清单行**核对叠色层只填充该组、框内空洞不叠色，并核对改选择后旧组标记撤下；
3. **Run B 空白会话 90ms 快调**：按约 90ms 改变一次选择，改变后立即点“原清单位置”，核对要么标出当前出画的同一组、要么明确暂缓（绝不出现旧组/错组标记），停稳后核对最后一次选择的完整结果，并另做一次“改判读线→立即核对”的端到端计时（≤180ms）；
4. **见证与预算**：对角相碰两组、边界列 95/96、反光带纳入/排除下 103,40 与 105,40 的分合；逐格提取 ≤16,000 次、温区分析持有峰值 ≤128 KiB、四类处理时间均有记录；`verify-region-rapid.mjs` 另做一次真实的逐点叠色核对（组内格被着色、框内非本组格不着色）。

**本次环境实际执行结果（2026-12-12，容器内 Node 22.14.0 + 全局 Playwright 1.65.1 自带 Chromium / WebGL2 SwiftShader）：**

- `npm ci`：通过（lockfile 同步，68 包）；`npm run typecheck`：通过；`npm run build`：通过。
- **对照入口** `node scripts/verify-acceptance.mjs --base http://127.0.0.1:4173`：Run A **114/114**、Run B **52/52** 全部通过；两趟保存时点计量均为 **69,120 格 / 2 次 texImage2D / 138,240 B 额外 GPU 纹理**；最大选择→出画 4–8 ms（≤120ms）；rAF 采样归属不一致 0；控制台错误 0；缺测 (69,60) 不可比、接缝 (105,42) 保存与重开核对通过。
- **温区复核** `node scripts/verify-region.mjs --base …`：Run A **46/46**、Run B **24/24** 全部通过。首次齐备→正确图面/清单 **56–210 ms**（多轮复跑；≤450ms）；逐格提取 **15,520 / 16,000**；温区分析持有峰值 **80.5 KiB / 128 KiB**（读数副本 17.5 KiB + 可复用邻接档位 8.8 KiB + 查询中间 35.0 KiB）；改选择→完整结果 **1–10 ms**（≤180ms）；控制台错误 0。每步分组与独立参考实现完全一致，清单点击后整组叠色/空洞可辨核对通过，切判读线后旧标记撤下。
- **90ms 快调压力** `node scripts/verify-region-rapid.mjs --base …`：**26/26** 通过。改变后立即点原清单位置，命中当前组时整组正确、落空时无旧组标记；停稳后最后一次选择（恢复纳入）与参考完全一致；逐点叠色核对通过。
- 机器证据：`verify-out/report.json`、`verify-out/VERIFY-REPORT.md`、`verify-out/region-report.json`、`verify-out/REGION-VERIFY-REPORT.md`、`verify-out/region-rapid-report.json` 及截图。该目录已在 `.gitignore`/`.dockerignore` 中，不进入镜像。
- 说明：本执行容器内没有 `docker` CLI/守护进程，因此 **Docker 镜像未在本机实际构建**；Dockerfile/compose/nginx 配置按标准多阶段静态托管编写，其构建步骤与已实际验证的 `npm ci` + `npm run build` 完全相同，静态产物已由 `vite preview` 与 Playwright 实际访问验证。

## 6. 下一班重建与静态托管交接

```bash
# 重建（任何装了 Node 22 的机器）
cd /workspace/203
npm ci
npm run build          # 生成 dist/（index.html + assets/ + data/*.bin + comparison-rehearsal.json + region-review.json）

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
- 验收若使用自有脚本，可直接读取同源 `/data/comparison-rehearsal.json` 与 `/data/region-review.json` 获取状态序列；对照入口 DOM 契约保留旧入口 id：`#view`（select，选项 0/1/2 = 左上/上部接缝/门封下部）、`#range`（select，选项 0/1/2 = 40–80/40–100/50–75）、`#image`（维修前画布）、`#paired`（维修后画布）、`#readout`（兼容格式读数 + data-* 结构化字段）、`#sign`（保存按钮）、`#record`（最新保存行）、`#metrics`（计量 data-*）、`#saved-records`（记录卡片）、`main[data-selection-key|data-rendered-key|data-ready]`。
- 温区复核 DOM 契约：标签 `#tab-region` / `#tab-compare`；控件 `#zone`（cross/right）、`#threshold`（65–85 的 option）、`#reflect`（checkbox，勾选=排除）、`#region-range`（显示色标，只改颜色）；图面 `#image`（温区复核激活时；未激活时让位给对照入口，温区复核画布为 `#region-image`）、底图 `#region-base`；清单 `#regions`（`data-key/zone/threshold/exclude`，行 `.region-row[data-index|data-box|data-pixels|data-max|data-at|data-cells|data-key]`）、`#region-row-{i}`；状态 `#region-status`、`#region-readout`、`#region-metrics`（`data-reads|data-bytes|data-peak-bytes|data-*`）、`main[data-app-mode|data-region-key|data-region-rendered-key|data-region-run-ms|data-timing-*]`。
- 调试/核对接口：`window.__THERMAL__`（对照入口：`getState()`、`requests/timings` 时序环、`readCell(side,x,y)` 实际出画回读、`meter()` 资源计量、`records()`）；`window.__REGION__`（温区复核：`getState()`、`result()`、`groupsAt()`、`groupAtCell()`、`readingAt()`、`selectGroup(i)`、`selectedCells()`）。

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
│   ├── comparison-rehearsal.json   # 对照入口 12 状态序列
│   └── region-review.json  # 温区复核：检查区/反光带/12 状态/见证点
├── src/
│   ├── main.tsx
│   ├── App.tsx             # 模式切换、对照入口选择状态机/原子出画/读数/保存/计量
│   ├── styles.css
│   └── thermal/
│       ├── model.ts        # 窗口/温标/偏移/色带 + 温区/反光带/判读线约定
│       ├── data.ts         # 一次性加载两份原始读数 + 照片指纹 + 序列类型
│       ├── renderer.ts     # WebGL2 R16I 一次上传渲染器 + Canvas2D 兜底
│       ├── regions.ts      # 温区复核：可复用邻接档位基线 + 并查集现场分组 + 计量
│       ├── RegionReview.tsx# 温区复核入口（检查区/判读线/排除带/清单/局部叠色）
│       └── records.ts      # localStorage 可比结果持久化
├── scripts/
│   ├── verify.sh           # 对照入口一键验收（typecheck+build+harness）
│   ├── verify-acceptance.mjs
│   ├── verify-region.mjs        # 温区复核：逐步 + 90ms 快调两趟 + 预算
│   └── verify-region-rapid.mjs  # 温区复核：90ms 快调下“立即点原清单位置”压力
└── verify-out/             # 本次实际验收证据（report / VERIFY-REPORT / 截图，gitignore）
```
