# Web VFG 验证指南

现行产品行为、协议和恢复规则见[规格与设计](web-vfg-design.md)。验证按改动范围选取，交付时记录实际执行的检查、结果、测试环境和未验证项。

## 面板帧率统计

验收使用同一批增强回调的时间和呈现序号。60 FPS 源每秒提交 120 张增强帧、收到 100 次有效回调时，简洁档显示 `60 → 120 FPS`。详细档顶部显示源分辨率、前后帧率及合成提交口径，回显组分列 120、100 和 20 张漏采。注入缺失、非法、重复及倒退序号时，简洁档用相同格式显示有效回调速率。详细档顶部标明回调口径并解释原因，合成提交与漏采显示 `—`，待窗口恢复可靠后回到合成口径。独立注入浏览器丢帧、过滤回调与未匹配 tick 验证计数。

验证详细档按源与上行、增强回显、延迟排序。注入 MSE 等待、缓冲余量和追加后至预计呈现的样本，核对计数窗口、样本数及跨播放段清空。重复时间戳、门槛过滤和取帧细分数据仍可从报告读取。检查等待首帧、原画面回退、暂停、后台、换源、seek、重配、切换档位以及中英文。简洁档不额外启用诊断、读播放质量或改变上行和回显。用 Chrome 320 CSS px 播放器检查标题、指标换行和全屏定位。与同段 Windows 显示比较只用于说明统计口径。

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

关闭与简洁档每轮原视频时钟读取 1,777 → 0，增强时钟读取 2,676 → 1,784，源尺寸读取 17,826 → 12,474。详细档保留 1,777 个音画样本。关闭与简洁档要在区间前显式开启 `webvfg-profile` 才有 `samples`，单次 `webvfg-measure` 只取快照。额外对照只禁用成功门槛复用，关闭档增强回调累计耗时由无缓存的 5.86 / 6.44 ms 降至 4.30 / 4.70 ms。已通过门槛更新、尺寸变化、采样重置、切换诊断与迟到回调、双连接、慢 MSE、seek、换源、重配与断线恢复回归。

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

