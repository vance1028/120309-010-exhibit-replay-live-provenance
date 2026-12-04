# 低空装备展台直播与回放的来源隔离

三块屏同步展示一套**合成**地面环境观测：左屏是实时读数位，右屏是历史观测对照位，中屏从左右各取一个量绘制变化。系统接入合成观测盒与播放端，观众不会看到真实位置或现场记录。网络断开时中心只放出**清楚标注的演示回放**；即使数值相同，回放也不能当作现场实时的证据。

本仓库在既有「本地资料终端」（`tools/local-site.mjs`）之上，用零依赖 Node.js 实现了完整的**本地数据接入 + 展台发布 + 观众实领 + 归档交接**项目，所有业务规则都在服务端强制执行，并由 45 个 `node:test` 用例与 77 项端到端断言验证。

## 现场口径（资料 schema）

`inputs.json` 是随仓库提供的现场资料（合成数据）：

- `frames` 的 `source` 标记 `live/archive`；**旧观测盒**按 `boot/seq` 给来件（只有更新时刻 `at` 与编号 `seq`），**新盒**另发 `capture`（上一条边界）与 `base`（当时的位置配置）。`seq` 只在 `(box, boot)` 缓存代际内有意义，跨盒同号互不覆盖。
- `points` 为盒子配置有效起止（`box/boot → base + span`），旧盒缺 `base` 的帧据此补位置配置；查不到配置不得臆造基准。
- `views` 中 `combined: true` 说明各轨须共用参考 `base`；`combined: false`（如 `single`）是可独立解释的单轨读数。
- `players` 的 `loaded` 仅表示整包到位，`visible` 才是实际显示的轨与版本；`portable` 表示播放器是否支持临时单轨切换（`false` 的旧机只能整包到位后实际切换整包）。
- `tickets` 表示观众已实际扫描领取的剪辑；`/receipt` 的 202 回执只证明字节收到。
- `mounts` 是显示机实际在展位的时间段，含真实架位语义（`rack`）与所用片源（`source`）；同一批播放机可先后服务大型展位与流动展位。
- `tracks` 记录能够供某显示轨实际播放的回放片段；`references` 给比较参考仪器的有效范围。

## 本地终端（既有契约，保持不变）

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 `port`（stdout 第一行 JSON）。每个终端可使用单独的 JSON 资料文件，第二个参数可指定本机端口（`0` 表示随机端口）。

```bash
node tools/local-site.mjs inputs.json        # 随机端口
node tools/local-site.mjs inputs.json 4100    # 指定端口
npm test                                     # 含原终端契约测试
```

- `GET /observations?stream=frames&cursor=0&size=50`：`stream` 指定资料中顶层数组，`cursor` 为已读取条数，`size` 为页长（1–100）。响应包含原 `records`、下一游标 `next` 与 `complete`。**游标仅反映传输位置，同一游标重复读取不会推进任何设备动作**；引擎侧按帧 `id` 幂等去重。
- `POST /receipt`：接收含 `id`、`payload` 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回 `{ id, kind: 'received' }`。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料和发布引擎的凭证/归档记录给出。

## 展台发布项目

### 一分钟跑通

```bash
npm test                 # 45 个测试全部通过（含终端契约、规则单测、HTTP 端到端、演示回归）
npm run demo             # 端到端实办叙事：自动拉起本地终端，77 项断言，输出 runtime/demo-report.json
npm run booth            # 启动发布服务 + 三屏控制台，并自动在引擎上跑完演示叙事（--scenario）
# 浏览器打开启动行输出的 http://127.0.0.1:<port>/ ，即可看到 s/m2 两场完整态势与图表；
# 也可点页面上的「▶ 运行完整演示叙事」对干净服务重新办理（同一剧本 src/scenario.mjs）
npm run booth-plain -- inputs.json 4173   # 只装载资料、不自动跑剧本的纯服务
node tools/booth-cli.mjs http://127.0.0.1:4173 status s
```

`node tools/booth-server.mjs` 支持参数：`[资料.json ...] [端口] [--state 状态文件] [--scenario] [--port N]`：

