# Web VFG

项目需求、架构和后续路线见 [网页实时插帧设计](docs/web-vfg-design.md)。

## Chrome 解码帧与页面回显

扩展用 `requestVideoFrameCallback` 和 `VideoFrame` 读取原 `<video>` 允许读取的已解码画面，逐帧发给本机 Windows D3D11/NVIDIA worker。以源帧率 2× 为目标处理相邻源帧，遇到缺口时跳过插值。各模式均按实际解码尺寸重配，奇数尺寸补边后裁回。单边上限 4096 像素，补边后面积上限为 `4096 × 2304`，实际支持和吞吐由 NVIDIA 运行时和 GPU 决定。

站点继续管理控件、音频和时间轴。扩展优先选择正在播放、可见面积较大的视频，扫描开放的 Shadow DOM 和 Chrome 授权的同源嵌入 frame。画布和目标视频位于同一播放器层级，播放器容器全屏时自动对齐。原生 `<video>` 单独全屏或画中画时显示原画面，退出后继续增强。切清晰度和播放器重建时尝试自动恢复。支持可读的非 DRM 视频和 1× 播放。Chrome 拒绝读取原视频像素时，弹窗会显示原因并保留原画面。

启动前可独立勾选 **RTX VSR** 和 **RTX Video HDR**。两项默认关闭，弹窗保留上次选择并显示当前会话的勾选状态。网页源的解码短边达到 1440 像素时跳过 VSR，包括横屏和竖屏的 1440p、4K。其余尺寸最多按 1.5× 放大，例如 720p → 1080p。两项同时生效时优先走 Maxine CUDA **TrueHDR → VSR → VFG**，只增强源帧，缓存两帧供 VFG 生成中间帧。三联和 1440p 及以上源默认用 VFG Low，其余用 Medium。CUDA 三联初始化失败时尝试原来的 NGX 路径。HDR 模式面向 SDR 视频，需要在当前显示器开启 Windows HDR。两条 HDR 路径均回传 10-bit BT.2020 PQ，Chrome 解包至 FP16 扩展动态范围画布。

### 安装与使用

使用 Windows x64、Chrome 148 或更高版本、兼容的 RTX/驱动、Python 3.11+ 和 NVIDIA VFG 运行库。将 VFG 运行库放在 `build/sdk-cache/nvvfx/libs`。CUDA 三联同目录需要支持 RGB10A2 的 Maxine 运行库，包含 `nvVFXTrueHDR.dll`、`nvVFXVideoSuperRes.dll` 及依赖。单独开启 VSR、HDR 或使用兼容路径时需提供对应的 `nvngx_vsr.dll` 或 `nvngx_truehdr.dll` 及依赖。升级时先停止旧增强会话，再重新构建 worker 并重新加载扩展。首次安装按以下命令注册当前 Windows 用户的 Chrome 本机组件。

```powershell
cmake -S . -B build/native-player -A x64 -DNGX_ROOT=build/sdk-cache/ngx
cmake --build build/native-player --config Release --target vfg-frames webvfg-native-host
python -m pip install -t build/webgpu-deps aiohttp
pwsh -NoProfile -File .\tools\install-native-host.ps1
```

在 `chrome://extensions` 加载或重新加载 `chrome-extension`，然后刷新已打开的视频页。如果从旧版升级后仍显示旧 ID，可移除旧扩展并重新加载该目录。在视频页点击「增强当前视频」或「自动检测并增强」，Chrome 通过 Native Messaging 自动启动已注册的本机组件。扩展后台会等待视频加载，并在已启用站点的前台标签页或窗口之间自动切换单个插帧会话。Chrome 请求的是当前站点的访问权限，用于切换到该站点的其他窗口；未授予时仍可检测用户点击过扩展的当前标签页。其他站点首次使用时也从同一个按钮开启。点击「恢复原视频」会停止自动检测和插帧。弹窗无需输入令牌。卸载本机注册使用 `pwsh -NoProfile -File .\tools\install-native-host.ps1 -Uninstall`。

### 性能统计

扩展弹窗里的「在视频上显示性能统计」可在播放中开关。浮层每秒刷新，显示输入帧率、WebGPU 提交或 HEVC 帧回调帧率、队列丢帧，以及最近五秒的取帧、传输、VFG、回显 P95。统计里的帧率来自 Chrome，Windows 显示事件需要用 PresentMon 测量。

### 无损 HEVC 实验