[分段结果](720p-performance.md#2026-12-19-单路径复核)。两次反序复测的回包分别由 387 增至 403 张、405 增至 416 张。每轮零额外丢弃，帧头、顺序、时长、ACK 和在途额度归零通过。首次 A/B 的新增中间帧共 27 张，逐张亮度均优于保持上一帧。两项 Node 回归、旧版和新版诊断汇总通过。覆盖首次与反复缺口、格式切换、疑似切镜、30/59.94/60 FPS、尺寸边界、慢追加、seek、重配、断线及原画面恢复。未新增浏览器实测，未验证问题网站、真实回显、色度误差、长期音画同步或屏幕实显。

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

设置和帧流水线检查通过。覆盖四档上限与超限、连续重复、序号回退、双槽乱序和探测期间 seek、重配、慢 MSE、换源、断线和中英文诊断。新旧报告汇总通过，模拟 4 ms 调度和 2 ms 同步耗时均正确还原，30 次回调中一次重复，29 次缺少原色标注明确归入缺少色彩信息。本机基线、回包数据和同步计时分别见 `build/diagnose-720-1218` 下的 `before-source-recovery.js`、`host-dup-*.json` 和 `capture-recovery-ab.json`。

```powershell
$baseline = 'build/diagnose-720-1218/before-source-recovery.js'
node tools/check-mvp-policy.mjs
node tools/check-frame-pipeline.mjs
node tools/check-frame-pipeline.mjs --source-ab $baseline
node tools/check-frame-pipeline.mjs --capture-ab $baseline
node tools/summarize-uplink.mjs build/diagnose-720-1218/recovery-summary build/diagnose-720-1218/mock-summary
```

## VFG 等待与推理长尾

相同 720p60 NV12 像素、PTS、速率和环境交替对照，记录 VFG 墙钟、事件、调用和同步时间、超过 16.67 ms 的组数、ACK 与完整回包 P95/P99、接纳率和丢弃。分别验证低负载及可复现的慢区间，诊断与普通模式分开。保留优化需有可复查的阶段收益，不降低画质、不破坏帧序与时长、接纳和资源回收。对连续样片比较所有编码帧像素，覆盖 seek、重配及断线。未复现的历史尖峰须单独说明。对暂停恢复时的重新请求检查首组耗时，模拟慢驱动时验证帧线程无需等待，销毁设备前停止线程池回调。

### GPU Boost 开关验收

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

在开发版 Release 的 Host 同名 txt 配置就绪后运行。下例以当前目录下已有的 720p60 视频为输入。`default` 模拟未传字段，`off` 明确关闭，`auto` 显式勾选并服从供电条件，`toggle` 在支持 Boost 的接电机器上检查同会话切换。默认每轮 30 秒，末尾追加 `30 off` 可关闭详细诊断。追加 `12 detailed 12` 可在第六秒插入 12 秒静默，保持连接和源 PTS 连续。详细模式的驱动请求计数仅统计已收到的完整追踪批，组总耗时与收发统计覆盖全部二进制回包。

```powershell
ffmpeg -v error -ss 5 -i 720p60.mp4 -frames:v 180 -pix_fmt nv12 -f rawvideo build/vfg-720p60.nv12
node tools/check-vfg-tail.mjs build/vfg-720p60.nv12 default build/default.json 10
node tools/check-vfg-tail.mjs build/vfg-720p60.nv12 toggle build/toggle.json 12
node tools/check-vfg-tail.mjs build/vfg-720p60.nv12 off build/off1.json
node tools/check-vfg-tail.mjs build/vfg-720p60.nv12 auto build/on1.json
node tools/check-vfg-tail.mjs build/vfg-720p60.nv12 auto build/on2.json
node tools/check-vfg-tail.mjs build/vfg-720p60.nv12 off build/off2.json
```

## 720p 原生 YUV 与取帧回调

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

- `cmake --preset windows-dev`、`cmake --build --preset windows-release`、策略和帧回归脚本通过。新旧能力组合、模拟裁剪、色彩不明、切换量程时的缺口保护、慢 MSE、重新绑定、读回积压和中位数对照均覆盖。真实 Host 暂停下行时收到 6 个 ACK，恢复后 14 组按序完成。seek、4K 到 1080p 重配、断线与新会话恢复通过。8 类非法包均被拒且未给 ACK。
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
| 扩展弹窗 | 核对中英文及浅色和深色布局。用鼠标拖动两个滑块，确认读数即时更新、后台刷新不打断预览，松开后只保存最终档。用 Tab、方向键和空格操作各控件并检查焦点。逐档核对分辨率、帧率、统计及 GPU Boost 的实际存储值。重新打开后还原选择，保存失败时显示原因并恢复后台保存值。 |
| 自动增强开关 | 在普通网页和浏览器内部页切换主开关，重新打开后核对保存状态。关闭时停止当前会话，恢复原视频。核对开关和播放状态独立显示，未启用、无视频、正常增强和等待授权期间没有冗余操作。按场景核对站点及嵌入授权、回环询问与拒绝、CDN 恢复、重试及切换入口，检查授权失败时原画面和全局开关状态。 |
| 扩展图标 | 核对工具栏所需的小尺寸 PNG 和管理页与安装用的资源。Chrome 可加载扩展并显示新图标，弹窗使用相同标识。检查发行 ZIP 中清单引用的图标路径和实际尺寸。 |
| 视频统计 | 检查默认关闭及档位持久化。每秒提交 60 帧、有效回调 47 次时，简洁档显示 `30 → 60 FPS`，详细档顶部显示原分辨率、前后帧率及口径，回显组分列 60、47、浏览器丢帧和漏采 13。缺少序号时简洁档显示 `30 → 47 FPS`，详细档说明回调口径和原因。等待或临时回退时简洁档显示 `30 → — FPS`，详细档说明原画面状态。检查暂停和后台隐藏、拖动或重配后重新采样，以及简洁档和关闭档的 Host 诊断状态。 |
| 分段计数 | 离线注入 60 组、120 张回包、120 张完成追加和 100 次有效回调，独立核对合成序号增量。覆盖未匹配 tick、慢追加、源 PTS 跳变、阻塞和过期、双语面板、十秒汇总、旧段迟到和关闭诊断。 |
| 孤立漏帧 | 对稳定 30/60 FPS 的同镜头单帧缺口核对真实 PTS、连续标志、双张及合计时长。切镜、抖动、相邻多次缺口、跨段和多帧缺口必须重置。离线对照相同 PTS 的生产 Host 回包，核对帧序、ACK、组数、时长和原画面恢复。[诊断与对照](720p-performance.md) |
| 详细调试 | 自动回归核对双语文案、有效零值、无样本占位、少量样本及跨进程标记。模拟慢 `updateend`、一片段出两帧、无回显的追加、seek 时旧追加迟到及分辨率重配。核对旧片段只归还自身额度，延迟的样本数及计时按当前播放段统计。用可见 Chrome 检查中英文的窄播放器、全屏和等待时的版面。 |
| 播放与恢复 | 在可见原版 Chrome 中用真实按钮开启增强。检查原控件和音频、拖动进度、切清晰度、播放器重建、进出全屏及关闭增强后的恢复。 |
| 播放器重绑 | 帧流水线脚本检查暂停或短暂缓冲后的续播、同文档同尺寸重绑复用双连接和 SourceBuffer、旧 ACK 与回包按序结算、新播放器首帧重置帧对、尺寸变化时重配、查找超时及断线释放。实际 Chrome 检查切换时显示原画面、保留音频及恢复增强。 |
| 滚动与回显定位 | 在 Chrome 中连续滚动及重绑多个播放器，覆盖容器的 CSS `zoom`、平移和页面对 `video` 的位移样式。滚动后回显与当前原视频的目标矩形对齐，累计误差不超过 1 CSS 像素。检查不可测量时显示原画面，以及视频统计和全屏回显的定位。 |
| 回环与 CSP | 在禁用页面 Worker、iframe 和页面回环请求、允许 MSE 回显的 CSP 下，验证 Chrome 授权的询问、允许与拒绝。检查两条 WebSocket 都返回 `101` 后才上传帧，任一握手失败或断开时恢复原画面，MSE `blob:` 被阻止时保留原画面。帧流水线脚本覆盖授权门槛、握手顺序、NV12 有序读回、读回超时恢复、慢 MSE 的额度归还和 seek、重配、关闭。 |
| 开启延迟 | 模拟第 10 个帧率样本唤醒跟随，确认门槛仍能阻止超限视频。核对 Worker 预热命中、尺寸或文档不符、超时及取消后的冷启动。用同一 1440p30 和 4K30 样片做 Chrome A/B，记录打开弹窗到点击的时间、点击到首张可见插值帧预计呈现的 P50/P95，以及切换后两秒的等待和回退。 |
| 跨域直链 | 验证匿名、带凭据和缺失 CORS 头的媒体。确认扩展在已有站点权限时自动补头，仅重载试读成功的原地址，失败时继续原播放。策略脚本检查试读状态与规则范围。 |
| HLS 点播 | 验证明文和 AES-128 点播可试读与拖动，附加规则覆盖入口之后的清单与分片。覆盖后台 `403` 后页内重试、实际配额不足、密钥缺头后重试一次及独立密钥来源、持续 `403` 等失败场景。检查失败或离开文档后规则清理。 |
| 像素与绿屏 | 用源码构建的像素校验比较上行与后台收到的 NV12 字节，以及编码前与解码后的 NV12。离线包用彩条样片确认插帧实际生效后继续播 10 秒，并检查第 10 秒的颜色。 |
| 性能 | 用相同样片、设置和显示刷新率对比源帧接纳率、队列丢帧、各阶段 P95 与 PresentMon 实显。页面帧回调和 Windows 实显分别报告。[性能复测](#性能复测) |
| 开发依赖 | 缺少 NVENC 头文件时，CMake 配置自动下载固定版本并校验 SHA-256。默认开发构建仅用 CMake 自动下载、校验 VFX wheel 并提取 DLL 和许可文件，无需安装 Python。缓存就绪后可离线重新配置和构建，删除单个运行库文件后可用缓存 wheel 补齐。已有 Video Codec SDK 可通过 `NVENC_ROOT` 使用。 |
| CI 标签发布 | 推送 `main` 或其他日常开发分支时无工作流运行。推送与项目版本一致的 `v*` 标签时，Windows 构建、验证 ZIP，并在 `WEBVFG_VFX_REDISTRIBUTION=true` 时将 ZIP 和 SHA-256 发布到对应 GitHub Release。缺少再分发设置时，发布任务给出明确报错。 |
| CI 依赖缓存 | 标签打包复用开发构建的 CMake 依赖准备逻辑。同一标签重跑时可恢复其缓存，命中时打包日志无对应依赖的上游下载，缺失时仍可下载并校验。核对 `WEBVFG_VFX_REDISTRIBUTION` 对 wheel 缓存及产物分发的控制。 |
| 离线安装 | CI 检查 ZIP 包含两个 C++ 可执行文件和所需 VFG 运行库，并排除 Python 运行时及其依赖。手工升级时重新运行安装入口，并确认 Chrome 注册指向新版 Host。 |
| 双语安装指南 | 发行 ZIP 根目录包含默认英文 `README.md` 和简体中文 `README.zh-CN.md`。两份指南顶部使用相对链接互相切换，解压后从任一版本都能打开另一版本。打包脚本校验两份文件及其切换链接。 |
| 项目许可证 | 用发布脚本生成 Windows ZIP，核对根目录的 `LICENSE` 与仓库文件逐字节一致，Boost 和 NVIDIA 许可文件仍在包内。打包脚本检查 ZIP 中的 `LICENSE` 存在且非空。 |
| 双语界面 | 简体中文和英文环境下分别验证扩展元数据、弹窗、网页状态和关键错误提示。第三种语言使用英文。检查两套资源键和占位符一致，握手及错误分支通过字段判断。 |
| Host 诊断与语言打包 | 注入已知、未知以及旧版仅有 `error` 的失败响应，验证本地化提示和原画面恢复。检查发行 ZIP 的默认语言及 `chrome-extension/_locales/en/messages.json`、`chrome-extension/_locales/zh_CN/messages.json` 两个资源路径。 |

帧链路改动按受影响阶段注入慢 GPU、慢封装、慢读、慢 MSE 或进程退出，检查队列有界、在途工作可取消及超时后恢复原画面。覆盖暂停、seek、重配、结果迟到和断线。[帧流水线设计](frame-pipeline.md)

### 扩展弹窗重构

2026-12-19，使用独立的 Chrome 159 配置和本地空白网页打开工具栏扩展弹窗。中英文的浅色、深色布局通过，所测无视频状态约为 378 × 555 CSS 像素。两个滑块的鼠标拖动、拖动期间的后台刷新、松开保存、方向键选档、统计分段、GPU Boost 开关和重新打开后的设置恢复均通过。点击增强与恢复按钮后，自动增强状态正确切换。注入保存失败后显示错误并恢复已保存的值。模拟回环被拒绝后，站点设置按钮成功打开 Chrome 设置。

`cmake --preset windows-dev`、`cmake --build --preset windows-release`、策略和帧流水线回归均通过。此次未跑视频实播或 Chrome 回环授权对话框。

### 自动增强主开关

2026-12-19，Chrome 159 的中英文浅色和深色弹窗通过。普通网页与浏览器内部页的主开关均能用鼠标或空格切换。重新打开后能读回开关状态，模拟保存失败后恢复已保存状态。通过策略脚本和 Chrome 注入状态核对无视频、正常跟随、站点与嵌入授权、回环询问、等待与拒绝、重试及切换按钮，模拟回环拒绝时成功打开 Chrome 站点设置。浏览器原生权限弹窗未交互验证。

用本地带音频的 1080p30 样片运行 `tools/measure-uplink.mjs`。打开主开关后收到并显示 HEVC 增强画面，关闭后恢复原媒体地址，原播放器控件仍可用且音频继续播放。结果位于本机 `build/popup-switch-playback-final`。开发配置、Release 构建、策略脚本和帧流水线回归通过。

### 扩展图标

2026-12-19，Chrome 159 加载开发扩展，验证工具栏弹窗入口、弹窗标识、扩展管理页的 48 像素图标和全部清单图标的解码。开发构建、策略与帧流水线回归、Windows 发行打包均通过。ZIP 内的清单图标路径和五种 PNG 尺寸均与开发构建一致。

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

- `node tools/check-frame-pipeline.mjs` 和 `node tools/check-mvp-policy.mjs` 通过。模拟稳态 60 组、120 张生成回包、120 张完成追加、120 次合成提交和 100 次有效回调，另核对 20 次回调漏采。覆盖单帧与连续缺口、同亮度变色、帧率抖动、暂停、旧 ACK、旧追加、重绑、重配、慢 MSE、过期归因和异常张数断线恢复。中英文统计、十秒窗口和关闭诊断通过。旧 NV12 与 RGBA 两份报告各识别 270 组。离线分块解析大报告及新旧版汇总通过。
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
