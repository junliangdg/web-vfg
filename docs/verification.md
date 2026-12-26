# Web VFG 验证指南

现行产品行为、协议和恢复规则见[规格与设计](web-vfg-design.md)。验证按改动范围选取，交付时记录实际执行的检查、结果、测试环境和未验证项。

## 双原帧差值回传隔离试验

固定同一 4K60 样片和时间窗，现行 HEVC 与 CUDA 定宽、Rice 交错实播，分别记录接纳、配对、回包字节和长尾、还原耗时、写轨、实显间隔及可匹配的取帧到显示延迟。两候选分别逐字节比较至少 32 张编码前和还原的 NV12，核对帧序、断点、额度、慢消费者、seek、重配、断线与原视频恢复。初筛目标为压缩含回读及浏览器还原各 P95 不超过 2 ms，Worker P95 不超过 7 ms，同帧平均载荷不超过 HEVC 的 1.5 倍。只有实播完整回包和实显长尾重复改善且接纳、配对、显示连续性与恢复均无退化才考虑合入。未通过的实现保留在隔离目录。

2026-12-24 [离线与 12 轮实播](frame-pipeline-experiments.md#4k60-双原帧预测的定宽和-rice-回传)未达合入条件。隔离目录 build/delta，基线 7cc4ed3。H/F/R 分别为 HEVC、定宽、Rice。使用同一套 windows-dev 和 windows-release 预设在 lab 配置并构建 Host、Worker，NVRTC 编译 CUDA，Zig 0.14.1 编译 WASM SIMD。生产 check-mvp-policy、check-frame-pipeline、check-frame-input 均通过。各目录遵循以下约定。

- final-* 保存 4K60 离线六轮，verify-* 保存逐帧导出。H 用 FFmpeg 解码，F/R 使用扩展相同的 WASM。每种 32 张、398131200 字节与编码前完全相同，三者编码前也完全相同。截断包、非法索引拒绝。两候选分别通过 4K 回环 750 ms 停读、前后跳、排队同尺寸重配、单独断开上下行、Worker 退出并重启。仅支持 3840×2160，未测跨尺寸增强。
- live-* 和 light-* 保存两段严格 CSP 实播。每轮使用独立 Chrome 配置、临时测试注册，验证源视频、音频、控件和关闭增强恢复。没有未匹配的轨道回调。分析以媒体 PTS 为边界，逐轮结果在 live-summary.json，三路同 PTS 交集在 paired.json。显示匹配采用三路共有的生成轨入队事件，详见实验记录。
- validation-1-F 和 validation-2-R 为独立功能轮。分别从 Chrome 生成帧 VideoFrame.copyTo() 读取全范围 NV12，前 32 张逐帧 SHA-256 与 Worker 编码前相同。720 ms 慢写下验证队列峰值八组和恢复，暂停后无旧引用，向后跳、同尺寸重配及断下行恢复原画面，清理后保留帧和在途参考均为零。早期 recover 轮重配覆盖了参考文件，checks 轮峰值只到七组。最终先比对再重配，未填满时可再次注入慢写，保留八组门槛。参考文件重配后会重写，以 frame-hashes.json、verified.json 和 cleanup.json 为准。

隔离复跑说明和源码保存在本机 build/delta/README.md 与 build/delta-study.zip。构建目录不参与版本控制，生产协议和默认行为保持不变。

## WebGPU Rice 隔离对照

先在严格 CSP 下验证 GPU 中间 NV12 和 NV12 交接各至少 32 张全范围 BT.709 帧，与 CUDA 编码前逐帧比对。画布交接另核对 RGB 呈现、生成轨时间戳以及是否发起显式 GPU 回读。检查慢写、暂停、跳转、同尺寸重配、断线、设备故障与旧代资源结算。

用同一 4K60 样片、同一时间窗、前台 Chrome 和 PresentMon 把可用路径与现行 HEVC 交错实播。逐轮核对接纳、配对、有序回包与生成轨写入，比较载荷、GPU 提交、还原可用、完整回包、匹配实显延迟和超过 30 ms 的实显间隔。分别记录 API 显式读回与追踪发现的内部拷贝。候选须通过功能验收并重复改善端到端结果才考虑合入。

实测见 [12 轮实播](frame-pipeline-experiments.md#4k60-webgpu-rice-还原)。隔离源和汇总位于 `build/delta/webgpu`，含现有 `rice-v1` Release Host 和补充脚本的复现步骤见该目录 README。`gpu-recovery-1-V`、`gpu-recovery-2-G` 均在禁止页面 Worker 和 iframe 的测试页完成 32 帧 SHA-256 比对，再验证 720 ms 慢写和八组峰值、暂停清零、seek、同尺寸重配、设备销毁后重建、下行断线及原视频恢复。额外的 `gpu-color-1-V` 保存 RGB 对比。`gpu-heavy-*` 和 `gpu-light-*` 保存 A/B。画布实显受 Windows 合成模式切换影响，像素和生成轨顺序通过的结果不代表实显延迟已校验。未测试其他 GPU、跨分辨率和长期播放。生产仍使用 HEVC。

## 裸 NV12 回显隔离试验

使用独立 Windows Release Host、Worker 和扩展，核对双连接握手、ACK、生成帧长度、无生成帧回包、帧序和额度。用真实 Chrome 在禁止页面 Worker、iframe 和普通页面联网的 CSP 下跑 4K60 样片。对至少 32 张生成帧比较 Worker CUDA 参考和浏览器 `VideoFrame.copyTo()` 的 NV12 哈希，核对全范围 BT.709 和生成轨实际写入。检查慢下行、慢写、暂停、seek、重配、两条连接分别断开和原视频恢复。性能仅报告采集至回包、浏览器构造和写轨等可直接核对的指标，无需采集 Windows 实显。

`build/raw-nv12-study` 的隔离构建已通过 `windows-dev` 配置、`windows-release` Host/Worker 构建、`check-mvp-policy.mjs`、`check-frame-pipeline.mjs`、`check-frame-input.mjs` 和原生双连接测试。浏览器功能轮的 `verified.json`、`frame-hashes.json`、`csp.json`、`recovery.json` 与 `cleanup.json` 保存 32 张像素比对、原始 CSP 阻断、慢写与回退证据。另有同场景的四轮 [HEVC 对照](frame-pipeline-experiments.md#4k60-裸-nv12-回显)，未采集屏幕实显，生产保留 HEVC。可复跑源码位于 `build/raw-nv12-study.zip`。

## 面板帧率统计

验收使用同一批增强回调的时间和呈现序号。60 FPS 源每秒提交 120 张增强帧、收到 100 次有效回调时，简洁档显示 `60 → 120 FPS`。详细档顶部显示源分辨率、前后帧率及合成提交口径，回显组分列 120、100 和 20 张漏采。注入缺失、非法、重复及倒退序号时，简洁档用相同格式显示有效回调速率。详细档顶部标明回调口径并解释原因，合成提交与漏采显示 `—`，待窗口恢复可靠后回到合成口径。独立注入浏览器丢帧、过滤回调与未匹配 tick 验证计数。

验证详细档按源与上行、增强回显、延迟排序。注入 插帧超时、目标预留和写轨后至预计呈现的样本，核对计数窗口、样本数及跨播放段清空。重复时间戳、门槛过滤和取帧细分数据仍可从报告读取。检查等待首帧、原画面回退、暂停、后台、换源、seek、重配、切换档位以及中英文。简洁档不额外启用诊断、读播放质量或改变上行和回显。用 Chrome 320 CSS px 播放器检查标题、指标换行和全屏定位。与同段 Windows 显示比较只用于说明统计口径。核对延迟区按读回与上行、本机处理、下行与回显排列，接纳和提交写轨标签与实际计时起止一致。检查 `—`、`≈`、`*` 的提示，并在 320 CSS px 宽度检查读数和样本数同行及面板无横向溢出。

本轮通过 `check-frame-pipeline.mjs`、`check-mvp-policy.mjs` 和 27 个历史统计窗口回放。用无头 Chrome 布局生产面板生成的模拟数据，在中英文 320、960 CSS px 播放器内测得面板分别为 304、520 CSS px。四种布局均无横向溢出，各 8 项有样本读数的数值与样本数同行。真实播放和原生全屏定位未复测。

### 2026-12-19 面板离线 A/B

Node 24.19。A 为 `build/stats-before.js`（Git blob `4f28e0ce039c47c2c414d490befe7fdd60d5fbfc`），B 为当时切换到合成提交口径的版本。面板改版复用同一组记录。以下命令需本机留存的基线和[逐帧记录](#720p60-独立显示核对)。

```powershell
node tools/check-stats-replay.mjs build/stats-before.js build/screen-ab build/screen-load build/screen-probe2
node tools/check-page-cost.mjs build/stats-before.js build/delivery-read-final-60/strict.json build/p0-60.nv12
```

[面板回放](../tools/check-stats-replay.mjs)使用同一份 720p60 记录的增强回调入口时刻和呈现序号，从首个有效回调起取三个完整的一秒窗口。源输入、匹配 tick、传输、播放质量及面板刷新时钟由测试环境模拟。仅纳入没有重置、过滤及未匹配回调的记录。Windows 列取同一三秒内独立匹配的显示帧，未使用回调推算。下表按各组总时长计算平均 FPS，漏采列为累计帧数。窗口边界与下节约四秒的完整实测不同。

| 记录 | 窗口数 | A 有效回调 | B 合成提交 | 回调漏采 | Windows 显示 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 常规空闲 6 轮 | 18 | 95.44 | 120.11 | 444 | 120.22 |
| 每 40 ms 忙 21 ms，2 轮 | 6 | 49.17 | 66.83 | 106 | 66.67 |
| 提交后丢帧的先导记录 1 轮 | 3 | 98.00 | 121.00 | 69 | 71.00 |

27 个窗口的 A、B 简洁读数及 B 详细四项逐窗断言通过。三个版本和档位组合的播放计数一致。常规记录的回调漏采会压低旧读数，忙任务下新读数仍能反映提交不足。先导记录表明高提交速率不能保证实显。此次只改统计，未启动浏览器，未复测实际排版或现场帧率。

[页面开销回放](../tools/check-page-cost.mjs)按关闭、简洁、详细各 8 轮，顺序 ABBA BAAB。每轮 892 张输入、1,777 张输出，帧序、接纳、追加、回显计数一致，队列丢帧为零。简洁档 A/B 原视频时钟读取与音画样本均为零，增强时钟各读取 1,784 次。每轮增强回调累计耗时中位数 3.35 → 3.06 ms，动画帧处理 2.69 → 2.81 ms，仅供核对脚本开销。详细档两版各保留 1,777 条样本。

流水线和 MVP 回归通过。中英文用例覆盖无序号回退、非法值、重复、倒退、跨窗口重新建立基准、实际 1.25 秒窗口、未匹配和过滤回调、独立丢帧计数。另验证 60 → 120 的简洁读数及详细档 120 次提交、100 次有效回调、20 帧漏采。简洁档若读取播放质量，测试立即失败。

## 720p60 独立显示核对

验收要求在不依赖增强 rVFC 的情况下定位增强帧，剔除无关交换链、重复显示及不唯一的映射。区分有显示无回调、有回调未显示、源端或解码供给不足、证据缺失。离线删除回调、注入丢帧与歧义，验证独立性和边界。真实显示对照仅使用本地前台窗口，在同片、同段、同显示模式下反序重复，分列源回调、接纳、回包、追加、合成、回调及 Windows 显示。只有显示改善可重复且无额外延迟或恢复回归时才调整播放策略。

### 2026-12-19 逐帧复核结果

[逐轮结果与限制](720p-performance.md#2026-12-19-独立显示复核)。现有 720p60 旧报告缺少同一时段的页面、媒体和 Windows 记录。原有上行基准仅对已有回调的帧计算显示延迟，无法独立查漏。新工具用单独的本地有窗口 Chrome 和 Release Host 补录，Boost、面板均关闭，不经过注册或弹窗，不访问外站。Node 24.19，Chrome 159.0.8154.108，PresentMon 2.6.0，仅跟踪测试 GPU 进程，不采集桌面像素。每轮在源 PTS 首次达到 2 和 6 秒时取边界。实测窗口约 4 秒，前后在途帧和播放速率微调会令各段计数略有不同。

1. 仅支持本地有限范围源、全范围增强轨、单段播放。Chrome 时间标记将页面时钟对齐到 QPC。以增强帧解码、选帧、合成提交的同一媒体时间戳为依据，要求同线程的资源事件嵌套在该提交内。视频时间戳换算为 90 kHz tick。
2. 相邻 DCompPresenter::Present 之间只能有一个候选资源。要求距后一次调用起点不超过 5 ms，且该调用内仅有一次本进程 DXGI Present。独立采集使用 PresentMon v1 列，本机 QPCTime 为秒，显示时刻加上 msUntilDisplayed。拒绝将旧版报告的 v2 CPUStartQPCTime 直接当作本次调用起点。
3. 按显示时刻落窗，计算唯一匹配的增强帧数和间隔。未匹配事件不补算。可用匹配少于显示事件时，matchedDisplayFps 只作为已确认的下界。逐帧交叉表另取窗口内部首次提交的帧，首尾各留 80 ms。只把明确的 Dropped=1 计为未显示。多链、多模式、重复时间戳、显示时刻冲突或证据不足时保留未知。末步才按 tick 对照增强回调。该方法推断 Windows 将哪些帧送去显示，不能验证液晶面板响应、相同内容或遮挡后的实际可见像素。要核验光学输出，需在每张增强帧上编码独立编号，并用高于刷新率的短曝光相机逐帧读取。
4. [离线检查](../tools/check-display-frames.mjs)对每份记录做 A/B，A 保留增强回调，B 移除所有增强回调。9 份有效记录逐帧判定和显示速率完全一致。覆盖另一个进程、重复资源、多个交换链、切换呈现模式、显示时刻冲突、无显示延迟、缺少解码或资源、时钟缺失和 ETW 丢失。另有启动超时、ETW 丢事件和播放重置的试运行，均不计入结果。流水线、MVP、脚本语法及差异检查通过。

以下先做离线验证。报告目录内 strict-N.json 为页面记录，display-N.json 为精简追踪，present-N.csv 为 Windows 事件，ticks-N.json 为离线逐帧判定。build 下报告未纳入版本控制。无目录参数时只跑合成用例。可设置 WEBVFG_WRITE_DISPLAY=1 首次输出逐帧判定，已有文件拒绝覆盖。

~~~powershell
node tools/check-display-frames.mjs
node tools/check-display-frames.mjs build/screen-probe2 build/screen-ab build/screen-load
node tools/check-frame-pipeline.mjs
node tools/check-mvp-policy.mjs
~~~

仅需重录时运行以下命令。使用[编号样片](#源帧交付与共享打包)、本机开发版 Release Host 和 build/sdk-cache/PresentMon-2.6.0-x64.exe。保持测试窗口前台可见，目录每批新建。BBBB 表示始终运行当前代码，ABBA 对照变量分别为 CSS 宽度和页面忙任务时长。第一批不加负载，第二批固定宽 1280，负载轮起始相位 5 ms。普通调度测试继续默认无界面。

~~~powershell
$player = 'chrome-extension/frame-player.js'
$env:WEBVFG_DISPLAY_TRACE = '1'
try {
    $env:WEBVFG_DISPLAY_WIDTHS = '1280,960,960,1280'
    $env:WEBVFG_DISPLAY_LOADS = '0,0,0,0'
    node tools/check-page-scheduling.mjs build/numbered-60.mp4 build/repeat-screen-size $player 60 0 BBBB
    if ($LASTEXITCODE -ne 0) { throw '显示尺寸对照未完成' }
    $env:WEBVFG_DISPLAY_WIDTHS = '1280,1280,1280,1280'
    $env:WEBVFG_DISPLAY_LOADS = '0,21,21,0'
    node tools/check-page-scheduling.mjs build/numbered-60.mp4 build/repeat-screen-load $player 60 0 BBBB '0,5,5,0'
    if ($LASTEXITCODE -ne 0) { throw '页面负载对照未完成' }
    node tools/check-display-frames.mjs build/repeat-screen-size build/repeat-screen-load
} finally {
    $env:WEBVFG_DISPLAY_WIDTHS = $null
    $env:WEBVFG_DISPLAY_LOADS = $null
    $env:WEBVFG_DISPLAY_TRACE = $null
}
~~~

## 页面主线程开销复核

相同 720p 源和时序下交替比较当前版本和候选，分别测量源入口、回包与增强回调的同步工作及调用次数。检查原始源回调、发送、ACK、返回、完成追加、合成提交与有效回调，保持握手、帧序、门槛更新、断线恢复与详细采样。只有重复降低主线程工作量或减少漏帧且通过回归的改动才进入生产。固定输入重放只验证代码开销和功能。若必须验证 Chrome 的回调竞争，用本地严格 CSP 页和同段样片，分列真回调、合成提交和屏幕实显，不能互相替代。

### 2026-12-19 主线程 A/B 结果

A 为本轮修改前、已含此前的单路径配对优化的本机快照 `build/p0-main-before.js`（Git 文件哈希 `3f6280b`），B 为优化版。快照和原始报告在本机 build 下，未纳入版本控制。复测其他版本时传入相应基线文件。使用[编号样片和共享读回记录](#源帧交付与共享打包)与[同段 NV12](#单路径两项-p0-复核)。已有记录的复算无需浏览器。

~~~powershell
$base = 'build/p0-main-before.js'
node tools/check-page-cost.mjs $base build/delivery-read-final-60/strict.json build/p0-60.nv12 build/repeat-cost.json
node tools/summarize-page-scheduling.mjs build/main-idle-60 build/main-phase-60 build/main-busy-60 build/main-busy-30 build/main-shift-60 build/main-shift-30 build/main-final-60
node tools/check-frame-pipeline.mjs
node tools/check-mvp-policy.mjs
~~~

Node 24.19，逐次重放 720p60 的 1–5 秒空闲和忙时各两段。每档按 ABBABAAB 运行两批，每轮 892 个输入、1,777 张输出。模拟 DOM、读回完成、ACK、回包与呈现，每次输入触发一次渲染检查。校验所有轮次的输入序号、单张/双张、tick、接纳和全套计数一致，零队列丢帧、零未释放 VideoFrame。下表为每版四轮各自累计耗时的中位数，单位 ms，斜线分隔两批。合计只含源入口、渲染检查、回包处理和有效回调，异步读回、发送、真实 MSE 与 GPU 均不在内。报告见 `build/main-cost-reuse-1.json` 和 `build/main-cost-reuse-2.json`。

| 模式 | 源入口 A → B | 回包处理 A → B | 增强回调 A → B | 四段合计 A → B |
| --- | --- | --- | --- | --- |
| 关闭 | 7.65 → 7.90 / 8.62 → 8.89 | 4.61 → 3.57 / 5.54 → 4.08 | 6.63 → 3.88 / 7.94 → 4.46 | 21.19 → 17.75 / 24.87 → 20.38 |
| 简洁 | 7.37 → 7.67 / 7.11 → 7.63 | 4.40 → 3.52 / 4.22 → 3.44 | 6.48 → 3.71 / 6.52 → 3.85 | 21.72 → 18.02 / 20.81 → 18.21 |
| 详细 | 8.39 → 9.23 / 8.51 → 8.84 | 8.44 → 8.57 / 8.70 → 8.10 | 8.07 → 6.73 / 8.47 → 6.62 | 35.92 → 36.01 / 37.45 → 35.02 |

关闭与简洁档每轮原视频时钟读取 1,777 → 0，增强时钟读取 2,676 → 1,784，源尺寸读取 17,826 → 12,474。详细档保留 1,777 个音画样本。关闭与简洁档要在区间前显式开启 `webvfg-profile` 才有 `samples`，单次 `webvfg-measure` 只取快照。额外对照只禁用成功门槛复用，关闭档增强回调累计耗时由无缓存的 5.86 / 6.44 ms 降至 4.30 / 4.70 ms。已通过门槛更新、尺寸变化、采样重置、切换诊断与迟到回调、双连接、慢写轨、seek、换源、重配与断线恢复回归。

### 本机回调与合成提交

固定重放没有浏览器调度。为核对真实 rVFC，另用独立无界面 Chrome 159.0.8154.59、本机 Release Host、RTX 4070 Ti，Boost 与面板关闭。仅访问本地严格 CSP 页，媒体允许本站与 blob，禁止页面 worker、frame、connect。隔离脚本调用播放器，Node 启停 Host，通过调试管道传递临时连接参数。样片为无声 720p 编号视频，按 2、6 秒起首个源回调划窗。按各轮计数之和除以实际墙钟时长，窗口边界可有在途帧。以下按需重录，输出目录须尚不存在。

~~~powershell
node tools/check-page-scheduling.mjs build/numbered-60.mp4 build/repeat-idle-60 $base 60 0 ABBABAAB
node tools/check-page-scheduling.mjs build/numbered-60.mp4 build/repeat-shift-60 $base 60 21 ABBABAAB '0,0,5,5,10,10,15,15'
node tools/check-page-scheduling.mjs build/numbered-30.mp4 build/repeat-shift-30 $base 30 32 ABBA '0,0,5,5'
~~~

| 每秒，A → B | 源回调 | 接纳 | 回包 | 完成追加 | 合成提交 | 有效增强回调 | 每次增强回调 µs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 60 空闲，前两批各版共 4 轮 | 59.98 → 59.98 | 59.98 → 59.98 | 120.08 → 120.21 | 120.08 → 120.21 | 120.14 → 120.27 | 95.59 → 87.97 | 23.79 → 15.91 |
| 60 空闲，最终各 4 轮 | 60 → 60 | 60 → 60 | 119.99 → 119.99 | 119.99 → 119.99 | 119.99 → 119.99 | 88.87 → 90.87 | 20.39 → 14.17 |
| 60 每 40 ms 忙 21 ms，各 4 轮 | 43.44 → 46.61 | 43.44 → 46.67 | 71.61 → 84.16 | 71.61 → 84.03 | 71.67 → 84.34 | 49.42 → 53.48 | 21.19 → 15.54 |
| 30 每 40 ms 忙 32 ms，各 2 轮 | 28.23 → 27.86 | 28.23 → 27.98 | 55.46 → 54.59 | 55.46 → 54.59 | 55.34 → 54.84 | 34.26 → 34.51 | 23.81 → 14.91 |

后两行按源视频提交时间设置忙任务相位。30/60 各有 31/478 个窗口内部的源序号缺口与忙任务相交，另各一个跨窗口边界。增强等待事件分别为 46 → 49、345 → 220 次。增强丢帧计数增量与等待次数相同，不相加。扩展队列丢帧和回调过滤均为零。前期未固定相位的两轮对照中，60 源回调 47.62 → 45.34，合成提交 86.25 → 79.07，30 源回调 29.13 → 29.87，合成提交 58.26 → 59.75。方向均与控制相位后的结果相反。压力组和前两批空闲使用早期候选，此后复用了绑定的采样窗口并隔离诊断开关，最终版复测空闲组和固定输入。详见[原因和限制](720p-performance.md#页面主线程和增强回调)。没有访问问题网站，未测实体屏幕、扬声器、弹窗与注册流程。

## 单路径两项 P0 复核

对相同 720p 编号样片、帧率和媒体区间的空闲与受阻记录做离线 A/B。按帧号、PTS、呈现序号和任务区间定位源端缺口。逐组核对接纳、单帧组、回包图片数，分开报告 MSE、合成提交、回调和屏幕实显。生产优化须在同段重复对照中降低耗时或减少实际漏帧，保持帧序、画面连续性保护和失败恢复。禁止用更换计数口径验证提速。

用相同 60 FPS 原始像素和实测缺口对比五间隔基线与一次缩短恢复期的候选。每轮要求接纳不降、额外队列丢弃为零、返回张数增加、时长缺口缩小。核对完整输入原帧和新增中间帧的亮度，检查快速重复缺口、帧率切换、切镜、色彩、格式变化和旧段失效。源回调收益须由入口计数独立证实。

离线缺口汇总须区分实际入口与浏览器时间参数，核对仅有短任务、多个长任务、观察器缺失、旧报告和跨段。以源序号跳号验证，不把单独的 PTS 缺口计为漏采。

### 2026-12-19 单路径离线结果

Windows、Node 24.19、FFmpeg 7.1、本机 Release Host、RTX 4070 Ti，Boost 关闭。使用[源帧交付记录](#源帧交付与共享打包)与[普通页负载记录](#worker-读回复测)。以下命令在仓库根目录执行。复测时更换输出前缀，避免覆盖已有报告。无需启动 Chrome。

~~~powershell
node tools/analyze-source-delivery.mjs build/delivery30/strict.json build/delivery60/strict.json build/delivery30-visibility/strict.json build/delivery60-visibility/strict.json
node tools/replay-worker-readback.mjs build/delivery-read-retry-30/strict.json build/delivery-read-final-60/strict.json build/readback-159-30/ordinary.json build/readback-159-30-load/ordinary.json
$ffmpeg = 'build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe'
& $ffmpeg -hide_banner -loglevel error -n -i build/numbered-60.mp4 -vf 'trim=start=1:end=5,format=nv12' -f rawvideo build/p0-60.nv12
foreach ($run in 'idle','5a','5b','6b','6a','5b2','5a2','6a2','6b2') {
  $index = if ($run -eq 'idle') {1} else {[string]$run[0]}
  $pairing = if ($run -match 'a') {'baseline'} else {'current'}
  node tools/check-vfg-tail.mjs build/p0-60.nv12 off "build/p0-$run.json" 4 detailed 0 replay build/delivery-read-final-60/strict.json $index $pairing
  if ($LASTEXITCODE -ne 0) {break}
}
node tools/replay-gap-buffer.mjs build/p0-idle.json build/p0-5a.json build/p0-5b.json build/p0-5a2.json build/p0-5b2.json build/p0-6a.json build/p0-6b.json build/p0-6a2.json build/p0-6b2.json
foreach ($run in 'idle','5b','6b') {
  & $ffmpeg -hide_banner -loglevel error -xerror -n -i "build/p0-$run.json.mp4" -vf extractplanes=y -fps_mode passthrough -f rawvideo "build/p0-$run.y"
  if ($LASTEXITCODE -ne 0) {break}
}
node tools/check-gap-replay.mjs build/p0-idle build/p0-5a build/p0-5b
node tools/check-gap-replay.mjs build/p0-idle build/p0-6a build/p0-6b
node tools/check-frame-pipeline.mjs
node tools/check-mvp-policy.mjs
~~~

记录 1 为空闲完整输入，记录 5、6 为 21 ms 负载下的两次共享 NV12 读回。下标从零开始。A 在测试副本中关闭一次缩短恢复期，B 使用现行代码。原片按 PTS 取像素，核对记录中的抽样字节。由记录的像素就绪时间决定送入节奏，同组按源序排队，模拟回调与读回，按 60 FPS 槽还原 PTS 并保留序号差。另按记录中微秒精度的 PTS 复核，两种方案逐组配对决定一致。使用真实双连接、ACK、GPU 推理和无损 HEVC，收到回包后模拟立即追加，另以实测回包时刻重放播放控制。

[分段结果](720p-performance.md#2026-12-19-单路径复核)。两次反序复测的回包分别由 387 增至 403 张、405 增至 416 张。每轮零额外丢弃，帧头、顺序、时长、ACK 和在途额度归零通过。首次 A/B 的新增中间帧共 27 张，逐张亮度均优于保持上一帧。两项 Node 回归、旧版和新版诊断汇总通过。覆盖首次与反复缺口、格式切换、疑似切镜、30/59.94/60 FPS、尺寸边界、慢写轨、seek、重配、断线及原画面恢复。未新增浏览器实测，未验证问题网站、真实回显、色度误差、长期音画同步或屏幕实显。

## 压缩源独立硬解

以下为已暂缓的历史原型复测，单路径回归无需运行。

[2026-12-19 实验记录](frame-pipeline-experiments.md#压缩源独立硬解与预读)。先准备[编号样片与两组严格页历史记录](#源帧交付与共享打包)。以下命令使用新目录，需本地 FFmpeg 7.1、支持 D3D11VA 的 GPU 及开发版 Release Host。时钟检查可单独复用本机报告。

~~~powershell
$dir = 'build/compressed-repeat'
$ffmpeg = 'build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe'
node tools/check-compressed-source.mjs $dir
node tools/check-compressed-clock.mjs $dir
foreach ($fps in 30,60) {
    node tools/replay-compressed-source.mjs $dir $fps "build/delivery$fps/strict.json" --record
}
~~~

下列为需要复核严格 CSP、跨域、媒体时钟或 HEVC 回显时的本机无界面 Chrome 对照。每轮复测需要新目录。若系统不支持 HEVC，检查报告中的 hevc 标记，不计为回显通过。

~~~powershell
& $ffmpeg -n -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=7' -c:a aac -movflags '+empty_moov+default_base_moof' -frag_duration 1000000 "$dir/clock.mp4"
node tools/check-compressed-access.mjs $dir build/repeat-access
foreach ($fps in 30,60) {
    & $ffmpeg -n -i "build/numbered-$fps.mp4" -i "$dir/clock.mp4" -map 0:v -map 1:a -c copy -movflags +faststart "$dir/$fps-clock.mp4"
    node tools/replay-compressed-mse.mjs $dir $fps "build/repeat-mse-$fps"
    node tools/replay-compressed-mse.mjs $dir $fps "build/repeat-shift-$fps" "build/delivery$fps/strict.json"
}
$early = 'build/compressed-repeat-early'
New-Item -ItemType Directory -Path $early
Copy-Item -Path "$dir/60.mp4","$dir/60.json","$dir/60-clock.mp4" -Destination $early
node tools/replay-compressed-source.mjs $early 60 build/delivery60/strict.json --record --early
node tools/replay-compressed-mse.mjs $early 60 build/repeat-paced-60
~~~

实际报告在 build/compressed-probe2 的 30、60 JSON，build/compressed-access3/strict.json，build/compressed-live 和 build/compressed-early 的 *-host.json，以及 build/compressed-mse30、compressed-mse60、compressed-mse-early-30、compressed-mse-early-60、compressed-mse-paced-60 下的 strict.json。已核对硬解帧序和 PTS、跨块分片、无初始化段与截断、B 帧 seek、过期时钟和旧段作废、现行握手及额度、MSE 回放。720p60 提前供帧两轮各接纳 240/240，生成 479 张。流水线、MVP 和差异检查通过。未测试实际站点、扬声器、屏幕实显及生产端到端的暂停与跳转。

## 源帧交付与共享打包

按编号视频的实际图像与媒体 PTS 核对回调、视频轨重复与乱序，独立比较长任务和原画面遮挡。严格 CSP 下共享打包对照要求同一规格、单次发送、字节一致，打包与同步提交合计 P95 稳定降低。离线验证两槽乱序、非整组尺寸、完整帧头与像素、共享失败、旧段释放、慢消费者和停止恢复。检查诊断关闭、观察器缺失或失败、有界存储和跨播放段统计。通过本地 Host 核对握手、接纳、返回顺序、tick 和额度。

[2026-12-19 对照结果](frame-pipeline-experiments.md#源帧交付与共享打包)。保留原始记录时，以下两条命令只做离线统计。前者用编号还原漏图，并用与上行汇总相同的算法核对序号缺口。后者按同一媒体时刻抽样和合并两轮分位数。

~~~powershell
node tools/analyze-source-delivery.mjs build/delivery30/strict.json build/delivery60/strict.json build/delivery30/ordinary.json build/delivery60/ordinary.json build/delivery30-visibility/strict.json build/delivery60-visibility/strict.json
node tools/replay-worker-readback.mjs build/delivery-read-retry-30/strict.json build/delivery-read-final-60/strict.json
~~~

使用本机 Release Host 和 180 帧 NV12 文件，按 A/B/B/A 做五秒离线重放。末参数仅替换测试副本的复制方法。省略时不插入计时代码。

~~~powershell
foreach ($run in 'set1','words1','words2','set2') {
    node tools/check-vfg-tail.mjs build/vfg-tail/60.nv12 off "build/delivery-$run.json" 5 detailed 0 ($run -replace '\d$', '')
}
~~~

仅需再测 Chrome 专有行为时运行下列命令。使用本机 720p60 样片、FFmpeg 和新目录，播放器取第 1 至 5 秒。按图像编号从低位到高位在左上角绘制十个方块。临时 MV3 扩展仅在测试服务的随机端口执行。打包测试用本机 WebSocket 接收后丢弃数据，不连接 Host。

~~~powershell
$ffmpeg = 'build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe'
foreach ($fps in 30,60) {
    $filter = "fps=$fps,drawbox=x=0:y=0:w=320:h=32:c=black:t=fill"
    foreach ($bit in 0..9) {
        $filter += ",drawbox=x=$($bit * 32):y=0:w=32:h=32:c=white:t=fill:enable='bitand(n,$(1 -shl $bit))'"
    }
    $file = "build/numbered-$fps.mp4"
    & $ffmpeg -n -ss 5 -i build/diagnose-720-1218/720p60.mp4 -t 7 -vf $filter -pix_fmt yuv420p -colorspace bt709 -color_primaries bt709 -color_trc bt709 -c:v libx264 -preset ultrafast -crf 17 -an $file
    node tools/check-source-delivery.mjs $file "build/delivery$fps" $fps
    node tools/check-source-delivery.mjs $file "build/delivery$fps-visibility" $fps visibility
    $out = if ($fps -eq 30) { 'build/delivery-read-retry-30' } else { 'build/delivery-read-final-60' }
    node tools/check-worker-readback.mjs $file $out $fps 1 4 21 --pack
}
node tools/check-frame-pack.mjs build/numbered-60.mp4 build/delivery-pack-final
~~~

实际检查通过。打包和同步提交 P95 从 1.2 降到 0.6 ms。本机 Host 四轮分别接纳 300/300，返回并模拟追加 599 张，队列丢帧为零。两槽逆序、完整像素与帧头、非整组回退、长任务记录及生命周期、既有流水线及设置回归通过。未测目标网站或真实屏幕显示。

## Worker 读回复测

[2026-12-19 实验与结论](frame-pipeline-experiments.md#dedicated-worker-读回与转换复评)。以下第一条命令只读本机历史报告，无需浏览器。核对帧序、接纳与额度、回调率、像素就绪 P95/P99、相同媒体时间点的单字节抽样。仅在需要复核 Chrome 平台能力或性能时运行后四条，使用新的空路径名和独立无界面 Chrome。报告保存在各输出目录的 `strict.json`、`ordinary.json`，单独压力复测只生成后者。

```powershell
node tools/replay-worker-readback.mjs build/readback-159-30/ordinary.json build/readback-159-60/ordinary.json build/readback-159-30-load/ordinary.json build/readback-159-60-retest/ordinary.json
node tools/check-worker-readback.mjs build/720rgba.mp4 build/repeat-readback-30 30 74 5 21
node tools/check-worker-readback.mjs build/diagnose-720-1218/720p60.mp4 build/repeat-readback-60 60 5 5 21
node tools/check-worker-readback.mjs build/720rgba.mp4 build/repeat-readback-30-load 30 74 5 32 --stress-only
node tools/check-worker-readback.mjs build/diagnose-720-1218/720p60.mp4 build/repeat-readback-60-retest 60 5 5 21 --stress-only
```

四份普通页时间线离线重放通过。帧流水线和设置回归均通过。严格 CSP 没有成功启动 Worker，保留原有取帧路径。未测问题站点、实际 Host 接纳、HEVC 解码、实显或音画同步。

## 源回调与读回恢复

在同一 720p30 时间线上对照改前和改后的脚本。十秒 300 次回调中每秒一次重复 PTS，应发 290 张、无误报漏采、无跨重复插值。真实漏采十次仍计十次。覆盖连续重复、倒退、上限、seek、切镜、重绑、重配、背压、断线和乱序读回。验证第 16 帧共享失败后当帧回退，两秒内不重试，到期单次探测，持续失败不再尝试，全部 300 张按序接纳。检查中英文统计、源丢帧与回显丢帧隔离、RGBA 原因和同步耗时，简洁或关闭档不额外启用诊断。30/60 FPS 连续回放比较取帧同步 P95/P99、发送、ACK 和输出，浏览器实际耗时与实显需另测。

### 2026-12-18 离线复测

Windows、Node 24.19，A 为本次修改前的取帧脚本，B 为加入源诊断、孤立重复处理与共享读回恢复的版本。先用模拟 VideoFrame、双 WebSocket 和 MSE 跑相同回调序列，再将重复场景接入本机 Release Host、GPU Worker、VFG 与无损 HEVC。Boost 关闭。未启动新浏览器，未测目标网页、真实读回、实显及音画同步。

| 720p30，10 秒 | A | B |
| --- | ---: | ---: |
| 每秒重复一次 PTS，源回调 / 唯一时间戳 | 300 / 290 | 300 / 290 |
| 同组发送及接纳 / 回包图片 | 210 / 409 | 290 / 569 |
| 同组误报漏采 / 跨重复插帧 | 90 / 0 | 0 / 0 |
| 每秒漏一次回调，判定漏采 / 接纳 | 10 / 290 | 10 / 290 |
| 第 16 张共享读回失败，共享成功 / 接纳 | 15 / 300 | 240 / 300 |
| 持续不支持共享读回，失败尝试 / 接纳 | 1 / 300 | 2 / 300 |

真实 Host 对照按 A/B/B/A 顺序，取同一份 720p60 NV12 像素的偶数帧，按 30 FPS 循环。每秒第 16 次回调 PTS 与前一帧相同，序号递增，下一帧恢复。两轮 A 各接纳 210，B 各接纳 290，分别返回并模拟追加 409、569 张，四轮无队列丢弃，核对顺序、ACK、单张与双张、tick、时长和在途额度。最终脚本另复测一轮 B 仍为 290 / 569，发送至 ACK P95/P99 为 3.53/3.70 ms，发送至完整回包 14.17/14.90 ms。输入密度随过滤变化，不能推断 GPU 本身更快。历史 720p 四条记录未见重复 PTS，强制 RGBA 对照之外均使用共享 NV12，暂不扩大颜色范围。

连续输入按 A/B/B/A，关闭诊断，每轮 6,000 张，全部接纳并模拟呈现 11,999 张。去掉前 1,000 次回调，Node 同步取帧 P95/P99（微秒）如下。60 FPS 下新增检查有小幅开销。此测试不包含浏览器实际转换、读回、网络和显示。

| 源 FPS | A1 | B1 | B2 | A2 |
| --- | ---: | ---: | ---: | ---: |
| 30 | 4.4 / 6.4 | 4.5 / 6.9 | 3.9 / 5.7 | 4.5 / 6.4 |
| 60 | 4.7 / 7.1 | 6.0 / 8.5 | 5.2 / 7.9 | 5.8 / 8.1 |

设置和帧流水线检查通过。覆盖四档上限与超限、连续重复、序号回退、双槽乱序和探测期间 seek、重配、慢写轨、换源、断线和中英文诊断。新旧报告汇总通过，模拟 4 ms 调度和 2 ms 同步耗时均正确还原，30 次回调中一次重复，29 次缺少原色标注明确归入缺少色彩信息。本机基线、回包数据和同步计时分别见 `build/diagnose-720-1218` 下的 `before-source-recovery.js`、`host-dup-*.json` 和 `capture-recovery-ab.json`。

```powershell
$baseline = 'build/diagnose-720-1218/before-source-recovery.js'
node tools/check-mvp-policy.mjs
node tools/check-frame-pipeline.mjs
node tools/check-frame-pipeline.mjs --source-ab $baseline
node tools/check-frame-pipeline.mjs --capture-ab $baseline
node tools/summarize-uplink.mjs build/diagnose-720-1218/recovery-summary build/diagnose-720-1218/mock-summary
```

## VFG 等待与推理长尾

相同 720p60 NV12 像素、PTS、速率和环境交替对照，记录 VFG 墙钟、事件、调用和同步时间、超过 16.67 ms 的组数、ACK 与完整回包 P95/P99、接纳率和丢弃。分别验证低负载及可复现的慢区间，诊断与普通模式分开。保留优化需有可复查的阶段收益，不降低画质、不破坏帧序与时长、接纳和资源回收。对连续样片比较所有编码帧像素，覆盖 seek、重配及断线。未复现的历史尖峰须单独说明。记录静默恢复后的首组耗时和实际 GPU 频率。

### GPU Boost 开关验收（历史）

以下开关与设备级 Boost 记录适用于旧混合版本，当前版本由驱动管理频率。[当前复测方法](#复测方法)

检查中英文弹窗默认关闭、旧设置及非法值回退、主动勾选、持久化和取消勾选。默认及旧客户端启动时所有双张组都不得请求 Boost。在支持的接电机器上核对主动开启、同会话热切换、错会话隔离及强制禁用。检查组序、ACK、计时、追加及额度、重配与断开。

2026-12-18，Windows Release、RTX 4070 Ti、驱动 621.47。弹窗与 Service Worker 用 Node 模拟，双 WebSocket、Host 和 GPU Worker 实际运行，未启动浏览器。配置与构建、策略和帧流水线检查通过。用同一份 720p60 样片复测，报告保存在本机 `build/vfg-tail/switch-*.json`。

| 开关场景 | 接纳 / 送入 | 已请求 Boost 的帧对 / 双张组 | 返回张数 |
| --- | --- | --- | --- |
| 旧客户端未传字段 | 600/600 | 0/599 | 1,199 |
| 明确关闭 | 600/600 | 0/599 | 1,199 |
| 主动开启 | 600/600 | 598/599 | 1,199 |
| 同会话关闭 → 开启 → 关闭 | 720/720 | 239/719 | 1,439 |
| 主动开启但环境变量强制禁用 | 180/180 | 0/179 | 359 |

切换测试在 120 组后用过期会话 ID 请求开启，无效。240 组后开启，第 242 组开始报告驱动已接受。480 组后关闭，第 481 组起恢复关闭。无丢弃、额外单张或额度泄漏。另测预热复用、非法字符串偏好、四代 720p 与 576p 重配，驱动已接受的帧对分别为 0、22、22、0，网页传内部标志 512 被拒。慢下行、seek、4K 至 1080p 重配、断线重开及 24 组色彩和无损往返检查通过。

### 2026-12-18 阻塞定位

Windows x64、RTX 4070 Ti、驱动 621.47、Node 24.19、Release。FFmpeg 从同一份 `720p60.mp4` 的 5–8 秒取 180 张 1280×720 NV12，60 FPS 循环、PTS 连续。页面使用实际扩展逻辑，模拟源回调、VideoFrame 和 MSE，经过真实双 WebSocket、Host、Worker、VFG Medium、无损 HEVC 和 fMP4。另用 `nvidia-smi` 约每 90 ms 采一次整卡状态。报告保存在本机 `build/vfg-tail`，采样只用于定位时段，不能精确标识单个内核或驱动等待。

第一组实验关闭 Boost，交替比较同步调用 a1、异步调用 b1、b2、同步调用 a2，均保留最终输出同步。首次两轮都接纳 1,800/1,800。a2 在第 370 组的 VFG 总耗时为 163.55 ms，上传 0.11 ms、输入互操作 0.34 ms、`NvVFX_Run` 调用 162.04 ms、输出互操作含同步 1.01 ms，其中末尾同步 0.72 ms。CUDA 事件跨度 160.04 ms 与调用重叠。第 374 组入槽前已等待 134.59 ms。该轮 10 帧丢弃均因四个上行额度耗尽。b2 同组耗时 177.60 ms，运行调用 176.89 ms，末尾同步 0.004 ms，整轮丢 4 帧。异步运行没有消除等待，保留原同步运行方式。

a2 的 4 个超 33 ms 组集中在约 6.3、8.4、11.9 秒，邻近采样依次出现 P5、P5、P8，显存频率低至 810 或 405 MHz，随后返回 P2。正常进入 P3 也会放慢推理，但未必丢帧。b2 的单次尖峰期间仅采到 P2。可以确认阻塞位置和低频带来的延迟，尚不能把全部尖峰归为降频，也不能追溯缺少调用计时的 P1 历史样本。若再次出现，需进一步采集同组的 GPU 调度、抢占与驱动等待。

### 设备级 Boost 离线 A/B

最终版按关闭、自动、自动、关闭交替，文件为 asyncOff1、asyncOn1、asyncOn2、asyncOff2。文件名中的 async 仅指异步请求 Boost。每轮 30 秒，将同设置两轮逐组数据合并计算分位数。VFG、运行调用、CUDA 和最终同步取 3,598 个双张组，ACK 和回包取全部 3,600 组。单位 ms。

| 指标 | 关闭 P95 / P99 | 自动 P95 / P99 |
| --- | --- | --- |
| VFG 组总耗时 | 6.907 / 7.387 | 3.161 / 3.380 |
| NvVFX_Run | 6.291 / 6.692 | 2.409 / 2.610 |
| CUDA 事件区间 | 5.903 / 6.299 | 2.300 / 2.448 |
| 最终同步 | 0.335 / 0.644 | 0.240 / 0.415 |
| 发送至 ACK | 4.640 / 5.595 | 4.665 / 5.995 |
| 发送至完整回包 | 16.640 / 19.249 | 10.415 / 11.130 |

两组均接纳 3,600/3,600，丢弃 0，返回并模拟追加 7,198 张。双张组 VFG 最大值分别为 9.102 和 4.418 ms，两组都没有超过 16.67 ms。ACK P99 增加 0.40 ms。自动组各轮第一个帧对尚未收到 Boost 成功返回，其余 3,596 个都已收到。两组播放区间的 P2 采样占比分别为 150/679、666/666，整卡功耗样本均值 36.47、50.30 W。两组都没有重现此前百毫秒级尖峰，无法据此量化罕见尖峰发生率或断言消除丢帧。

逐轮比较 3–6 秒与 18–21 秒相同的 179 个帧对，跳过循环接缝。关闭时两轮均由 P2 转为 P3，核心频率中位数由 2,640 降至 840、825 MHz，显存由 10,251 降至 5,001 MHz，调用中位数分别由 2.099、2.106 增至 5.114、5.154 ms。自动时两轮均保持 P2，调用中位数分别由 2.105、2.111 变为 2.106、2.111 ms。

普通模式独立复测（plainAsyncOn、plainAsyncOff）各 30 秒，均接纳 1,800 帧、返回 3,599 张且无丢弃和超预算帧对。按关闭到自动的顺序，VFG P95/P99 从 6.848/7.325 降至 3.129/3.368 ms，完整回包从 13.612/17.338 降至 10.466/11.121 ms，ACK 从 3.908/5.108 升至 4.642/5.750 ms。详细和普通模式都未观察到 ACK 改善。原始分位数见 `build/vfg-tail/results.json`，各数组为 P50、P95、P99、最大值。

播放 6 秒、连接保持静默 12 秒、继续 8 秒的测试中，直接在帧线程请求 Boost 的试验版（idle）恢复首组耗时 19.12 ms。改为线程池请求后（resume1），GPU 从 P2 经 P3、P5 降到 P8，恢复后回到 P2。首组仍有唤醒成本，VFG 为 13.80 ms，下一组 3.09 ms，接纳 840/840，返回 1,679 张。用仓库脚本再次插入 12 秒静默（tool-resume.json），恢复首组 37.40 ms，运行调用 36.62 ms，CUDA 区间 34.11 ms，下一组 2.64 ms。720 帧全部接纳，唯有恢复首组超预算。后台提交避免帧线程直接等待 NVAPI 返回，无法保证 GPU 冷启动耗时。静默测试没有触发网页 pause 事件。模拟 NVAPI 及供电的本机测试（async-test.cpp）覆盖缺少驱动、禁用、电池、驱动拒绝与退避、200 ms 慢请求、空闲及重新激活、切换电池、退出和撤销失败重试。未在电池设备上实测。

Release 配置与构建、帧流水线与 MVP 检查、汇总工具新旧记录解析通过。对照视频（qualityAsyncOff、qualityAsyncOn）各 180 张输入，两个 MP4 的 SHA-256 一致，FFmpeg 解码的 359 张 NV12 逐帧哈希一致。24 组原生色彩检查的最大通道误差为 1，无损往返 21,233,664 字节相同。慢下行暂停时收到 6 个 ACK，恢复后 14 个，seek 单张、4K 切换 1080p、断线并在同一 Host 重开均通过。未启用真实浏览器，回包和模拟追加不能验证 Chrome 读回、硬解、合成与实显。

### 复测方法

在开发版 Release 的 Host 同名 txt 配置就绪后运行。下例以当前目录下已有的 720p60 视频为输入。`default` 和 `off` 兼容现有回放命令，均由驱动调频。默认每轮 30 秒，末尾追加 `30 off` 可关闭详细诊断。追加 `12 detailed 12` 可在第六秒插入 12 秒静默，保持连接和源 PTS 连续。

```powershell
ffmpeg -v error -ss 5 -i 720p60.mp4 -frames:v 180 -pix_fmt nv12 -f rawvideo build/vfg-720p60.nv12
node tools/check-vfg-tail.mjs build/vfg-720p60.nv12 default build/default.json 10
node tools/check-vfg-tail.mjs build/vfg-720p60.nv12 default build/resume.json 12 detailed 12
node tools/check-vfg-tail.mjs build/vfg-720p60.nv12 off build/plain.json 30 off
```

## 720p 原生 YUV 与取帧回调

下列原生 601 上行是历史实验。统一生成轨使用画布归一化非 709 画面，当前门槛见[全分辨率生成轨验收](#全分辨率生成轨验收)。

离线用同一媒体区间、尺寸和速率交替跑 P0 和 P1。核对 NV12/I420 上行字节、旧 Host 和未知颜色回退、偶数裁剪与奇数原点、BT.601/709 两种量程的灰阶和彩条（色块中心与 CPU 参考每通道误差不超过 3）、无损编码往返及非法包拒绝。新覆盖帧的像素字节应减少 62.5%。记录发送到 ACK、回包 P95/P99、接纳与丢弃。单独固定格式测源回调同步耗时和取到 VideoFrame 的耗时，应每帧只触发一次源回调并降低开销。复查十帧门槛、慢消费、seek、重配、换源、断线清理及帧序和额度。真实读回、隐藏方式和实显另行实播验收。

### 2026-12-18 离线结果

Node 24.19、RTX 4070 Ti、621.47、Windows Release。用相同的新 Host 和 GPU Worker，页面分别加载保存的 P0 与 P1 脚本。真实双 WebSocket、VFG、NVENC 和 fMP4，模拟 VideoFrame、回调和 MSE。每轮 30 秒，同一组 180 张 FFmpeg 预解码帧按源帧率循环，PTS 连续。每种输入按 A/B/B/A 交替，合并同版本两轮计算 P95/P99，单位 ms。详细数据保存在本机 `build/p1-1218`。

| 样片与版本 | 每轮接纳 / 丢弃 / 回传张数 | 模拟取帧到 ACK | 发送到 ACK | 发送到回包 |
| --- | --- | --- | --- | --- |
| 720×1280 30 FPS，P0 RGBA | 900 / 0 / 1799 | 10.52 / 11.80 | 9.90 / 11.06 | 24.09 / 27.83 |
| 同段 P1 NV12 | 900 / 0 / 1799 | 5.06 / 6.23 | 4.23 / 5.03 | 19.45 / 20.94 |
| 1280×720 60 FPS，P0 NV12 | 两轮均为 1800 / 0 / 3599 | 5.53 / 7.69 | 4.71 / 6.68 | 14.21 / 18.24 |
| 同段 P1 NV12 | 1790 / 10 / 3577 和 1800 / 0 / 3599 | 5.82 / 9.28 | 4.92 / 8.46 | 16.23 / 46.84 |

竖屏取 `portrait-720x1280-bt601.mp4` 的 5–11 秒（a1、b1、b2、a2）。文件只有矩阵和限范围，模拟页面对两组均显式提供 SMPTE 170M 原色和传递函数，以隔离原生路径的差异。缺字段的输入另测 RGBA 回退。每帧像素由 3,686,400 降至 1,382,400 字节，110.592 降至 41.472 MB/s。共享缓冲多一次复制，从模拟读回完成到准备发送的 P95 由 0.08–0.09 增至 0.51–0.52 ms。预解码不计 Chrome 转色、读回时间。此组在中位数改为按需更新前测量。

横屏取 `720p60.mp4` 的 5–8 秒（e1、f1、f2、e2），两版均使用 BT.709 限范围 NV12。P1 未改善这组回包尾延迟。f1 有两段分别连续丢 6、4 帧，均为上行额度耗尽。对应 Host 最慢组分别为 204.75 和 114.60 ms，VFG 阶段为 200.90 和 110.22 ms，GPU 推理计时为 66.11 和 109.13 ms。第一段仍有未归因的等待。把 f1 的取帧、ACK、回包时刻回放给两版，发送 PTS 与标志逐项一致，均接纳 1790 组、追加 3577 张、剩余额度占用为零（`replay.json`）。模拟时钟能推进帧间等待，回放中两版均将 10 次丢弃分为 8 次额度耗尽、2 次过期。对照表明相同背压会产生相同的丢帧，无法确定 GPU 长尾的触发原因。

另一次 60 FPS 诊断在第 967 组出现 127.01 ms GPU 推理，Host 组耗时 159.17 ms。四个上行额度耗尽，扩展丢弃两帧，原测试脚本的无丢帧断言中止本轮（`d2-partial.json`）。此前另一次超时未保留现场，原因不明。完整复测按实际发送 PTS 检查 ACK、单/双张、连续 tick、时长、追加与额度，允许并记录真实丢弃。不能据此推断真实网页无长尾或能实显 120 FPS。

单独运行 `node tools/check-frame-pipeline.mjs --capture-ab build/p1-1218/baseline.js`，最后一个参数是 P0 的 frame-player.js 副本。模拟 1280×720 NV12、固定 ACK 和回显，A/B/B/A 每轮 6000 帧，前 1000 帧预热。两版每轮均接纳 6000 帧、模拟回显 11999 张。以下是两轮 P95 的范围，单位微秒。计时只覆盖 Node 模拟的同步 JS，至构造函数入口不含 VideoFrame 自身的成本。

| 源 FPS | 到 VideoFrame 构造入口 P0 → P1 | 同步源回调合计 P0 → P1 |
| --- | --- | --- |
| 30 | 6.8–7.9 → 3.5–4.5 | 9.6–11.5 → 7.1–9.1 |
| 60 | 7.3–7.4 → 3.3 | 10.3–10.4 → 6.8–6.9 |

- `cmake --preset windows-dev`、`cmake --build --preset windows-release`、策略和帧回归脚本通过。新旧能力组合、模拟裁剪、色彩不明、切换量程时的缺口保护、慢写轨、重新绑定、读回积压和中位数对照均覆盖。真实 Host 暂停下行时收到 6 个 ACK，恢复后 14 组按序完成。seek、4K 到 1080p 重配、断线与新会话恢复通过。8 类非法包均被拒且未给 ACK。
- 开发构建准备好 Host 的同名 txt 后，运行 `node tools/check-native-colors.mjs <新报告目录> <ffmpeg.exe>`。两布局、两矩阵、两量程、三原色共 24 组上行 SHA-256 一致，每个色块中心与 CPU 参考最大误差 1，21,233,664 字节编码前后完全相同。
- 未使用真实浏览器。实际颜色标签覆盖率、Chrome 读回、网页主线程负载、隐藏策略、真实解码和屏幕实显待测。原画面隐藏方式未改。

## 验收与回归

```powershell
node tools/check-mvp-policy.mjs
node tools/check-frame-pipeline.mjs
```

策略脚本覆盖源视频门槛、设置和跨域试读。帧流水线脚本覆盖帧链路、回显和资源释放。涉及 C++ Host 或 GPU Worker 时运行 `cmake --preset windows-dev` 和 `cmake --build --preset windows-release`，按改动范围做实播或像素校验。[策略回归](../tools/check-mvp-policy.mjs) · [帧流水线回归](../tools/check-frame-pipeline.mjs) · [构建与注册](development.md#从源码构建)

| 场景 | 预期与验证方式 |
| --- | --- |
| 门槛与设置 | 检查各档横竖屏尺寸和帧率的边界，超过任一所选门槛时恢复原画面。改动设置后重新检查当前会话，重启扩展后读取保存的设置。策略脚本涵盖门槛、拖动后重新检测和设置持久化。 |
| 扩展弹窗 | 核对中英文及浅色和深色布局。用鼠标拖动两个滑块，确认读数即时更新、后台刷新不打断预览，松开后只保存最终档。用 Tab、方向键和空格操作各控件并检查焦点。逐档核对分辨率、帧率及统计 的实际存储值。重新打开后还原选择，保存失败时显示原因并恢复后台保存值。 |
| 自动增强开关 | 在普通网页和浏览器内部页切换主开关，重新打开后核对保存状态。关闭时停止当前会话，恢复原视频。核对开关和播放状态独立显示，未启用、无视频、正常增强和等待授权期间没有冗余操作。按场景核对站点及嵌入授权、回环询问与拒绝、CDN 恢复、重试及切换入口，检查授权失败时原画面和全局开关状态。 |
| 扩展图标 | 核对工具栏所需的小尺寸 PNG 和管理页与安装用的资源。Chrome 可加载扩展并显示新图标，弹窗使用相同标识。检查发行 ZIP 中清单引用的图标路径和实际尺寸。 |
| 视频统计 | 检查默认关闭及档位持久化。每秒提交 60 帧、有效回调 47 次时，简洁档显示 `30 → 60 FPS`，详细档顶部显示原分辨率、前后帧率及口径，回显组分列 60、47、浏览器丢帧和漏采 13。缺少序号时简洁档显示 `30 → 47 FPS`，详细档说明回调口径和原因。等待或临时回退时简洁档显示 `30 → — FPS`，详细档说明原画面状态。检查暂停和后台隐藏、拖动或重配后重新采样，以及简洁档和关闭档的 Host 诊断状态。 |
| 分段计数 | 离线注入 60 个连续组、60 张插帧回包、120 张完成写轨和 100 次有效回调，独立核对合成序号增量。覆盖未匹配 tick、慢追加、源 PTS 跳变、阻塞和过期、双语面板、十秒汇总、旧段迟到和关闭诊断。 |
| 孤立漏帧 | 对稳定 30/60 FPS 的同镜头单帧缺口核对真实 PTS、连续标志、双张及合计时长。切镜、抖动、相邻多次缺口、跨段和多帧缺口必须重置。离线对照相同 PTS 的生产 Host 回包，核对帧序、ACK、组数、时长和原画面恢复。[诊断与对照](720p-performance.md) |
| 详细调试 | 自动回归核对双语文案、有效零值、无样本占位、少量样本及跨进程标记。模拟慢写轨、一组两帧、无回调、seek 后旧写入迟到及分辨率重配。核对旧组只归还自身额度，延迟的样本数及计时按当前播放段统计。用可见 Chrome 检查中英文的窄播放器、全屏和等待时的版面。 |
| 播放与恢复 | 在可见原版 Chrome 中用真实按钮开启增强。检查原控件和音频、拖动进度、切清晰度、播放器重建、进出全屏及关闭增强后的恢复。 |
| 播放器重绑 | 帧流水线脚本检查暂停或短暂缓冲后的续播、同文档同尺寸重绑复用双连接和生成轨、旧 ACK 与回包按序结算、新播放器首帧重置帧对、尺寸变化时重配、查找超时及断线释放。实际 Chrome 检查切换时显示原画面、保留音频及恢复增强。 |
| 滚动与回显定位 | 在 Chrome 中连续滚动及重绑多个播放器，覆盖容器的 CSS `zoom`、平移和页面对 `video` 的位移样式。滚动后回显与当前原视频的目标矩形对齐，累计误差不超过 1 CSS 像素。检查不可测量时显示原画面，以及视频统计和全屏回显的定位。 |
| 回环与 CSP | 在禁用页面 Worker、iframe 和页面回环请求的 CSP 下，验证 Chrome 授权的询问、允许与拒绝。检查两条 WebSocket 都返回 `101` 后才上传帧，任一握手失败或断开时恢复原画面，生成轨接口不可用时保留原画面。帧流水线脚本覆盖授权门槛、握手顺序、NV12 有序读回、读回超时恢复、慢写轨 的额度归还和 seek、重配、关闭。 |
| 开启延迟 | 模拟第 10 个帧率样本唤醒跟随，确认门槛仍能阻止超限视频。核对 Worker 预热命中、尺寸或文档不符、超时及取消后的冷启动。用同一 1440p30 和 4K30 样片做 Chrome A/B，记录打开弹窗到点击的时间、点击到首张可见插值帧预计呈现的 P50/P95，以及切换后两秒的等待和回退。 |
| 跨域直链 | 验证匿名、带凭据和缺失 CORS 头的媒体。确认扩展在已有站点权限时自动补头，仅重载试读成功的原地址，失败时继续原播放。检查零秒首帧短暂不可用后可读、权限错误立即退出、取消与换源。策略脚本检查试读状态与规则范围。 |
| HLS 点播 | 验证明文和 AES-128 点播可试读与拖动。后台超时、网络失败、`403` 应在页内重试，`416` 或部分范围应尝试完整 GET。检查总时限、持续失败、配额不足和等待期间停止或导航的规则清理。未授权分片不得生成规则，未授权跨站子清单不得由扩展读取。 |
| HLS 密钥 | 模拟已授权域名的密钥缺头与请求失败，覆盖二进制无长度、16 字节文本或无类型、完整范围和轮换。核对规则只匹配精确媒体 GET，每地址一次、最多三轮。未授权来源、错误长度、HTML、已有 CORS 头、重定向、HTTP 错误和不匹配的请求编号不得补头。检查诊断是否区分重复头、凭据、重定向、长度、范围、类型及证据不足，并保留原视频。 |
| HLS 密钥类型兼容 | 对清单中误标为 `application/vnd.apple.keynote` 的密钥模拟 `206`、`Content-Length: 16`、`Content-Range: bytes 0-15/16`。确认匿名试读、重载、读帧和清理成功。缺乏长度和完整范围、错误范围或长度、凭据头及未声明地址均不得补头。 |
| CORS 补头启动 | 在选中视频至安装入口规则期间分别触发跳转、暂停、换源和文档失联。确认等待期间无规则，15 秒内恢复时复核播放条件且只自动重试一次。换源、停用、撤权、超时后旧请求不得启动。规则安装失败、文档失联、视频变化分别提示。 |
| HLS 多域名授权 | 验证跨站子清单读取前逐域名授权、相对分片解析、独立分片和密钥原生可读时无需授权，失败后可授权重试。检查不同查询参数的同名分片、初始化分片和规则配额。中英文弹窗展示主机名和用途，点击仅申请对应 HTTPS 域名，不暴露签名。拒绝、换源、撤权、通配主机和未声明地址不得扩大规则。检查关闭后清理。 |
| 原始加载失败 | HLS 或显式声明 CORS 的常见视频直链在入口可确认且 `MediaError 4`、零尺寸、暂停时只提供手动修复。其他错误、未知类型、受保护源和地址不匹配不得走此路径。模拟授权拒绝、缺少密钥授权、换源、自动播放受阻和重载失败。验证读帧前不改源，成功后再检查 1× 播放、帧率和尺寸，关闭后原地址仍失败也不得反复自动修复。 |
| 像素与绿屏 | 用源码构建的像素校验比较上行与后台收到的 NV12 字节，以及编码前与解码后的 NV12。离线包用彩条样片确认插帧实际生效后继续播 10 秒，并检查第 10 秒的颜色。 |
| 性能 | 用相同样片、设置和显示刷新率对比源帧接纳率、队列丢帧、各阶段 P95 与 PresentMon 实显。页面帧回调和 Windows 实显分别报告。[性能复测](#性能复测) |
| 开发依赖 | 缺少 NVENC 头文件时，CMake 配置自动下载固定版本并校验 SHA-256。开发和发行构建自动校验 NVRTC wheel，生成内嵌 PTX。默认开发构建自动校验 VFX wheel 并提取 DLL 和许可文件，无需安装 Python 或 CUDA Toolkit。缓存就绪后可离线重新配置和构建，删除单个运行库文件后可用缓存 wheel 补齐。已有 Video Codec SDK 可通过 `NVENC_ROOT` 使用。 |
| CI 标签发布 | 推送 `main` 或其他日常开发分支时无工作流运行。推送与项目版本一致的 `v*` 标签时，Windows 构建、验证 ZIP，并在 `WEBVFG_VFX_REDISTRIBUTION=true` 时将 ZIP 和 SHA-256 发布到对应 GitHub Release。缺少再分发设置时，发布任务给出明确报错。 |
| CI 依赖缓存 | 标签打包复用开发构建的 CMake 依赖准备逻辑。同一标签重跑时可恢复其缓存，命中时打包日志无对应依赖的上游下载，缺失时仍可下载并校验。核对 `WEBVFG_VFX_REDISTRIBUTION` 对 wheel 缓存及产物分发的控制。 |
| 离线安装 | 本地和 CI 在最终 ZIP 内按路径检查两个 C++ 可执行文件、五个 NVIDIA DLL 和三个 VC++ DLL，缺失或空文件必须阻断打包。排除驱动 DLL、NPP、NVRTC、外置 PTX、Boost 控制模块和诊断工具，CI 另查 Python。解压到独立目录后验证 Worker 能处理两档样片。手工升级时重新运行安装入口，并确认 Chrome 注册指向新版 Host。 |
| 双语安装指南 | 发行 ZIP 根目录包含默认英文 `README.md` 和简体中文 `README.zh-CN.md`。两份指南顶部使用相对链接互相切换，解压后从任一版本都能打开另一版本。打包脚本校验两份文件及其切换链接。 |
| 项目许可证 | 用发布脚本生成 Windows ZIP，核对根目录的 `LICENSE` 与仓库文件逐字节一致，Boost 和 NVIDIA 许可文件仍在包内。打包脚本检查 ZIP 中的 `LICENSE` 存在且非空。 |
| 双语界面 | 简体中文和英文环境下分别验证扩展元数据、弹窗、网页状态和关键错误提示。第三种语言使用英文。检查两套资源键和占位符一致，握手及错误分支通过字段判断。 |
| Host 诊断与语言打包 | 注入已知、未知以及旧版仅有 `error` 的失败响应，验证本地化提示和原画面恢复。检查发行 ZIP 的默认语言及 `chrome-extension/_locales/en/messages.json`、`chrome-extension/_locales/zh_CN/messages.json` 两个资源路径。 |

帧链路改动按受影响阶段注入慢 GPU、慢封装、慢读、慢写轨 或进程退出，检查队列有界、在途工作可取消及超时后恢复原画面。覆盖暂停、seek、重配、结果迟到和断线。[帧流水线设计](frame-pipeline.md)

### 跨域兼容验收补充

#### Blob、MSE、多域跳转和带凭据的播放器

- 普通 Blob、已撤销对象地址的 MSE、Blob 子页面内的 MSE 均验证真实取帧与插帧。检查短暂缺帧恢复、受限帧拒绝、零补头规则、子页面实际来源校验及授权。
- 对同源 srcdoc 和空白子页面测试 MSE 播放器选择，验证沙箱不透明来源和隐藏框架不会被选中。对合成登录环境验证允许凭据时原页面可读且扩展后台请求保持匿名。
- 多个 HTTPS 域名依次 302 跳转到 HLS 或 MP4 时验证逐站授权、临时地址精确匹配、最终响应允许来源、原地址与进度恢复。测试未授权、改向、换源、循环、次数超限和未显式声明的带凭据请求均不会错误使用临时地址。地址及签名不得写入诊断。
- 显式带凭据跨多个域名时，分别测试跳转已声明正确来源、跳转缺少允许来源、目标须登录、入口报错 4 和播放后才声明模式。检查每一站的授权提示、拒绝和撤权。测试缺失或重复允许凭据、冲突来源、重复 Location、仅跳转事件、最终响应证据不足和切换模式均会停止。实播验证试读成功后再增强，退出后原属性恢复且规则为零。
- 对 302 本身没有 CORS 头且未触发跳转事件的响应，验证唯一 Location 可以继续匿名试读，重复 Location、凭据头、来源冲突、非跳转状态和错误 4 初始源不得使用此回退。
- 验证显式 use-credentials 已可读、播放后设置、首帧报错 4、需页面身份的清单、缺少允许凭据或已有冲突来源。成功后保持模式，失败保留原播放器，禁止扩展读写凭据。

本机实测使用独立无界面 Chrome 159.0.8154.113、预授权的本机测试域、1280×720 合成样片和实际 Host、GPU。表中帧数为回显的插帧数，来自 `drawnSynthetic`，不代表屏幕实显。所有列出的用例结束后会话规则均为零。

| 场景 | 结果 | 本机记录 |
| --- | --- | --- |
| Blob 与已撤销对象地址的 MSE | 分别 230 和 231 帧。Blob 子页面和 srcdoc 内的 MSE 均为 232 帧。全程无补头规则。 | `build/hls-smoke-lVDlCd/run` |
| 同源空白子页面 | 首轮未找到经 document.write 写入的播放器。兼容继承父页面 URL 后回显 235 帧，全程无补头规则。 | `build/hls-smoke-3CtMLV/run/blank.json` |
| 三个 HTTPS 媒体域名之间连续两次 302 | HLS 和 MP4 分别 48、70 帧。两个跳转响应均缺少允许来源时分别 45、68 帧。停止后原地址恢复且进度继续。带凭据跨外站的反例未启用临时路径。 | `build/hls-smoke-3CtMLV/run`、`build/hls-smoke-lZTk1p/run` |
| 显式带凭据加载 | 合成登录会话的 HLS 后台匿名请求返回 401，页内重试后回显 111 帧。MP4 报错 4 后手动修复回显 85 帧。加载后补设属性的 HLS 回显 55 帧。均保留原属性。缺少允许凭据头的反例未启动增强。关闭后需登录的 HLS 回到原报错 4。 | `build/hls-smoke-gzwaKT/run` |

`node tools/check-mvp-policy.mjs` 和 `node tools/check-frame-pipeline.mjs` 通过。策略脚本覆盖不透明来源、隐藏框架、不可读 Blob、临时路径限定、相对地址和多 source 恢复、网页换源、重载失败和授权分支。`cmake --build --preset windows-release` 成功，构建目录内 5 个扩展脚本和 2 份语言文件与源码哈希一致。未实测第三方站点的登录与跳转组合、实际授权弹窗及撤权交互、子文档全屏和画中画切换。

#### 带凭据跨站重定向实测

独立无界面 Chrome 159.0.8154.113，真实 Host 和 GPU，1280×720 合成媒体。播放器显式使用 `use-credentials`，三个 HTTPS 媒体域名依次返回 302、307 和媒体。每站分别设置并检查自己的合成 HttpOnly 会话。修改前第二站收到空来源，原片报错 4，试读也未启动增强，见 `build/hls-smoke-W94qN3/run/exact.json`。

| 场景 | 结果 | 本机记录 |
| --- | --- | --- |
| 同站不同子域，分域登录 | 跳转声明播放器来源或缺少允许来源时，HLS 分别回显 105、109 帧插帧，MP4 均为 142 帧。中间站凭据头缺失、允许来源为通配、最终站凭据头缺失的三个反例均保留原加载方式。 | `build/hls-smoke-qqmJp7/run` |
| 三个独立测试站点，分区 Cookie | 跳转声明播放器来源或缺少允许来源的 HLS 分别回显 109、108 帧插帧。缺少允许来源的 MP4 回显 143 帧。HLS 后台清单读取返回 401 后，页内按原模式读取成功。播放后补设凭据模式的样片回显 52 帧，退出后进度继续且 readyState 为 4。中间站缺少允许凭据或来源冲突均未启动。 | `build/hls-smoke-GdxVa3/run` |
| 分别不预授第二站、第三站权限 | 分别提示对应主机及使用登录凭据的可能性。扩展未安装到待授权站的临时路径。 | `build/hls-smoke-sdJmTy/run`、`build/hls-smoke-F4Q9JB/run` |
| 匿名重定向回归 | HLS 和 MP4 分别回显 50、68 帧插帧。关闭后进度继续。 | `build/hls-smoke-4DPfCv/run` |

上述用例退出后均恢复原 src 和模式，会话规则为零。原始报错 4 的样片关闭后仍可能报错 4。策略和帧流水线脚本通过，Windows Release 构建完成，七份扩展文件哈希与源码一致。弹窗授权、授权后自动续试、拒绝、撤权及改向使用脚本验证。未实测用户站点、真实账号、可见授权弹窗或屏幕实显。

#### 同源入口、匿名播放器、重定向、长片和直播

- 同源入口引用外站分片，或原播放器预设匿名 CORS 且报错 4，验证用户点击、逐站授权、试读成功才重载。验证播放后设置匿名属性的播放器能恢复原属性和原播放。
- 测试同源转 CDN、CDN 内部跳转，核对相对分片基址、域名授权、拒绝降级和未经授权的外站跳转、重定向次数上限，禁止放宽允许来源。
- 超过 5000 个分片时检查精确枚举和真实 Chrome 安装结果。分片刚好占满配额时验证为后续密钥预留空间。签名、大小写、路径、片段及特殊字符变化不能误命中，配额不足或正则不支持时不能部分安装。
- 滚动直播跨过首个窗口后继续读帧，检查不同目标时长、提前检查未更新时的复查、窗口淘汰、转点播、撤权、停止与迟到刷新，失败后回退且无遗留规则。
- 直播普通密钥轮换时验证 Chrome 原生加载，不安装新密钥规则。之前已为密钥补头、媒体与密钥在相邻窗口互换用途时，验证终止和清理。

#### 扩展覆盖实测

本轮 `node tools/check-mvp-policy.mjs`、`node tools/check-frame-pipeline.mjs`、`cmake --build --preset windows-release` 和 `git diff --check` 通过。已核对 5 份扩展脚本及中英文语言资源，构建目录与源码的 SHA-256 一致。

2026-12-25，独立无界面 Chrome 159.0.8154.113，本机合成 TS、HTTPS 媒体及预先授权的测试域名。修改前同源入口和预设匿名 CORS 均报错 4，加载后补设匿名属性、两种 302 跳转、5,200 个分片以及滚动直播原片可播但无法增强。基线记录在 `build/hls-smoke-6XhuoA/run` 和 `build/hls-smoke-MrG8ac/run`，长片及直播以加入时间戳不连续标记的后一组为准。

| 环境与场景 | 结果 |
| --- | --- |
| Chrome 试读、重载、读帧和停止 | `build/hls-smoke-xEf4mO/run` 共 12 组。同源入口、预设和后设匿名、页内可读的无后缀清单、长片、两种跳转、连续空格、制表符、Keynote 和直播共 11 组读帧成功。HTML 类型密钥按预期拒绝并保留原播放。所有用例结束时规则为零。 |
| 1280×720、24 FPS，真实 Host 与 GPU | `build/hls-smoke-qP2uLw/run` 中，同源入口和预设匿名报错 4 的样片手动修复后分别回显 134、140 张插帧。关闭后均回到原始错误 4。同源跳转至 CDN、CDN 内跳转和 5,200 分片点播分别回显 84、83、85 张插帧。长片安装 164 条规则。后三组停止后原播放器 readyState 为 4。 |
| 后台 403 和响应类型空白 | `build/hls-smoke-TNxHlx/run` 中，无后缀纯文本入口仅在原文档匿名可读，回显 78 张插帧。Keynote 带连续空格回显 84 张插帧。 |
| 直播持续播放 | 仅验证首帧会漏掉新分片早于规则到达的失败。早期刷新策略在 4 秒分片时回退，见 `build/hls-smoke-qP2uLw/run` 和 `build/hls-smoke-CP3myG/run`。加入提前检查与复查后，2 秒分片的 12 秒窗口播放 15.7 秒仍可读。4 秒分片的 24 秒窗口两次播放至 30.1 和 30.3 秒，Host 仍在运行，分别回显 663 和 669 张插帧，见 `build/hls-smoke-S2HJoY/run`、`build/hls-smoke-TNxHlx/run`。停止后规则为零。 |
| 直播密钥 URL 更新 | `build/hls-smoke-iev6k5/run` 每片使用不同的密钥 URL，返回相同测试内容并允许原生 CORS。播放 15.6 秒后仍可读，停止后规则为零。未验证密钥内容实际轮换。 |

策略脚本覆盖逐域授权、拒绝异常跳转、精确正则匹配与配额、同文档和跨框架候选顺序、直播过期窗口移除、转点播、密钥角色冲突、撤权和停止后迟到响应。未测第三方站点、实际权限弹窗、物理屏幕实显或长时间网络抖动。直播依赖扩展及时取得并安装新窗口，无法保证所有动态源连续增强。

#### 已有跨域试读验收项

使用原播放器能播放且无法直接取帧的点播，验证以下条件。

- 入口、子清单、密钥或分片带 URL 片段时精确匹配实际网络地址，保留编码的井号、签名和播放时间。去掉片段后同一地址声明为媒体与密钥须拒绝。
- 无后缀的文本或二进制清单先识别正文。后台 403 时验证原文档匿名可读的清单能继续处理，XHR 规则不能覆盖通用类型。校验 206 正文长度，缺损时完整重试一次。普通非清单媒体不生成附加规则。
- 16 字节下载类型、自定义应用类型、参数前连续空格或制表符和大小写变化可用。对缺少长度依据、自相矛盾或文档类型的响应停止补头。验证授权边界、原播放与停止后的规则清理。
- 大面积不可增强视频或已补头失败的视频与较小的可自动补头视频共存，检查同一文档和不同框架中的选择顺序。
- 变量用于子清单、密钥、初始化和媒体分片时，验证展开、授权、父子作用域和精确匹配。未导入、重定义、递归、超限、协议错误和无法确认的参数变量应停止解析。

#### 本机结果

2026-12-25，独立无界面 Chrome 159.0.8154.113，预授本机测试域名。原播放器可播放，但不能直接构造 VideoFrame。修改前复现密钥类型或参数空白、入口和分片 URL 片段、无后缀纯文本清单、206 正文长度不符、变量定义及导入失败（`build/hls-smoke-PentLE/run`、`build/hls-smoke-U4AQRz/run`）。

复测见 `build/hls-smoke-N2uFMk/run`。15 组中 14 组匿名试读、重载和读帧通过，包含 5 组密钥类型或空白变化、1 组纯文本密钥对照、4 组地址片段、2 组清单读取与 2 组变量。另 1 组标为 HTML 的密钥按预期拒绝补头。全部用例结束时原播放器 readyState 为 4，会话规则为零。QUERYPARAM 和同源入口搭配跨域分片的测试样片原始播放已报错 4，未计入当轮可播放样片。同源入口在后续验收中已能手动修复。

1280×720、24 FPS 样片合并无后缀入口、时间片段、子清单变量导入、带 URL 片段的密钥和分片、自定义密钥类型与参数空白。通过真实 Host 和 GPU Worker 自动增强，两轮分别接纳 86、84 帧，回显插帧 84、82 帧，停止后原播放可用。另测独立密钥误标 Keynote 且初始报错 4，手动试读后回显插帧 140 帧。三次停止后规则均为零。记录在 `build/hls-smoke-alIBgd/run` 和 `build/hls-smoke-kpWguA/run`。

源策略、帧流水线、Windows Release 构建与差异检查通过，已核对扩展构建文件与源码一致。多播放器选择、权限拒绝、非清单正文和变量异常以脚本验证。本轮未测第三方站点、系统权限对话框、长时间换钥或物理屏幕实显。

### HLS 跨域试读

2026-12-25，`node tools/check-mvp-policy.mjs`、`node tools/check-frame-pipeline.mjs` 和 `git diff --check` 通过。策略脚本模拟入口与子清单预算、网络失败和完整 GET、外站分片、密钥轮换与拒绝条件、页内无响应、停止后迟到的清单结果和首帧换源。

用独立无界面 Chrome 159.0.8154.113，HTTP 播放页和 HTTPS 媒体分别监听本机不同端口。样片为 6 秒 H.264，三个 2 秒 TS 分片。测试扩展预授本机权限，直接调用生产试读和补头入口。暂停在零秒时单纯等待 500 ms 仍出现 `InvalidStateError`，重新定位至原时间后读帧成功。最终 11 组记录在 `build/hls-smoke-yClWC1/run/*.json`。

| 样片或响应 | 实测结果 |
| --- | --- |
| 服务器已允许跨域、明文缺头、AES-128 从 1 秒处试读 | 均可构造 `VideoFrame`，分别使用 0、4、5 条规则。 |
| 密钥为 16 字节纯文本类型、无类型、无长度二进制、仅以完整 `206` 范围声明长度 | 四组均可读帧，每组 5 条规则。 |
| 入口后台请求挂起、后台 Range 返回 `416` | 分别经页内重试或完整 GET 恢复，均可读帧。 |
| 密钥标为 HTML、后台和页内清单持续 `403` | 拒绝补密钥头或报告清单 HTTP 错误，原视频保持可用。 |

11 组结束后会话规则均为零，原视频 `readyState` 均为 4。未验证实际故障站点、长时间播放中的换钥、真实权限弹窗、GPU 插帧或屏幕实显。

### HLS 跨域子清单和独立密钥授权

2026-12-25，同一版本的无界面 Chrome 使用独立配置、本机多域名 HTTPS 服务和预设的不同站点授权，调用实际播放器检测、跨域试读和补头流程。报告在 `build/hls-smoke-KeIEUm/run/*.json`。四组开始和结束时原视频 `readyState` 均为 4，结束后会话规则均为零。

| 场景 | 实测结果 |
| --- | --- |
| 跨站明文子清单和相对分片 | 授权时成功读取画面，使用 5 条精确规则。缺少权限时返回子清单主机名，扩展未请求该子清单，保留原视频。 |
| 跨站子清单和独立 AES-128 密钥 | 原播放清单使用相对密钥，CORS 试读清单指向独立密钥主机。两个域名均授权时成功读帧，使用 6 条规则。缺少密钥主机权限时返回该主机名，保留原播放。 |

另测原始清单直接使用独立密钥的样片，Chrome 在原播放阶段即报 `MediaError 4`。单独调用补头试读可读帧，关闭后原始播放仍失败。这组未通过原视频可播放的前提，不计入自动增强成功场景。记录在 `build/hls-smoke-i1I26h/run/key.json` 和 `both.json`。

源策略和帧流水线脚本通过。策略脚本覆盖中英文弹窗、拒绝与授权、弹窗关闭后跟随重试、授权期间更换播放器、撤权清理、原生密钥可读时无需授权和签名地址隔离。Chrome 系统授权对话框未实际点击，未测试第三方站点和 GPU 插帧。

### 原始 MediaError 4 的手动试读和增强

2026-12-25，独立无界面 Chrome 159.0.8154.113，本机 HTTP 播放页和多域名 HTTPS HLS 点播。改动前两组原播放器均暂停、宽高为零且报错 4，可确认入口地址，但无试读候选（`build/hls-smoke-4Brxup/run`）。改动后从错误状态直接试读，独立密钥和跨站子清单加独立密钥均可播放并通过源检测。缺少密钥权限、子清单持续 403 和密钥返回 HTML 均未重载原视频，规则归零（`build/hls-smoke-t7HX3g/run`）。

另用 12 秒 1280×720、24 FPS 的 AES-128 样片、已注册的本机 Host 和 GPU Worker 实测。测试配置预授本机站点和回环权限，通过测试入口调用弹窗使用的跟随、检查、补头和停止操作。试读前没有可启动的视频，试读后从原播放器取帧。以下计数取自回显诊断，未测物理屏幕实显。

| 场景 | Host 状态 | 接纳源帧 | 回显插帧 | 本机记录 |
| --- | --- | ---: | ---: | --- |
| 入口和独立密钥 | 运行 | 136 | 135 | `build/hls-smoke-TWORJS/run/key.json` |
| 跨站子清单和独立密钥 | 运行 | 101 | 99 | `build/hls-smoke-ajCPZ5/run/both.json` |
| 密钥主机未授权 | 空闲 | 0 | 0 | `build/hls-smoke-ajCPZ5/run/needkey.json` |

停止后会话规则均为零，原加载方式仍报错 4。源策略脚本覆盖错误类型和地址筛选、正常视频优先、手动触发、回环授权、试读后撤权、换源、自动播放受阻、重载失败和恢复。源策略、帧流水线、Windows Release 构建及差异检查通过。未在第三方网站验证，Chrome 系统授权点击和自动播放限制仅作模拟检查。

### 补头启动、独立分片和缓存

2026-12-25，独立无界面 Chrome 159.0.8154.113，本机 HTTPS HLS 点播，预授测试域名，模拟本机连接及增强启动，使用真实浏览器媒体加载、会话规则和 `VideoFrame` 验证试读。

| 场景 | 观察结果 | 本机记录 |
| --- | --- | --- |
| 选中后跳转、暂停或换源 | 修改前均显示同一补头失败提示。修改后跳转与暂停等待期间没有规则，恢复后可读帧。换源报告视频变化，没有启用补头。普通播放和长查询参数均可读帧。 | `build/hls-smoke-r9OMWb/run`、`build/hls-smoke-1yQ0Rj/run` |
| 独立分片 | 已授权时用入口和三条精确分片规则读帧。缺权限时只返回分片主机名和用途，规则归零。原生 CORS 允许时无需额外授权即可读帧。原播放和试读清单指向不同分片主机。 | `build/hls-smoke-bXxaxw/run` |
| 缓存 | ETag 复验返回 304 和直接复用新鲜缓存两组都能读帧。各组停止后均无剩余规则。 | `build/hls-smoke-0Os6hZ/run` |

源策略脚本另测手动和自动重试次数、超时、文档变化、撤权、停用、规则安装失败、消息失联、同名分片的不同参数、初始化分片以及分片 HTTP 错误。未在第三方站点直接操作或检查其响应正文。

### 密钥响应误标为 Keynote

2026-12-25，本机 HTTPS 样片模拟 `Content-Type: application/vnd.apple.keynote`、`206`、`Content-Length: 16`、`Content-Range: bytes 0-15/16`、`Vary: Origin` 和缺少允许来源的响应。Chrome 159.0.8154.113 使用独立配置预授本机权限。使用本机生成的测试数据，没有请求第三方媒体或密钥。

| 场景 | 实测结果 | 本机记录 |
| --- | --- | --- |
| 同 CDN 密钥 | 匿名补头后取得可读帧，共 5 条规则。去掉长度和范围后拒绝补头，原播放仍正常。 | `build/hls-smoke-bgxDMh/run` |
| 跨域子清单和独立密钥 | 原视频可播放，补头后可读帧，共 6 条规则。 | `build/hls-smoke-ktAesp/run` |
| 原始播放报错 4，跨域子清单和独立密钥 | 1280×720、24 FPS 样片试读成功后本机 Host 运行，接纳 141 帧，回显插帧 140 帧。停止后原加载方式仍报错 4。 | `build/hls-smoke-mFiiLd/run/keynote.json` |

各组停止后均无剩余规则。另测原始报错 4 的常规二进制密钥、完整范围、HTML 和缺权限场景，前两组可读帧，后两组分别提示类型和授权问题（`build/hls-smoke-ZygHU0/run`）。源策略和帧流水线脚本、Windows Release 构建、差异检查通过。未实测系统授权弹窗或物理屏幕实显。

原故障站点由用户复测。更新扩展并刷新视频页面后，用户确认已启动增强。该结果仅确认这次播放可启动，未测该站点全片播放或中途换钥。

### 扩展弹窗重构

2026-12-19，使用独立的 Chrome 159 配置和本地空白网页打开工具栏扩展弹窗。中英文的浅色、深色布局通过，所测无视频状态约为 378 × 555 CSS 像素。两个滑块的鼠标拖动、拖动期间的后台刷新、松开保存、方向键选档、统计分段、GPU Boost 开关和重新打开后的设置恢复均通过。点击增强与恢复按钮后，自动增强状态正确切换。注入保存失败后显示错误并恢复已保存的值。模拟回环被拒绝后，站点设置按钮成功打开 Chrome 设置。

`cmake --preset windows-dev`、`cmake --build --preset windows-release`、策略和帧流水线回归均通过。此次未跑视频实播或 Chrome 回环授权对话框。

### 自动增强主开关

2026-12-19，Chrome 159 的中英文浅色和深色弹窗通过。普通网页与浏览器内部页的主开关均能用鼠标或空格切换。重新打开后能读回开关状态，模拟保存失败后恢复已保存状态。通过策略脚本和 Chrome 注入状态核对无视频、正常跟随、站点与嵌入授权、回环询问、等待与拒绝、重试及切换按钮，模拟回环拒绝时成功打开 Chrome 站点设置。浏览器原生权限弹窗未交互验证。

用本地带音频的 1080p30 样片运行 `tools/measure-uplink.mjs`。打开主开关后收到并显示 HEVC 增强画面，关闭后恢复原媒体地址，原播放器控件仍可用且音频继续播放。结果位于本机 `build/popup-switch-playback-final`。开发配置、Release 构建、策略脚本和帧流水线回归通过。

### 扩展图标

2026-12-19，Chrome 159 加载开发扩展，验证工具栏弹窗入口、弹窗标识、扩展管理页的 48 像素图标和全部清单图标的解码。开发构建、策略与帧流水线回归、Windows 发行打包均通过。ZIP 内的清单图标路径和五种 PNG 尺寸均与开发构建一致。

## 全分辨率生成轨验收

用独立 U 副本对比完整 A。沿用 4K 和 1440p 的相同调度与既有基线，补低分辨率同片同区间对照。检查接纳、配对、读回、下行、回调与显示，不能通过少发组或降低呈现率换延迟。色块沿用两种画布读法和每通道 3 码值上限，分别比较原帧与插帧、与源的差异，记录可见尺寸、时间戳和灰阶。覆盖 BT.709 限范围和全范围、601、I420、RGBA、奇数尺寸、可读与受限跨域、MSE 源、跨尺寸重配。检查 720 ms 慢写、暂停、seek、解码与写轨故障、单次重建失败、断线、恢复原画面与引用回收。检查持续播放的时钟偏差，另模拟无 API、轨道结束、写入成功但连续 1.5 秒且至少 48 张无匹配回调。RTX Video 增强开启效果与无法在本机确认的场景单列。未通过项目保留失败证据，旧路径在通过前不删除。

### 2026-12-23 统一回显结果

按[隔离实测](frame-pipeline-experiments.md#全分辨率生成轨替换)采用 U，旧完整回显从产品移除。网页 MSE 输入不变。开发构建和下列回归通过。

~~~powershell
cmake --preset windows-dev
cmake --build --preset windows-release
node tools/check-mvp-policy.mjs
node tools/check-frame-pipeline.mjs
node tools/midpoint-study/check.mjs
node tools/midpoint-study/check-clock.mjs
node tools/check-4k-readback.mjs
node tools/check-display-frames.mjs
node tools/check-frame-input.mjs
node tools/check-worker-session.mjs build/native-player/Release/webvfg-native-host.exe build/cuda-backend-study/1440p.nv12 build/cuda-backend-study/2160p.nv12
node tools/check-native-colors.mjs build/midpoint/new-colors ffmpeg
node tools/check-native-colors.mjs --midpoint build/midpoint/new-1440 ffmpeg
~~~

使用 FFmpeg 7.1 和新目录。两档原生测试分别验证 26 / 15 张生成帧，包含 24 组平面布局与色彩位、RGBA 及全范围切换。色块最大误差为零，编码前与 FFmpeg 解码后 NV12 分别有 23,003,136 / 82,944,000 字节完全一致，报告位于 build/midpoint/vfga-colors 和 vfga-1440。720p60 三秒模拟页面接真实 Host，180 组全部接纳、179 张生成帧、无丢弃，见 vfga-tail.json。真实双分辨率 Worker 覆盖前后 seek、排队重配、暂停下行、分别断开两条连接与重启。缺失或未知 output、非法输入、断点 IDR 和三代重配通过。旧 VFG9 Host 配新 VFGA Worker 实测返回 initialization_failed，提示 IPC 版本不匹配。

主回归包含 check-unified.mjs。已复跑旧面板记录 27 个窗口、三档页面成本与源回调 A/B。回放按返回编码张数分别核对计数，旧方案包含原帧，生成轨仅计插帧。模拟成本含测试解码与写入回调，不推算实播速度。模拟无 API、格式不匹配、换代、旧解码回调、写入拒绝、超时、轨道结束、无匹配回调和重建失败。独立虚拟时钟按 1080p60 连续推进 30 分钟，108,000 组归还，215,999 次模拟回调，峰值四组，稳态相对计划偏差最大 0.34 ms，剩余引用和计时器为零。实际长时漂移、RTX Video 开启、其他设备和站点尚待验证。

后续复测使用隔离工具。先构建下文指定的 midpoint-base 历史 Host，当前 Host 按上文构建。prepare.mjs 默认准备 U，live.ps1 使用 AUUA，只有 A 读取历史 Host。恢复或色条单独用 U，先准备相应样片。下方各阶段旧命令和数字记录当时的版本。

## 仅回传插帧的隔离验收（历史）

用同一 4K30 输入验证原有和隔离 Host 的整组耗时、码量、接纳、直收、帧序和编码前后 NV12 一致性。Chrome 同一媒体区间交错对照，确认 HEVC 硬解、两种帧交替、原帧缓存峰值与回收、读回和回包长尾，区别写入、合成提交与 Windows 显示。检查首组、慢消费、跳转、重配、断线和关闭。仅在保留兼容性、颜色与恢复行为，且实际连续呈现和延迟有稳定收益后再考虑合入。无法验证的显示指标单列。

在已完成 Windows 开发构建、注册和依赖准备的工作区使用 pwsh 7。从仓库根目录执行，历史回放从 `264b902` 取源，基线和试验分别写入新目录 `build/midpoint-base` 和 `build/midpoint`。依赖本地 NVENC、Boost 1.89、NVRTC、VFX、FFmpeg 和 PresentMon 缓存。实播脚本使用分开的 Chrome 配置，为实播各版本 临时增加独立的当前用户 Native Messaging 注册，退出清除。已有同名项时停止。再次采样需换报告名前缀。

```powershell
pwsh -NoProfile -File tools/midpoint-study/build.ps1 -Baseline -Directory midpoint-base
pwsh -NoProfile -File tools/midpoint-study/build.ps1
node tools/midpoint-study/prepare.mjs
node tools/midpoint-study/check.mjs
pwsh -NoProfile -File tools/midpoint-study/replay.ps1
pwsh -NoProfile -File tools/midpoint-study/live.ps1 live ABBA
pwsh -NoProfile -File tools/midpoint-study/live.ps1 small ABBA direct-ws-1440p30
node tools/midpoint-study/report.mjs live-1-A live-2-B live-3-B live-4-A small-1-A small-2-B small-3-B small-4-A
pwsh -NoProfile -File tools/midpoint-study/live.ps1 stress AB 4K60FPS
node tools/midpoint-study/report.mjs stress-1-A stress-2-B
```

2026-12-23 [结果与局限](frame-pipeline-experiments.md#仅回传插帧与生成轨回显)。本次回放 A 复用已有阶段记录构建 `build/p1-direct/offline`，输入复用 `build/4k-overlap/segment.nv12`。B 构建和隔离补丁重建通过。帧链路、源策略、显示匹配、读回匹配与隔离输出单测通过。4K30、1440p30 各四轮稳态回调匹配通过，独立恢复轮完成。4K60 压力报告生成后因 B 有未匹配回调返回失败。报告中分位数组依次为 P50、P95、P99、最大值，`skipped` 和 `sinceStartUnmatched` 按约 10 秒采样快照求差，固定 PTS 统计另计。B 中生成轨不能沿用 MSE 追加计数判断写入或显示，分别查看 `writes` 和 `display.json`。未完成色彩、全部视频源及跨尺寸回归，保留隔离试验。

### 生成轨调度与兼容性复核

隔离 B 为固定 125 ms，C 为候选。对同一 4K60、4K30 和 1440p30 样片按源时间对齐。记录首帧到首个插帧、回包到解码、超时归因、重复和未匹配时间戳、接纳、双平面读回、回包、实际显示帧间隔和可匹配实显延迟。要求超时稳定减少，检查是否用少接纳、突发写入或增加延迟换取收益。核对首组、慢消费、暂停、seek、跨尺寸切换、断线和关闭。使用独立静态色块样片在回显视频上采样，原帧与插帧中心区域 RGB 各通道均值最大差不超过 3 个 8 位码值，另核对灰阶和源画面。覆盖 BT.709 限范围及全范围、601、RGBA 路径、奇数尺寸、可读跨域和 MSE，受限源不得绕过权限。记录未通过项。性能与兼容性均达到要求后再考虑生产切换。

历史 B/C 通过独立扩展副本选择回显。现有实播脚本共用支持两种格式的开发 Host 和独立测试注册。故障注入默认使用合入版 P，回放 C 前设置 `STUDY_RECOVERY`。保持测试窗口在前台。先准备扩展再运行单测，时间戳回放会提取生成后的取帧函数。

```powershell
$env:STUDY_RECOVERY = 'C'
node tools/midpoint-study/prepare.mjs
Remove-Item Env:STUDY_RECOVERY
node tools/midpoint-study/check.mjs
pwsh -NoProfile -File tools/midpoint-study/live.ps1 test30 CBBC
pwsh -NoProfile -File tools/midpoint-study/live.ps1 test60 BCCB 4K60FPS
pwsh -NoProfile -File tools/midpoint-study/live.ps1 testSmall BCCB direct-ws-1440p30
node tools/midpoint-study/report.mjs test30-1-C test30-2-B test30-3-B test30-4-C
node tools/midpoint-study/report.mjs test60-1-B test60-2-C test60-3-C test60-4-B
node tools/midpoint-study/report.mjs testSmall-1-B testSmall-2-C testSmall-3-C testSmall-4-B
pwsh -NoProfile -File tools/midpoint-study/live.ps1 testReset C -Recovery
node tools/midpoint-study/fixtures.mjs
pwsh -NoProfile -File tools/midpoint-study/live.ps1 testColors C -Compatibility
```

查看 `display.json` 的 `missedGroups` 和 `timeouts`，以后一输入的 PTS 选取超时，写入和回调按自身 PTS 计。边界缺源回调时仅允许同段间隔小于 100 ms 的插值，见 `interpolated`。`leadStudy` 按实测解码时刻计算各档假设预留的迟到数，`downlinkTail` 列出最慢五组。色块检查中 `rgb` 和 `accelerated` 分别指 willReadFrequently 为 true、false 的画布读数。`gpuError` 是后者相对源的最大误差，不能证明使用 GPU。核对所有样片源黑白灰、两类画布原帧与插帧的最大差和时间戳，采样与性能测试分开。

2026-12-23 [复核结果](frame-pipeline-experiments.md#生成轨调度和色彩复核)。源策略、双连接帧流水线、读回与实显匹配、隔离输出和取帧时钟单测通过，补丁可应用，生成脚本语法检查通过。4K30 起播改善。4K60 超时减少，下行 P99、短间隔写入与读回槽忙丢弃增多。1440p30 早期四轮有效，后两次补测未满足前台条件。慢消费、暂停、seek、重配、断线和受限跨域恢复通过。色块 5 项中 4 项通过，奇数尺寸差 6，保留失败。新增低帧率间隔适用范围检查和时钟偏差用例仅做模拟验证，新增色阶与双画布差值核对使用保存的样本，未重复实播。未合入生产。

### 4K60 短缺口与强制 IDR

先在独立构建验证标志协商、短缺口、连续缺口、场景变化、seek、重配和异常恢复。逐组核对 accepted、仅完成头、关键帧类型、重新起解和整段解码逐字节等于编码前 NV12，覆盖真实 4K 动态样本。在同片 4K60FPS.mp4 源 PTS [5.5,14.5) 秒用独立浏览器对照 J 原策略、V 仅移交、R 仅延续、W 组合，镜像顺序重复。检查有效标志、实际关键帧、生成帧大小、编码、TCP 对端窗口限制、Host 写完成及 Chrome 消费、取帧至回包和匹配实显。仅在重复观察到收益、未明显牺牲接纳、配对、读回及回显且恢复和像素验收通过时合入相应改动。否则保留隔离试验。

2026-12-24 [十二轮结果与单独追踪](frame-pipeline-experiments.md#4k60-短缺口与强制-idr)。仅合入 R。计时和故障注入均在独立副本完成。第一批和复核使用相同样片及时间窗，关闭 TCP 计数后反序复核两对。合入时内部握手由 VFGA 更新到 VFGB。外部票据、Origin 校验、消息长度、ACK、输出和组额度保持一致。

- 合入后 windows-dev 配置和 windows-release 构建、check-mvp-policy、check-frame-pipeline（含 check-unified 和 check-gap）、check-4k-readback、check-display-frames、check-pauses、check-frame-input、check-worker-session 和 diff --check 通过。原生三代协商从无许可切换到有许可再切回无许可，冷启动即使带许可仍给 VPS 与 IDR。未协商的 1024 和同时置位 1、1024 均拒绝且无 ACK。独立目录 gap-mixed 用新版 Host 启动 VFGA 试验 Worker，返回 initialization_failed 和 IPC 版本错误。
- 动态 4K60 样本从 10 秒起抽取 21 帧，比较两组各 9 张生成帧，序列 IPIPIPIPI 与 IPPPIPIPP。两种策略编码前 NV12 相同，每组 111,974,400 字节全部与 FFmpeg 整段解码一致，从每个 IDR 独立起解后也逐字节匹配。含连续缺口的禁止延续验证。隔离和合入后的记录在 build/midpoint/reference/pixels-1798117453167、pixels-1798118346564。颜色回归分别在 reference/color-test 和 gap-colors，24 组入口校验，26 张色块最大误差为零，往返 23,003,136 字节一致。
- gapnet-1-R 在计时后阻塞写轨 720 ms，队列峰值 8，恢复消费。暂停清空，seek、重配和主动关闭解码器后重建通过。cold.txt 记录五次关键帧冷启动，断开下行后恢复原源、音频和控件，cleanup.json 的保留原帧数为零。1440p/4K Worker 实测前后 seek、排队重配、下行暂停和两条连接分别断开重启。没有在正式安装目录上重复 Chrome 计时，没有做跨显卡、长时音画或逐帧 Chrome 屏幕像素比对。

复测使用已构建的开发扩展、本地侧车配置、缓存的 SDK、4K60FPS.mp4 和 PresentMon。合入后的 R 直接来自当前源码，J/V 通过省略能力请求复现原编码规则。每次采集用未占用的 Name，离线分析传入同一批按顺序排列的目录名。

~~~powershell
node tools/midpoint-study/prepare-reference.mjs
pwsh -NoProfile -File tools/midpoint-study/build-reference.ps1
pwsh -NoProfile -File tools/midpoint-study/build-reference.ps1 -PlainHost
node tools/midpoint-study/prepare.mjs
node tools/midpoint-study/prepare-pressure.mjs
node tools/midpoint-study/prepare-pauses.mjs
node tools/midpoint-study/prepare-gap.mjs
node tools/midpoint-study/check-reference-pixels.mjs build/native-player/Release/webvfg-native-host.exe
pwsh -NoProfile -File tools/midpoint-study/live.ps1 -Name gap60 -Order JRWVVWRJ -Sample 4K60FPS -GapReference
pwsh -NoProfile -File tools/midpoint-study/live.ps1 -Name gapcheck -Order RJJR -Sample 4K60FPS -GapConfirm
pwsh -NoProfile -File tools/midpoint-study/live.ps1 -Name gapnet -Order R -Sample 4K60FPS -GapRecovery
~~~

~~~powershell
$first = 'gap60-1-J','gap60-2-R','gap60-3-W','gap60-4-V','gap60-5-V','gap60-6-W','gap60-7-R','gap60-8-J'
$second = 'gapcheck-1-R','gapcheck-2-J','gapcheck-3-J','gapcheck-4-R'
$timed = $first + $second
foreach ($step in 'report','pressure','replay-yield','sample-contention') { node "tools/midpoint-study/$step.mjs" @timed }
node tools/midpoint-study/analyze-gap.mjs @first
node tools/midpoint-study/analyze-gap.mjs @second
node tools/midpoint-study/analyze-gap.mjs gapnet-1-R
node tools/midpoint-study/compare-spacing.mjs gap60-1-J gap60-2-R gap60-7-R gap60-8-J
node tools/midpoint-study/compare-spacing.mjs gapcheck-2-J gapcheck-1-R gapcheck-4-R gapcheck-3-J
~~~

### 4K 周期关键帧间隔对照

A 为现行 24 张，B 为候选间隔，其余编码参数、Host 和输入相同。门槛在采集前写定。先离线，离线不过就停止，不启动 Chrome。

1. **像素与恢复。** 同一输入下 A、B 编码前的 NV12 逐字节相同，各自解码后与编码前逐字节相同，并跨过至少一个 A 的周期 IDR。从每个 IDR 独立起解也须一致。首帧、未获许可的断点、连续断点和重配后仍为带参数集的 IDR，获许可的短缺口仍为非关键帧。
2. **连续回放。** 用高、低负载两段 4K60 样片，各按 ABBA 至少四轮。每轮按序接纳并收齐，关键帧数与设定间隔一致。报告码流、NVENC 锁流、Worker 整组、Host 写完成和完整回包的 P50、P95、P99，并单列 A 的周期 IDR 与 B 中同一输入位置的帧。
3. **真实断点回放。** 按既有 Chrome R 轮记录的 PTS、断点位和许可位重放同一源画面，统计周期与强制关键帧、总码流及至少 3 MiB 的包数。
4. **进入实播的门槛。** 第 1 项全部通过。真实断点回放中至少 3 MiB 的包减少不少于 20%。连续回放每一对的 NVENC 锁流 P99 都下降，完整回包 P95、P99 合并后均不上升。
5. **实播。** 仅在过门槛后运行，最少四轮 ABBA，同片同窗口。比较后台读回排队、接纳、配对、下行尾部、匹配实显延迟和超过 30 ms 的显示间隔。合入要求两对的长显示间隔次数或下行 P99 同向改善，接纳、配对和读回排队 P95 没有两对同向的退化。

离线回放没有浏览器读回和硬解，不能据此推断读回排队、配对和实显的变化。编码保持无损时，画质结论只来自逐字节比对。

2026-12-25 [离线结果](frame-pipeline-experiments.md#4k60-周期关键帧间隔)。第 3 项大包减少 14.2%，高负载完整回包 P95 上升 1.00 ms，未过第 4 项门槛，按约定停止。第 1 项只完成编码前哈希和每轮前 32 张的逐字节比对，其余像素与恢复检查及第 5 项实播未做。

### HTTP POST 上行隔离对照

1. 用新的本地浏览器配置，从严格 CSP 页面的扩展隔离世界跨端口上传。核对 HTTP 预检、实际 POST 和逐帧回执，无有效路径或 Origin 的请求应被拒绝。
2. 两种上传用同样的 4K NV12 包大小、相同发送节奏和在途额度。预热后按 WebSocket、POST、POST、WebSocket 运行。比较 30、60 FPS 下的同步提交、提交至 Host 收齐、Host 帧内最大读间隔、回执到 JS、收齐帧数及乱序数。另施加 18 ms 页面同步任务，检查 Host 在任务期间是否继续读入。单在途轮用于判断维持有序交付的成本。
3. 进入生产整合的门槛为两对 60 FPS 忙线程轮的 Host 收齐 P95 和 P99 都下降，收齐帧数无下降，空闲轮 Host 收齐 P95 不恶化超过 1 ms。若多在途的 POST 发生乱序，必须先实现有界重排并复测，才能把结果用作生产选型依据。

本试验只评估浏览器到回环接收器的上传。源视频取帧、真实 NVENC、实显、生产会话授权与断线恢复另行验收。

2026-12-25 [隔离结果与复跑命令](frame-pipeline-experiments.md#http-post-上传与-websocket-续写)。跨端口上传、预检复用和首包字节检查通过。4K60 忙线程四额度轮收齐 711 / 533 帧，空闲 P95 超出容差，忙线程 Host 收齐 P99 两对方向不一致。HTTP 204 回执头对照仍少收帧，未进入生产整合。Blob 长轮请求失败，未取得可比数据。

### 4K60 轻量移交复核

轻量复核采用四个独立 Chrome 进程 J V V J，严格 CSP、同片 4K60FPS.mp4、源 PTS [5.5,14.5) 秒和同一诊断 Host。确认无 GC_OBJECT_DUMP_STATISTICS，逐包核对移交、直收和 ACK，按 J1/V2 与 J4/V3 两对比较。分列 MajorGC、随后 20 ms 内清扫和 JS 回调的交集并集，检查长停顿、下行最慢 1% 的写完成、接收窗口限制、拥塞、重传与页面交付。只在两对均有可重复的端到端收益且接纳、配对、读回、下行尾部和实显无明显回退时考虑采用。未满足时保留隔离版本。检查异常、慢消费者、seek、重配和断线释放。

首批接纳与配对上升、读回 P95 同时上升，追加反序 V J J V 验证。沿用同一隔离扩展和时间窗，使用现有生产 Host，仅保留媒体、GPU 和时钟标记。独立报告两批配对，检查读回、回包尾部、超时与实显是否有重复回退，不混合跟踪配置做分位数对照。

2026-12-24 [八轮结果](frame-pipeline-experiments.md#4k60-轻量回包移交与下行窗口)。沿用本机已准备的 production、pressure-J、pressure-measure.mjs、已注册开发配置对应的 Host 文本配置、Release Worker 和 PresentMon。以下是本次构建和采集命令。live.ps1 需要新的 Name，使用独立浏览器目录并临时注册测试 Host。

~~~powershell
cmake --preset windows-dev -B build/midpoint/light-host -DWEBVFG_HOST_BUFFER_STUDY=ON -DWEBVFG_PREPARE_VFX_RUNTIME=OFF
cmake --build build/midpoint/light-host --config Release --target webvfg-native-host
Copy-Item -LiteralPath build/native-player/Release/webvfg-native-host.txt -Destination build/midpoint/light-host/Release/webvfg-native-host.txt
node tools/midpoint-study/prepare-pauses.mjs
node tools/midpoint-study/check-pauses.mjs
pwsh -NoProfile -File tools/midpoint-study/live.ps1 -Name light60 -Order JVVJ -Sample 4K60FPS -LightTrace
pwsh -NoProfile -File tools/midpoint-study/live.ps1 -Name confirm60 -Order VJJV -Sample 4K60FPS -MediaOnly
~~~

复用保存的八轮实播数据时，只需离线执行以下命令。compare-spacing 的参数按对照、候选、候选、对照排列。

~~~powershell
$light = 'light60-1-J','light60-2-V','light60-3-V','light60-4-J'
$confirm = 'confirm60-1-V','confirm60-2-J','confirm60-3-J','confirm60-4-V'
$runs = $light + $confirm
node tools/midpoint-study/report.mjs @runs
node tools/midpoint-study/pressure.mjs @runs
node tools/midpoint-study/replay-yield.mjs @runs
node tools/midpoint-study/sample-contention.mjs @runs
node tools/midpoint-study/analyze-light.mjs @light
node tools/midpoint-study/compare-transfer.mjs @light
node tools/midpoint-study/compare-transfer.mjs @confirm
node tools/midpoint-study/compare-spacing.mjs @light
node tools/midpoint-study/compare-spacing.mjs confirm60-2-J confirm60-1-V confirm60-4-V confirm60-3-J
~~~

两批实播均完成，临时注册已清理。八轮均核对原视频、音频及控件恢复。隔离夹具覆盖控制版和移交版、忽略 transfer、分离后异常重配、ACK、完整负载、帧序、seek 及写轨未完成时断线释放。check-frame-pipeline、check-mvp-policy、check-4k-readback、check-display-frames 和 git diff --check 均通过。未做真实断网、跨设备或长时内存验证。诊断轮 TCP 计数与写耗时重叠，生产 Host 复核不采集这些计数。

### 4K60 周期性长停顿追踪

复核原八轮扣除同步组包和发送后剩余至少 6 ms 的分块停顿。旧记录无主线程任务和 V8 明细。先离线验证完整包头、负载范围、转移与忽略选项、异常清理和帧序，再在一次独立 Chrome 追踪内对同片 4K60FPS.mp4 的 [5.5,14.5) 秒做原版和移交缓冲区对照。分开记录前后时间窗、显示、接纳、生成回包、ACK、写轨及恢复。按帧序、长度、Host 分块前字节和时间关联网络分片，识别渲染线程与网络线程的 Mojo 任务投递、排队、执行及 Host 续收。对 V8 和嵌套阶段取时间交集的并集，禁止累计重复计算。无法唯一归属的样本另列。

必须确认实际移交、有效载荷一致、无丢失与资源泄漏，且长停顿改善能转化为接纳、完整回包或显示的明确收益，才考虑合入。单个窗口的小幅差值仅作线索。保留慢消费者、seek、重配、断线及恢复检查，若无明确收益则保留生产逻辑。

2026-12-24 [单次 Chrome 追踪和隔离 A/B 结果](frame-pipeline-experiments.md#4k60-周期性长停顿与回包移交)。使用已有 production、pressure-J、pressure-measure.mjs 和历史八轮数据。以下只做本机离线复核。split 以流式两遍读取原始轨迹，写入 J 和 V 子目录。按顺序运行，避免同时覆写分析文件。

~~~powershell
node tools/midpoint-study/prepare-pauses.mjs
node tools/midpoint-study/check-pauses.mjs
$runs = 'pause60-1-J/J','pause60-1-J/V'
node tools/midpoint-study/split-pauses.mjs pause60-1-J
node tools/midpoint-study/report.mjs @runs
node tools/midpoint-study/pressure.mjs @runs
node tools/midpoint-study/replay-yield.mjs @runs
node tools/midpoint-study/sample-contention.mjs @runs
node tools/midpoint-study/analyze-pauses.mjs @runs
node tools/midpoint-study/compare-spacing.mjs @runs
~~~

本次另执行一次 live.ps1 -Name pause60 -Order J -Sample 4K60FPS -PauseTrace，同一追踪中先 J 后 V。临时注册已清理，原视频、音频和控件恢复。隔离夹具验证包头后非零偏移、完整负载、忽略选项、转移后异常重配、ACK、写轨顺序、seek 和释放。生产检查 check-frame-pipeline、check-mvp-policy、check-4k-readback、check-display-frames 均通过，包含慢消费者、重配、断线清理和生成轨恢复。未对移交版做独立多轮轻量实播、全格式兼容、长时间内存或断网恢复实测。含对象统计的轨迹仅作机制诊断。

### 4K60 首块与选择性让行

以 pressure60 四轮筛选，冻结规则后用 handoff60 四轮复核，同片源 PTS [5.5,14.5) 秒及 [11.3,11.8) 秒。两批各自分列生产 J 与历史候选。按 Host 的单调时钟重建首块、前包结束及挂读时间，保留 send 返回前的首块，避免重叠时间重复计算。按包内字节位置核算至少 2 ms 的分块间隔，同包与后包同步区间分开。验证分解闭合及接纳、回包、直收匹配。

GPU 以相邻源输出通知间隔超过 25 ms 且未被选中作为事后目标，比较全让行和可在提交前计算的规则，报告命中率、独立目标覆盖、误报、替换风险和读回完成代价。两项均检查固定事件回放的偏差和收益上限。只有在独立样本显示稳定净收益空间、且必须验证真实调度反馈时才重采 Chrome。合入还需同条件实播保证接纳、配对、完整回包和匹配实显，并验证慢消费者、seek、重配、断线和额度恢复。

2026-12-24 [隔离结果](frame-pipeline-experiments.md#4k60-首块与选择性让行)。复用已有 build/midpoint/production 及两批本机录制文件。准备脚本会检查生产副本与扩展一致，只写隔离文件。以下步骤不会打开 Chrome。

~~~powershell
node tools/midpoint-study/prepare-contention.mjs
node tools/midpoint-study/check-contention.mjs
$screen = 'pressure60-1-J','pressure60-2-K','pressure60-3-K','pressure60-4-J'
$verify = 'handoff60-1-J','handoff60-2-T','handoff60-3-T','handoff60-4-J'
$runs = $screen + $verify
node tools/midpoint-study/pressure.mjs @runs
node tools/midpoint-study/replay-yield.mjs @runs
node tools/midpoint-study/sample-contention.mjs @runs
node tools/midpoint-study/replay-contention.mjs @screen
node tools/midpoint-study/replay-contention.mjs @verify
node tools/midpoint-study/replay-contention.mjs @runs
~~~

每轮目录下 contention.json 为逐包与读回决策状态、事后标签，contention-ab.json 为全窗、上行慢包、局部窗口和隔离模型结果。最后三条输出按批及按原版别汇总，分位数组为 P50、P95、P99、最大值。R/G 的页面副本与模型共用 contention-rules.mjs。脚本读取已发帧的观测，不推断未发帧的读回服务时间。

两批共 3514 组，时长分解闭合。J/R/G 隔离检查通过，覆盖 4K30/60 水位、8/16 ms 截止、ACK 唤醒、上一张完成后短等、最新待取帧替换、seek、重配和断线。另通过 check-handoff、生产 check-frame-pipeline、check-mvp-policy、check-4k-readback 和 check-display-frames，覆盖像素、额度、慢写轨及恢复。未改生产或 Host，未新增 Chrome 实播，未测实际吞吐、显示变化和物理解码引擎状态。

### 4K60 前包续传与已完成槽复用

先用 pressure60 四轮按组交叉核对前包水位、接收分块间隔与后包组包和发送的交集。固定线程时间线，分别估算短等能覆盖的续传时间、待取帧替换风险、提前释放槽可用的后台空闲和可能撞上的源解码通知。对照同线程连续读回和有间歇的样本。仅将能改变实际排队且不明显增加等待的版本送入定向交错实播。实播固定样片 4K60FPS.mp4、源 PTS [5.5,14.5) 秒，并复核 [11.3,11.8) 秒及其余区间。

检查双槽字节一致、慢消费者、帧序、ACK、当前包在发送期间的独占、回包额度、超时、seek、重配、断线和失败清理。比较从源回调到读完、Host 收齐和完整回包的尾部，同时记录 GPU 源输出间隔、渲染选帧、接纳、原插配对、写轨、时钟偏差和显示。只减少交叠、提前开始下一张或减少某个阶段的单项计时不足以合入。

对 GPU 让行方案用同一轨迹估计单次推迟的代价，检查未选中的慢源输出之前有多少次连续后台读回可以打断。保留原始双平面时长并计入等待期间的新回调。若大量推迟却很少覆盖漏选场景，停止在离线阶段。

2026-12-24 [结果与指标](frame-pipeline-experiments.md#4k60-前包续传与槽复用)。用下一节相同的 production 和 unified-measure 副本，以下命令只重建隔离扩展并分析本机已有记录。

~~~powershell
node tools/midpoint-study/prepare-pressure.mjs
node tools/midpoint-study/prepare-handoff.mjs
node tools/midpoint-study/check-handoff.mjs
node tools/midpoint-study/handoff.mjs pressure60-1-J pressure60-2-K pressure60-3-K pressure60-4-J
$runs = 'handoff60-1-J','handoff60-2-T','handoff60-3-T','handoff60-4-J'
node tools/midpoint-study/report.mjs @runs
node tools/midpoint-study/pressure.mjs @runs
node tools/midpoint-study/handoff.mjs @runs
node tools/midpoint-study/replay-yield.mjs @runs
node tools/midpoint-study/compare-spacing.mjs @runs
~~~

仅需重采时运行 `pwsh -NoProfile -File tools/midpoint-study/live.ps1 -Name handoffNext -Order JTTJ -Sample 4K60FPS` 并改用对应目录。handoff.json 保存相邻包组包和发送与前包分块停顿的交集及提前复用时刻，yield.json 保存固定时间线下的 GPU 让行估算和待取帧观测。先生成 pressure.json 再运行 replay-yield。T 单独记录组包起点，计时将组包结束至 send 开始之间的处理分列。J 由发送结束倒扣两段用时估算组包起点，包含小量打头和计时误差。

J/M/F/T 的 4K30 和 4K60 隔离检查通过，包括水位与截止、乱序完成、在 send 内改写已释放槽后的包内容、最新帧替换、接纳额度、seek、尺寸重配、断线及发送抛错。生产 check-frame-pipeline、check-mvp-policy、check-4k-readback 和 check-display-frames 及 J/K 的 check-pressure 均通过，覆盖慢写轨、回显额度及恢复。实播仅比较 4K60 的 J/T，四轮均恢复原画面，确认测试专用注册已清理。未分别实播 M/F，未测长时音画漂移或其他硬件。

### 4K60 上行与源回调覆盖

同片同机对齐 [5.5, 14.5) 秒 540 个源时间戳，另看 [11.3, 11.8) 秒的 30 个时间戳。用源解码、渲染选择、源回调、实际取帧和已发送集合区分损失。逐组核对共享直收、ACK 和结果顺序。分列槽等待、前一次读回占用、两平面耗时、完成后等队头、显式让行、组包、发送、前包未收齐和本包剩余时间。禁止把 ACK 或收齐时刻换算成实测字节水位。

在隔离副本回放 8 ms 封顶、第二槽短等与降低轮询频率。计入前移或后移的等待，使用相同源 PTS，比较任务数、发送时刻、积压风险和回包。只有存在实际优化空间且必须确认浏览器反馈时才交错实播，同时测量字节水位、Host 分块、源覆盖、读回、回包 P99、写轨和显示。仅模型指标下降、接纳或实显持续退化时不合入。确认过期、慢消费、seek、重配和断线后清理。

2026-12-24 [实测结果](frame-pipeline-experiments.md#4k60-上行积压双槽排队和源覆盖)。J/K 各两轮，计时修改只在隔离副本中，未采用调度变更。用已构建的开发扩展和 prepare.mjs 生成的 production、unified-measure.mjs 与 display.mjs。以下命令复用 build/midpoint 中的本机样本，不启动浏览器。

~~~powershell
node tools/midpoint-study/prepare-pressure.mjs
node tools/midpoint-study/check-pressure.mjs
node tools/midpoint-study/replay-pressure.mjs spacing60-1-U spacing60-2-S spacing60-3-S spacing60-4-U
node tools/midpoint-study/pressure.mjs spacing60-1-U spacing60-2-S spacing60-3-S spacing60-4-U
node tools/midpoint-study/report.mjs pressure60-1-J pressure60-2-K pressure60-3-K pressure60-4-J
node tools/midpoint-study/pressure.mjs pressure60-1-J pressure60-2-K pressure60-3-K pressure60-4-J
node tools/midpoint-study/compare-spacing.mjs pressure60-1-J pressure60-2-K pressure60-3-K pressure60-4-J
~~~

如需新实播，先准备隔离副本，再用 `pwsh -NoProfile -File tools/midpoint-study/live.ps1 -Name pressureNext -Order JKKJ -Sample 4K60FPS`，最后三条命令的目录前缀相应替换。pressure-measure 只在测试进程启用 WEBVFG_UPLINK_TRACE_SOCKET_READS。pressure.json 分开保存全窗、局部窗口、逐帧和逐组记录，分位数组为 P50、P95、P99、最大值。旧记录没有采样的字节量和分块时间保持未知。pressure-replay.json 是定时器模型，第二槽短等模型为 pressure.json 中的 delay4。跨进程首块时间保留负值，首块可能在页面发送调用返回前完成。分块间隔只统计至少 2 ms 的项。源输出通知间隔与 Raster 重叠仅代表 GPU 进程线程上的时间相交。

隔离检查覆盖 4K30/60 水位、ACK 提前唤醒、等待截止、乱序读回、跳转及断线。另执行生产帧流水线、源策略、读回与显示映射回归。未增加新的驻留队列或扩展权限，未更改正式注册。未测其他设备、长时播放或实际硬件解码引擎忙闲。

### 4K60 写入时刻与间隔

沿用同片源 PTS [5.5, 14.5) 秒。按同一组拆分取帧到读回、上行与接纳、生成和编码、回包、解码、写轨及显示。追踪区分提交时正在执行和之后启动的读回，并核对双平面和回调恢复。用保留的实际到达和解码时刻先隔离回放现行调度、提前写入及缺口平滑，逐组验证输出顺序、解码超时、最短间隔、峰值额度和引用清理。对照 4K30 与低分辨率，禁止使用未来帧决定当前写入。

离线仅筛选。候选需同时缩短写轨偏差和间隔长尾，才考虑同机隔离交错实播。以原媒体时钟偏差、Windows 显示间隔 P95/P99、唯一匹配实显延迟和覆盖率为准，另列最大值、接纳、连续帧对、显示事件率、读回、回包、解码和超时。不得靠降低吞吐、增加持续跳帧、连写或失配换收益。无可复核的改善则保留原调度。

2026-12-24 [实测与取舍](frame-pipeline-experiments.md#4k60-提前写轨与缺口平滑)。四轮隔离实播采用 U S S U，合入后 U 指新生产版。prepare-spacing 从当前构建还原 N（本次原 U）与仅提前的 early，均位于 build/midpoint。N 与实播对照的脚本哈希一致，新生产脚本及开发构建与实播 S 一致。两端均为 VFGA 单路生成轨，无需历史 Host。新采集使用新报告前缀和 N U U N 顺序。

~~~powershell
cmake --preset windows-dev
cmake --build --preset windows-release
node tools/midpoint-study/prepare.mjs
node tools/midpoint-study/prepare-spacing.mjs
node tools/midpoint-study/replay-spacing.mjs merged60-2-P merged60-3-P paced60-2-D paced60-5-D paced30-2-D quick1080-1-U
node tools/midpoint-study/report.mjs spacing60-1-U spacing60-2-S spacing60-3-S spacing60-4-U
node tools/midpoint-study/compare-spacing.mjs spacing60-1-U spacing60-2-S spacing60-3-S spacing60-4-U
~~~

上述回放及报告需要本机留存的原始记录。只在需要重新实播时运行 `pwsh -NoProfile -File tools/midpoint-study/live.ps1 -Name newSpacing -Order NUUN -Sample 4K60FPS`，再将报告命令的目录参数改成对应四轮。stages.json 保存逐组时序、最慢 1% 的回包及插帧就绪明细、写入间隔和重叠估算，display.json 保留回调与独立显示证据，分位数组依次是 P50、P95、P99、最大值。compare-spacing 只比较共同样本，列出 P50、P95、P99。固定 PTS 窗口用 missedGroups，快照差 skipped 另含窗口外的样本。

构建与上述历史回放通过。另用此次四轮记录复跑离线调度器，固定到包和解码输出时，提前加平滑的写入间隔 P95 均下降。通过 check-mvp-policy、check-frame-pipeline、check-display-frames、check-4k-readback、midpoint-study/check 和 check-clock。新增 4K60 首次预热、逐步提前、单组上限、原截止前迟到插帧仍写出、下一张目标预留、重置清理、显示 P99 与双平面时间戳检查。30 分钟虚拟时钟为 1080p60，未测真实长时漂移或其他驱动。

### 解码完成时间与读回竞争

用生产 A 对照仅回传插帧的 D，另以 D/E 分离短暂让出读回的影响。相同源区间和环境交错复测 4K30、4K60，1440p30 检查轻负载。比较接纳、连续帧对、读回排队与双平面耗时、回包、首帧等待、写入突发、超时、回调、相对原音频的预期画面延迟与可匹配实显。核对全量可匹配插帧提交到输出间的同线程 Raster 读回，区分提交前已开始和提交后才开始的任务。4K60 按相对生产的收益判断，120 fps 不作为门槛。仅在实播有可重复收益且没有明确的兼容性和恢复回退时采用。保留上节色差与慢消费、seek、重配、断线、清理要求。

合入后用同一生产 Host 验证未指定输出的旧客户端和生成轨。检查 4K 与 1440p 的新配置、首组空载荷、后续解码、帧顺序、跨代清理、未支持格式回退、失去生成轨时原画面和完整回显恢复。使用同一条双槽取帧链路，确认正常关闭后未保留原始帧。只将生成轨用于验证过的 BT.709 限范围 NV12 高分辨率场景，其他输入继续用完整回显。对非法输入，正常读取的客户端应先收到 `invalid_frame`，上行不应收到接纳，慢消费者仍受两秒关闭上限约束。

2026-12-23 [第三轮结果](frame-pipeline-experiments.md#按解码完成时间调度与合入复测)采用 D，未采用 E。合入版 P 与完整 A 共用新版 Host。P 在 4K60 两轮稳态的 724 个双帧组中跳过 2 张插帧，未匹配回调为零。4K30 慢写、暂停、seek、同尺寸重配、生成轨失败回退及断线恢复通过。本机 Host 通过三代切换测试，完整回显按旧客户端省略输出字段。分片短包用例早期有超时，后续 1440p 非法输入稳定复现下行未收到错误消息就断开。Host 在错误发送完成后改用 WebSocket 关闭握手。两种输出均先收到错误、无接纳并以 1011 关闭。未回复关闭帧的客户端在两秒上限后断开，重启和格式切换通过。后续布局过滤、seek 后延迟重试只做离线验证。P 尚未实播复核 1440p、色块矩阵、跨尺寸、长时间漂移及其他设备。

Windows 开发配置与 Release 构建通过。下列离线检查通过，含历史基线解包后补丁预检、调度器首次解码排除和迟到样本、源门槛、双连接、窗口恢复、读回和实显匹配。合入版另测 Worker 的 NV12/RGBA 交替、重配和重连，完整回显色条 24 组入口哈希一致，26 张共 23,003,136 字节无损回读。1440p BT.709 限范围 NV12 静态色条输入 16 张，第一组仅返回头，其后 15 张插帧共 82,944,000 字节经 FFmpeg 解码与编码前逐字节一致，色块中心最大误差 0。两次通过。另发一组刷新开发版参考文件，入口哈希共 17 组。结果见 `build/midpoint/production4-colors` 和 `build/midpoint/generated{4,5}-colors`。这项检查不覆盖 Chrome 原帧和解码帧的最终合成。

开发构建完成后，下列检查无需 Chrome。历史隔离版本依赖本地 Git 对象 264b902。

~~~powershell
node tools/check-mvp-policy.mjs
node tools/check-frame-pipeline.mjs
node tools/check-worker-session.mjs build/native-player/Release/webvfg-native-host.exe
$ffmpeg = 'build/sdk-cache/ffmpeg/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v7.1.exe'
node tools/check-native-colors.mjs build/midpoint/verify-complete $ffmpeg
node tools/check-native-colors.mjs build/midpoint/verify-generated $ffmpeg --midpoint
node tools/check-frame-input.mjs
node tools/check-4k-readback.mjs
node tools/check-display-frames.mjs
node tools/midpoint-study/prepare.mjs
node tools/midpoint-study/check.mjs
~~~

按需实播时使用新的目录前缀。A 禁用生成轨请求，P 使用开发构建的完整选择逻辑。B 至 E 来自历史基线和隔离注入。运行报告复算只读取本地记录，不启动 Chrome。

~~~powershell
pwsh -NoProfile -File tools/midpoint-study/live.ps1 verify60 ADEEDA 4K60FPS
pwsh -NoProfile -File tools/midpoint-study/live.ps1 verify30 ADDA 4K30FPS
pwsh -NoProfile -File tools/midpoint-study/live.ps1 verifySmall ADDA direct-ws-1440p30
pwsh -NoProfile -File tools/midpoint-study/live.ps1 verifyMerged APPA 4K60FPS
node tools/midpoint-study/report.mjs verifyMerged-1-A verifyMerged-2-P verifyMerged-3-P verifyMerged-4-A
pwsh -NoProfile -File tools/midpoint-study/live.ps1 verifyReset P -Recovery
node tools/midpoint-study/fixtures.mjs
pwsh -NoProfile -File tools/midpoint-study/live.ps1 verifyColors P -Compatibility
~~~

## 直收后的接纳与回包长尾

4K 第 10 至 11 秒定向追踪先核对排队中前一任务占用的时间，再分两次读取统计 GPU 进程线程 CPU 时间和墙钟时间。用相同样片、双槽、共享槽直收和相同源 PTS 比较原样追加与有界错开追加。另保留 Host 全部工作，仅在回显端停止追加用于归因。检查实际触发、帧序、接纳、回包、追加、等待和 Windows 显示，分轮核对同方向收益。无回显的对照不参与产品性能排序。只在稳定改善且没有下游退化时才考虑合入，并补做恢复回归。

2026-12-23 [一次 Chrome 定向追踪](frame-pipeline-experiments.md#4k30-后台读回与增强解码竞争)按 ABCCBA 重载六轮。A/B 各 538 组，C 在 [8.5, 14.5) 秒共 360 组，均核对 NV12、直收、包序、ACK 与回包。A/B 还检查追加组、tick 和 Windows 显示。每轮结束核对前台窗口，最后通过弹窗关闭增强，确认原地址、音频和控件恢复。未测 4K60、面板光学延迟或驱动内部栅栏。未合入候选，未另测候选慢消费者、seek、重配和断线。工具回归通过以下命令及 `node tools/check-frame-pipeline.mjs`、`node tools/check-mvp-policy.mjs`、`node tools/check-display-frames.mjs` 和 `git diff --check`。重算此前八轮，原有全部组数、画面数、分段分位数、等待与显示汇总保持一致。

```powershell
node tools/check-4k-readback.mjs
node tools/analyze-4k-pipeline.mjs build/p0-read/live/A1 build/p0-read/live/A6
node tools/analyze-4k-pipeline.mjs build/p0-read/live/B2 build/p0-read/live/B5
node tools/analyze-4k-pipeline.mjs --receive-only build/p0-read/live/C3 build/p0-read/live/C4
```

本机 `build/p0-read/live/trace.json` 按六个页面标记拆分，`split.cjs` 生成各目录的 `mse-trace.json` 与同级日志。`compare.mjs`、`loads.cjs`、`budget.cjs` 依次复算引擎计数与配对显示、前序码量、固定时序预算。`--receive-only` 仅适用本次从 7.5 秒起停止追加的隔离报告，排空后要求没有增强解码输出和对应追加记录。工具按前后时间及线程验证嵌套关系，拒绝重复时间戳及非双平面任务，码量匹配歧义时不计该次字节数。`planeOther` 是两次墙钟耗时减线程 CPU 的差，不能当作精确的设备执行时间。

2026-12-23 [4K30 分段复核与三项隔离对照](frame-pipeline-experiments.md#4k30-读回重叠播放预留与下行长尾)未改生产。以下命令只读已有本地样片报告，按是否开启追踪分批输出 JSON。只保留以 `-A` 结尾的四个目录可单查现行版本。每轮需 `run.json`，追踪轮另需 `mse-trace.json`。`webvfg-display-clock` 还需目录内 PresentMon v1 格式 `present.csv` 与目录同级同名 `.log`，拒绝丢事件和播放重置。`webvfg-mse-clock` 不用于 Windows 显示关联。

```powershell
node tools/analyze-4k-pipeline.mjs build/ack-live/live-1-A build/ack-live/live-2-B build/ack-live/live-3-B build/ack-live/live-4-A build/ack-live/plain-1-B build/ack-live/plain-2-A build/ack-live/plain-3-A build/ack-live/plain-4-B
node tools/check-display-frames.mjs build/screen-probe2 build/screen-ab build/screen-load
```

八轮共 2,141 组，按旧报告逐组复算读回、组包、同步发送、回包、追加与 1,266 张唯一匹配显示的 P50、P95、P99、最大值，误差均在 0.001 ms 内。通过 4K 合成匹配和错尺寸拒绝、九轮历史 720p 显示关联、`node --check tools/analyze-4k-pipeline.mjs`、`node tools/check-frame-pipeline.mjs`、`node tools/check-mvp-policy.mjs`、`node tools/check-display-frames.mjs` 与 `git diff --check`。隔离 Release Host 已构建并用真实 GPU 回放。未新增 Chrome 测量，未对未采用的候选实测 Chrome 背压、seek、重配、断线恢复或显示。

4K 阶段归因沿用八轮 Chrome 报告中的同一源 PTS 窗口，分列追踪与普通轮。按组复算开始发送至完整回包，以及从源回调到追加和显示的时间。分开报告最慢 1% 的实际阶段用时与总体分位数。固定已记录输入做隔离 A/B，注明哪些排队、字节水位、解码与呈现无法由记录重建。回放需校验基线和帧序，等待不足、额外丢弃、跨轮结果不一致或收益仅有模型推算时不改生产。仅在候选通过筛选且需实际调度确认时补测 Chrome。

2026-12-23 [Chrome 八轮实播](frame-pipeline-experiments.md#4k30-chrome-发送调度实播复核)后撤回低积压 ACK 让行。新增 4K 低于 128 KiB 一字节时连续发送两帧、顺序归还两份额度的检查。回退后开发扩展 15 个文件均与实播 A 相同。通过 `cmake --preset windows-dev`、`cmake --build --preset windows-release`、`node tools/check-frame-pipeline.mjs`、`node tools/check-mvp-policy.mjs`、`node tools/check-display-frames.mjs` 和 `git diff --check`。

本机 `build/ack-live/` 保存 A、B 扩展副本、哈希、测试脚本和原始报告。基于 `tools/measure-uplink.mjs` 选择副本，追踪轮用 PresentMon v1 与 Chrome 时钟标记对齐，匹配器仅把增强尺寸从 720p 调为 4K。无追踪轮使用默认 v2。复测用新前缀执行 `pwsh -NoProfile -File build/ack-live/run.ps1 retryTrace ABBA 1` 和 `pwsh -NoProfile -File build/ack-live/run.ps1 retryPlain BAAB 0`。对原始报告运行同目录的 `inspect.mjs`，参数为各轮子目录名，再运行 `node build/ack-live/summary.cjs live plain` 和 `node build/ack-live/paired.cjs`。普通轮另用仓库 `tools/summarize-uplink.mjs` 汇总。测试仅覆盖本地样片和本机显示配置。

Chrome 实播复核只改变组包前的 ACK 让行，以同一 4K30 样片、双槽、直收 Host、注册上传和相同播放设置交错 A/B。A 关闭此项，B 为当前版本。按源 PTS 取相同区间，检查触发次数、发送及源回调到 ACK、完整回包、收到到追加完成、源回调至显示、显示间隔和丢帧。Windows 显示以增强视频 tick 与 PresentMon 唯一匹配的事件为准，另列预计呈现。只有 ACK 或端到端收益可复现，且回包 P99、追加和显示没有明显回退才保留。否则仅撤回这次让行，保留双槽、原有两档水位及直收。

4K 低积压发送调度按正反序复测，核对从源回调开始的耗时，防止把等待移到计时范围外。ACK P95 需多批下降，完整回包 P95/P99 无超出基线波动的持续退化，帧序、接纳和追加无损。检查提前收到 ACK、没有 ACK、队列积压、双槽乱序、过期、seek、重配及断开的唤醒和清理。保留原有两档字节水位与等待预算。

以当前直收为基线。组包核对随机字节、特殊位型、首尾边界、非对齐和帧头，按同一输入交错比较 720p、1440p、4K 的同步复制，再单独用页面脚本回放评估发送让行。仅在复制收益可重复、没有额外丢帧或显著延迟回退时采用。下行比较初期与稳态，沿用下行背压验收，另核对异步带负载客户端和 4K，收益仅见于一种客户端时不合入。所有候选先离线测试，入选后再跑相应生产回归。

2026-12-23 [正反序复核](frame-pipeline-experiments.md#同步组包发送让行与首次积压复核)后仅采用低积压单组在途的让行。三批 4K30 共 4,800 组，逐组接纳、回包序号、张数、tick、模拟追加和最终额度归零通过。组包边界检查六份脚本各 130 例通过。隔离 Host Release 构建通过，四批 5,760 组核对同批输入哈希、逐组码量和返回顺序。未替换生产 Host。

本机隔离夹具和二进制保留在构建目录，命令从仓库根目录运行。复测时每批用新目录名，避免混入旧报告。

- 页面用 `pwsh -NoProfile -File build/p1-opt/pages.ps1 retry1 AIIA 12`，另跑 `retry2 IAAI 12` 和 `retry3 AIIA 16`。运行 `node build/p1-opt/summary.cjs retry1 retry2 retry3` 和 `node build/p1-opt/page-check.cjs retry1 retry2 retry3`。A 和 I 分别使用本机保留的改动前后脚本。字节检查用 `node build/p1-opt/bytes.cjs`。
- Host 用 `pwsh -NoProfile -File build/p1-opt/run.ps1 retry4 BDDB 360 plain 1440`，另跑反序 DBBD 和 2160 高度 BDDB。带负载复核用 `pwsh -NoProfile -File build/p1-opt/net.ps1 retry7 BDDB 360 50 1440`。分别用同目录的 `check.cjs` 与 `net.cjs` 汇总。

合入后 `node tools/check-frame-pipeline.mjs`、`node tools/check-mvp-policy.mjs` 和 `cmake --preset windows-dev` 通过。覆盖 ACK 提前唤醒、无 ACK 定时重查、旧回包未到、慢追加、过期复用、seek、断线及原有双槽乱序和重配。开发扩展脚本与源码逐字节一致。未启动 Chrome，真实读回、浏览器定时器、MSE 解码、合成与原画面恢复未实测。

用同一 Worker、输入、帧率和额度反序复测，TCP 诊断与普通轮分开。逐组核对 ACK、返回张数、长度和实际发送速率。按单调时钟统计 4K 超过 33 ms 的 ACK 与同步发送重叠时长，检查接纳 P95 和排除重叠后的剩余时间，再用限制追帧及独立异步客户端复核。1440p 分开统计预热、首个下行深度达到二前后和全稳态，核对超过 40 ms 的回包是否伴随写入等待及接收窗口限制。候选沿用[下行背压验收](#4k30-客户端调度与下行背压)，保留未通过项。

2026-12-23 完成[长尾对照](frame-pipeline-experiments.md#直收后两处长尾的归因)。沿用[下行背压复测](#4k30-客户端调度与下行背压)的页面额度、输入复用和独立下行。默认 `tools/measure-frame-stages.mjs` 追帧间隔下限仍为半个源帧周期。另在单独进程设 `WEBVFG_REPLAY_MIN_INTERVAL_MS=26`，将计划发送时刻锚定到起点并限制追帧，检查报告中的 `sentFps` 和 `cadence`。实际间隔还包括准备输入的时间。该开关只影响离线工具。两种节奏分开报告。

TCP 轮运行 `node tools/summarize-replay-tcp.mjs DIR`。`transport.json` 中 `sendToAdmission` 计发送到入槽，`ackOutsideSend` 是接纳到回调扣除同步发送重叠后的剩余时长。`tails` 给出首次下行深度达到二的组号、超过 33 ms 的 ACK 和超过 40 ms 的回包及其相关等待次数。阈值用于复查本次两类慢组。8 轮共 2160 条稳态记录重算通过，旧字段逐条一致，接纳与 ACK 时段之和与单调时钟总长一致。4 轮反序候选的新增间隔及慢 ACK 计数经逐组复算一致。

两版 Host、隔离候选的 Node 和 .NET 回放均按序完成，300 或 360 组分别返回 599 或 719 张，各批逐组输出长度一致。异步读取每次最多 64 KiB，带负载轮仅在非末块模拟处理。跨客户端收益未通过，候选留在构建目录中，未对候选做慢消费者、跳转、重配或断线发行验收。本次没有实测 Chrome 和屏幕呈现。

## WebSocket 直收与背压下的读回

用相同 NV12 样片和 CUDA 直传版 Worker 离线比较改动前后的 Host。统计直收与缓冲组数、接纳、复制、ACK、回包及输入缓冲容量。核对正常及跨分片的帧头、像素、消息结束、非法长度、半包断线、控制屏障、槽复用、慢下行和恢复。接纳前不能发布半帧或发 ACK，所有交付按序，直收和缓冲的像素相同。

页面用同一回调时间线模拟 ACK、回显追加和 WebSocket 字节积压，核对实际发起的读回数、丢弃、解阻后 PTS、过期、跳转、重配、断开与资源释放。无积压时保留两次并行读回和原有帧序。协议、授权及原画面恢复保持不变。离线计时不代表 Chrome 实显。

2026-12-23 通过 `cmake --preset windows-dev`、`cmake --build --preset windows-release`、`node tools/check-mvp-policy.mjs` 和 `node tools/check-frame-pipeline.mjs`。页面覆盖双槽乱序完成、接纳和追加额度、字节积压无新回调时重试、过期、seek、重配和断线。离线 [A/B 结果和长尾](frame-pipeline-experiments.md#websocket-直收与读回背压) 使用下节同一注册版 Worker，按下节离线环境运行 `tools/measure-frame-stages.mjs`，分别指定改动前后 Host，每轮 300 组。诊断版开启 `WEBVFG_HOST_BUFFER_STUDY`，按 `hostTrace[].directInput` 区分直收和复制。没有该字段的旧版不按零耗时推断路径。

- `node tools/check-frame-input.mjs` 通过。帧头跨分片、后续像素分片、空 FIN、少一字节、多一字节、未发 FIN 就断开和重新建连均符合预期。
- `tools/check-worker-session.mjs` 的合成和双样片测试通过，包括重配后立即发送新尺寸、暂停 TCP 下行 750 ms、双向跳转、分别断开两条连接和重启。诊断版第二槽视图释放四次并复用。另用 `build/p1-direct/final/queued.mjs` 在重配期间送入第一张 NV12，跟踪确认首张缓冲、后续直收，13 张入槽 SHA-256 全部符合源像素。
- `tools/check-native-colors.mjs` 的 24 组入口哈希、色条和无损 HEVC 回读通过。1440p 和 4K 各解码前 32 张，与编码前逐字节相同，逐帧哈希也和此前 CUDA 直传版一致。本轮未进行 Chrome 实播，原画面恢复和实显仅保留既有实播记录。

## 共享输入直传与读回并发

先用未修改的 Release 及扩展在原版 Chrome 实播本机带音轨的 4K30，记录版本、样片、源 PTS 区间、实际输入布局、接纳和漏帧、读回与上行、Worker 上传、回包、追加、预计呈现和 PresentMon。确认硬解、增强可见以及关闭后原播放器恢复。再以相同设置对照双槽暂存、双槽直传、单槽直传。交错复测，按相同区间看 P95/P99、接纳和实显间隔，不能只凭读回 P95 切换默认并发。另用同一 NV12 输入离线复核直传是否命中、暂存回退及上传开销。

检查 NV12、I420、RGBA、原帧和插帧像素，以及慢消费、seek、重配、断线、重连和槽释放。校验握手、帧序、`accepted` 和追加额度。注册失败时原路径应可用，未完成的 CUDA 读取不得与下一次写槽重叠。

2026-12-23 完成[三组实播和离线交错验证](frame-pipeline-experiments.md#共享输入直传与单槽读回)。开发版 Worker 支持进程环境变量 `WEBVFG_TEST_UPLOAD`。不设置时按实际注册结果选择，`registered` 要求注册成功，`staged` 跳过注册并走回退分支。发行构建不含测试选择。浏览器基准的 `WEBVFG_BENCH_READBACK_SLOTS=1` 只改测试目录内的副本，默认 2。每次使用新目录，固定样片和 PTS。下例在独立测试 PowerShell 中运行，实播仅在需要测量 Chrome 时进行。

```powershell
$env:WEBVFG_BENCH_STRICT_CSP = '1'
$env:WEBVFG_TEST_UPLOAD = 'registered'
foreach ($slots in 2,1) {
    $env:WEBVFG_BENCH_READBACK_SLOTS = "$slots"
    node tools/measure-uplink.mjs build/4K30FPS.mp4 build/sdk-cache/PresentMon-2.6.0-x64.exe "build/direct-$slots" 30
}
node tools/summarize-uplink.mjs build/direct-2 build/direct-1
```

离线按[当前离线复测](#当前离线复测)准备计时版和输入。两种上传各跑 `check-worker-session.mjs` 的合成和样片会话、`check-native-colors.mjs`、`measure-frame-stages.mjs` 的像素轮。性能轮设置 `WEBVFG_REPLAY_REUSE_INPUT`、`WEBVFG_REPLAY_PAGE_CREDITS`、`WEBVFG_REPLAY_SEPARATE_RECEIVER` 为 1，按暂存、直传、直传、暂存运行同一计时版各 180 组，按模式合并各轮去掉前 30 组后的样本。出现离群时反序复测。

本次开发版配置与 Release 构建、MVP 和帧链路回归通过，包含单槽保留最新等待帧、共享缓冲复用和 seek 丢弃旧读回。另以 `WEBVFG_PACKAGE=ON` 构建 Release Worker，核对二进制中包含注册和注销函数名，且不含 `WEBVFG_TEST_UPLOAD`。两种上传均通过合成 NV12/RGBA 切换、24 组颜色、无损往返、前后跳转、排队重配、4K 停读 750 ms、分别断开上下行及重连。计时版直传在 800×450 释放第二槽视图并重用四次。1440p、4K 每档前 32 张含插值的编码前后 NV12 一致，直传与暂存逐张哈希相同。未人为制造系统资源不足，验证的是强制暂存。实播只做必要的三轮，未做外站、多显卡或长时间测试。

## 同步 NVENC 重叠对照

对照当前 4K Low 同步单组版，固定 4K60 样片、发送节奏、双路 WebSocket、接纳及下行额度。正常 60 FPS 交错 A/B/B/A，另用等平均帧率的成对突发验证有积压时的重叠。预热 30 组，逐组核对序号、ACK、时间戳、N−1 张插帧和完整回包，确认新组开始早于前组解除锁流。比较接纳到 Worker 开始、收齐到开始下行、发送到完整回包 P50/P95/P99 和超周期计数。正常负载下完整回包和处理长尾需可重复改善，不能仅凭排队减少或突发收益合入。检查基线与候选编码前后像素、慢下行、seek、重配及断线重启。未测 Chrome 实显须单列。

2026-12-24 [对照结果](frame-pipeline-experiments.md#4k60-同步-nvenc-与下一组-cuda-重叠)未达到合入条件。按[60 FPS 回放方法](#复现-60-fps-离线回放)在本机 build/host60 复测，A 使用 U 目录中的 4K Low，B 使用 O 的独立 Host 和 Worker，分别用各自的开发侧车文件。正常节奏用 tools/measure-frame-stages.mjs 和 9 ms 最短追帧间隔。scene.nv12 为 [75,77) 秒，noA/noB 两批 ABBA、BAAB 各轮 960 组。light.nv12 为 [5,7) 秒，lightA/lightB 按 ABBA 各轮 720 组。突发轮 boA/boB 使用 scene.nv12，BAAB 各轮 600 组。用隔离副本 overlap/tools/measure-frame-stages.mjs，每个偶数下标按起点加下标乘源周期发送，下一张仅等额度，PTS 仍相隔 1/60 秒。overlap/src 保留试验源码，overstages 为计时构建。ov.cjs、combine.cjs 可按目录名用加号合并各轮 summary.json 和 stages.csv。previousLockMs 是前组锁流返回时刻减本组上传开始时刻的正部，previousFenceMs 是写输出表面前等候的墙钟。

另跑 pixSync、pixOverlap 成对突发和 pixStagedO 暂存上传，每轮 120 组，前 32 张插帧的 398131200 字节经 FFmpeg 解码与各自编码前相同且跨版本逐帧哈希一致。隔离 Host 通过 check-frame-input.mjs、check-worker-session.mjs 的合成及双分辨率样片回归，含分片、ACK、空组、断点、IDR、前后 seek、排队重配、暂停下行 750 ms、任一路断开与重启。tools/midpoint-study/check-reference-pixels.mjs 的 4K 短缺口参考、连续重置和从各 IDR 重新解码通过。未注入驱动挂死，未测试 Chrome 读回竞争、实显、音画同步或页面原视频恢复。

## 4K60 Worker 耗时对照

用同一段 3840×2160 60 FPS BT.709 NV12 逐帧通过双 WebSocket 回放。固定显卡、驱动和接收方式，预热 30 组后交错 A/B/B/A，分开测上传、输入转色、VFG、输出转色 CUDA 事件及 NVENC 锁流、复制、整组墙钟。要求改动阶段耗时可重复下降，复核整组分位数、超周期比例、发送速率、ACK、回包尾部和码量。每轮 N 组须按序接纳并返回 N 组、N−1 张插帧，连续组每张 750 tick。单独核对前 32 张编码前后逐字节相同。同模型转色须与基线相同，降档另评估像素变化和适用范围。保留默认 30 FPS 回归。离线回放不覆盖 Chrome 读回竞争、丢采与实显。

2026-12-24，[交错回放和画质结果](frame-pipeline-experiments.md#4k60-worker-分段与-vfg-选档)记录了两档 60 FPS 的 6240/6240 组接纳、完整回包、超周期计数和整卡采样。默认和计时版 Release 构建通过。运行 `node tools/check-mvp-policy.mjs`、`node tools/check-frame-pipeline.mjs`、`node tools/check-frame-input.mjs` 和 `node tools/check-worker-session.mjs HOST [1440p.nv12 2160p.nv12]`（合成和样片各一次）通过。含握手与授权、分片、ACK、IDR、慢下行、前后跳转、重配、任一路断线、进程退出和重启。未测真实 Chrome 的原视频恢复和实显，未覆盖其他 GPU 和驱动。

默认 Release 在 `check-native-colors.mjs` 普通和 `--midpoint` 两轮颜色最大误差均为 0。FFmpeg 解码前 32 张与编码前逐字节相同，注册直传 4K60 共 398131200 字节、1440p60 共 176947200 字节。相同 4K 输入改用暂存和默认 30 FPS 后与直传的 32 张哈希相同。报告在 `build/host60/` 的 colors、colorsQ、pxB、pxQB、pxStaged。跨版本比较哈希应固定 VFG 档位，旧 Medium 结果不作为 Low 的逐字节参照。

最终仅对 4K 启用 Low 后重新构建，反序 4K60 复测 2400/2400 组，Worker 整组 P95 从 13.62 降到 11.69 ms，完整回包 P95 从 28.40 降到 25.60 ms。pxU、pxQU 均通过 32 张无损往返，分别逐帧匹配 pxB 的 4K Low 和 pxQA 的 1440p Medium。重跑两档跨模型重配、慢下行、跳转、断线和重启、页面流水线及策略回归通过。

### 复现 60 FPS 离线回放

按[当前离线复测](#当前离线复测)分别准备基线和候选计时版。工具默认仍用 30 FPS 和 Node 内置 WebSocket。本机内置上行同步发送 4K NV12 的 P50 为 18.75 ms，只达到 47.93 FPS。以下仅对离线发送端使用带原生掩码的 ws。与依赖 Undici 的 `WEBVFG_REPLAY_TCP` 分开运行。以报告的 `sentFps` 核对实际节奏。每轮更换报告目录。

```powershell
$report = 'build/worker60-recheck'
npm install --prefix $report --ignore-scripts --no-audit --no-fund ws@8.23.4 bufferutil@4.3.0
& $ffmpeg -v error -ss 75 -i build/4K60FPS.mp4 -an -frames:v 120 -pix_fmt nv12 -f rawvideo "$report/scene.nv12"
$env:WEBVFG_REPLAY_WS = "$report/node_modules/ws"
$env:WEBVFG_REPLAY_FPS = '60'
$env:WEBVFG_REPLAY_MIN_INTERVAL_MS = '9'
$env:WEBVFG_REPLAY_REUSE_INPUT = '1'
$env:WEBVFG_REPLAY_SEPARATE_RECEIVER = '1'
$env:WEBVFG_REPLAY_PAGE_CREDITS = '1'
$env:WEBVFG_TEST_UPLOAD = 'registered'
node tools/measure-frame-stages.mjs $bench "$report/scene.nv12" "$report/run1" 2160 960
Remove-Item Env:WEBVFG_REPLAY_WS,Env:WEBVFG_REPLAY_FPS,Env:WEBVFG_REPLAY_MIN_INTERVAL_MS,Env:WEBVFG_REPLAY_REUSE_INPUT,Env:WEBVFG_REPLAY_SEPARATE_RECEIVER,Env:WEBVFG_REPLAY_PAGE_CREDITS,Env:WEBVFG_TEST_UPLOAD
```

## CUDA 生产链路验收

详细面板用例分别注入 VFG 提交墙钟、CUDA 事件读数和插帧转色至编码完成耗时。中英文均应使用当前段匹配回包的 CUDA 事件，缺失读数显示 `—`。仅完成头的组不得计入编码 P95 或样本数。确认简洁档和关闭档沿用现有采样行为，断点、重配和解码失败沿用原画面恢复流程。

本轮通过 `check-frame-pipeline.mjs` 的中英文面板用例、`check-mvp-policy.mjs` 和 `check-stats-replay.mjs` 的 27 个历史统计窗口。现有 Release Host 与实际 GPU 回放 12 组 1024×576 NV12，诊断包号与回包全部匹配。首组无 CUDA VFG 事件或编码图像，后 11 组都有 CUDA 事件值和正的转色至编码完成耗时。Chrome 实播和窄播放器布局未复测。

开发、分阶段计时及发行版均使用同一套 CUDA 帧处理。检查 Worker 导入表、离线包内容、无 NVRTC 运行库的启动、无 D3D / DXGI 和 Boost 模块依赖、旧偏好兼容及 Unicode 目录启动。普通构建关闭分阶段日志，打包构建还关闭编码前像素导出。转色源文件修改后应重新生成 PTX。

两档样片分别核对前 32 张 NV12 的编码前后字节、旧 CUDA 哈希及混合基线误差。检查 NV12、I420、RGBA、非对齐行距、格式切换、双槽归还再用、慢消费者、seek、重配及断线恢复。用同样片、驱动自动调频交错复测并记录实测时钟，保持既有 P95/P99 和内存门槛，保留超线项。发行包解压后用独立目录启动，核对帧序和恢复。浏览器实显与多设备覆盖另记。

### CUDA Worker 构建目标整理

隔离目录 `build/host-structure-review` 的开发计时配置和 `build/host-structure-package` 的发行配置均通过 Windows x64 Release 构建，均从 CUDA 源码生成 PTX。两种配置生成的 Host 链接输入均已移除 `crypt32.lib`。开发版输出阶段计时 CSV，并通过帧输入分片、ACK、帧序、空组、IDR，以及 1440p/4K 慢下行、前后 seek、排队重配、两路分别断开和重启检查。发行配置通过 NV12/RGBA 合成会话、重配和重连。

`check-native-colors.mjs` 普通与 `--midpoint` 两轮的颜色最大误差均为 0，合计 105,947,136 字节编码前后相同。独立 NVENC 探针在 1440p 和 4K 共验证 32 张、287,539,200 字节。`check-frame-pipeline.mjs` 和 `check-mvp-policy.mjs` 通过。Chrome 实播、性能 A/B 和发行 ZIP 安装未复测。

### 当前离线复测

使用开发版 Host 同名 txt 和[同批样片](#离线复现)。以下 PowerShell 示例使用新的报告目录，先用正常 Release 复测。FFmpeg 需支持 HEVC 解码和 `trace_headers`。计时构建单独放置，Host 读取同名 txt 的第一行作为 Worker 和运行库根目录。

```powershell
$study = 'build/cuda-backend-study'
$report = 'build/cuda-recheck'
$bin = 'build/native-player/Release'
$libs = 'build/sdk-cache/nvvfx/libs'
$ffmpeg = 'ffmpeg.exe'
New-Item -ItemType Directory -Path "$report/$bin","$report/$libs" | Out-Null
cmake --preset windows-dev
cmake --build --preset windows-release
cmake --build build/native-player --config Release --target webvfg-cuda-nvenc-check
node tools/check-mvp-policy.mjs
node tools/check-frame-pipeline.mjs
node tools/check-native-colors.mjs "$report/colors" $ffmpeg
node tools/check-cuda-nvenc.mjs "$bin/webvfg-cuda-nvenc-check.exe" $libs "$report/roundtrip" $ffmpeg
node tools/check-worker-session.mjs "$bin/webvfg-native-host.exe" "$study/1440p.nv12" "$study/2160p.nv12"
cmake --preset windows-dev -B "$report/stages" -DWEBVFG_FRAME_STAGE_CHECK=ON -DWEBVFG_HOST_BUFFER_STUDY=ON
cmake --build "$report/stages" --config Release --target vfg-frames webvfg-native-host
Copy-Item -LiteralPath "$report/stages/Release/vfg-frames.exe","$report/stages/Release/webvfg-native-host.exe" -Destination "$report/$bin"
foreach ($dll in 'cudart64_12.dll','NVCVImage.dll','NVVideoEffects.dll','nvVFXVideoFrameGeneration.dll','nvngxruntime.dll') {
    Copy-Item -LiteralPath "$libs/$dll" -Destination "$report/$libs"
}
$bench = "$report/$bin/webvfg-native-host.exe"
$origin = (Get-Content "$bin/webvfg-native-host.txt")[1]
@((Resolve-Path $report).Path,$origin) | Set-Content "$report/$bin/webvfg-native-host.txt" -Encoding utf8NoBOM
$env:WEBVFG_CHECK_IDLE_VIEW = '1'
node tools/check-worker-session.mjs $bench
Remove-Item Env:WEBVFG_CHECK_IDLE_VIEW
foreach ($height in 1440,2160) {
    node tools/measure-frame-stages.mjs $bench "$study/$($height)p.nv12" "$report/pixels-$height" $height 60 $ffmpeg
}
$env:WEBVFG_REPLAY_REUSE_INPUT = '1'
$env:WEBVFG_REPLAY_MEMORY = '1'
foreach ($height in 2160,1440) {
    node tools/measure-frame-stages.mjs $bench "$study/$($height)p.nv12" "$report/perf-$height" $height 360
}
Remove-Item Env:WEBVFG_REPLAY_MEMORY,Env:WEBVFG_REPLAY_REUSE_INPUT
pwsh -NoProfile -File tools/package-windows.ps1 -Build "$report/package" -Output "$report/release"
```

跨版本复测用各自匹配的 Host 和 Worker，交错顺序、时钟、样本与比较阈值见[本次 A/B](frame-pipeline-experiments.md#cuda-单一生产后端)。保留旧报告时，可用 `node tools/compare-backend-pixels.mjs BASELINE_DIR CUDA_DIR OUTPUT.json` 对比原帧和插帧。旧 CUDA 的 `pixels.hashes` 还需逐张相等。TCP 诊断使用匹配的 Node SDK 和 `replay-tcp` 目标，组数取 12 的倍数，保证末尾 Host 诊断批完整。

### 2026-12-21 生产切换结果

- Windows x64 Release、计时构建和本地 0.7.0 ZIP 构建通过。普通增量构建跳过已生成的 PTX。ZIP 的版本和 SHA-256 一致，包含两个产品程序、三个 VC 运行库和五个 NVIDIA DLL。Worker 的直接 DLL 导入只有 `SHELL32` 和 `KERNEL32`，Host 和 Worker 均未直接导入 D3D11、DXGI、D3DCompiler、NVAPI 或 NVRTC。解压至带中文和空格的路径，使用独立 txt 配置启动和重连成功。
- MVP 与帧流水线脚本通过。旧 `gpuBoost` 偏好被忽略，旧控制请求返回 `invalid_request`。新 Host 与旧 Worker 混装返回 `initialization_failed` 和 IPC 版本错误。普通 Release 的 720p60 详细和关闭诊断各 5 秒，各接纳 300/300、返回 599 张，零丢弃。详细诊断有 299 个有效推理样本，关闭时无推理分项。
- 普通与计时版的 26 组颜色检查最大通道误差为 0，HEVC 往返 23,003,136 字节一致。独立 CUDA 主上下文验证每档两轮各 8 张，pitch 分别为 3072 和 4096，合计 287,539,200 字节一致，IDR、VUI 与重建通过。两档样片各 32 张编码前后字节一致，旧 CUDA 逐张哈希相等，混合基线原帧和中间帧的 Y、U、V 均满足误差门槛。
- 计时版 800×450 非对齐槽视图四次回收及再用通过。普通、计时和发行包通过双档前后向 seek、排队重配、4K 下行停读 750 ms、单路分别断开和重连。计时与发行包另测 NV12、RGBA 和帧对重置。报告在 `build/cuda-production` 下的 `tail.json`、`plain.json`、`colors-dev`、`colors`、`roundtrip`、`pixels-*`、`old-*.json` 和 `mixed-*.json`。
- 自动调频 A/B 中两档 Worker 专用显存下降，4K 接纳后排队 P99 超出参考容差。未验证严格同频的当前构建、真实 Chrome 取帧与原画面恢复、MSE、实显、其他 GPU 或驱动、安装注册、CI 发布及其他操作系统。[详细结果](frame-pipeline-experiments.md#cuda-单一生产后端)

### 2026-12-21 CUDA 后端整理复核

默认目录 Release、独立计时版和发行配置的两个原生目标均编译通过。Host 与 Worker 入口均拒绝 8 组无效尺寸，Host 接受横竖屏 4K 预热请求。MVP、帧流水线、720p60 详细和关闭诊断通过，两种模式各接纳 300/300、返回 599 张。详细模式核对了原互操作列为空及 299 个推理样本。26 组颜色最大误差为 0，独立 NVENC 两次重建共 32 张、287,539,200 字节往返一致。

1440p30 和 4K30 各重放 60 组、收到 119 张，前 32 张与整理前的 CUDA 输出逐字节相同。两档前后向 seek、排队重配、4K 停读 750 ms、断线清理及重连通过，800×450 第二槽视图回收并再用 4 次。报告位于 `build/cuda-refactor`，包含 `tail.json`、`plain.json`、`colors`、`roundtrip`、`pixels-*` 和 `diff-*.json`。本轮只验证重构等价性，未重跑性能 A/B、打包安装或真实 Chrome 实播。

### 2026-12-22 统一 CUDA 发行依赖复核

使用本地 SDK 下载缓存，执行 `pwsh -NoProfile -File tools/package-windows.ps1 -Build build/runtime-audit/package -Output build/runtime-audit/release`。从空构建目录生成 0.7.0 x64 ZIP，大小 188,277,744 字节。校验 SHA-256、版本和 ZIP 路径通过，Worker 含 `inputToRgba`、`rgbaToNv12` 两个 PTX 入口。扩展 JS 语法、MVP 和帧流水线检查通过。[打包脚本](../tools/package-windows.ps1) · [CI](../.github/workflows/windows.yml)

- 与上次解压包逐一比对，8 个 DLL 的 SHA-256 全部一致。核对 DLL 导入表后，在带中文和空格的独立目录解压，写入测试用 Host 配置。测试进程的 `PATH` 仅包含系统目录及 PowerShell 目录，使用绝对路径运行 Node，设置 `CUDA_CACHE_DISABLE=1`。`tools/check-worker-session.mjs` 的合成 NV12、RGBA、帧对重置、1440p30 和 4K30 样片、前后向 seek、排队重配、停读 750 ms、单路断开及重连均通过。
- 从运行中 Worker 的模块列表确认 `cudart64_12.dll`、`NVCVImage.dll`、`NVVideoEffects.dll`、`nvVFXVideoFrameGeneration.dll` 来自包内 `build/sdk-cache/nvvfx/libs`。同目录也包含 `nvngxruntime.dll`，本轮采样未观测到该模块加载。`msvcp140.dll`、`vcruntime140.dll`、`vcruntime140_1.dll` 从程序目录加载，`nvcuda.dll` 和 `nvEncodeAPI64.dll` 来自 Windows System32。
- 用内存 ZIP 对打包脚本的校验段做了 26 次反例检查。两个程序、八个 DLL 分别缺失或置空，以及额外放入 CUDA 驱动、NVENC 驱动、NVRTC、NPP、PTX 或 Node 插件时均按预期拒绝。按本地目录与模拟标签运行工作流的 ZIP 版本和 Python 排除检查通过。未运行远端 GitHub Actions、冷缓存下载、安装注册、真实 Chrome 或发布。

### 4K30 排队和下行长尾

基线为整理后的 CUDA Release。先单变量筛查，选出候选后以相同计时构建、上行与下行窗口条件（仅变更被测项）、同一 60 张 NV12、四组额度和自动调频交错 ABBA。每轮 360 组去掉首 30 组，另记样片循环接缝。检查每轮 ACK、回包组序、719 张输出与实际发送速率。分开记录接纳至 Worker 开始、前一组占用、Worker 处理、锁流、封装后等待、写入及完整回包，跟踪码量、显存和进程内存。以多轮方向一致、超出基线波动的阶段改善为依据，沿用 1 ms、4 MiB 与两次基线差取大的无退化容差。写回调提前须核对客户端收齐时间。编码变更需核对解码像素、IDR、VUI 和重建，传输变更需覆盖慢消费者、seek、重配和断线重连。保留未通过项和实际测试边界。

按[生产构建步骤](#cuda-生产链路验收)保留修改前后两套配对的计时版 Host 和 Worker。设置 `WEBVFG_REPLAY_REUSE_INPUT=1` 与 `WEBVFG_REPLAY_MEMORY=1`，按 ABBA 和 BAAB 顺序每轮用新目录执行 `node tools/measure-frame-stages.mjs HOST INPUT.nv12 DIR 2160 360`。另将内存采样设为 0，设置 `WEBVFG_REPLAY_TCP` 指向匹配的 `replay-tcp.node`，每轮 180 组后运行 `node tools/summarize-replay-tcp.mjs DIR`。`sendToWrite` 计发送到 Host 开始下行写入，`sendRemainingAtWrite` 计当时正在执行的同步发送还剩多久，空闲记 0。`ackSendOverlap` 为接纳至 ACK 回调与同步发送重叠的毫秒数。`sendOverlap` 仅统计数据已到、尚待读取的采样区间与同步发送的重叠。

2026-12-21 默认和计时 Release 构建、MVP、帧流水线检查通过。八轮共 2,880 组全部按序接纳并收到 5,752 张，Worker 排队 P99 为 8.01 → 0.19 ms。完整回包 P99 为 123.54 → 119.83 ms，变化在基线波动内。首批 ACK P95 超线，反向复测未复现。TCP 汇总对 12 轮共 1,800 条稳态记录重算，原有各字段逐条一致。[分批数据及未通过项](frame-pipeline-experiments.md#4k30-worker-排队和下行长尾)

- 两档各跑 60 组，前 32 张经 FFmpeg 7.1 解码，与编码前逐字节相等，逐张哈希和整理后的 CUDA 基线一致。4K 校验 398,131,200 字节，1440p 校验 176,947,200 字节。另解析首 17 组 fMP4 的 33 张图像，按首切片标志计帧。4K 每张由一片变两片，IDR 仍在 0、24。1440p 为单片，IDR 在 0。
- 独立 CUDA 主上下文的无损往返和重建共 32 张、287,539,200 字节一致，VUI 和强制 IDR 通过。另用隔离探针将 4K 分条首次初始化的结构版本置零，确认驱动拒绝，原会话按默认模式重试，两次重建与像素验证通过。26 组颜色最大误差 0。默认 Release 双档前后向 seek、排队重配、4K 停读 750 ms、单路分别断开和重启通过。
- 报告在 `build/tail4k` 下的 `pixel-2160`、`pixel-1440`、`roundtrip`、`fallback-roundtrip` 和 `colors`。未实测单引擎显卡、能力查询失败、其他驱动、真实 Chrome 解码与 MSE、页面恢复或实显。未重新打包发布。

### 4K30 客户端调度与下行背压

固定上次 60 张 NV12、3840×2160、30 FPS、分条 P4、GPU 自动调频和相同计时 Release。先保持四组回放额度，交错比较同线程与独立下行接收。用接收线程的完整消息时刻计算回包，另计通知主线程的延迟。再按扩展的四组待接纳、八组待回显和上行积压门槛复测，收包即模拟追加完成。TCP 采样与普通性能轮分开。核对输入哈希、发送速率、逐组 ACK、回包序号、张数、tick 和额度归还，检查写入等待、下行积压与 Worker 排队。

生产候选须在隔离接收端复现收益，以同一客户端交错 ABBA、每轮 360 组去首 30 组，比较 P95/P99、最慢组和积压。完整回包改善需超过两次基线差与 1 ms 的较大值，检查 ACK、Worker、慢消费者、seek、重配和断线恢复。若收益局限于回放客户端，保留生产设置。

按[生产构建步骤](#cuda-生产链路验收)保留调整前后两个 Release Host，均打开 `WEBVFG_FRAME_STAGE_CHECK` 和 `WEBVFG_HOST_BUFFER_STUDY`，配同一计时 Worker 与运行库。每轮给 `DIR` 一个新目录。以下开关只用于离线回放进程。

1. 设置 `WEBVFG_REPLAY_REUSE_INPUT=1`，运行 `node tools/measure-frame-stages.mjs HOST INPUT.nv12 DIR 2160 360`。默认同线程收发，四组回包额度。设 `WEBVFG_REPLAY_SEPARATE_RECEIVER=1` 后由独立线程接收，`summary.json` 中 `replyMs` 截止完整消息回调，`notifyMs` 计从该回调到发送线程收到通知的时间。逐组相加后再取分位数。
2. 再设 `WEBVFG_REPLAY_PAGE_CREDITS=1`，送出前要求待接纳少于四组、待回显少于八组且 `bufferedAmount` 不超过宽 × 高 × 4 字节。发送线程收到回包通知即模拟追加完成，在途满时等额度。使用四块上行缓冲按序循环，复用前须收到该块对应的 ACK。性能轮设 `WEBVFG_REPLAY_MEMORY=1`，1440p 复核用对应输入与高度 `1440`。
3. 追踪轮关闭内存采样，按匹配的 `WEBVFG_NODE_SDK` 重建 `replay-tcp` 目标，设 `WEBVFG_REPLAY_TCP` 指向生成的 `replay-tcp.node`。每轮改为 180 组，执行 `node tools/summarize-replay-tcp.mjs DIR`。同线程两路共用 `tcp.bin`，分线程时上行采样在 `upload.bin`，下行采样在 `tcp.bin`。以单调时钟对齐 `reads.json` 与 Host 记录。独立收包时 `sendOverlap` 只表示收发时间重叠。正式测试关闭 `WEBVFG_REPLAY_LARGE_DOWNLINK`。

2026-12-21 两种客户端均复现下行积压时的改善，采用积压触发的发送缓冲调整。独立 Node 接收的 4K30 完整回包 P99 为 177.84 → 56.25 ms，页面脚本离线回放为 96.84 → 89.23 ms。.NET 快速读取的最大值、带负载首批 ACK 及 1440p 部分长尾仍超线。[各组结果、环境及报告](frame-pipeline-experiments.md#4k30-客户端收发与下行背压)

- 默认和计时 Release 构建、`node tools/check-mvp-policy.mjs`、`node tools/check-frame-pipeline.mjs` 通过。旧版同线程 TCP 报告 12 轮共 1,800 组用新汇总器重算，原逐组字段一致。
- 默认 Release 运行 `node tools/check-worker-session.mjs HOST 1440p.nv12 2160p.nv12`，两档前后向 seek、排队重配、4K 下行停读 750 ms、双路分别断开与重连、Worker 退出通过。720p60 页面回放 5 秒，详细和关闭诊断各接纳、收齐 300/300 组，599 张，零丢弃。
- 两档计时轮各 60 组，FFmpeg 7.1 解码前 32 张，4K 398,131,200 字节、1440p 176,947,200 字节与编码前逐字节一致，逐帧哈希与上一轮一致。默认构建 26 组颜色最大误差 0，23,003,136 字节一致。报告见 `build/down4k/` 下的 `pixel-2160`、`pixel-1440`、`colors`、`720.json` 和 `720plain.json`。
- 未跑真实 Chrome，MSE 实际追加、解码、实显和页面原视频恢复待验。未注入发送缓冲设置失败，未覆盖其他 GPU 或驱动。本轮未重新打包发布。

以下实验章节的构建开关和混合后端路径对应切换前的历史版本。当前构建方法见[构建与发布](development.md)。

## CUDA 后端离线里程碑

- D3D11 基线用同一段 SDR 素材预解码成紧凑 BT.709 限范围 NV12，以 30 FPS 重放 2560×1440 和 3840×2160。记录素材区间、输入校验值、驱动、GPU、构建、预热和采样数量。使用真实 Host、共享槽、VFG 和同步无损 HEVC，固定关闭 Boost。逐组核对 ACK、回包顺序、首组单张及后续双张，报告组耗时及各阶段 P50/P95/P99 和有效样本数。CPU API 计时、CUDA stream 区间与 D3D11 timestamp 各自报告，重叠区间禁止相加。对无法覆盖的引擎或不可用的时间戳显式注明。
- CUDA NVENC 验证在当前线程绑定设备 primary context。用真实 `cuMemAllocPitch` 的 pitch 注册 NV12，按同一 pitch 写 Y 和 UV，使用同步 P4 无损 HEVC。两种分辨率各验证至少四张不同图像、显式 IDR、帧序和全范围 BT.709 VUI。软件解码为 NV12 后逐帧与上传参考字节一致，帧数和文件长度一致。关闭会话并在同一进程中重建，检查资源回收和重复结果。
- 执行开发配置、Release 构建及帧流水线回归。这个里程碑允许用离线回放完成。记录浏览器取帧、Chrome 实播、MSE 和 Windows 实显等留待后续 Windows A/B 的项目。[阶段目标](implementation-plan.md#统一-cuda-gpu-后端评估)

### 离线复现

在仓库根目录用 PowerShell 执行。`$ffmpeg` 指向支持 AV1、HEVC 解码和 `trace_headers` 的 FFmpeg。Host 的开发 `.txt` 文件提供测试扩展 Origin，隔离副本只将第一行改为本轮根目录。实验目标使用原生 DLL 和驱动，无需 CUDA Toolkit。

```powershell
$study = 'build/cuda-backend-study'
$ffmpeg = 'ffmpeg.exe'
cmake --preset windows-dev -B "$study/native" -DWEBVFG_FRAME_STAGE_CHECK=ON
cmake --build "$study/native" --config Release --target vfg-frames webvfg-native-host webvfg-cuda-nvenc-check -- /m:1 /nr:false
$isolated = Join-Path (Resolve-Path $study).Path 'isolated'
$bin = Join-Path $isolated 'build/native-player/Release'
$vfx = Join-Path $isolated 'build/sdk-cache/nvvfx/libs'
New-Item -ItemType Directory -Force -Path $bin,$vfx | Out-Null
Copy-Item -LiteralPath "$study/native/Release/webvfg-native-host.exe","$study/native/Release/vfg-frames.exe" -Destination $bin
$sidecar = Get-Content 'build/native-player/Release/webvfg-native-host.txt'
@($isolated, $sidecar[1]) | Set-Content -LiteralPath (Join-Path $bin 'webvfg-native-host.txt') -Encoding utf8NoBOM
foreach ($dll in 'cudart64_12.dll','NVCVImage.dll','NVVideoEffects.dll','nvVFXVideoFrameGeneration.dll','nvngxruntime.dll') {
    Copy-Item -LiteralPath "build/sdk-cache/nvvfx/libs/$dll" -Destination $vfx
}
foreach ($height in 1440,2160) {
    $size = if ($height -eq 1440) { '2560:1440' } else { '3840:2160' }
    $filter = "scale=${size}:flags=bicubic:in_color_matrix=bt709:out_color_matrix=bt709:in_range=tv:out_range=tv,format=nv12"
    & $ffmpeg -ss 5 -i build/4K30FPS.mp4 -map 0:v:0 -vf $filter -frames:v 60 -an -n -f rawvideo "$study/${height}p.nv12"
}
node tools/measure-frame-stages.mjs "$bin/webvfg-native-host.exe" "$study/1440p.nv12" "$study/replay-1440" 1440 360
node tools/measure-frame-stages.mjs "$bin/webvfg-native-host.exe" "$study/2160p.nv12" "$study/replay-2160" 2160 360
node tools/check-cuda-nvenc.mjs "$study/native/Release/webvfg-cuda-nvenc-check.exe" $vfx "$study/nvenc-roundtrip" $ffmpeg
```

每轮用新的报告目录。回放脚本记录实际发帧速率和滞后，保持最多四组未结算，额外发送一组以驱动最后一组的 D3D11 时间戳回收。计时代码在下一组处理后读取上一组查询，使用 `DONOTFLUSH`。`outputColorD3dMs` 表示即时上下文中夹住 `VideoProcessorBlt` 的时间戳区间，独立 video engine 的精确执行时间需要调度追踪才能确认。`encodeLockCpuMs` 是阻塞等待，可能涵盖前置转色等依赖。报告里的 `-1` 表示阶段缺失，汇总给出有效样本数。输出转色及 NVENC 各项按组内两张图像求和。日志只在开发构建显式开启且提供输出路径时写入。

### 首轮实际结果

2026-12-21 在 RTX 4070 Ti、驱动 621.47、固定 VFX wheel 0.2.0.0 和 NVENC SDK 13.0 上通过。探针用 `cuStreamGetCtx` 核对 Maxine 创建的 stream 与传给 NVENC 的 CUDA primary context 一致。同一进程内依次销毁和重建编码会话及输入表面。1440p 的注册 pitch 为 3072 字节，4K 为 4096 字节，两档各两轮，每轮 8 张，总计 **32 张、287,539,200 字节**。FFmpeg 7.1 软件解码后逐帧与紧凑 NV12 参考完全一致，分别核对了图像顺序、首张和第 5 张 IDR，以及全范围 BT.709 的 VUI。报告及逐帧 SHA-256 位于 `build/cuda-backend-study/nvenc-roundtrip/summary.json`。

`windows-dev` 配置、计时版和常规版的隔离 Release 构建、独立编码探针、`check-mvp-policy.mjs`、`check-frame-pipeline.mjs` 均通过。D3D11 两档各两轮均接纳并依序回传全部测量组。[分阶段数据及覆盖范围](frame-pipeline-experiments.md#cuda-后端评估的-d3d11-基线)

本轮验证覆盖同 context 绑定及 NV12 编解码，CUDA 转色 kernel、同 stream 的实际 VFG 推理、CUDA Worker 的断线及重配、其他 GPU/驱动、发行包和真实 Chrome 实播留待后续验证。输出视频处理器与 NVENC 的独立 GPU 执行时间尚未测得。

## CUDA 实验 Worker 验收

- 在隔离构建中跑真实 Host、双 WebSocket、共享槽、单流 CUDA 转色及 VFG、同步 P4 无损 NVENC。复用离线里程碑的 60 张 1440p30、4K30 NV12、原输入校验值及 30 FPS 重放设置。逐组核对 ACK、回包顺序、PTS、首组或不连续后单张及其后双张。复跑颜色用例中的 NV12、I420、全限量程、矩阵和原色组合。尺寸重配和断线至少验证离线回包结算与重新开启会话。真实 Chrome 留待发行评估。
- 单独开像素轮，逐字节比较每个后端输出的编码前 NV12 和软件解码 NV12，覆盖两档前 32 张输出。对两后端按输出顺序对齐并分别统计原帧和中间帧的 Y、U、V 绝对误差。候选输出采用 BT.709 全范围，按左对齐色度做水平低通并在两行间平均，按最接近值舍入到 8 位，正中间取偶数。实验初筛门槛为原帧 Y 平均误差 ≤ 1、P99 ≤ 3，U/V 平均误差各 ≤ 2、P99 各 ≤ 6。中间帧 Y 平均误差 ≤ 2、P99 ≤ 6，U/V 平均误差各 ≤ 3、P99 各 ≤ 8。记录最大误差和超出项，进入生产还需验证色度边缘和实际显示。
- 关闭像素抓取后每档按 D3D11→CUDA→CUDA→D3D11 重放，各 360 组并去掉前 30 组。记录 CPU 提交、CUDA 事件区间、CUDA 编码输入就绪等待、NVENC 映射/提交/锁流/复制/回收及从转色到编码结束的组内总墙钟。CUDA 转色事件只测前后两事件之间的流上区间。编码输入就绪等待可能包含流内排队，两个后端的锁流等待也可能包含各自未显式等待的 GPU 依赖。报告对照口径、P50/P95/P99 和缺失项，尤其是 D3D11 视频处理器及 NVENC 硬件引擎的独立执行时间。

### 实验构建与复测命令

沿用[离线复现](#离线复现)的两份 NV12、隔离 Host `.txt` 和 VFX DLL。把 NVRTC wheel 解压到 `build/cuda-backend-study/nvrtc-12.8.93`，其 SHA-256 为 `7a4b6b2904850fe78e0bd179c4b655c404d4bb799ef03ddc60804247099ae909`。实验进程初始化时用 NVRTC 编译随构建嵌入的转色 kernel，本次 RTX 4070 Ti 的编译目标为 `compute_89`，预热后取样。发行构建拒绝实验开关。[NVIDIA NVRTC 12.8.93 Windows wheel](https://pypi.org/project/nvidia-cuda-nvrtc-cu12/12.8.93/#files)

```powershell
$study = 'build/cuda-backend-study'
$ab = "$study/worker-ab"
cmake --preset windows-dev -B "$study/native" -DWEBVFG_FRAME_STAGE_CHECK=ON -DWEBVFG_EXPERIMENTAL_CUDA=OFF
cmake --build "$study/native" --config Release -- /m:1 /nr:false
cmake --preset windows-dev -B "$study/cuda-worker" -DWEBVFG_EXPERIMENTAL_CUDA=ON -DWEBVFG_CUDA_WINDOWS_BOOST=ON
cmake --build "$study/cuda-worker" --config Release -- /m:1 /nr:false
$releaseDir = 'build/native-player/Release'
$vfxDir = 'build/sdk-cache/nvvfx/libs'
$sidecar = Get-Content "$study/isolated/$releaseDir/webvfg-native-host.txt"
$builds = @{ d3d11 = 'native'; cuda = 'cuda-worker' }
foreach ($backend in 'd3d11','cuda') {
    $root = "$ab/$backend"
    $bin = "$root/$releaseDir"
    $vfx = "$root/$vfxDir"
    New-Item -ItemType Directory -Force -Path $bin,$vfx | Out-Null
    $release = "$study/$($builds[$backend])/Release"
    Copy-Item -LiteralPath "$release/webvfg-native-host.exe","$release/vfg-frames.exe" -Destination $bin
    @((Resolve-Path $root).Path, $sidecar[1]) | Set-Content -LiteralPath "$bin/webvfg-native-host.txt" -Encoding utf8NoBOM
    Copy-Item -Path "$study/isolated/$vfxDir/*.dll" -Destination $vfx
}
Copy-Item -Path "$study/nvrtc-12.8.93/nvidia/cuda_nvrtc/bin/*.dll" -Destination "$ab/cuda/$vfxDir"
Copy-Item -LiteralPath "$study/cuda-worker/Release/webvfg-windows-boost.dll" -Destination "$ab/cuda/$releaseDir"
```

把两套 Release 构建放入对应隔离目录后执行下列命令。`$ffmpeg` 指向与首轮相同的 FFmpeg，报告使用新目录。

```powershell
$ffmpeg = 'ffmpeg.exe'
foreach ($height in 1440,2160) {
    foreach ($backend in 'd3d11','cuda') {
        $benchHost = "$ab/$backend/build/native-player/Release/webvfg-native-host.exe"
        node tools/measure-frame-stages.mjs $benchHost "$study/${height}p.nv12" "$ab/pixels-$backend-$height" $height 60 $ffmpeg
    }
    node tools/compare-backend-pixels.mjs "$ab/pixels-d3d11-$height" "$ab/pixels-cuda-$height" "$ab/compare-$height.json"
    $trial = 0
    foreach ($backend in 'd3d11','cuda','cuda','d3d11') {
        $trial++
        $benchHost = "$ab/$backend/build/native-player/Release/webvfg-native-host.exe"
        node tools/measure-frame-stages.mjs $benchHost "$study/${height}p.nv12" "$ab/perf-$height-$trial-$backend" $height 360
    }
}
foreach ($backend in 'd3d11','cuda') {
    $benchHost = "$ab/$backend/build/native-player/Release/webvfg-native-host.exe"
    node tools/check-native-colors.mjs "$ab/colors-$backend" $ffmpeg $benchHost
    node tools/check-worker-session.mjs $benchHost
}
```

### 实验 Worker 实际结果

2026-12-21，Windows 正常 Release、D3D11 阶段诊断 Release 和隔离 CUDA Release 构建通过。`check-mvp-policy.mjs`、`check-frame-pipeline.mjs` 及两后端的 `check-native-colors.mjs`、`check-worker-session.mjs` 均通过。两档四组像素轮各验证前 32 张，编码前后逐字节一致，原帧和中间帧的跨后端误差均在门槛内。分阶段 A/B 每轮收到 360/360 个 ACK 和回包。CUDA 输出转色与编码前就绪等待已分别计量，完整输出阶段 P95 两档均增加。真实 Chrome、引擎独立时间、兼容矩阵及故障后的浏览器原画面恢复待验证。[分阶段结果与未验证项](frame-pipeline-experiments.md#单流-cuda-worker-离线对照)

## CUDA 后端耗时与内存验收

- 两档沿用同一批 NV12、30 FPS 发送、四组额度、同步编码及关闭 Boost。隔离 D3D11→CUDA→CUDA→D3D11，每轮 360 组且去掉前 30 组预热。按序核对全部 ACK、回包与帧数。报告 Worker 整组、发送至 ACK 和发送至回包的 P50/P95/P99、实际发帧率及轮间波动。
- 稳态按隔离进程采样系统内存工作集、私有字节及 WDDM 专用和共享 GPU 内存，固定采样周期并记录样本数、中位数与采样峰值。Host 和 Worker 的工作集分开报告，避免重复计算共享映射页。结合上一轮像素结果和本轮耗时、内存变化评估替换价值。生产构建继续用 D3D11，真实 Chrome 与 GPU 引擎追踪留待需要时再测。

沿用[两套隔离 Release 构建](#实验构建与复测命令)。在支持 `GPU Process Memory` 性能计数器的 Windows 主机上运行。`WEBVFG_REPLAY_MEMORY=1` 用 PowerShell 7 启动独立采样进程，在报告的 `memory.samples` 中按 Host PID 和 Worker 可执行文件路径记录稳态用量。计数器缺失记为 `null`。每次运行使用新的报告目录。

```powershell
$study = 'build/cuda-backend-study'
$report = "$study/memory-ab"
New-Item -ItemType Directory -Force -Path $report | Out-Null
$env:WEBVFG_REPLAY_MEMORY = '1'
try {
    foreach ($height in 2160,1440) {
        $trial = 0
        foreach ($backend in 'd3d11','cuda','cuda','d3d11') {
            $trial++
            $benchHost = "$study/worker-ab/$backend/build/native-player/Release/webvfg-native-host.exe"
            node tools/measure-frame-stages.mjs $benchHost "$study/$($height)p.nv12" "$report/$height-$trial-$backend" $height 360
            if ($LASTEXITCODE -ne 0) { throw "The $height round $trial failed" }
        }
    }
} finally {
    Remove-Item Env:WEBVFG_REPLAY_MEMORY
}
```

2026-12-21，两档 A/B 共八轮均按序接纳和返回 360 组，各轮有 11 个稳态内存样本。复核输入 SHA-256、计时样本数、输出张数以及采样进程归属。两档确认 Worker 的专用显存与工作集减少，4K Worker 整组 P95 下降。两次实验的 4K 回包 P95 变化方向不同，保留混合发行后端。[实测数据与未验证项](frame-pipeline-experiments.md#混合后端与统一-cuda-的耗时和内存对照)

## CUDA 解耦与无退化验收

- 验证 CUDA 实验 Worker 的 PE 导入不含 D3D11、DXGI、D3DCompiler，构建只编入 CUDA 帧处理及 NVENC CUDA 输入，不查找 CUDA/D3D11 互操作入口。Windows Boost DLL 可单独关闭构建，放在 Worker 旁时按需加载。请求 Boost 时，如果模块缺失或无法控制同一 LUID 的设备，仍须返回全部帧且未报告驱动接受 Boost。带模块时验证 NVAPI 接受、实测同频、关闭后清除请求及会话退出。
- 沿用[像素门槛](#cuda-实验-worker-验收)。1440p30、4K30 的同批 NV12 分别做两后端编码前后逐字节对照和跨后端原帧/插帧误差核对。用原生颜色用例补测 NV12、I420、RGBA 路径。像素抓取与性能测量分轮进行。
- 同一 Host 配置、输入哈希、发送节奏、发送额度和实际 GPU 频率下，每档以 D3D11→CUDA→CUDA→D3D11 交错，每轮 360 组并去掉首 30 组。两边所有组必须按序接纳并回包，帧数相同。比较 Worker 整组、发送至 ACK 和发送至回包的合并 P95/P99，也报告每轮和最慢样本。每项允许的波动取混合两轮同指标差值与 1 ms 的较大值。超过波动范围就记为未达标。配对方向相反表明改善还不稳定。Worker 专用及共享 GPU 内存、工作集和私有字节分别比较稳态中位数和采样峰值，同口径允许的波动取混合两轮差值与 4 MiB 的较大值。Host 单列并按同口径检查异常增长。两个进程工作集可能含相同映射页，汇总分别保留原口径。
- 离线恢复用真实 Host、双 WebSocket、共享槽和两档样片。检查 seek 后的首组单张及旧时间线停止输出、切换 1440p 和 4K 后新代初始化片段和首帧、单路断开后另一端关闭并释放 Worker，以及同一 Host 上新会话重新接纳和输出。检查 ACK、额度归还、输出 PTS/组序及从旧到新无串帧。实际网页原画面恢复、MSE、实显和其他 GPU/驱动仍是发行验收项。[默认切换条件](implementation-plan.md#统一-cuda-gpu-后端评估)

沿用[隔离构建](#实验构建与复测命令)和[Boost 采样](#cuda-后端-boost-对照与资源审查)，性能轮只选开启组。两套夹具使用同一份 Release Host。用 `dumpbin /dependents` 检查 CUDA Worker 和旁置 DLL。另在新的构建及夹具目录以 `-DWEBVFG_EXPERIMENTAL_CUDA=ON -DWEBVFG_CUDA_WINDOWS_BOOST=OFF` 编译，确认夹具中没有 Boost DLL。用 `WEBVFG_REPLAY_GPU_BOOST=1` 请求 Boost，同时设 `WEBVFG_REPLAY_GPU_BOOST_EXPECT=0` 验证模块缺失时正常编码。常规同频轮取消这个覆盖。计时报告保留 Host 收齐、接纳、封装、写入起止的时刻和 Node 收齐时刻，可对照同一组的回包长尾。

```powershell
$study = 'build/cuda-backend-study'
$ab = "$study/decoupled-ab"
foreach ($backend in 'd3d11','cuda') {
    $benchHost = "$ab/$backend/build/native-player/Release/webvfg-native-host.exe"
    node tools/check-worker-session.mjs $benchHost "$study/1440p.nv12" "$study/2160p.nv12"
}
```

2026-12-21，构建、导入边界、像素、运行时 Boost 切换和离线会话恢复通过。预热复跑的同频 A/B 中，1440p 回包 P99、4K Worker 工作集及两档 Host 的内存指标超出无退化门槛。生产仍用混合后端，浏览器与发行兼容待验收。[数据及未验证项](frame-pipeline-experiments.md#cuda-worker-解耦与无退化复测)

### CUDA 长尾与内存复核

- 对同一组按封装完成、开始写入、异步写完成、客户端收到完整 WebSocket 消息四点拆分。Host 回调和客户端回调可先后调度，末段接近零或为负时保留原值。用最慢 1% 的逐组拆分判断长尾，记录主机队列深度和编码字节数。离线客户端的缓冲分配方式和调度变更作为独立对照。
- 分开采样 Host 私有字节及工作集、收包缓冲占用及池容量、下行在途字节。Worker 的诊断轮采样上传缓冲和 Boost 初始化前后的驻留，性能轮关闭诊断。CUDA 按输入容量扩容的候选须验证在同一会话中 NV12→RGBA→NV12，像素、ACK、回包顺序和重建通过后方可保留。
- 任何接收池或发送缓冲调整只编入隔离实验 Host。检查慢消费者恢复后有序输出、seek、重配与单路断开后的 Worker 退出。最终两档以同时钟、同一客户端、同一 30 FPS 样片和原有额度重跑，按原门槛记录实际结果及浏览器未验证范围。

使用新的隔离构建目录，按[夹具装配步骤](#实验构建与复测命令)部署 Release Host 和 Worker。两套隔离夹具共用以下构建的 Host，混合侧沿用带阶段记录的 Worker。

```powershell
$study = 'build/cuda-backend-study'
$buildDir = "$study/cuda-tail-study"
cmake --preset windows-dev -B $buildDir -DWEBVFG_EXPERIMENTAL_CUDA=ON -DWEBVFG_HOST_BUFFER_STUDY=ON -DWEBVFG_PREPARE_VFX_RUNTIME=OFF
cmake --build $buildDir --config Release
```

装配好夹具后，确保 `WEBVFG_CUDA_MEMORY_PHASES` 和 `WEBVFG_REPLAY_MAPPED_MEMORY` 关闭，同时按 [Boost 对照](#cuda-后端-boost-对照与资源审查) 每 500 ms 记录整卡时钟。每次复测使用新的报告目录。

```powershell
$study = 'build/cuda-backend-study'
$run = "$study/tail-followup"
$exe = 'build/native-player/Release/webvfg-native-host.exe'
$env:WEBVFG_REPLAY_GPU_BOOST = '1'
$env:WEBVFG_REPLAY_MEMORY = '1'
$env:WEBVFG_REPLAY_REUSE_INPUT = '1'
try {
    $env:WEBVFG_STUDY_LIMIT_SPARE = '0'
    node tools/measure-frame-stages.mjs "$run/d3d11/$exe" "$study/2160p.nv12" "$run/recheck-prewarm" 2160 1320
    if ($LASTEXITCODE -ne 0) { throw 'Prewarm failed' }
    foreach ($height in 2160,1440) {
        $trial = 0
        foreach ($backend in 'd3d11','cuda','cuda','d3d11') {
            $trial++
            $env:WEBVFG_STUDY_LIMIT_SPARE = if ($backend -eq 'cuda') { '1' } else { '0' }
            node tools/measure-frame-stages.mjs "$run/$backend/$exe" "$study/$($height)p.nv12" "$run/recheck-$height-$trial-$backend" $height 360
            if ($LASTEXITCODE -ne 0) { throw "The $height round $trial failed" }
            Start-Sleep -Seconds 3
        }
    }
} finally {
    Remove-Item Env:WEBVFG_REPLAY_GPU_BOOST,Env:WEBVFG_REPLAY_MEMORY,Env:WEBVFG_REPLAY_REUSE_INPUT,Env:WEBVFG_STUDY_LIMIT_SPARE
}
```

诊断轮可单独用 `WEBVFG_CUDA_MEMORY_PHASES=1` 把 Worker 初始化内存写入夹具的 `build/vfg-worker.log`，或与 `WEBVFG_REPLAY_MEMORY=1` 一起设置 `WEBVFG_REPLAY_MAPPED_MEMORY=1`，记录 Host 的输入输出映射分槽驻留采样。回放报告包含 `hostTrace[].buffers` 和 `gcEvents`。复用发送缓冲只影响离线客户端，每块都等到对应 ACK 和回包后才复用。

2026-12-21，同频 A/B 中两档 Host 私有字节、Worker 内存与 1440p 回包合并 P99 在门槛内。两档 Host 总工作集与 1440p ACK P95 仍超出门槛，1440p 最慢回包增加 21.06 ms。隔离和普通 Release 构建通过。两档样片像素、原生颜色、NV12→RGBA→NV12、seek、重配、750 ms 下行 TCP 停读及单路断开恢复通过。真实 Chrome 的 MSE、实显和原画面恢复未测。[数据及报告路径](frame-pipeline-experiments.md#cuda-回包长尾与内存复核)

### CUDA 收发和双槽复核

- 按同一帧关联客户端准备、WebSocket 发送、套接字提交、Host 首块到收齐、接纳和 ACK 回调。按 ACK 排序查看 P95 附近和最慢组，报告发送和接收重叠。下行对齐 Host 写入、Windows 套接字进度、Node 原始数据回调与完整消息，标出采样精度和无法独立计量的区间。诊断与验收分轮。
- 保留两个输入槽和两路 WebSocket，确认第二槽发生使用、归还、空闲回收及再次使用。沿用原有交错同频 A/B 的 P95、P99、内存中位数及峰值门槛，附每轮结果。复核像素、ACK、帧序、停读、seek、重配及断线恢复。实验开关默认关闭，发行沿用混合路径。

沿用上一节的隔离构建与夹具，诊断模块另需匹配当前 x64 Node 的开发头文件和导入库。本机使用 Node 24.19.0 官方 headers 包与 win-x64/node.lib，经官方 SHASUMS256.txt 校验后，将 node.lib 放在包含 include/node 的目录下。仅构建诊断工具时需要此 SDK。

```powershell
$study = 'build/cuda-backend-study'
$run = "$study/socket-study"
$sdk = (Resolve-Path "$run/node-v24.19.0").Path
cmake --preset windows-dev -B "$run/build" -DWEBVFG_EXPERIMENTAL_CUDA=ON -DWEBVFG_HOST_BUFFER_STUDY=ON -DWEBVFG_PREPARE_VFX_RUNTIME=OFF "-DWEBVFG_NODE_SDK=$sdk"
cmake --build "$run/build" --config Release --target webvfg-native-host replay-tcp
```

将实验 Host 放在两套独立夹具中，沿用上一轮的混合和 CUDA Worker。示例使用新的报告目录，测量结束后在同一进程清理开关。

```powershell
$exe = 'build/native-player/Release/webvfg-native-host.exe'
$env:WEBVFG_REPLAY_GPU_BOOST = '1'
$env:WEBVFG_REPLAY_REUSE_INPUT = '1'
$env:WEBVFG_REPLAY_MEMORY = '1'
$env:WEBVFG_REPLAY_TCP = "$run/build/Release/replay-tcp.node"
$env:WEBVFG_STUDY_LIMIT_SPARE = '1'
$env:WEBVFG_STUDY_IDLE_VIEW = '1'
$env:WEBVFG_STUDY_LARGE_UPLINK = '1'
try {
    node tools/measure-frame-stages.mjs "$run/cuda/$exe" "$study/1440p.nv12" "$run/tcp-replay" 1440 360
    if ($LASTEXITCODE -ne 0) { throw 'Socket replay failed' }
    node tools/summarize-replay-tcp.mjs "$run/tcp-replay"
} finally {
    Remove-Item Env:WEBVFG_REPLAY_GPU_BOOST,Env:WEBVFG_REPLAY_REUSE_INPUT,Env:WEBVFG_REPLAY_MEMORY,Env:WEBVFG_REPLAY_TCP
    Remove-Item Env:WEBVFG_STUDY_LIMIT_SPARE,Env:WEBVFG_STUDY_IDLE_VIEW,Env:WEBVFG_STUDY_LARGE_UPLINK
}
```

`WEBVFG_REPLAY_TCP` 打开回放进程内的采样线程及 Host 分块读计时。按已连接的两个回环端口匹配 Node 的 TCP 句柄。`tcp.bin` 记录每次采样的单调时钟起止、下行 TCP 累计接收字节和可读字节、上行累计发送字节、在途字节和重传字节。`reads.json` 记录 Node 分块回调及累计字节。`transport.json` 关联两端时间戳及分组序号。仅在专门的客户端对照中附加 `WEBVFG_REPLAY_LARGE_DOWNLINK=1`。`WEBVFG_REPLAY_MAPPED_MEMORY=1` 可单独检查 `inputViews` 的驻留量，两块独立映射的返回顺序取决于虚拟地址。

正式复测使用上一节的交错命令，将夹具目录改为 `socket-study`，在每轮设置 `WEBVFG_STUDY_LIMIT_SPARE` 后同步把 `WEBVFG_STUDY_IDLE_VIEW`、`WEBVFG_STUDY_LARGE_UPLINK` 设成相同值。混合侧三个开关全关，CUDA 侧全开。关闭 TCP 探针、客户端接收窗口调整和分槽驻留采样。使用实验 Host 时，额外设置 `WEBVFG_STUDY_IDLE_VIEW=1` 运行 `check-worker-session.mjs` 的合成用例验证第二槽回收后再用。再带两档样片运行会话检查。

另跑两端同时打开这三个实验 Host 开关的八轮对照，比较同一收发配置下的 Worker 差异。按同一门槛独立报告两批，保留第一批的超线结果。

2026-12-21，普通和隔离 Release 构建通过。两批共 16 轮全部按序接纳并回包，348 个稳态时钟样本均为 P2 2640 / 10251 MHz。两批 1440p ACK P95、两档 Host 工作集中位数和 Worker 内存达标。4K 回包 P95 两批分别增加 13.42、10.70 ms，均超线。两端同配置时，1440p 和 4K ACK P99、4K Host 工作集峰值也超线。两后端各观察到四次第二槽回收及回收后再用，慢消费者、seek、重配、断线与重连通过。两档 CUDA 像素往返、跨后端误差、原生颜色、帧流水线和 MVP 策略检查通过。尚未验证真实 Chrome、MSE、屏幕实显和原画面恢复，内核 TCP 内存与线程调度细分待测。[报告与未验证项](frame-pipeline-experiments.md#cuda-收发与双槽实测)

## CUDA 后端 Boost 对照与资源审查

- 审查 CUDA 的页锁定上传缓冲、设备上传缓冲、VFG 两张输入和一张输出、CUDA stream 和事件、NVENC 注册表面与码流缓冲是否随会话复用。核对 `inputConsumed`、NVENC 解锁及解映射、重配和退出时的复用边界。估算常用 NV12/I420 与通用 RGBA 预留的差额。显存计数以 Worker 为粒度，SDK 内部分配单列为未拆分项。
- 两个隔离 Release 后端沿用 1440p30、4K30 NV12 的同一输入、发送节奏与编码设置。打开与关闭各做交错复测，每轮预热后按 Host 的 `vfgBoostRequested` 核对每个双张组的实际请求状态。额外采集整卡 P-state、核心和显存时钟、功耗和温度。保持相同采样、帧数与间隔，避免并行压测，报告背景负载及跨轮波动。比较同为开启的两后端，并用同批关闭组复核性能和内存变化。
- CUDA 实验构建以当前 CUDA device 的 LUID 查找 Boost 控制设备。确认关闭组未请求 Boost，开启组驱动接受请求并采到可比较的实际频率。报告控制设备的开销和测量限制。正式分发仍使用现行 D3D11 后端。真实 Chrome 的读取、MSE 和实显留在发行验收。

复用[实验构建](#实验构建与复测命令)，从当前源码重新构建并把两套 Release 放到新的隔离目录。本次将 `worker-ab` 两套运行库和 Host `.txt` 布局复用到 `boost-ab/{d3d11,cuda}`，其中 `.txt` 第一行指向新的各自根目录。当前 CUDA 构建需把 `webvfg-windows-boost.dll` 放到 `vfg-frames.exe` 同一目录。下列命令在单卡试验机上执行，`-i 0` 对应 Worker 使用的 RTX 4070 Ti。复测使用新的报告目录。

```powershell
$study = 'build/cuda-backend-study'
$report = "$study/boost-ab"
$gpuQuery = 'timestamp,pstate,clocks.current.graphics,clocks.current.memory,temperature.gpu,power.draw,utilization.gpu,utilization.encoder'
$monitor = Start-Process -FilePath (Get-Command nvidia-smi.exe).Source `
    -ArgumentList @('-i','0',"--query-gpu=$gpuQuery",'--format=csv,nounits','-lms','500') `
    -RedirectStandardOutput "$report/gpu.csv" -RedirectStandardError "$report/gpu.stderr.log" -WindowStyle Hidden -PassThru
$env:WEBVFG_REPLAY_MEMORY = '1'
try {
    foreach ($height in 2160,1440) {
        $modes = if ($height -eq 2160) { 1,1,0,0,0,0,1,1 } else { 0,0,1,1,1,1,0,0 }
        $backends = 'd3d11','cuda','cuda','d3d11','d3d11','cuda','cuda','d3d11'
        for ($i = 0; $i -lt $backends.Count; $i++) {
            Start-Sleep -Seconds 3
            $backend = $backends[$i]
            $mode = $modes[$i]
            $env:WEBVFG_REPLAY_GPU_BOOST = "$mode"
            $benchHost = "$report/$backend/build/native-player/Release/webvfg-native-host.exe"
            $run = "$height-$($i + 1)-$backend-$mode"
            node tools/measure-frame-stages.mjs $benchHost "$study/$($height)p.nv12" "$report/$run" $height 360
            if ($LASTEXITCODE -ne 0) { throw "$run failed" }
        }
    }
} finally {
    if (!$monitor.HasExited) { Stop-Process -Id $monitor.Id }
    Remove-Item Env:WEBVFG_REPLAY_GPU_BOOST,Env:WEBVFG_REPLAY_MEMORY
}
```

2026-12-21，正常 Release 与两个隔离 Release 均构建通过。`check-mvp-policy.mjs`、`check-frame-pipeline.mjs`、两后端离线 Worker 的帧对、RGBA/NV12、重配与重连检查通过。16 轮按序返回全部帧。Boost 开启和关闭组的逐对状态符合预期，所有开启稳态整卡采样的 P-state 和频率一致。同后端同分辨率的逐组回包字节数一致。CUDA Boost 热切换、像素复跑、引擎时间与真实 Chrome 本轮未覆盖。[资源复用与分组结果](frame-pipeline-experiments.md#cuda-资源复用与-gpu-boost-对照)

## 性能复测

用可读取的 1080p30 SDR 样片建立基线，再测受影响的 1440p30、1440p60 或 4K30 档位。涉及传输或编码容量时加测高纹理样片。先注册本机后台，再用 Node.js 22+ 和可见原版 Chrome 走真实扩展弹窗流程。脚本使用独立 Chrome 配置，输出目录须为新目录。[构建与注册](development.md#从源码构建)

```powershell
$sample = 'D:\videos\sample-1080p30.mp4'
node tools/measure-uplink.mjs $sample build/sdk-cache/PresentMon-2.6.0-x64.exe build/mvp-1080p30
node tools/summarize-uplink.mjs build/mvp-1080p30
```

也可传入 YouTube `watch` URL。默认锁定 1440p，`WEBVFG_BENCH_HEIGHT` 可设为 720、1080、1440 或 2160。60 FPS 源在命令的输出目录后追加参数 `60`。测量前验证源帧率，在独立测试配置中授予站点回环权限。本地生产链路可设置 `WEBVFG_BENCH_STRICT_CSP=1`。[独立 4K30 原样回送基准](#4k30-原样回送基准)

A/B 各组使用新报告目录，交替运行并保持源轨、媒体区间、分辨率、源帧率、Chrome、驱动、GPU 和显示刷新率一致。比较上游改动时固定 MSE 播放预留。按源 PTS 对齐各组，区分冷启动、稳态和重配。记录源 PTS 覆盖率、接纳率、最长连续漏帧、各段 P50/P95/P99、队列组数和字节峰值、最老帧龄、MSE `waiting`、音画偏差及 PresentMon 实显帧间隔。端到端延迟按帧计算，页面帧回调、`updateend` 和 Windows 实显分别报告。基准报告单列槽内等待、码流回收和交付、fMP4 封装排队及耗时。[视频统计口径](web-vfg-design.md#视频统计) · [浏览器基准脚本](../tools/measure-uplink.mjs) · [汇总脚本](../tools/summarize-uplink.mjs)

普通测量按组校验 NV12、I420 或 RGBA 的上行字节数，NV12 像素校验与采样仍要求全程 NV12。汇总的 `stageFps` 使用整段墙钟窗口，`inputFormats` 和 `outputFps` 使用固定源 PTS 区间。后者只比较两端时间齐全的同一批回包，旧报告缺字段时显示空值。详情见[分段诊断](frame-pipeline.md#分段诊断)。

先用低开销计时测量，再单独做深度追踪和像素校验。设置 `WEBVFG_MSE_TRACE=1` 记录 Chrome 媒体追踪。汇总按 HEVC 时间戳及显示提交匹配源帧、回包、MSE 追加、`waiting` 与 PresentMon 实显。逐帧归因只使用可靠匹配的帧。

源码构建还可用 `WEBVFG_UPLINK_VERIFY_PIXELS=1` 单独核对 NV12 上行与无损 HEVC 编解码的像素字节。校验时会读回编码输入纹理，耗时不计入性能基准。

历史实播对照及原始报告位置见[早期严格 CSP 实播](frame-pipeline-experiments.md#早期严格-csp-实播对照)、[HEVC 下行与 MSE](frame-pipeline-experiments.md#hevc-下行与-mse-播放缓冲)和[同步版真实网页长测](frame-pipeline-experiments.md#同步版真实网页长测)。

## 4K30 原样回送基准

脚本在独立 Chrome 配置预授予本机测试页回环权限。测试页的 CSP 拒绝网页 Worker、iframe 和 WebSocket，ISOLATED 内容脚本使用双 WebSocket 连接回送 Host。测试 Host 校验 Origin 和两张票据，收齐后发送 `accepted` 并原样回送源帧包。视频模式以 `MediaStreamTrackGenerator` 回显，统计 Chrome 帧回调。VFG、HEVC 和 MSE 另用正式链路验证。

用 Node.js 22+ 和原版 Chrome 运行。`webvfg-frame-echo` 是需显式构建的开发目标，发布构建只使用生产 Host。每轮使用一个新报告目录。`upload-capacity`、`download-capacity` 和 `duplex-capacity` 测有界饱和容量，`upload`、`download` 和 `duplex` 按 30 FPS 发包，`verify` 逐字节核对回包。`video` 测样片媒体时间 5–17 秒，可在样片参数后传入旧版 `frame-player.js` 进行 A/B。数据和逐帧时间写入每轮的 `report.json`。

测试 Host 默认使用系统下行发送缓冲，上行接收缓冲为 4 MiB。`WEBVFG_ECHO_SEND_BUFFER=8388608` 可复现旧基线。原始回显默认预留 125 ms，`WEBVFG_ECHO_PRESENT_DELAY_MS=0` 可对照立即回显。`WEBVFG_ECHO_MESSAGE_BYTES=4194304` 将一个原包分成最多 4 MiB 的下行消息。`WEBVFG_ECHO_FRAGMENT_BYTES=131072` 仅改变 WebSocket 协议分片。整帧回送时可用 `WEBVFG_ECHO_TRACE=1` 记录 Chrome NetLog 和 Host 逐帧计时，再运行 `node tools/analyze-frame-echo.mjs <报告目录>` 对齐两端。

以每帧 12,441,600 像素字节的 4K30 NV12 流量核对两方向各 373.248 MB/s，按相同源 PTS 窗口记录收帧、回显、连续漏帧和回调间隔。长尾对照另记 `send()`、Chrome socket 写入、Host 首字节和收齐、排队、写出及页面收包。使用无追踪轮评估吞吐，独立追踪轮定位等待。改测试链路时按范围检查原样字节、帧序、额度及慢消费者、seek、重配和断线的资源清理。启用下行切分时校验按序拼回整帧后才归还额度，停止时释放未完成的拼装和定时回显。

```powershell
cmake --preset windows-dev
cmake --build --preset windows-release --target webvfg-frame-echo
node tools/measure-frame-echo.mjs verify build/echo-verify
node tools/measure-frame-echo.mjs download build/echo-download
node tools/measure-frame-echo.mjs duplex build/echo-duplex
$env:WEBVFG_ECHO_HEADED = '1'
node tools/measure-frame-echo.mjs video build/echo-video D:\videos\sample-4k30-bt709.mp4
```

[回送基准历史结果](frame-pipeline-experiments.md#4k30-扩展回送基准)

## 历史功能验证记录

### 720p 分段统计与孤立漏帧

2026-12-18，Node.js 24.19，RTX 4070 Ti，驱动 621.47。未启动浏览器。使用原版 `c4cc36e` 和修改后的内容脚本分别驱动同一生产 Release Host。Node 模拟源帧回调、像素读回和 MSE 追加，双 WebSocket、GPU 上传、VFG、同步无损 NVENC 和 fMP4 均为真实执行。逐组检查上行标志、PTS、ACK、回包张数、`tfdt` 起始时间和 `trun` 单张时长。短测和长测都用[同一组样片和人工缺口](720p-performance.md#单帧缺口-ab)。

- `node tools/check-frame-pipeline.mjs` 和 `node tools/check-mvp-policy.mjs` 通过。模拟稳态 60 组、120 张生成回包、120 张完成追加、120 次合成提交和 100 次有效回调，另核对 20 次回调漏采。覆盖单帧与连续缺口、同亮度变色、帧率抖动、暂停、旧 ACK、旧追加、重绑、重配、慢写轨、过期归因和异常张数断线恢复。中英文统计、十秒窗口和关闭诊断通过。旧 NV12 与 RGBA 两份报告各识别 270 组。离线分块解析大报告及新旧版汇总通过。
- 完整输入各 180 组时，720p60 和竖屏 720p30 均返回 359 张。缺帧输入各返回 317 和 335 张。FFmpeg 离线解码后，保留的 159 和 168 张原帧的亮度平面分别与完整输入对应输出逐字节一致。以完整输入中被抽去的原帧为参考，比较重复上一帧和使用新中间帧的 8 位亮度平均绝对误差，60 FPS 从 2.44 降至 0.69，30 FPS 从 8.44 降至 4.15。33 处均改善。此对照不覆盖所有切镜、快速运动或色度误差。
- 每轮 30 秒，循环相同的 3 秒横屏或 6 秒竖屏原始像素，保持 PTS 递增。A 为原版，B 为新版。横屏尾部另发 6 组凑齐诊断批次，以下统计排除这 6 组。60 FPS 的一次 B 轮在第 598 个输入没有立即发出时触发了测试脚本断言。改为排空后核对每个输入和输出，保留帧序、数量与零额外丢弃断言，重跑该轮。回包时间从 Node 发送到 Node 收齐，不能代替取帧到实显延迟。

| 30 秒窗口 | A1 | B1 | B2 | A2 |
| --- | ---: | ---: | ---: | ---: |
| 720p60 接纳 / 送入 | 1590/1590 | 1590/1590 | 1590/1590 | 1590/1590 |
| 返回张数 / 时长缺口（ms） | 2969 / 3500 | 3179 / 0 | 3179 / 0 | 2969 / 3500 |
| 发送至回包 P95 / P99（ms） | 15.92 / 19.12 | 16.15 / 20.41 | 17.07 / 20.19 | 16.26 / 21.30 |
| 竖屏 720p30 接纳 / 送入 | 840/840 | 840/840 | 840/840 | 840/840 |
| 返回张数 / 时长缺口（ms） | 1619 / 3000 | 1679 / 0 | 1679 / 0 | 1619 / 3000 |
| 发送至回包 P95 / P99（ms） | 18.77 / 21.19 | 20.69 / 21.69 | 21.52 / 24.30 | 16.69 / 19.08 |

每轮零额外队列丢弃，保留帧对补回 210 或 60 张，未增加实际采到的源帧数。代价是下行字节增加约 2.6% 和 3.3%。新版 30 FPS 两轮回包 P95 均高于基线，60 FPS 也未见稳定降时延。计时起点在页面取样判断之后。单独统计模拟读回完成到调用发送的 P95，原版为 0.486–0.544 ms，新版为 0.507–0.524 ms。已通过 `cmake --preset windows-dev`、`cmake --build --preset windows-release` 和 `git diff --check`。

本机原始记录位于 `build/diagnose-720-1218` 的 `long-*-*.json` 和 `quality-*.json`，离线驱动脚本为 `p0-real.mjs` 和 `check-output.mjs`。上述临时文件不入库。实际网页收帧、MSE 解码、合成、实显、音画偏差和面板布局未测。按双张平分 PTS 差能保持组时长，前一组已提交，缺口内的两张图片相对理想时刻可能提前半个源周期，仍需实播核对。

### CI 标签发布验证记录

- 2026-12-08，本地解析工作流并核对仅匹配 `v*` 标签推送、Windows 打包与校验、产物交接、Release 发布权限及缺少再分发设置时的报错。对现有 0.6.13 验证包运行 CI 校验步骤，`v0.6.13` 通过，`v0.6.12` 因标签与包版本不符而失败。两项 Node.js 回归和 `git diff --check` 通过。GitHub Actions 触发和在线发布未实跑。

### CI 依赖缓存验证记录

- 2026-12-08，在本地 Windows 以 MSVC 19.52 和 CMake 4.3.1 模拟标签构建，只恢复 Boost 源码归档、NVENC 头文件和 NVIDIA VFX wheel，并使用不可用的 HTTPS 代理阻断上游下载。0.6.13 Windows ZIP 生成成功，原生可执行文件、VFX 运行库、Boost 许可、扩展清单和配套 SHA-256 均通过检查。三项缓存准备命令及 `windows-dev` 配置和 Release 构建通过。
- 工作流 YAML、预热触发条件、恢复与保存路径、标签构建条件及 wheel 再分发开关通过静态检查。空 NVENC 缓存按预期尝试下载，并在网络失败后清理临时文件。两项 Node.js 回归均通过。GitHub Actions 实际缓存恢复和发布未运行。

### 发行包许可证验证记录

- 2026-12-08，本地使用 `tools/package-windows.ps1` 在独立目录构建并生成 0.6.12 验证包。ZIP 根目录的 `LICENSE` 与仓库文件逐字节一致，Boost 和 NVIDIA 许可文件及两份安装指南均在包内，ZIP 完整性和配套 SHA-256 校验通过。

### 播放器重绑验证记录

- `node tools/check-frame-pipeline.mjs`、`node tools/check-mvp-policy.mjs` 和 `git diff --check` 通过。模拟回归覆盖同尺寸重绑时的双连接和 SourceBuffer 复用、旧 ACK、迟到回包和慢追加的清理、首帧不连续标志、恢复增强、缓冲后续播、原始尺寸变化时的重配、移除超时和断线。实际 Chrome 切换的卡顿和回退、PresentMon 延迟留待实播验证。
- 2026-12-05，Chrome 158.0.8127.89 在独立配置的本地页用同一组布局对比修复前后。依次绑定四个播放器，覆盖普通滚动、滚动容器缩放、位移以及应用于 `video` 的通用样式。修复前回显矩形四项的最大偏差为 54.203 CSS 像素，修复后为 0.5。统计位置和模拟全屏分支一并通过。两项脚本回归及 `git diff --check` 通过，新增回归覆盖无法测量时恢复原画面。页面布局对比使用模拟媒体和连接，实际站点和全屏实播留待复测。

### 双语功能验证记录

- Chrome 158 加载从 Windows 发行 ZIP 解压的扩展，验证 `zh-CN` 和 `en-US` 的扩展名称、弹窗和带参数的状态文案，并确认 `fr` 和 `zh-TW` 回退英文。两套资源各有 243 条消息，键和占位符一致，ZIP 校验与 SHA-256 均通过。
- `check-mvp-policy.mjs` 和 `check-frame-pipeline.mjs` 验证两种语言下的握手诊断、已知和未知错误码、旧 Host 的失败响应及停止增强后的恢复。包内 Host 在 Native Messaging 和双 WebSocket 上实测返回英文诊断，覆盖运行组件缺失、无效请求、无效配置、无效源帧和初始化失败。
- 解压 Windows 发行 ZIP 后，从英文和简体中文安装指南分别按顶部相对链接打开目标文件，确认双向切换通过。两份指南与源码一致，ZIP 的 SHA-256 校验通过。
- 测试机使用 Intel 核显。RTX 插帧成功后的实播画面和统计叠层尚未实测。

### 视频统计验证记录

- 2026-12-19，统计面板分层改版通过 `node tools/check-frame-pipeline.mjs`、`node tools/check-mvp-policy.mjs` 与上文的面板回放命令。Node 24.19.0 回放 9 份记录的 27 个时间窗，逐窗核对简洁读数、详细首行和两种回显速率、浏览器丢帧及漏采。模拟覆盖序号损坏与恢复、MSE 等待和缓冲余量、追加后延迟、seek 和重配的旧样本隔离，以及简洁档不读取播放质量。
- 同日重跑 `check-page-cost.mjs`，三档各 8 轮，每轮 892 张输入、1,777 张输出。帧序和计数一致。关闭与简洁档每轮原视频时钟读取及音画采样均为零。详细档保留 1,777 个音画样本，为面板的当前缓冲余量增加 12 次增强时钟读取。结果见 `build/layered-stats-page-cost.json`。
- 同日用 Chrome 159.0.8154.108、本地 4K30 样片、已注册的 Release Host 和预授予的回环权限，在严格 CSP 页面实测中英文详细档。常规播放器的摘要为一行，320 CSS px 播放器内按原视频和增强两项换行，面板宽 304 CSS px。窄播放器中，诊断内容可向视频下方延伸。两种语言均通过拖动后回到原画面、恢复增强及原生视频全屏。截图及报告位于 `build/layered-stats-zh-final` 和 `build/layered-stats-en-verified`。实体屏幕实显、网站兼容性和权限提示未复测。
- Chrome 158 实测三档统计的简体中文和英文文案、法语和繁体中文的英文回退，以及默认关闭和切换后保存。
- `check-mvp-policy.mjs` 检查设置持久化和当前会话更新。`check-frame-pipeline.mjs` 使用模拟帧回调验证输出 60 FPS 和 47 FPS、回退显示占位符、暂停和后台隐藏、拖动后重采样，以及仅由详细调试档启用 Host 诊断。
- 2026-12-05 两项脚本回归均通过。新增双语断言覆盖零值、无样本、少量样本、跨进程标记、两帧片段只计一次、无回显时的追加、五秒窗口、seek 和重配的旧样本隔离。
- 同日在 Chrome 158.0.8127.89、RTX 4070 Ti（驱动 621.14）上，以本地 4K30 样片在严格 CSP 下验证简体中文及英文详细面板。320 CSS px 播放器内速率按指标换行，原生视频全屏显示叠层，seek 后出现原画面状态和占位符，恢复增强后再次显示帧回调速率。实播预授予回环权限，分辨率重配及在途旧追加使用模拟回归。本轮验证面板与采样，未测量 Windows 实显或性能差异。报告见 `build/detailed-stats-zh-layout-20261205` 和 `build/detailed-stats-en-layout-20261205`。
- 精简中英文标签和单位后，两项脚本回归及 `git diff --check` 通过。同一 Chrome 和本地样片在两种语言下通过常规播放器、320 CSS px 播放器、原生全屏和 seek 后恢复检查。报告见 `build/detailed-stats-copy-zh` 和 `build/detailed-stats-copy-en`。

### 开发依赖验证记录

- 在独立构建目录中实测 CMake 首次自动下载并校验 NVENC 头文件及 NVIDIA wheel，随后成功提取运行库。已有缓存时，验证无网络配置、缺失 DLL 的离线补齐和自定义 `NVENC_ROOT`。
- 本地 `windows-dev` 配置、Release 构建、`windows-clangd`、纯编译模式及发行打包均通过。迁移到纯 CMake 后，在 `PATH` 无 Python 的环境重新验证了离线 Release 构建、单文件补齐和发行打包。发行 ZIP 含完整的 5 个 DLL、5 份许可相关文件及两套扩展语言资源。RTX 实播未测。