- 不传资料时默认装载 `inputs.json`；可追加 `materials/dynamic-booth.json`（或像 HTTP 测试那样传任意临时资料）。
- `--scenario`：启动后运行完整实办剧本（进程内路径为 72 项断言；经 `tools/demo.mjs` 走本地终端路径另含 3 个拉取断言与 2 个终端契约检查，共 77 项）。
- `--state runtime/state.json` 开启原子 JSON 持久化：每条命令后落盘，重启自动恢复场次/剪辑/凭证/舰队/归档/账本，且不重复装载资料。
- 启动成功后 stdout 第一行是 `{"port":...,"web":"http://127.0.0.1:<port>/",...}`，与 `local-site` 一致。

### 目录与模块

| 路径 | 职责 |
| --- | --- |
| `src/timebase.mjs` | 时间基准/参考有效期/采样粒度；`compareTracks` 双轨可比闸门（ready/waiting/blocked）、`evaluateSingleTrack` 单轨独立评估、`concatSameBase` 跨原点拼接硬拒绝、标签一致性检查 |
| `src/ingest.mjs` | `ObservationStore`：新旧盒协议识别、按 `(box,boot)` 隔离 seq、modern `capture` 边界链告警、帧幂等、晚到实时片段分类为 `late-proof`（历史校对）、封闭区间 |
| `src/clips.mjs` | 剪辑状态机 `draft→ready→delayed/sent→claimed`；不可变版本快照；观众实领 `ticket`；凭票打开当时范围与版本；补注 `annotate` 与更正 `correct`（可出新版本，旧领取仍指旧版本） |
| `src/fleet.mjs` | 播放机资产与能力、真实架位 `mounts`（时段重叠校验、首尾相接换场）、`loaded/visible` 播报、整包切换、新屏临时单轨（旧机 `WHOLE_PACKAGE_ONLY`）、换机 `replaceDisplay`、借出接管 `takeOver`、显示时段推导与旧回显失效标记、多屏实显证据 `liveEvidence` |
| `src/archive.mjs` | 归档段构建与承诺覆盖↔实际显示时段对账、自动/手工断点合并、`accept`（仅接受事实清楚的完整同基准对照）、`defer`（延后并保留断点）、`handover` 回执、晚到实显增量挂接 |
| `src/showflow.mjs` | 展示项目创建、`prepareNextShow` 下一场准备闸门（携带前一场未决阻塞但绝不代填结束/归档）、`completionBlockers`、`completeShow`（归档交接 + 多屏实况确认或显式 `replay-final` 声明） |
| `src/material.mjs` | 把 `inputs.json` / `materials/dynamic-booth.json` 形态资料装载进引擎（含历史 `tickets` 还原为已领取剪辑快照） |
| `src/scenario.mjs` | 唯一的端到端剧本（77 项断言），CLI `npm run demo` 与控制台「运行完整演示叙事」共用 |
| `src/engine.mjs` | `Engine` 命令总线与 `situation(showId,at)` 三屏态势推导；`feed.pullLocalSite` 分页拉取本地终端；快照/序列化 |
| `src/server.mjs` | 零依赖 HTTP 服务：JSON API、领域错误码→HTTP 状态映射、`web/` 静态控制台、`POST /api/demo/run` |
| `src/store.mjs` | 原子 JSON 持久化 |
| `tools/local-site.mjs` | 既有本地资料终端（未改动契约） |
| `tools/booth-server.mjs` | 发布服务入口 |
| `tools/booth-cli.mjs` | 命令行客户端（status/command/claim/demo） |
| `tools/demo.mjs` | 演示编排：拉起 local-site、跑剧本、写报告 |
| `web/` | 三屏控制台（左读数 / 中闸门+分面 SVG 对照图+配对表 / 右历史；编辑队列、发布归档账本、命令台、明暗主题） |
| `materials/dynamic-booth.json` | 动态流动展位 m2 的合成片段：d1 旧原点归档序列、d2 新参考 modern 实况（带 capture 链与风速/温度数值）、PL/PR/PL2 同批播放机与三个真实架位挂载 |
| `test/*.test.mjs` | 10 个测试文件、45 个用例 |

### 规则 → 实现 → 验证对照

