# Web VFG 验证指南

现行产品行为、协议和恢复规则见[规格与设计](web-vfg-design.md)。验证按改动范围选取，交付时记录实际执行的检查、结果、测试环境和未验证项。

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
| 视频统计 | 检查默认关闭、切换三档后立即应用并保存选择。用帧回调样本验证简洁档 `30 → 60 FPS`、输出降至 47 FPS 时显示 `30 → 47 FPS`、等待或临时回退时显示 `30 → — FPS`。检查暂停和后台隐藏、拖动或重配后重新采样，以及简洁档和关闭档的 Host 诊断状态。 |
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

- Chrome 158 实测三档统计的简体中文和英文文案、法语和繁体中文的英文回退，以及默认关闭和切换后保存。
- `check-mvp-policy.mjs` 检查设置持久化和当前会话更新。`check-frame-pipeline.mjs` 使用模拟帧回调验证输出 60 FPS 和 47 FPS、回退显示占位符、暂停和后台隐藏、拖动后重采样，以及仅由详细调试档启用 Host 诊断。
- 2026-12-05 两项脚本回归均通过。新增双语断言覆盖零值、无样本、少量样本、跨进程标记、两帧片段只计一次、无回显时的追加、五秒窗口、seek 和重配的旧样本隔离。
- 同日在 Chrome 158.0.8127.89、RTX 4070 Ti（驱动 621.14）上，以本地 4K30 样片在严格 CSP 下验证简体中文及英文详细面板。320 CSS px 播放器内速率按指标换行，原生视频全屏显示叠层，seek 后出现原画面状态和占位符，恢复增强后再次显示帧回调速率。实播预授予回环权限，分辨率重配及在途旧追加使用模拟回归。本轮验证面板与采样，未测量 Windows 实显或性能差异。报告见 `build/detailed-stats-zh-layout-20261205` 和 `build/detailed-stats-en-layout-20261205`。
- 精简中英文标签和单位后，两项脚本回归及 `git diff --check` 通过。同一 Chrome 和本地样片在两种语言下通过常规播放器、320 CSS px 播放器、原生全屏和 seek 后恢复检查。报告见 `build/detailed-stats-copy-zh` 和 `build/detailed-stats-copy-en`。

### 开发依赖验证记录

- 在独立构建目录中实测 CMake 首次自动下载并校验 NVENC 头文件及 NVIDIA wheel，随后成功提取运行库。已有缓存时，验证无网络配置、缺失 DLL 的离线补齐和自定义 `NVENC_ROOT`。
- 本地 `windows-dev` 配置、Release 构建、`windows-clangd`、纯编译模式及发行打包均通过。迁移到纯 CMake 后，在 `PATH` 无 Python 的环境重新验证了离线 Release 构建、单文件补齐和发行打包。发行 ZIP 含完整的 5 个 DLL、5 份许可相关文件及两套扩展语言资源。RTX 实播未测。