构建时将 `NVENC_ROOT` 指向 NVIDIA Video Codec SDK 根目录，支持 `Interface/nvEncodeAPI.h` 和 `include/nvEncodeAPI.h` 两种布局。默认查找 `build/sdk-cache/nvenc`。运行时从 NVIDIA 驱动加载 NVENC API。重新构建 `vfg-frames` 并重载扩展后，关闭 VSR 和 HDR，勾选「无损 HEVC 回显（仅 VFG，实验）」，再点「增强当前视频」。失败时恢复原画面。普通 WebGPU 模式也可在省略 NVENC SDK 的构建中运行。[NVIDIA Video Codec SDK](https://developer.nvidia.com/video-codec-sdk)

扩展继续读取原播放器的已解码帧。后台在 GPU 上将 VFG 输出直接转换到 NVENC 的 NV12 纹理，以无损 HEVC Main 编码，按帧组封装为碎片 MP4。页面内的静音视频通过 MSE 接收片段并播放，原播放器继续提供音频和控件。这个选项以 SDR 为目标，已用 720p30 和 1080p30 样片复测。[分段测量与实显结果](docs/web-vfg-design.md#无损-hevc-回显实验)

v0.5.5 降低了 MSE 起播水位，并减少了 1080p 裸帧上传的长尾。测量脚本记录网页取帧、后台完整收包、D3D11 入帧、CUDA stream 上的 VFG 执行、收包和呈现，并使用 PresentMon 2.6 的 v2 格式按 Chrome 进程、交换链、显示源和图层报告呈现。HEVC 回显在测试机进入 Chrome 的 DirectComposition 视频路径，NVIDIA App 视频增强能否生效依赖播放器布局、驱动和显示器设置。[低缓冲与图层复测](docs/web-vfg-design.md#chrome-呈现与低缓冲复测)

可选的 [720p30 SDR 基准页](http://127.0.0.1:8770/)需要本地样片。已有 `build/webgpu-720p30-sdr.mp4` 时直接运行 `python .\tools\webgpu-backend.py` 提供基准页，否则先用 `tools/webgpu-fixture.ps1 -Ffmpeg <ffmpeg 路径>` 生成。普通扩展会使用独立本机会话，基准端口和诊断脚本的开发令牌仅用于手动跑实验。

打开可见的独立 Chrome 测试窗口并启用 CDP 后，可用 Node.js 22+ 执行 `node tools/measure-webgpu.mjs CDP_PORT PRESENTMON LABEL`。加 `--interactive` 可在 22 秒采样期间操作真实控件，并记录悬停、焦点、跳转和音量事件。默认测量扩展已启动的会话；设置 `WEBVFG_FRAME_TOKEN` 可直接在隔离测试上下文执行同一内容脚本，不经过扩展弹窗，并用 `WEBVFG_VSR=1`、`WEBVFG_HDR=1` 分别开启后端阶段。脚本输出 `build/webgpu-report-*.json` 和 `build/webgpu-display-*.csv`。Chrome 交换链的 PresentMon 显示数可能包含控件动画刷新，不等于不同视频帧的数量；音频媒体时钟偏差不是扬声器硬件测量。

实站复测先用真实扩展按钮启动增强，待控件动画结束后运行 `node tools/measure-webgpu.mjs CDP_PORT PRESENTMON LABEL --page "当前页面完整 URL"`。该模式不触发扩展、不播放、不跳转。RTX 4070 Ti / 可见原版 Chrome 158，约 12 秒稳态采样结果：

| 站点 | 源 → 目标 | WebGPU 提交 | PresentMon 实显事件 | 报告标签 |
| --- | ---: | ---: | ---: | --- |
| [YouTube：Big Buck Bunny](https://www.youtube.com/watch?v=aqz-KE-bpKQ) | 854×480，30→60 | 60.00 FPS | 60.03 FPS | `mvp-youtube-480` |
| YouTube 同一会话切至 720p60 | 1280×720，60→120 | 98.62 FPS | 98.65 FPS | `mvp-youtube-switch-steady` |
| [哔哩哔哩：公开 MV](https://www.bilibili.com/video/BV1GJ411x7h7/)，弹幕关闭 | 640×360，25→50 | 50.00 FPS | 53.09 FPS | `mvp-bilibili-no-danmaku` |

YouTube 调画质后同一 VFG 会话从第 1 代重配到第 2 代，无需再次点增强；播放器可以自行更新它的 MSE 源。720p60 另一次稳态实显约 102 FPS，两轮均未跑满 120。B 站关闭弹幕后仍有额外页面呈现，53.09 不是视频帧率；打开弹幕时交换链约 200 FPS，不能用来分辨视频帧。各稳态采样均保留当时原有的 `<video>` 和来源，并观察到原视频解码音频。本地模拟播放器移除后重建，增强自动绑定新元素；终止测试 worker 后原画面、控件和播放继续。

拆测浏览器各阶段时，把测量命令的 `--page` 换成 `--profile`。先在该测试 Chrome 中从扩展弹窗启动增强。测量期间记录取帧、后台排队、WebSocket 发送协程耗时、Chrome 完整消息到达、MessagePort 转移、Blob 展开、WebGPU 提交和 Chrome 各进程 CPU 时间，结束后自动关闭阶段采样。报告输出到 `build/webgpu-report-LABEL.json` 的 `stages` 字段。[拆测结果与 GPU 路线](docs/web-vfg-design.md#裸帧回传分段测量)

### 未压缩帧传输

扩展以原有像素格式上传和回传，WebGPU 继续接收 SDR 4:2:0 或 HDR RGB10A2。优先通过扩展内嵌文档转移 `ArrayBuffer`，站点限制内嵌文档时使用兼容的扩展 Port 路径。两条路径使用同一份像素数据。诊断报告的 `raw.transport` 记录选中的路径。

### VFG VSR HDR 联用基准

扩展 v0.5，RTX 4070 Ti，可见原版 Chrome，Windows HDR 已开启。优化前用本地 1280×720、30 FPS SDR 样片逐项从扩展弹窗开启，约 8 秒单轮稳态采样。

| 模式 | 输出 | Canvas 提交 FPS | PresentMon 交换链实显 FPS | 取帧至页面收帧 P95 |
| --- | --- | ---: | ---: | ---: |
| VFG | 720p SDR | 60.00 | 60.13 | 32.1 ms |
| VFG + VSR | 1080p SDR | 59.24 | 59.23 | 56.6 ms |
| VFG + HDR | 720p HDR | 59.68 | 59.66 | 68.4 ms |
| VFG + VSR + HDR | 1080p HDR | 50.72 | 50.51 | 114.2 ms |

三项全开提交了 196 张中间帧。同会话切换到 640×360 SDR 样片后重配为 960×540 HDR，原视频元素继续播放并解码音频。独立后端测试验证了横屏和竖屏的 NV12 输入、原帧和插帧的 10-bit PQ 回传，以及白色测试块的像素码值。实显列统计 Chrome GPU 进程最长交换链的显示事件，HDR 亮度未做显示器光学测量。这组数据只覆盖当前样片和显卡。

用同一 720p30 样片复测新版 worker，每组约 8 秒，均以 1080p HDR 回显。

| 三联路径 | Canvas 提交 FPS | PresentMon 实显 FPS | 本机处理 P95 | 取帧至页面收帧 P95 |
| --- | ---: | ---: | ---: | ---: |
| NGX 路径，VFG Medium | 47.81 | 47.50 | 15.25 ms | 117.0 ms |
| CUDA 路径，VFG Medium | 48.79 | 49.00 | 14.04 ms | 116.1 ms |
| CUDA 路径，VFG Low | 50.30 | 50.35 | 11.44 ms | 112.0 ms |

CUDA Low 这一轮提交 188 张中间帧，解码音频继续，原视频源未变。此轮相对同批 NGX 对照减少本机处理时间，实显接近上面的历史 50.51 FPS。同一窗口依次验证四种开关的另一轮中，三联提交 48.84 FPS、实显 43.82 FPS，60 FPS 仍未达成。1080p HDR 以 60 FPS 回传时仅输出像素就约 498 MB/s。后端往返测试确认 2560×1440、1440×2560 和 3840×2160 跳过 VSR，仍返回同尺寸 HDR 原帧和插帧。切回 720p 时恢复 VSR。这些高分辨率检查只验证功能。

对照实验可在启动测试 Chrome 前设置 `WEBVFG_RTX_PIPELINE=ngx` 使用兼容的三联顺序。设置只影响继承该环境的网页 worker。

### 早期原型测量

RTX 4070 Ti / Chrome 158 的真实扩展按钮测试（仅 VFG）：约 12 秒提交 708 张，其中 352 张是插帧，**58.35 FPS 提交**。PresentMon 没有验证持续显示 60 FPS：较长的 Chrome 交换链约 **43.41 FPS**（约 8 秒），另一条约 **58.98 FPS**（约 3 秒）。取帧到增强帧回到脚本中位 **27.5 ms**，原帧预计显示到增强画布提交中位 **80 ms**；闪白相对提示音的媒体时间中位晚 **70.4 ms**。同一个原视频元素继续解码音频；脚本验证了跳转到 22 秒后重新增强、停止增强后原片继续播放。独立 VSR（1080p SDR）和 HDR（720p FP16）也测通了回显，分别约 **51.4 / 31.6 FPS 提交**，不能视为达成 60 FPS 或已测量实际 HDR 亮度。

NV12 直传复测（同一 720p30 SDR 样片、仅 VFG）：原视频层保持隐藏且控件未获得焦点的两轮，PresentMon 分别记录 **60.00 / 58.03 FPS**，对比上一轮的 **57.12 FPS**。60 FPS 一轮的 11 个完整秒均为 60 帧；悬停并聚焦播放器使原视频层恢复可见后，Chrome 交换链只记录 **29.99 FPS**，而 Canvas 仍提交 **59.38 FPS**。两轮隐藏条件下，取帧到增强帧回到脚本的 P95 从 **52.7 ms** 降到 **23.4–24.9 ms**；视频相对音频媒体时钟的偏差中位分别为 **76.54 / 30.45 ms**（上一轮 **35.17 ms**），同步仍不稳定。NV12 输入没有回退到 RGBA；没有换源，也没有改动 VSR/HDR。复测时应记录原视频层状态，不能仅凭 Canvas 提交数或单轮结果判定稳定 60 FPS。

原生控件分层后再次用真实扩展按钮测同一片源：悬停时，控件淡出后连续 9 个完整秒均显示 60 帧；鼠标移出时平均 **59.91 FPS**。拖动真实进度条期间没有恢复原视频像素，跳转完成后 **75 ms** 提交首个新画布帧；拖动所在秒提交 **47** 帧，随后恢复至每秒 **59–60** 张提交。原生静音开关正常，操作期间交换链未回到持续 30 FPS；控件动画期间的额外页面呈现不计为额外视频帧。视频相对音频媒体时钟的偏差中位：悬停 **50.58 ms**、拖动测试 **32.22 ms**、移出 **32.54 ms**，没有改动音画排程。

## 原生 D3D11 播放器

`vfg-player` 只处理视频帧，不用浏览器、WGC 或覆盖窗。Media Foundation 通过共享的 D3D11 设备输出 NV12；播放器在 GPU 内复制可见区域并转换为 SDR RGBA8，再接 NVIDIA VFG 2× → NGX RTX Video VSR → RTX Video HDR，最终通过自己的 FP16 scRGB 交换链播放。原帧和生成帧都经过 VSR/HDR，处理纹理为 2560×1440，画面按窗口大小等比显示。原帧按媒体 PTS 播放，插帧使用相邻两张原帧的时间中点。不会把画面相同的真实视频帧当成 WGC 重复帧而丢掉。

需要 Windows 11 x64、MSVC、支持 D3D11 硬解和 NVIDIA VFG/RTX Video 的 NVIDIA GPU 与驱动。用本地显示器测试，开启 Windows HDR 并保持至少 60 Hz；该链路不依赖 NVIDIA App 自动视频增强。`NGX_ROOT` 指向有 `include/nvsdk_ngx.h` 和 `nvsdk_ngx_d.lib` 的 SDK 目录。`--vfx-dir` 指向含 Maxine VFG、NvCVImage 和 CUDA 依赖的运行库目录，`--rtx-dir` 指向含 `nvngx_vsr.dll`、`nvngx_truehdr.dll` 的目录。正式 SDK 从 [NVIDIA RTX Video SDK](https://developer.nvidia.com/rtx-video-sdk) 和 [NVIDIA Maxine VFX SDK](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html) 获取。本机复现目录如下：实测 RTX Video 功能 DLL 来自 NVIDIA 官方 `nvidia-vfx` 0.2.0.0 包（VSR 1.8.3.0、HDR 1.2.3.0），不是单独发行的 RTX Video SDK 1.1 版本；仓库不分发 NVIDIA DLL。

```powershell
cmake -S . -B build/native-player -A x64 -DNGX_ROOT=build/sdk-cache/ngx
cmake --build build/native-player --config Release
$sdk = '.\build\sdk-cache\nvvfx\libs'
.\build\native-player\Release\vfg-player.exe --input .\build\web-vfg-1080p30.mp4 --vfx-dir $sdk --rtx-dir $sdk --fullscreen
```

如果现有测试片不在构建目录，可用 FFmpeg 生成相同规格的 20 秒无音轨测试片：

```powershell
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=30 -t 20 -c:v libx264 -preset ultrafast -crf 20 -pix_fmt yuv420p -movflags +faststart .\build\web-vfg-1080p30.mp4
```

`--fullscreen` 使用主屏的无边框全屏播放器窗口，避免桌面遮挡干扰 PresentMon。去掉该参数可用窗口模式，`Esc` 退出；原型只支持本地 1080p SDR 30/29.97 FPS、视频单轨播放，不处理音频、DRM、浏览器或播放进度控制。解码必须提供 GPU 纹理；没有 CPU 解码缓冲区回退。

用 [PresentMon](https://github.com/GameTechDev/PresentMon/releases) 对播放器进程采集实际显示帧：

```powershell
& .\build\sdk-cache\PresentMon-2.6.0-x64.exe --process_name vfg-player.exe --v1_metrics --timed 14 --terminate_after_timed --no_track_input --no_track_gpu --output_file .\build\native-player\presentmon.csv
```

过滤播放器主交换链；`Dropped=0` 且 `msUntilDisplayed > 0` 表示 ETW 跟踪到的显示帧。不要把播放器的 `Present S_OK/s` 当成实际显示帧率。本机 RTX 4070 Ti 全屏播放完成 600 张原帧、599 张插帧的提交；约 14 秒的稳态采样实测约 60 FPS、0 丢帧。窗口被遮挡或不在前台时，ETW 曾观测到桌面合成器丢帧，即使提交仍为约 60 FPS。

### 跨进程共享 NV12 验证

`vfg-player --shared-nv12` 复用 Media Foundation 解码，每帧只做一次显存内 NV12 裁剪复制。独立的 `vfg-frames.exe` 在同一块 GPU 上通过 DXGI NT 句柄打开纹理，与播放器用 D3D11 共享 fence 同步。管道只传控制和计时数据，不传像素。此模式以源帧率喂给 VFG 2× Medium，关闭 VSR/HDR，不编码、不播放、不读回像素。`--verify-nv12` 切换到独立的 GPU 字节校验轮，只把 4 字节差异计数读回 CPU，不计性能。要求支持 D3D11 共享资源与 fence 的 Windows 和驱动。

```powershell
cmake -S . -B build/shared-nv12 -A x64
cmake --build build/shared-nv12 --config Release --target vfg-player vfg-frames
$player = '.\build\shared-nv12\Release\vfg-player.exe'
$clip = '.\build\web-vfg-1080p30-audio.mp4'
$sdk = '.\build\sdk-cache\nvvfx\libs'
& $player --input $clip --vfx-dir $sdk --shared-nv12 --verify-nv12
& $player --input $clip --vfx-dir $sdk --shared-nv12
```

测量口径和实测数据见[原生跨进程 NV12 验证](docs/web-vfg-design.md#原生跨进程-nv12-验证)。该探针不访问 Chrome，也不证明 Chrome 能导出其内部解码纹理。

## WGC FP16 对照探针

不带 NVIDIA 参数运行 `wgc-probe` 时，验证 NVIDIA App 的 RTX Video Super Resolution（VSR）和 RTX Video HDR 是否已经进入 WGC 取得的浏览器窗口画面，以及另一个窗口完全挡住视频后，是否还能抓到同样的增强结果。此 A/B 模式不进行插帧、不调用 NVIDIA SDK，不改系统或 NVIDIA 设置。

### 构建和启动

需要 Windows 11 x64、CMake、带 C++ 桌面开发组件的 Visual Studio 2022/2026，以及含 C++/WinRT 头文件的 Windows SDK（使用 10.0.26100 构建）。用本地交互式桌面测试；HDR 实验需在 HDR 显示器上打开 **Windows HDR**。只在 NVIDIA App 中手动切换 **系统 → 视频** 的两项 RTX Video 增强。

```powershell
cmake -S . -B build -A x64
cmake --build build --config Release
.\build\Release\wgc-probe.exe --check
.\build\Release\wgc-probe.exe --list
# 从列表选 Chrome 或 Edge 的实际视频窗口，替换下面的句柄
.\build\Release\wgc-probe.exe --hwnd 0x12345
```

建议先把浏览器切到非 DRM 视频的**全屏播放**，然后启动抓帧。预览初始隐藏，可以直接取未遮挡的样本。默认覆盖整个浏览器窗口；也可以用 `--crop left,top,width,height` 指定视频区域，坐标是相对 **WGC 帧左上角的物理像素**。指定裁切后，只有 WGC 帧与 DWM 窗口边界尺寸一致时才进入覆盖模式，避免测试窗口盖错位置。测试中保持全屏状态、尺寸和显示器不变。`--output` 可指定输出目录，默认为当前目录的 `captures`。

| 全局快捷键 | 功能 |
| --- | --- |
| `Ctrl+Alt+F5` | 隐藏或显示预览；隐藏时仍抓帧，适合做未遮挡的对照。 |
| `Ctrl+Alt+F6` | 保存当前帧为参考，不覆盖之前保存的文件。 |
| `Ctrl+Alt+F7` | 保存当前采样，并与最近一次参考作像素比较。 |
| `Ctrl+Alt+F8` | 进入或退出不抢焦点的、不透明置顶覆盖模式。 |
| `Ctrl+Alt+F9` | 循环切换实时画面、参考／实时对比、参考／最近保存样本对比；对比模式左半为参考，右半为对照。 |
| `Ctrl+Alt+F10` | 退出。 |

### A/B 测试

1. **准备**：选一段非 DRM、非原生 HDR 的视频，锁定 480p 或 720p，并把视频显示区域放大到高于源分辨率。找一段细纹理和高光明显、内容变化较小但在持续播放的片段。每次调整 NVIDIA App 后回到浏览器，确认该效果显示为正在使用，再等待几秒采样。保持预览隐藏，避免提前遮挡。
2. **单测 VSR**：在 RTX Video HDR 关、VSR 关时用 `F6` 取参考；只开 VSR、回到相同片段并用 `F7` 取样。重点对比静态细纹理、文字边缘和压缩块。验证后关闭 VSR。
3. **单测 HDR**：保持 Windows HDR 开、VSR 关。先在 RTX Video HDR 关时用 `F6` 取参考，再打开 RTX Video HDR 并用 `F7` 取样。对比同一场景的高光以及线性 scRGB 亮度统计。
4. **覆盖复测**：先对单开 VSR、单开 RTX Video HDR 分别执行：浏览器保持在前台且预览隐藏，`F6` 取增强开启的未遮挡参考；按 `F8` 盖住视频，等几秒，`F7` 取覆盖样本；按 `F8` 退出覆盖，再用 `F5` 隐藏预览，`F7` 取恢复样本。最后可对两项同时开启重复。整个过程优先用热键，不要把焦点切到工具或 NVIDIA App；可在实验结束后再看日志。

### 结果判断

- 每个样本保存未经预览缩放或色调映射的 `R16G16B16A16_FLOAT` `.dds`，另有同名 `.txt`，记录状态、帧时间、参考文件名和统计值。实时预览也是 FP16 scRGB；只有保存时才把 GPU 像素读回 CPU。
- 用 `F5` 显示预览，再用 `F9` 切到保存样本对比，可在测试结束后看效果，不必让预览干扰测量。再次按 `F6` 会更新当前参考，先前的文件仍保留。
- `Y > 1` **不等于**捕获到 RTX HDR。Windows 的 SDR 白电平也会影响这个数；应保持同一显示器、Windows HDR 和 SDR 亮度设置，比较开关前后的高光。像素差也不是 VSR 检测器：播放画面、字幕、控件或缩放变化都会产生差异。
- 先确定未遮挡时能在抓帧中复现开关区别，再判断覆盖样本。覆盖后变回关档外观、移开后恢复，说明该配置下覆盖会破坏路线一。若没有新帧、画面冻结、源窗口最小化或出现黑帧，记为**未能验证**，不要当成效果关闭。工具拒绝保存过旧、或先于模式切换的画面；报告里的 WGC 帧计数也不等于解码帧率或内容一定在动。
- 当前只验证这台机器、浏览器与驱动组合。WGC 抓的是窗口合成画面，不是解码纹理；需要保留 DRM 播放路径或保证任意浏览器均有效，不属于本工具范围。