| 任务书要求 | 强制执行点 | 主要验证 |
| --- | --- | --- |
| 左屏回放、右屏已切新基准时，中屏不得用右屏基准+标作实时的左屏旧帧画变化 | `compareTracks` 多基准 → `blocked BASE_MISMATCH`；`checkLabelConsistency` 抓 archive 帧冒称 live；`Engine.situation.center.mayDraw=false`，前端只在 ready 时画图 | `test/timebase.test.mjs`、`test/booth-gate.test.mjs`、demo §1 |
| 可独立解释的单块读数继续展示；编辑要查哪组共同画面在等所有轨达到同一可比条件 | `evaluateSingleTrack`；`situation.independent` 与 `awaitingGroups`（含 waitingFor/actionHint） | `booth-gate`、demo §1/§4、DOM 冒烟 |
| 对照要求参考仪器有效期 + 足够交叠；历史原点改变后同值不可拼 | 窗口须被 `TimeReference.interval` 覆盖（校验**内容时间**而非播放时刻）；粒度容差配对；`concatSameBase` 跨 base 抛 `ORIGIN_MISMATCH` | `timebase.test.mjs`（8 例） |
| 旧盒只发时刻/编号；新盒多发上一条边界与位置配置 | 协议识别、按 boot 隔离 seq、capture 链告警、`resolveBaseForFrame` 走 points | `ingest.test.mjs`、demo §0 |
| 晚到实时片段仅作历史校对，不能因序号更大覆盖有效回放/当前展台/同一时间参考 | 晚到帧入 `store.lateProofs`（关联已封闭区间），接入层不写屏状态；更正只走 `clip.correct` 补注/新版本与 `archive.lateAddition` | `ingest.test`、`archive-flow.test`、demo §6 |
| 剪辑未发出前查明缺轨可延迟；已发的能实办补注；已领取后能打开当时时间范围和版本 | 剪辑状态机 + `evaluateClip` 闸门 + 不可变 `versions` + `openClaimSnapshot`；`audience.claim` 必须针对 sent/claimed | `clips.test.mjs`、`http-api.test.mjs`、demo §2/§3/§8 |
| 观众实际扫描领取才算数；`/receipt` 只是字节收讫 | 两类凭证分离：`POST /receipt`（终端）与 `audience.claim`→`tickets`；演示断言二者区别 | 原终端测试、`clips.test`、http 测试、demo §0/§3 |
| 旧播放机只能收整包并实际切换；新屏支持临时单轨 | `PlayerFleet.switchPackage`（要求包已 loaded）/`switchTrack`（非 portable 抛 `WHOLE_PACKAGE_ONLY`） | `fleet-mounts.test.mjs`、demo §8 |
| 大型/流动展位先后用同一批播放机；临时借出挂真实架位与所用片源 | `mounts` 含 rack/source/span；`takeOver` 记录 byShowId/rack/source 并关闭旧场挂载；`replaceDisplay` 同架位换机 | `fleet-mounts.test`、demo §4/§8 |
| 同一块屏被另一端拿走后，旧已载包/回显不能确认归档片段；但不能因此停止不依赖它的独立内容 | `deriveIntervals` 对被接管资产的时段标 `archiveUsable=false`；归档对账计 `staleEchoCount`；PL 左屏独立内容与 single 视图继续 ready | `fleet-mounts.test`、`archive-flow.test`、demo §4 |
| 冲突可改为统一回放再恢复实况，或保留部分独立画面+发布延迟 | 剧本同时演示：混基剪辑 `delayed`（路径 B）与双屏切同一 b1 统一回放并发布领取（路径 A）；m2 演示统一 d2 实况恢复与多屏确认 | demo §2/§3/§8 |
| 归档接受事实清楚的完整对照，可延后并保留实际播过的断点；承诺覆盖与实际显示时段要能解释两种选择；晚来实显增加了什么、哪份剪辑需补说明 | `ArchiveRegistry.build/accept/defer/handover`；`coverage`（contentCovered/displayedIntervals/gaps/explanation）；`breakpoints` 合并自动切换/接管与手工断点；`lateAdditions` 指向 clip+annotation | `archive-flow.test.mjs`、demo §7 |
| 上一场尚未收到多屏真实实显时可开启下一场准备；不得提前把前一场结束/当前归档结果填成完成 | `prepareNextShow` 只建 preparing 并写 `preparationContext.openBlockers`；`completeShow` 校验归档交接与实况/回放声明；s 以 `replay-final` 收场、m2 以 `live-confirmed` 完成形成对照 | `show-flow.test.mjs`、demo §5/§7/§8/§9 |
| 从合成片段和动态新展位办理实际发布，输入端交换参考/换机/换轨/保存独立历史，分别用观众实领与归档交接验证何时能继续 | `materials/dynamic-booth.json` + scenario §8 四操作；每步后接 claim 或 archive handover；`demo-run.test.mjs` 守护 77 断言 | `test/demo-run.test.mjs`、`show-flow.test` |

### HTTP API（发布服务）

- `GET /api/health`、`GET /api/state`（全量快照 + 各场 `situation`）、`GET /api/situation/:showId?at=`
- `GET /api/clips/:id`、`GET /api/tickets/:id`（含凭票版本快照）、`GET /api/archive/:id`
- `POST /api/commands`：`{ "command": "<命令名>", "args": { ... } }`，成功 `{ok:true,result}`，领域违规返回 409/404/400 与 `{ok:false,error:{code,message,details}}`
- `POST /api/ingest/local-site`：`{baseUrl, stream?, cursor?, size?}` 从 `local-site` 分页拉取并入账（幂等）
- `POST /api/demo/run`：在当前服务引擎上运行完整剧本（已运行则复用）

常用命令名：`project.create`、`frame.ingest`、`feed.pullLocalSite`、`reference.exchange`、`screen.set`、`screen.adoptReports`、`player.loadPackage`、`player.switchPackage`、`player.switchTrack`、`display.replace`、`device.takeOver`、`view.saveHistory`、`clip.create`、`clip.evaluate`、`clip.delay`、`clip.publish`、`audience.claim`、`ticket.open`、`clip.annotate`、`clip.correct`、`archive.build`、`archive.accept`、`archive.defer`、`archive.handover`、`archive.lateAddition`、`show.prepareNext`、`show.start`、`show.confirmLive`、`show.complete`、`show.blockers`、`situation`、`state`。

### 演示剧本时间线（逻辑刻 t）

- t≤10：b1 旧参考有效期 `[3,10]`；m1（L/a 旧盒 live@8，配置补 b1）、m4/m5（左右归档帧@9/b1）；观众凭证 `t` 已领取 single/b1。
- t=10：参考边界，b2 有效期 `[10,20]`；新盒 m3 带 capture `c2` 与 b2。
- t=11–12：右屏 PR 已 visible live/b2（p3），左屏 PL 仍是 archive/b1 回放（p4；b2 整包 p2 仅 loaded）→ 中屏阻断；混基剪辑延迟。
- t=12–13：编辑把两屏实际切到统一 b1 回放整包（PL 整包切换、PR 整包切换，与资料 p5 同口径）→ 闸门 ready；发布 `clip-s-unified-b1` 并被 `tk-s-replay-1` 实领。
- t=14：PR 被流动场 z 实际拿走（真实架位 RACK-Z-R + 片源 z-pack-pr）；PR 旧回显对 s 归档失效，PL 左屏独立内容不停。
- t=15：s 多屏实况仍不齐；开启下一场 m2 准备（不代填 s 完成）；装载动态资料。
- t=16：seq=99 的晚到 live 帧（内容@9/b1）判为校对证据，对已领剪辑追加 correction 补注；归档接受统一回放段并交接，b2 尝试段延后（保留 ≥5 断点）并交接；t=17 s 以 `replay-final` 完成。
- t=30–42（m2 操作轴；内容轴 0–16）：交换 d1→d2 参考；保存 d1 单轨独立历史并被 `tk-m2-hist` 领取；PL 整包切 d2；换机 PL→PL2 同架位 RACK-M-A1；PR 临时单轨 d-right（PL2 单轨被拒）；d2 四对带值配对 ready 并发布领取 `tk-m2-diff`；t=39 两屏真实 visible 确认实时；归档 `arch-m2-d2-live` 接受交接；t=42 m2 以 live-confirmed 完成。

### 测试与验证

```bash
npm test                 # node --test：10 个文件 45 用例
node tools/demo.mjs      # 77 项断言的端到端叙事（退出码非 0 即失败）
```

测试覆盖：时间基准/闸门/原点、接入协议与晚到、种子态势与三屏闸门、剪辑生命周期与版本、播放器/架位/接管、归档对账与交接、场次准备闸门与动态资料、HTTP 全流程（含持久化重启与本地终端拉取）、演示脚本回归。运行时产物（`runtime/`、`node_modules/`、`*.log`）已在 `.gitignore`。项目运行时零第三方依赖，仅需 Node.js 24（`engines: >=24 <25`）。
