# Web VFG 设计：网页实时插帧

原版 Chrome 扩展负责从原播放器取帧和页内回显，Windows 本机后台负责 NVIDIA 插帧。回显默认走 WebGPU，VFG-only 可选无损 HEVC / MSE。v0.4 增加后台发现和切换会话、开放 Shadow DOM 和授权 frame 扫描、播放器容器全屏及 Native Messaging 自动授权。站点覆盖和高分辨率性能需分别验证。

## 1. 需求与边界

| 优先级 | 需求 | 行为 |
| --- | --- | --- |
| P0 | 一键开启、关闭实时插帧 | 前台标签页由用户点击启用；只读原播放器允许读取的已解码帧，不下载媒体、不换源、不抓屏。 |
| P0 | 兼容网页播放器 | 不依赖 MP4、HLS、DASH 或 MSE 的网络实现；对可读 HTML 视频按解码尺寸配置、按源帧时间戳插中间帧，目标 2×，遇到掉帧缺口不强行跨帧插值。 |
| P0 | 保留站点体验 | 原播放器继续负责音频、播放、进度、音量和控件；切清晰度、重建视频元素及进出支持的全屏形态后自动恢复。失败或不支持时显示原画面，并给出可操作的原因。 |
| P0 | 自动发现并管理会话 | 点击增强后等待视频加载。在已启用、已授权站点的前台标签页或窗口间自动接管，保持一个本机插帧槽位。关闭标签页或后台出错时释放会话。 |
| P1 | 免手输令牌 | 安装本机组件后从扩展直接开启；保留客户端身份校验和短期会话授权。 |
| P1 | 可选超分与 SDR 转 HDR | 在同一 GPU 后端给原帧和生成帧应用 VSR、HDR，支持独立开关、组合和动态重配。 |
| P2 | 高分辨率不反向卡顿 | 尺寸通过校验不等于能实时运行。来不及处理时优先保住原播放；4K 跑满 2× 是优化目标，不是本轮功能验收门槛。 |

首个稳定版本聚焦 Windows x64、兼容 RTX/驱动、WebGPU 可用的原版 Chrome 148 或更高版本，优先支持顶层、非 DRM、可读的 SDR HTML 视频和 1× 播放。对 iframe、Shadow DOM、直播、倍速和画中画分别验证。读取受保护或跨域限制的视频失败时保留原播放。项目范围为网页视频，音画同步优化列为后续工作。

## 2. 当前实现与验证

```text
控制：Chrome 弹窗 → 扩展 service worker → Native Messaging → 本机后台短期会话
数据：原 <video> ── requestVideoFrameCallback / VideoFrame.copyTo ──→ 页面内容脚本
      页面内容脚本 ←── MessagePort / ArrayBuffer ──→ 扩展内嵌文档 ←── 本机 WebSocket ──→ Python/aiohttp
      Python/aiohttp ←── 共享像素缓冲与 stdio 控制消息 ──→ C++ / D3D11 / NVIDIA VFG、VSR、HDR
      页面内容脚本 ── 增强帧 ──→ WebGPU Canvas 或无损 HEVC / MSE 静音视频
      原播放、控件、音频仍由原 <video> 和站点管理
```

| 组件 | 当前技术与职责 |
| --- | --- |
| 扩展 | [Manifest V3 与弹窗](../chrome-extension/manifest.json)用 `activeTab` 和 `scripting` 注入[内容脚本](../chrome-extension/frame-player.js)。在获授权的 frame 和开放 Shadow DOM 中挑选可见播放器，用实际媒体 PTS 排帧。NV12 条件满足时优先直传，否则转 RGBA。Canvas 位于相同播放器层级，原视频负责播放和控件。 |
| 控制与传输 | Chrome 启动已注册的本机 Host。扩展通过 Native Messaging 申请会话，由[扩展后台](../chrome-extension/worker.js)校验标签页、播放器文档和会话。扩展内嵌文档与内容脚本之间转移裸帧缓冲区。内嵌文档无法使用时，扩展后台通过原有 Port 转发。[Python/aiohttp 后台](../tools/webgpu-backend.py)只接受来自固定扩展来源、持有一次性票据的本机 WebSocket。尺寸变化通过 `configure` / `generation` 重配，同尺寸可复用 worker。 |
| GPU 处理 | [C++ worker](../src/frames.cpp)三联优先使用 Maxine CUDA，在同一 stream 内先执行 TrueHDR、VSR，再用两张已增强的锚帧插帧。单独开启 VSR 或 HDR 时沿用源尺寸 VFG 和 NGX。适用的 NV12 SDR 源可在所有模式直接传输。SDR 回传 4:2:0，HDR 回传 10-bit BT.2020 PQ，页面解包到 FP16 scRGB WebGPU 画布。 |
| 回退 | 同一文档换尺寸或播放器移除后尝试重配或重绑定，等待期间恢复原画面。worker 退出、连接异常或取帧失败后移除 Canvas 并还原样式。播放器容器全屏可继续渲染，原生 `<video>` 全屏或画中画暂用原画面。 |

VFG、VSR、HDR 各组合均可按解码尺寸重配。奇数尺寸补边后裁回，单边上限为 4096，面积上限为 `4096 × 2304`。VSR 在短边低于 1440 像素时保持源画面比例，最多放大 1.5×。切换分辨率时重新判断 VSR 是否生效。HDR 模式面向 SDR 视频，需要在当前显示器开启 Windows HDR。运行机器需要兼容的 NVIDIA 运行时及驱动。开发构建与安装步骤见 [README](../README.md)。

既有实测（RTX 4070 Ti / 可见原版 Chrome）：YouTube 480p30 为 60.00 FPS Canvas 提交、60.03 FPS 交换链实显事件；同会话切到 720p60 后自动恢复，为 98.62 / 98.65 FPS，未到 120；B 站 360p25 关弹幕为 50.00 / 53.09 FPS，后者含网页刷新。另在本地验证了视频元素重建，以及 worker 终止后原画面、控件和播放继续。采样方法和报告标签见 [README](../README.md#chrome-解码帧与-webgpu-回显)。

v0.4 在可见 Chrome 中通过扩展弹窗复测了免输令牌、视频晚加载、前台标签页和独立窗口之间的自动接管、关闭后恢复、开放 Shadow DOM、同源 iframe 和本地播放器全屏。YouTube 和 B 站样例在站内全屏仍有增强帧提交，退出后恢复窗口回显。抖音公开样例在 Chrome 允许读取像素时通过竖屏回显，原视频继续解码音频。浏览器拒绝跨域取帧时保留原播。此次回归只记录 Canvas 提交与播放状态，实显帧率需另外采样。

v0.5 在 RTX 4070 Ti 和可见 Chrome 上，用 720p30 SDR 样片验证了四种开关组合。三项全开输出 1080p HDR，Canvas 提交约 50.72 FPS，PresentMon 主交换链显示事件约 50.51 FPS。播放中切样片尺寸后，在同会话内恢复 HDR 增强。全开时取帧至页面收帧 P95 为 114.2 ms，60 FPS 稳态与音画同步仍需优化。[联用基准](../README.md#vfg-vsr-hdr-联用基准)

## 3. 已知问题与解决方案

### 3.1 会话接管与 HTTP 409

旧版 `/ticket` 的 HTTP 409 表示后台槽位占用。v0.4 扩展由后台统一查询和切换本机会话。生产扩展通过 Native Messaging 控制会话，HTTP 票据接口用于独立的基准开发模式。

- 会话采用带 ID、标签页和文档所有者、状态、启动票据有效期的单槽位（`Idle → Starting → Running → Stopping → Idle`）。串行处理接管，释放旧 worker 后再授权新会话。
- 使用显式停止、消息心跳/租约和 worker 退出检测；标签页关闭、导航、连接丢失或错误时清理。旧会话释放前，后台不得把它的帧送到新会话；以会话 ID 和 `generation` 丢弃过期回复。
- 使用现有增强按钮启用后台检测。尚无播放器时继续等待；已在使用的前台播放器恢复或新的前台播放器可读时，序列化启动或接管。切换前先验证浏览器允许取帧，避免空白页或不可读视频抢走现有槽位。
- 首次开启站点时可授权扩展访问该站点的其他标签页和窗口。未授予时，检测范围为用户点击过扩展的当前标签页。不同站点分别启用。检测依据浏览器前台窗口和激活标签页，点击「恢复原视频」时停止检测并释放会话。[Chrome activeTab 权限](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)、[Chrome 可选权限](https://developer.chrome.com/docs/extensions/reference/api/permissions)

### 3.2 网页播放器发现与帧读取

v0.4 会比较开放 Shadow DOM 和授权 frame 中的视频，以播放状态和裁剪后的可见面积选择候选，并在同一文档的当前播放器移除、离开视区或结束时尝试重绑定。不同站点的堆叠和视频读取权限仍需逐站复测。

1. **发现。** 优先匹配正在播放且可见面积较大的主播放器，避免选中预加载或离开视区的旧卡片。可见面积按视口、播放器祖先裁剪和全屏边界计算。网页把 `body` 的滚动样式传给视口时，以视口裁剪视频。同一会话跟踪选定播放器及同文档中的后继元素。扫描范围包括同源嵌入 frame 和开放的 Shadow DOM。[CSS 视口 overflow 规则](https://www.w3.org/TR/css-overflow-3/#overflow-propagation)
2. **取帧与传输。** 接管前用 `VideoFrame` 检查画面是否可读，避免不可增强的视频抢占当前会话。内容脚本把可读帧送给扩展自己的文档，由扩展连接本机后台。弹窗分别显示找不到视频、跨域限制、后台连接失败或处理异常。播放器换源后若失去读取权限，恢复原画面。[WebCodecs VideoFrame 构造规则](https://www.w3.org/TR/webcodecs/#videoframe-constructors)
3. **回显：** 若后台已有输出，检查 Canvas 是否在正确容器、尺寸和裁剪是否匹配、控件/字幕是否仍在最上方。只有首个增强帧成功提交且回显容器可用后才抑制原像素；容器变动或输出中断先恢复原画面。通用宿主为默认，只有在复现证实需要时才加小型站点适配器。适配器只负责视频定位、容器与布局，不接管站点播放逻辑。

### 3.3 WebGPU 全屏回显

Fullscreen API 把全屏元素提升到顶层。v0.4 在 `fullscreenchange` 时检查选中视频是否在该全屏容器内，更新画布位置和裁剪。浏览器 F11、网页宽屏和播放器 Fullscreen API 分开验收。

| 全屏形态 | 处理方案 |
| --- | --- |
| 浏览器 F11 / 站内 CSS 宽屏 | 复用网页回显，更新视频几何与裁剪，验证变换、黑边和控件。 |
| 播放器容器进入元素全屏 | `fullscreenchange` 时重新解析宿主；确认全屏容器包含目标视频后，把 Canvas 挂到该容器的正确层级，保留站点字幕和控件。迁移时显示原画面，首帧回显后再隐藏原像素；退出时迁回窗口宿主。 |
| `<video>` 自身全屏 / 原生画中画 | 不假设 DOM Canvas 能进入原生视频表面。默认恢复原播放；若确有需求，只对验证过的播放器提供用户主动触发的「增强全屏」容器模式，不全局劫持 Fullscreen API。 |

验收先确认 YouTube 和 B 站各自采用的实际全屏形态；只有能从原站入口进出全屏、控件可用且画面正常，才记为该站点的原生全屏支持。若站点不稳定地允许容器合成，保留安全回退，再评估替代渲染，而不是为追求覆盖率牺牲原播放器。

### 3.4 本机自动授权

**Chrome Native Messaging 提供控制面。** 安装脚本按用户注册 Host，`allowed_origins` 允许固定扩展 ID。扩展 service worker 通过 `connectNative` 启动后台，Host 检查 worker 和运行库是否存在，并签发短期一次性票据。扩展弹窗无需输入令牌。独立基准页仍提供开发者诊断模式。

Native Messaging 的 JSON 消息负责控制。内容脚本创建私有 `MessageChannel`，只向扩展源内嵌文档交付另一端。扩展后台验证会话和播放器文档后，仅向内嵌文档交付本机票据。扩展内嵌文档使用 WebSocket `ArrayBuffer`，通过转移所有权来传输帧和回收上传缓冲区。站点禁止加载内嵌文档时，退回扩展 Port 和 Blob。Python 和 worker 共用一块输入区及两个交替写入的输出区。stdio 传递尺寸、帧标志、输出槽位及帧数。一个槽位发送时，worker 可填充另一个槽位。[HTML 消息通道](https://html.spec.whatwg.org/multipage/web-messaging.html#channel-messaging)

#### Chrome 扩展、Native Host 与共享内存

项目已经在本机后台和 C++ worker 之间使用 Win32 命名映射。Chrome 的 `VideoFrame.copyTo` 先把像素写入浏览器侧缓冲。后台完整接收 WebSocket 消息后，将有效载荷拷到映射输入区，worker 随后从同一映射读取。Chrome 扩展公开 API 无法打开 Native Host 创建的 Win32 映射。网页的 `SharedArrayBuffer` 受代理簇和跨源隔离规则约束，不能绑定本机进程的命名映射。[Chrome Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging#native-messaging-protocol) · [HTML 共享内存规则](https://html.spec.whatwg.org/multipage/webappapis.html#integration-with-the-javascript-agent-cluster-formalism)

Native Messaging 保持会话控制用途。协议用 stdin/stdout 传 UTF-8 JSON，逐帧传输需要额外编码和复制。原有 NV12 输入每张 1080p 帧约 3.11 MB，Base64 会扩大至约 4.15 MB。实测写共享映射的 P95 为 0.38–0.39 ms，当前保留本机 WebSocket 和已有映射。如果高分辨率实测显示后台收包和拼帧开销变大，再对照原生接收器直接写入有界共享槽位。该优化只覆盖本机接收后的数据搬运，Chrome 的显存读回和浏览器进程间传输需分别处理。

### 3.5 高分辨率掉帧与 CPU 负载

链路包含 `VideoFrame.copyTo`、扩展消息、本机 WebSocket、Python 与 worker 的共享缓冲、D3D11 上传与 staging `Map` 读回、WebGPU 上传。以 3840×2160、30→60 FPS 为例，按 NV12 输入与 4:2:0 SDR 回传计算，单帧约 12.44 MB，**仅往返像素负载约 1.12 GB/s**。输入回退 RGBA 时约为 1.74 GB/s。估算未计额外复制、显存传输和协议开销。

- 功能期先记录队列深度、丢帧和格式回退；若持续跟不上，在清空过期帧后自动回原画面，避免增强比原播放更卡。保留有界队列，不以增加缓冲掩盖吞吐不足。
- 优化期用 720p、1080p、4K 同时跑「原播 / 增强」，拆分 `copyTo`、往返、D3D11 上传/读回、VFG、Canvas 提交与实显，统计各进程 CPU、GPU、P50/P95 及分秒掉帧。GPU 时间单独测，不把 worker 往返当作推理耗时。
- 按测量结果优先减少中转复制、复用缓冲和纹理、验证异步 staging/读回；若 Python/stdio 成为主要瓶颈，考虑合并为 C++ 本机进程。若瓶颈在 Chrome 取帧和回显，换后台语言不能解决。扩展不能直接取得 Chrome 解码器的 D3D11 纹理句柄，不能把 GPU 共享纹理当作已成立的端到端方案。必要时将「降低处理分辨率」做成显式选项，不悄悄降低画质。

#### Chrome 取帧、回传与上传拆测

RTX 4070 Ti 上用可见原版 Chrome 和真实扩展按钮播放同一段 720p30 SDR 样片，三联输出 1080p HDR。下表为使用原有 Blob 回传的一轮诊断采样。WebSocket 统计采到的是首个输出包，区间含本机进程、浏览器网络进程、排队和调度。表中从该区间减去了后端报告的计算及主机缓冲时间，各行的百分位独立计算。

| 阶段 | P50 | P95 |
| --- | ---: | ---: |
| `new VideoFrame(video)` | <0.1 ms | 0.1 ms |
| NV12 `VideoFrame.copyTo` 完成 | 3.1 ms | 4.4 ms |
| 内容脚本发帧至扩展后台收到 | 10.7 ms | 16.7 ms |
| WebSocket 往返扣除本机处理 | 22.0 ms | 43.9 ms |
| 本机处理 | 7.5 ms | 12.7 ms |
| 扩展后台收到输出至内容脚本收到 Blob | 2.3 ms | 7.4 ms |
| Blob 转 `ArrayBuffer` | 12.7 ms | 26.0 ms |
| `GPUQueue.writeTexture` 调用 | 0.8 ms | 1.2 ms |
| WebGPU 编码、提交调用 | 0.1 ms | 0.2 ms |

每 30 个已提交帧采一次 GPU 队列完成，P95 为 8.6 ms，包含队列与回调等待。诊断轮提交 55.25 FPS，PresentMon 主交换链 55.35 FPS。关闭阶段诊断的一轮为 51.81 / 51.49 FPS，Chrome 共消耗约 3.4 个逻辑核，Renderer 进程合计约 1.9 个逻辑核，GPU 进程的 CPU 用量约 0.31 个逻辑核。使用更小 SDR 回传的 VFG-only 轮为 60.01 / 60.12 FPS，Chrome 共约 1.1 个逻辑核。CPU 以 CDP 报告的进程 CPU 时间差计算，GPU 进程的 CPU 时间单独统计。直接回传 ArrayBuffer 的实验消除了 Blob 展开，但首包扩展 Port P95 达 56.7 ms，该轮实显约 28 FPS，保留 Blob 传输。

#### 未压缩帧缓冲区转移

v0.5.2 用同一段 720p30 SDR 样片和三联 1080p HDR 输出做对照。两条路径均上传 NV12、每张输出为 8.29 MB RGB10A2。关闭阶段采样的两轮各约 20 秒，固定同档增强参数。回传耗时来自另两轮约 12 秒的阶段采样，从 worker 的整组结果就绪计到内容脚本可访问像素。

| 指标 | 原扩展 Port / Blob | 内嵌文档 / MessagePort |
| --- | ---: | ---: |
| Chrome CPU，逻辑核 | 3.42 | 2.20 |
| WebGPU 提交 FPS | 47.49 | 57.48 |
| PresentMon 主交换链实显事件每秒 | 46.91 | 52.66 |
| 后端结果就绪至页面收到像素 P95 | 84.36 ms | 58.60 ms |
| Blob 展开 P95 | 30.0 ms | 省去该步 |

新路径去除了帧从扩展 service worker 转发后再展开 Blob 的开销。阶段采样中，WebGPU 上传调用 P95 为 1.1 ms，回传尾延迟依然主要发生在 WebGPU 上传前。实显会波动，部分秒接近 30 次，Chrome 合成事件也可能包含页面刷新。YouTube 和 B 站的公开样例均使用新路径，保留原视频源、音频和站内全屏。移除内嵌文档的本地测试验证了兼容回退。固定输入下，新旧 worker 的 SDR 和 HDR 裸帧哈希一致。4K 裸帧吞吐尚未完成稳态验证。

#### 裸帧回传分段测量

v0.5.3 在可见原版 Chrome 里通过扩展弹窗启动增强，用同一段 720p30 SDR 样片测了 1080p HDR 三联和 720p SDR VFG-only。常态每秒向后台上传约 41.5 MB NV12。1080p HDR 每张输出 8.29 MB，30→60 时每秒约 498 MB。720p SDR 每张输出 1.38 MB，两个输出通常合在一条 WebSocket 消息里，每秒约 83 MB。

| 阶段 P95 | 三联 1080p HDR | VFG-only 720p SDR |
| --- | ---: | ---: |
| Chrome 取帧至后台完整收包 | 19.59 ms | 11.12 ms |
| worker 结果就绪至开始发送 | 6.41 ms | 0.04 ms |
| 后台 WebSocket 发送协程耗时 | 16.73 ms | 1.03 ms |
| 开始发送至 Chrome 收到完整消息 | 34.53 ms | 6.51 ms |
| MessagePort 转移至页面回调 | 13.60 ms | 3.30 ms |
| worker 结果就绪至页面收到像素 | 53.04 ms | 9.37 ms |
| 页面 WebGPU 上传调用 | 1.10 ms | 0.80 ms |

HDR 第二次基线的回传 P95 为 57.97 ms，WebSocket 到 Chrome 为 37.13 ms，MessagePort 为 13.70 ms。上表的发送协程可能等待背压，计时与 Chrome 收包重叠。各阶段的 P95 需独立解读。Chrome 完整消息到达指标包含本机传输、Chromium 内部调度和数组交付，目前粒度无法进一步分辨。worker 结果就绪使用整组输出的公共时刻，第二张 HDR 帧的排队可以包含第一张帧的发送等待。WebGPU 一栏仅计 JavaScript API 调用。诊断轮的 Canvas 提交约 58–60 FPS，PresentMon 在不同测试轮波动明显，未验证稳定 60 FPS 实显。

约 1 MiB 的整行分块让最后一个 MessagePort 转移 P95 降至 6.9 ms，但后台排队升至 58.3 ms，完整回传升至 86.0 ms。调大 2 MiB TCP 发送缓冲、在 iframe 中以独立 Worker 收包、试用 Windows Selector 循环分别测得 57.6、65.3、66.4 ms，均未重复显示相对基线的改善。生产路径仍使用整帧消息。

Chromium 的 Windows DirectComposition 交换链路径用 D3D11 视频处理器接收纹理，并调用 NVIDIA 驱动的超分和 TrueHDR 扩展。RTX Video 开关启用的是受支持的原生视频路径，WebGPU Canvas 走网页图层合成。VFG 需要调度原帧和中间帧，接入原生视频链路需要由浏览器或厂商提供纹理交接和呈现接口。[Chromium 视频交换链源码](https://chromium.googlesource.com/chromium/src/+/master/ui/gl/swap_chain_presenter.cc)、[NVIDIA RTX Video HDR](https://blogs.nvidia.com/blog/rtx-video-hdr-remix-studio-driver/)

本机 RTX 4070 Ti 的 D3D11 能力探针以逐行 720p 和 1080p、30→60 创建视频处理器枚举器。两组都只返回一个配置，`ProcessorCaps=0x17`，未公开 `FRAME_RATE_CONVERSION` 能力。Maxine VFG 是独立 SDK，调用方提供相邻源帧并安排插帧时间戳。Chromium 当前的 `VideoProcessorBlt` 路径每次提交一张输入且未提供前后帧。原生集成的设计是解码后、呈现队列前插入中间帧，再经原有视频呈现路径到交换链。这样可省去扩展的裸帧回传，并在满足驱动条件时复用 RTX Video 超分和 HDR。该路径需要 Chromium 或 NVIDIA 提供接入点，浏览器原生集成和实显尚未验证。[D3D11 帧率转换能力](https://learn.microsoft.com/en-us/windows/win32/api/d3d11/ne-d3d11-d3d11_video_processor_processor_caps)、[Maxine VFG](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html)

保留原版 Chrome 和 NVIDIA SDK 时，可把接收和 WebGPU 绘制放在同一个扩展内嵌文档，使页面只传时间戳和布局控制，验证能否消除测得的像素 MessagePort 跨进程阶段。完整消息仍经过 WebSocket。若以约 1 ms 的高清回传为目标，需要验证同一 GPU 上的共享纹理、同步和呈现接口。D3D11 支持原生跨进程共享纹理，公开 WebGPU 接口未提供导入 Windows 共享句柄的能力。[D3D11 OpenSharedResource1](https://learn.microsoft.com/en-us/windows/win32/api/d3d11_1/nf-d3d11_1-id3d11device1-opensharedresource1)、[WebGPU 外部纹理规范](https://www.w3.org/TR/webgpu/#dom-gpudevice-importexternaltexture)

#### GPU 处理范围

H.264 上传和 AV1 回传实验已结束。默认路径传输未压缩的像素，SDR 使用 4:2:0，HDR 使用 RGB10A2。v0.5.4 增加独立的 VFG-only 无损 HEVC 回显选项。

#### 无损 HEVC 回显实验

输入沿用原视频的解码帧和现有上传协议。VFG 输出经原 SDR 打包着色器生成 8 位 BT.709 全范围 Y/UV，随后在 GPU 上写入 D3D11 NV12 的两个平面。NVENC 直接编码该纹理，常规运行仅回读压缩码流。编码采用 HEVC Main、无损模式、QP 0、无 B 帧和前瞻。后台把一组输出封装为一个 fMP4 片段并实时发送。独立静音视频通过 MSE 播放，原视频的音频、控件和源由页面继续管理。媒体缓冲保留近几秒，拖动和重配后从新锚帧恢复，失败时恢复原画面。[NVENC 编码接口](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.0/nvenc-video-encoder-api-prog-guide/index.html) · [MSE 的 ISO BMFF 格式](https://www.w3.org/TR/mse-byte-stream-format-isobmff/)

RTX 4070 Ti、可见原版 Chrome 158，使用同一段 720p30 SDR 样片，经扩展弹窗分别启动两种模式。下表为最大化窗口复测，每组约 12 秒，延迟均为 P95。VFG 一项覆盖 D3D11 入帧、预处理、VFG 执行及同步，每个源输入组统计一次。编码按输出帧计，包含 GPU 输出打包与等待 NVENC 码流。回传从后台整组已可发送计到页面拿到数据，和后续解码及缓冲分开。

| 指标 | 裸帧 WebGPU | 无损 HEVC + MSE |
| --- | ---: | ---: |
| 网页取帧 | 3.50 ms | 3.50 ms |
| 取帧开始到后台收齐 | 13.05 ms | 10.51 ms |
| D3D11 入帧到 VFG 就绪 | 11.80 ms | 10.05 ms |
| GPU 打包和 NVENC，每个输出帧 | — | 1.80 ms |
| 后台处理总耗时，每组 | 13.11 ms | 14.12 ms |
| 后台就绪到页面收到 | 11.35 ms | 1.05 ms |
| 取帧开始到页面收到 | 33.20 ms | 24.60 ms |
| 页面收到到 MSE 预期呈现 | — | 72.90 ms |
| 取帧开始到 WebGPU 提交 / MSE 预期呈现 | 80.80 ms | 90.00 ms |
| 回传数据量 | 83.0 MB/s | 4.2 MB/s |
| Chrome 侧提交 / 视频帧回调 | 59.98 FPS | 59.95 FPS |
| PresentMon 主交换链实显事件 | 37.69 FPS | 38.39 FPS |
| Chrome CPU，占一个逻辑核 | 75.0% | 52.3% |
| Chrome、后台与 VFG worker CPU，占一个逻辑核 | 111.5% | 82.8% |
| 视频落后原视频音频媒体时钟，P50 / P95 | 93.8 / 99.3 ms | 84.2 / 86.2 ms |

普通窗口另一轮的实显分别为 35.02 和 33.72 FPS，取帧到页面输出 P95 分别为 85.6 和 70.1 ms，回传 P95 分别为 6.78 和 0.83 ms。两轮均未验证稳定 60 FPS 实显。Chrome 报告 MSE 播放器使用 `D3D11VideoDecoder`，`kIsPlatformVideoDecoder=true`。单独一轮从原帧和插值帧中抽取 20 帧，编码前和硬解后 NV12 对应 Y/UV 字节的 SHA-256 全部一致。跳到 22 秒后恢复增强，原视频源、控件和音频持续可用。音画偏差以原播放器媒体时钟为参考。PresentMon 统计交换链显示事件，无法直接把每个事件配对到具体源帧。Chrome 解码完成后还需等待 MSE 播放时钟和浏览器合成，因而回传加快的收益会受缓冲影响。

用原版 Chrome 的扩展弹窗开启后，可运行 `node tools/measure-webgpu.mjs CDP_PORT PRESENTMON LABEL --profile "页面完整 URL"`。报告按取帧、首包、编码及回显分别记录阶段时间。帧间隔用于衡量输出节奏。

#### Chrome 呈现与低缓冲复测

用 PresentMon 2.6 v2 的显示源、图层和 Present ID 元数据抓取 Chrome 进程的交换链，同时从 DevTools 收集 Chromium GPU/Viz 跟踪。720p30 旧版 HEVC 在测试 Chrome GPU 进程有 485 次 `DCompPresenter::Present`，其中 484 次调用 `SwapChainPresenter::VideoProcessorBlt`，Viz 每次调度两层。PresentMon 在录制窗口跟到了该进程视频更新所用交换链的 478 次提交，显示 304 次、174 次没有显示时间，约 38.38 FPS。该 GPU 进程没有另一条持续呈现约 60 FPS 的交换链。其他 Chrome 实例的交换链单独归属，不能加到测试窗口。强制让静音视频走合成时，Chrome 跟踪只剩一层，视频处理器调用为零，页面仍约 59.84 FPS，PresentMon 跟到的活跃区间为 50.85 FPS。差异出现在 Chrome 提交后的显示阶段，现有数据无法继续区分 DWM/驱动丢弃与底层追踪归因误差。[PresentMon 显示字段](https://github.com/GameTechDev/PresentMon/blob/main/README-ConsoleApplication.md#csv-output) · [Chromium 视频交换链](https://chromium.googlesource.com/chromium/src/+/ab6b23fbaa30f59c1f7b7c984e4f4247aea6d2a8/ui/gl/swap_chain_presenter.cc)

v0.5.5 将固定 66 ms 的起播水位改为按输出帧长计算的两帧水位。媒体追加优先于清理旧缓冲，短时积压时仅轻微加速独立静音视频。解码预览帧出现时保留原画面，增强输出停顿超过 120 ms 时恢复原画面。720p30 同源、带 Chrome 跟踪的对照中，收包到预期呈现的 P95 从 73.9 ms 降到 53.5 ms，取帧到预期呈现 P95 从 90.0 ms 降到 70.1 ms。页面收包到 SourceBuffer 追加完成 P95 为 0.4 ms，Chrome 解码 P95 为 0.7 ms。新版这一轮稳态没有新增 `waiting`，页面 59.81 FPS，PresentMon 实显 49.21 FPS。独立的画质复测仍以 D3D11 硬解，抽检 20 帧 NV12 字节全部一致，拖到 22 秒后增强恢复。

关闭 Chrome 跟踪后，720p30 低缓冲版一轮 10 秒测得 59.89 FPS 实显，目标 GPU 交换链的 596 次提交均有显示时间，收包到预期呈现 P95 为 49.1 ms，取帧到预期呈现 P95 为 65.0 ms。该轮 MSE 有两次 `waiting`。实显结果仍随采集条件和桌面环境波动。

后台在上一组帧处理期间并发接收下一条 WebSocket 消息，分别记录收齐数据与开始处理的时间。对于 1080p 级别的 HEVC 会话，扩大本机 TCP 接收缓冲。1080p30 对照中，Chrome 扩展中继调用 `WebSocket.send` 到后台收齐一帧的 P95 从 27.97 ms 降到 10.03 ms，网页开始取帧到后台收齐的 P95 从 36.27 ms 降到 18.86 ms。512 KiB 分块试验将后者降到 17.21 ms，但 Chrome CPU 从单核的 69% 升到 84%，取帧到呈现的 P95 仍为 75.1 ms，最终保留整帧上传。编码端复用 VFG 输出的纹理，通过两次 GPU 绘制直接写 NVENC 的 NV12 平面，省去原先的 RGBA 中间纹理和用于拆平面的 R8 中间纹理。1080p 单个输出帧打包与编码的 P95 从 2.97 ms 降到 2.72 ms。720p30 和 1080p30 各抽检 20 帧，包含原帧和插值帧，从编码前到 Chrome D3D11 硬解均逐字节一致。两段样片拖动后都能恢复增强，保留原视频源、控件和音频。

以下为同一版在可见原版 Chrome 中通过扩展弹窗开启的 10 秒短测。两段测试片均为 30 FPS SDR，后台只开 VFG。

| 指标 | 720p30 无损 HEVC | 1080p30 无损 HEVC |
| --- | ---: | ---: |
| 网页取帧 P95 | 3.60 ms | 5.50 ms |
| `VideoFrame.copyTo` P95 | 3.50 ms | 5.40 ms |
| 取帧开始 → 后台收齐 P95 | 11.11 ms | 18.86 ms |
| D3D11 入帧 CPU 提交 P95 | 0.13 ms | 0.21 ms |
| D3D11 → CUDA 输入交接 API P95 | 0.41 ms | 0.35 ms |
| CUDA stream 上的 VFG 执行 P95 | 7.46 ms | 8.59 ms |
| D3D11 入帧 → VFG 中间帧就绪 P95 | 9.17 ms | 9.82 ms |
| 后台结果就绪 → 网页收齐 P95 | 0.95 ms | 6.37 ms |
| MSE 收包 → 预期呈现 P95 | 64.6 ms | 49.5 ms |
| 取帧开始 → MSE 预期呈现 P95 | 80.0 ms | 75.1 ms |
| 页面增强帧回调 | 59.72 FPS | 59.94 FPS |
| PresentMon 目标交换链实显事件 | 49.29 FPS | 59.93 FPS |
| MSE 等待 / 报告掉帧 | 3 / 4 | 2 / 3 |

VFG 执行为模型调用前后 CUDA 事件的间隔，可能受到 GPU 调度影响。D3D11 入帧到中间帧就绪还包含着色器转换、D3D11/CUDA 交接和同步等待。CPU 提交和 CUDA 事件指标可能重叠，各项 P95 不能相加。两轮视频相对原音频媒体时钟的偏差 P95 分别为 90.9 ms 和 83.8 ms。720p30 同一测试的裸帧 WebGPU 报告 60.01 FPS 提交、37.44 FPS 实显，Chrome CPU 占一个逻辑核的 81.7%，同轮 HEVC 为 50.9%。1080p30 原视频直播放约 29.97 FPS，该对照没有 MSE 等待或播放掉帧。[CUDA 事件计时文档](https://docs.nvidia.com/cuda/cuda-runtime-api/cuda_runtime_api/group__CUDART__EVENT.html)

单独运行正式测量脚本的 720p30 回归中，目标交换链提交的 719 个 PresentMon 事件都有显示时间，记录 60.00 FPS。720p 两轮分别测到 49.29 FPS 和 60.00 FPS，说明浏览器可以达到目标，呈现仍有波动。统一网页侧打点精度后的 1080p30 复测得到 59.97 FPS，598 次提交均有显示时间，10 秒稳态期间没有新增 MSE 等待或报告掉帧。该轮取帧到后台收齐为 18.72 ms，D3D11 入帧到 VFG 就绪为 9.90 ms，MSE 收包到预期呈现为 47.3 ms，取帧到预期呈现为 75.1 ms，均为 P95。

HEVC 回显触发 Chrome D3D11 视频处理器，和用户在个人 Chrome 观察到 NVIDIA App 视频超分/HDR 可以叠加相符。无损校验范围为 NVIDIA 编码前到 Chrome 硬解后的 NV12。驱动在后续呈现阶段的超分和 HDR 效果没有纳入本轮 VFG-only 基准。

#### 网页取帧复用与上行测量

v0.5.6 按裸帧长度复用上传缓冲，读取直接写入带协议头的缓冲区。NV12 和有限范围 BT.709 的 I420 使用 WebCodecs 的紧密平面布局。I420 按原始 Y/U/V 上传，D3D11 着色器直接读取三个平面，省去浏览器端 RGBA 转换，以 1080p 为例每帧载荷为 3.11 MB，RGBA 路径为 8.29 MB。硬解 NV12 仍需要通过 `VideoFrame.copyTo` 把像素读入 CPU 缓冲。扩展继续使用原来的可转移 MessagePort 和本机 WebSocket，大帧套接字接收缓冲扩展至 WebGPU 模式。[WebCodecs 平面布局](https://www.w3.org/TR/webcodecs/#videoframecopytooptions)

原版 Chrome 1080p30 WebGPU 短测中，扩大本机接收缓冲后取帧到后台收齐 P95 从 40.40 ms 降到 21.86 ms，裸帧回显目标交换链从 58.70 FPS 到 59.96 FPS。新版默认模型一轮中，稳态 243 次上传复用起播时创建的缓冲，观测窗口内没有新建输入缓冲。NV12 的 `copyTo` P95 从 5.2 ms 到 5.0 ms，读回耗时基本相同。

720p30 软解对照用独立 Chrome 实例关闭硬件解码和 GPU 缓冲视频帧。旧扩展走 RGBA，新扩展走 I420，网页取帧 P95 为 2.20 → 0.70 ms，取帧到后台收齐 P95 为 39.26 → 6.78 ms，PresentMon 实显为 58.48 → 60.00 FPS。1080p30 I420 条件下，取帧、`copyTo` 和取帧到后台收齐的 P95 分别为 3.2、0.9 和 16.0 ms，实显 59.99 FPS。相同 YUV 样本分别按 I420、NV12 喂给本机 worker，原帧和插值帧共 5 帧的输出字节全部相同。日常扩展使用 Chrome 当前提供的解码帧格式。

v0.5.7 恢复 VFG 的默认自动模型策略。1080p VFG-only 使用 Medium。源短边达到 1440 像素或后台同时开启 VSR 和 HDR 时沿用默认 Low 策略。CUDA 耗时由 VFG 调用前后的 stream 事件测量，输入纹理上传和中间帧纹理回写有独立的指标。该间隔也受 CUDA 排队和 GPU 调度影响。[NVIDIA VFG 模型与参数](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html)

弹窗的性能统计开关可在播放中切换，页面浮层每秒更新，延迟取最近五秒的 P95。上行显示页面投递到中继发送、从中继发送到后台收齐，以及从取帧到后台收齐。各阶段的 P95 应分别看待。WebGPU 帧率用画布提交记录，HEVC 帧率用视频帧回调记录，物理显示路径单独用 PresentMon 观察。扩展与 worker 的 CUDA 事件详细计时按需启用。

1080p30 NV12、默认 VFG、可见原版 Chrome 的单连接对照中，HEVC 回显的像素读回、页面到中继、中继到后台和取帧到后台 P95 分别为 5.2、3.5、9.6 和 18.1 ms。双 WebSocket 裸帧拆分的两次 8 秒采样得到 16.3 和 18.3 ms 的取帧到后台 P95，较长一轮为 20.9 ms，PresentMon 显示结果也有波动。HTTP 裸帧上行扩大接收窗口后为 16.9 ms，同组 Chrome CPU 时间从约 0.71 核增到 0.83 核。发布仍使用单 WebSocket 与可转移缓冲，取帧到后台的尾延迟仍待改善。

v0.5.8 在现有性能浮层和采样工具中增加两段计时。页面线程读回调用统计 `VideoFrame.copyTo` 从调用到返回 Promise 的时间，像素读回统计到 Promise 完成的时间。后台写共享内存从完整消息中取有效载荷开始，统计到写入 Win32 映射结束。这个时间不包括 WebSocket 收包、组帧、队列等待和 D3D11 上传。可见原版 Chrome 用同一段 1080p30 SDR 样片，经扩展弹窗开启 VFG-only，取得以下稳态 P95。

| 回显方式 | 页面线程读回调用 | 网页取帧 | 页面到中继 | 中继发送到后台收齐 | 取帧到后台收齐 | 后台写共享内存 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 无损 HEVC | 5.8 ms | 6.0 ms | 3.8 ms | 10.3 ms | 19.8 ms | 0.38 ms |
| 裸帧 WebGPU | 6.5 ms | 7.4 ms | 6.0 ms | 14.3 ms | 25.6 ms | 0.39 ms |

中继的 `WebSocket.send` 同步调用 P95 分别为 0.8 ms 和 1.1 ms。按帧计算，从调用返回到后台完整收齐的 P95 分别为 9.7 ms 和 13.7 ms。该区间包含 Chrome 网络处理、loopback 和接收端组帧，现有计时无法区分三者。

在同一样片把 `VideoFrame` 交给同页 Dedicated Worker，可以把页面线程的读回交接降至约 0.1 ms。两轮 HEVC 对照中，取帧到后台 P95 分别从 27.7 ms 降到 23.6 ms、从 20.2 ms 升到 26.9 ms。裸帧 WebGPU 复测从 23.8 ms 升到 25.0 ms，Worker 样本还出现取帧间断。隔离测试页使用 `SharedArrayBuffer` 触发 Chromium 的异步读回，拷回可转移上传缓冲后，取帧到后台 P95 从 24.5 ms 升到 28.8 ms。当前保留原来的读回实现。下一轮上行剖析应优先区分 Chrome 中继发送、传输和后台完整消息组帧的耗时。[Chromium VideoFrame 读回实现](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/modules/webcodecs/video_frame.cc)

#### 主线程、Worker 与 WebGPU 读回对照

用已安装的可见 Google Chrome 158.0.8127.37 播放 `build/web-vfg-1080p30-audio.mp4`。三种取帧方式通过临时副本的扩展弹窗各跑两轮，顺序为主线程、Worker、WebGPU、WebGPU、Worker、主线程。扩展只开 VFG，复用同一上行、C++ 后端和无损 HEVC / MSE 回显。源视频与回显均确认使用 `D3D11VideoDecoder`，保留原视频源、控件和音频。各轮选取源 PTS 6.0–13.5 秒内相同的 225 张帧。表中两个数字是各轮的 P95，单位为 ms。

| 取帧方式 | 主线程同步取帧 | 读回至上传缓冲可用 | 页面到中继 | 中继到后台收齐 | 取帧到后台收齐 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 主线程 `copyTo` | 6.6 / 6.0 | 6.2 / 5.7 | 4.0 / 4.6 | 11.86 / 15.29 | 21.28 / 24.95 |
| Worker `copyTo` | 0.7 / 0.5 | 6.9 / 7.2 | 3.9 / 4.7 | 11.92 / 14.77 | 21.76 / 25.81 |
| Worker WebGPU `mapAsync` | 0.3 / 0.5 | 5.0 / 5.1 | 4.6 / 4.5 | 15.17 / 14.79 | 23.98 / 23.56 |

主线程同步取帧从视频帧回调开始，统计到 `copyTo` 返回 Promise 或把 `VideoFrame` 交给 Worker。读回阶段从发起读回或交接开始，统计到页面收到可上行的缓冲，包含 Worker 往返。WebGPU 的 `mapAsync` 等待为 4.3 / 4.5 ms，从映射区拷入可转移缓冲为 0.3 / 0.3 ms。六轮 HEVC 页内帧回调为 59.84–60.04 FPS，实显频率未在本组对照中采集。

像素单测对同一个 `VideoFrame` 的可见 Y、UV 平面逐字节与主线程 `copyTo` 比较。Worker `copyTo` 的 12 帧全部相同。公开 WebGPU `importExternalTexture` 提供经过颜色转换的采样值。把采样值重建为 NV12 后，12 帧均有差异，Y 和 UV 分别有 64.34% 和 99.28% 的字节不同。尝试反转传递函数的另一组 12 帧也均有差异。另有 104 次导入跟踪记录显示 `zero_copy: false`。因此 WebGPU 组仅作为性能对照，其后端无损 HEVC 编码保留的是重建后的像素。当前发布继续用主线程 `copyTo`。Worker `copyTo` 可作为改善网页主线程响应的方向，上行延迟仍以中继与收包阶段为主要优化目标。[WebGPU 外部纹理](https://www.w3.org/TR/webgpu/#importing-external-textures) · [WebGPU 缓冲映射](https://www.w3.org/TR/webgpu/#buffer-mapping)

本机实验脚本和原始结果保存在 `build/`。像素探针为 `probe-worker-webgpu-readback.mjs`，三路时序由 `followup-capture-lab.mjs` 以 `WEBVFG_READBACK_AB=main-copy,worker-copy,gpu,gpu,worker-copy,main-copy` 运行。两者均将 `WEBVFG_FOLLOWUP_FIXTURE` 指向上述 1080p 样片。时序日志为 `readback-aligned1080-*.json`，可用 `node build/summarize-readback-ab.mjs` 汇总。

#### Chrome 网络发送与后台 WebSocket 组帧

可见原版 Chrome 158 使用同一 1080p30 SDR 片源，由扩展弹窗开启 VFG-only 和无损 HEVC 回显。按原组帧、延后合并、延后合并、原组帧的顺序各测两轮。每轮对齐源 PTS 6.5–14.0 秒内 225 张 NV12 帧。Chrome NetLog 记录首个 WebSocket 帧头与 TCP socket 写入，后台在最后一批原始字节进入解析器和完整消息可用时分别记时。按连接端口及累计线上字节对齐，Chrome 时间戳精度为 1 ms。

| 指标 P95 | 原组帧，两轮 | 延后合并，两轮 |
| --- | ---: | ---: |
| Chrome 首个 WebSocket 帧头到最后一次 socket 写入 | 7 / 8 ms | 7 / 7 ms |
| 最后一次 socket 写入到后台最后一批字节进入解析器 | 3.87 / 3.97 ms | 1.01 / 0.99 ms |
| 后台最后一批字节进入解析器到完整消息可用 | 1.29 / 1.27 ms | 0.86 / 0.86 ms |
| 每张源帧累计 WebSocket 解析耗时 | 6.08 / 6.05 ms | 2.35 / 2.40 ms |
| 扩展中继开始发送到后台收齐 | 10.34 / 11.58 ms | 8.20 / 8.60 ms |
| 网页开始取帧到后台收齐 | 18.95 / 20.19 ms | 17.60 / 16.60 ms |

Chrome 每张 3.11 MB 输入产生约 48 个 WebSocket 片段。后台边收包边解析，累计解析时间与 Chrome 发送重叠，表中 P95 无法相加。socket 写入到后台回调包含 Windows loopback、I/O 完成调度和此前分片造成的积压。内核 ETW 会话因缺少管理员权限未启动。独立 TCP 对照按同等负载在两个本机 socket 之间直接写入和读全，稳态 P95 为 0.56 ms，作为传输基线，不能从真实帧路径直接扣除。[Chromium WebSocket 数据管道](https://chromium.googlesource.com/chromium/src/+/main/services/network/websocket.cc) · [Chrome NetLog 事件定义](https://chromium.googlesource.com/chromium/src/+/main/net/log/net_log_event_type_list.h)

首轮原组帧的累计解析 P95 为 8.44 ms，是当轮最大的可修改开销。新的接收器沿用 aiohttp 的帧解析和解掩码，持有已解掩码的二进制片段，到最后一段时一次合并，减少反复扩展整帧缓冲。动态会话的未压缩 WebSocket 在 aiohttp 3.13 启用这条路径，其他版本使用 aiohttp 默认接收器。交替复测的 Python 后台 CPU 从约 25–26% 降至 15–17%，按一个逻辑核计。剩余延迟主要在 Chrome 将整张 NV12 分段写入 socket 的窗口。[接收实现](../tools/frame_ingress.py) · [aiohttp 3.13.5 组帧实现](https://github.com/aio-libs/aiohttp/blob/v3.13.5/aiohttp/_websocket/reader_py.py)

关闭额外网络跟踪的回归中，中继到后台收齐 P95 为 7.25 ms，取帧到后台收齐 P95 为 14.69 ms。抽样对比浏览器取出的 NV12 与 worker 输入映射，24/24 帧 SHA-256 一致。比对 NVENC 编码前和 Chrome D3D11 硬解后的 NV12，19/19 帧一致。拖动后恢复增强，原源、控件和音频保留。该轮页面帧回调为 59.92 FPS。PresentMon 观测到测试 Chrome GPU 交换链以 60.00 FPS 提交，只有约 25.55 FPS 带显示时间，未验证 60 FPS 实显。

本机记录在 `build/net-ingress-{stock,joined}-*-*.json`。用 `python build/summarize-ingress.py <运行记录> <NetLog>` 汇总。`WEBVFG_INGRESS_TRACE` 仅在诊断启动时指定现有输出目录，记录字节数和时间。`WEBVFG_STOCK_WS_READER=1` 可在对照中选回原接收器。

#### Chrome 分片发送与前台实显复测

Chrome 158.0.8127.37 的 NetLog 按线上字节边界匹配帧头和 socket 写入。上一轮约 7 ms 的两份记录中，每张 3,110,412 字节的输入，分片数和写入次数的中位数均为 48。相邻分片反复出现两个载荷相加为 131,000 字节的规律，对应 Chromium 的 Mojo 环形管道容量。WebSocket 按当前连续可读区间分片，环尾和环首分开；Chromium 在发送完成后允许继续读取管道。这里的 socket 写入次数不是 TCP 包数。[该版本的 WebSocket 发送实现](https://chromium.googlesource.com/chromium/src/+/b8c2be851f62f6a394ec57955d7f31335d7cb6d4/services/network/websocket.cc)

用 CDP 的 `toplevel,netlog` 一起采集微秒事件。基线中 285 张完整帧有 13,312 个片间间隔，下一片的帧头全部出现在网络进程 `services/network/websocket.cc` 的 `SimpleWatcher::OnHandleReady` 回调内，13,597 次对应写入均在帧头所在回调内完成。按帧求和再取 P95：上一片写入到下次回调进入为 **7.07 ms**，回调进入到下一片帧头为 **0.70 ms**，帧头到写入完成为 **4.08 ms**。最后一段包括序列化、拷贝、掩码和 socket 写入，不能单独计出 Winsock 调用耗时；最长一段包括管道数据就绪和回调调度等，不能都归为 Mojo 拷贝。跟踪本身增加开销，该轮总 P95 为 11.54 ms，不等于低开销记录里的约 7 ms，独立百分位也不能相加。[帧序列化与掩码](https://chromium.googlesource.com/chromium/src/+/b8c2be851f62f6a394ec57955d7f31335d7cb6d4/net/websockets/websocket_basic_stream.cc) · [微秒跟踪汇总工具](../tools/summarize-websocket-send.py)

实验版只为此 1080p NV12 样片追加尾部填充，使下一帧从 131,000 字节的管道边界开始；后台按原长度交给 VFG。稳态每帧增加 33,588 字节（约 1.08%），NetLog 中分片和 socket 写入均从 48 降到 24，但两轮帧头到最后写入 P95 从 9 / 8 ms 变为 9 / 9 ms。NV12 从 `copyTo` 到后台映射抽检 24/24 帧字节一致，NVENC 编码前到 Chrome D3D11 硬解后抽检 20/20 帧一致。

关闭 NetLog 和 CDP 跟踪，将独立测试 Chrome 置顶并在采样前后验证为 Windows 前台窗口。使用同一 1080p30 SDR 片源、真实扩展弹窗、VFG-only 和无损 HEVC，保留原视频源、音频和控件，基线与对齐各两轮。时序对齐源 PTS 6.5–14.0 秒，每轮 225 张 NV12 输入；PresentMon 记录每轮约 10 秒。

| 指标 | 基线，两轮 | 管道对齐，两轮 |
| --- | ---: | ---: |
| 扩展中继开始发送 → 后台收齐 P95 | 9.18 / 8.76 ms | 9.53 / 9.02 ms |
| 网页开始取帧 → 后台收齐 P95 | 17.51 / 17.46 ms | 18.81 / 17.84 ms |
| Chrome 网络进程 CPU（单逻辑核） | 11.5 / 11.3% | 10.8 / 10.3% |
| PresentMon 测试 Chrome GPU 主交换链实显 | 59.92 / 60.02 FPS | 60.00 / 59.96 FPS |

四轮主交换链共记录 2,388 次提交，均带显示时间，分别是 596、597、598、597 次。不计其他进程或短时交换链。仅检查 `document.visibilityState` 的对照中，另一个 Chrome 交换链同时活跃，测试链只有 5.83–28.74 FPS 带显示时间；这不能作为视频吞吐结论。前台复测确认此环境下 1080p30 样片可实显约 60 FPS，但两种上传方式没有可复现的实显差异。对齐只略降 Chrome 网络进程 CPU，上行 P95 未改善且依赖 Chromium 内部常量，故未合入正式发送路径。记录保存在 `build/pipe-{trace,watcher,foreground}-*`；填充探针及后端实验补丁仅留在 `build/`。

## 4. 技术路线与取舍

三联依次调用 Maxine 的三个效果，共用 CUDA stream 并直接交接 GPU 缓冲。TrueHDR 在源分辨率输出 HDR10，VSR 写入两张轮换使用的 HDR10 锚帧，VFG 在输出分辨率读取两张锚帧。输出从 CUDA 直接读入共享映射，省去 D3D11 FP16 输出、PQ 打包和 staging 到共享映射的逐行复制。输入 NV12 纹理满足着色器采样条件时直接采样，解码器表面或裁剪输入使用原有复制路径。HDR 载荷每像素 4 字节。当前 Chrome 进程边界、WebSocket 和 WebGPU 上传仍搬运像素。[TrueHDR](https://docs.nvidia.com/maxine/vfx/latest/Filters/TrueHDR.html)、[VSR](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoSuperResolution.html)、[VFG](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html)

在 RTX 4070 Ti 上，用预载到 CUDA 的 720p、1080p 样片分别做顺序对照，均放大 1.5×。每路 90 张源帧，去除前 24 张预热，统计生成一对原帧和中间帧的处理耗时。VFG 用 Medium、VSR 用 Low、TrueHDR 保持去色带。

| CUDA 处理顺序 | 720p P50 / P95 | 1080p P50 / P95 |
| --- | ---: | ---: |
| HDR → VSR → VFG | 3.27 / 3.97 ms | 4.22 / 5.03 ms |
| VSR → HDR → VFG | 3.47 / 4.04 ms | 5.14 / 5.93 ms |
| HDR → VFG → VSR | 3.77 / 4.20 ms | 5.47 / 6.34 ms |
| VSR → VFG → HDR | 4.08 / 4.93 ms | 6.05 / 7.15 ms |
| VFG → HDR → VSR | 4.22 / 5.11 ms | 6.87 / 7.59 ms |
| VFG → VSR → HDR | 4.89 / 5.51 ms | 7.80 / 8.42 ms |

HDR → VSR → VFG 让 TrueHDR 在源尺寸运行，VSR 每张源帧只运行一次，VFG 在较大的输出尺寸运行。VFG 改为 Low 后，720p、1080p 样片的 P95 分别降至 2.10 ms 和 3.43 ms。720p 关闭 TrueHDR 去色带后进一步降至 1.84 ms，可能增加 SDR 转 HDR 后可见的色带，因此默认保留。VSR 已用 Low，继续降档的 Bicubic 属于普通缩放。CUDA 表只覆盖效果执行与同步。可见 Chrome 的实显和端到端延迟另见 [联用基准](../README.md#vfg-vsr-hdr-联用基准)。

| 路线 | 决策 |
| --- | --- |
| Chrome MV3 读取解码帧 + 本机 NVIDIA VFG + 页面内 WebGPU | **主路线。** 已验证与两站窗口播放器共存。Python 保留为开发后台，是否换 C++ 由剖析结果决定。 |
| 无损 HEVC / MSE → 独立静音 `<video>` | VFG-only 可选回显。沿用 Chrome 取帧和本机处理，通过独立视频使用 Chrome 硬解，原播放器负责控件、原源和音频。RTX VSR/HDR 叠加表现按浏览器、驱动和显示器实测。 |
| 后台统一 HDR → VSR → VFG | 网页三联默认路径。VSR 和 HDR 继续独立控制，CUDA 三联初始化失败时尝试 NGX 的 VFG → VSR → HDR。WebGPU 回显使用统一 HDR10 格式。 |
| WGC + D3D11 窗口采集 | **备选，暂不接入网页增强。** 可省去当前网页整帧读回和裸帧上传，输入为窗口合成画面。 |
| D3D11 解码纹理跨进程共享 | 原生双进程探针已验证；原版 Chrome 未向扩展或 Native Host 开放解码纹理句柄，不能直接替换网页上行。 |
| 单独托盘软件 / MSE 换源 / 定制 Chromium | 托盘适合管理后台状态。MSE 换源会接管播放链路，定制 Chromium 需要独立浏览器发行。 |

### 原生跨进程 NV12 验证

用原生 `vfg-player --shared-nv12` 解码同一段 `build/web-vfg-1080p30-audio.mp4`。Media Foundation 在 RTX 4070 Ti 输出 `1920×1088` 的 NV12 解码纹理数组，播放器从当前切片在 GPU 内把 `1920×1080` 可见区复制到可共享纹理。独立 `vfg-frames.exe` 用同一适配器 LUID 创建自己的 D3D11 设备，通过 DXGI NT 句柄和共享 fence 读取该纹理；生产者等后台完成才复用单槽，不传像素、不做 CPU 像素读回。独立校验轮从同一解码切片另外复制完整表面作为参考，在后台 compute shader 精确比较可见的 Y 和 UV 每个字节；CPU 只接收差异计数，不接收像素。源样片 600/600 帧一致，故意改动像素也能检出。

第一段从播放器观察到解码设备 fence 完成起，到后台观察到共享纹理 fence 完成止，包含显存内复制、管道消息和调度。第二段从该时刻到后台确认原帧及生成帧的 D3D11 输出写完，包含 NV12 → RGBA、D3D11/CUDA 交接、VFG、输出绘制及 fence 等待。通过跨进程 QPC 对齐，不计下一张锚帧到来前的等待，不计编码、回显或屏幕呈现。[复现命令](../README.md#跨进程共享-nv12-验证)

RTX 4070 Ti（驱动 621.14）以 30 FPS 源帧节奏运行三轮，VFG 2× 使用默认 Medium，每轮解码 600 张锚帧、生成 599 张中间帧，未观察到 PTS 缺口。每轮排除前 30 帧，统计剩余 570 个插帧任务：

| P95 | 第 1 轮 | 第 2 轮 | 第 3 轮 |
| --- | ---: | ---: | ---: |
| 生产者确认解码设备 fence（不计入交接） | 0.061 ms | 0.064 ms | 0.063 ms |
| 解码 NV12 就绪 → 后台纹理可读 | 0.545 ms | 0.519 ms | 0.426 ms |
| 后台纹理可读 → VFG GPU 输出就绪 | 8.607 ms | 10.902 ms | 7.950 ms |
| VFG CUDA 模型（包含在上一行） | 4.751 ms | 6.661 ms | 4.781 ms |

输入交接实测 P95 小于 0.6 ms。相比网页裸帧链路，该实验验证的是已拥有解码纹理时可绕过 CPU 像素读回和裸帧传输，不能当成 Chrome 已接入或网页端到端节省值；VFG GPU 输出仍有尾延迟。没有运行 Chromium 构建、Chrome 插桩或 PresentMon。原始日志为 `build/shared-nv12/verify-final.txt` 和 `build/shared-nv12/timing-final-*.txt`。

### 备选方案：WGC + D3D11

Windows 后台按 `HWND` 用 WGC 捕获 Chrome 窗口，从 `Direct3D11CaptureFrame.Surface` 取得 GPU 纹理，在显存中裁出视频区域，然后交给 NVIDIA VFG。扩展可只发送播放状态、播放器矩形和媒体时间戳。保留页内视频回显时，可以复用现有 NVENC 无损 HEVC → MSE → Chrome D3D11 硬解路径。独立原生窗口可直接用 D3D11 交换链呈现。仓库已有 [WGC FP16 探针](../README.md#wgc-fp16-对照探针) 可复用。[微软 WGC 文档](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture)

WGC 提供合成器时间戳和窗口像素。浏览器缩放、字幕、弹幕和控件可能已经出现在裁切区域，无法保证与原视频解码帧逐像素一致。若在被采集的窗口内覆盖增强画面，可能反复采到增强输出。后续评估时可抓独立源窗口、用另一窗口回显，按有效源帧率、捕获到 VFG 就绪、实际呈现和端到端延迟分别验收。RTX VSR/HDR 在捕获与覆盖前后的表现需单独做开关对照。FP16 可承载捕获到的 HDR，现有 8-bit HEVC Main 回显用于 SDR。[WGC 帧时间戳](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.direct3d11captureframe)

当前继续从 Chrome 原播放器读取已解码帧，由本机后台处理并回传，优先改善 `VideoFrame.copyTo` 与上行。

## 5. 实施路线与验收

| 里程碑 | 落地内容 | 验收条件 |
| --- | --- | --- |
| M1：会话与诊断 | 单槽位生命周期、接管按钮、阶段错误码和匿名诊断；保持当前数据链路。 | 两个标签来回切换，不出现无提示 409；关闭标签、刷新、终止 worker 后原画面继续，下一次可开启；旧会话不会覆盖新会话。 |
| M2：播放器适配 | 分离 `VideoDiscovery` 与 `RenderHost`；复现抖音问题，增加必要的轻量适配；修容器全屏与退出。 | 在可见原版 Chrome 用真实按钮测试 YouTube、B 站和至少一个抖音公开样例；覆盖窗口、可支持的全屏、拖动、清晰度改变与播放器重建。受限形态明确回退且无黑屏，保留原控件和音频。 |
| M3：免令牌安装 | 固定扩展 ID、Native Messaging Host 安装/卸载、自动握手、版本和驱动诊断。 | 新配置安装后无需复制令牌；未安装、后台退出、版本不匹配有清楚提示；网页或未授权扩展不能创建会话。 |
| M4：性能优化 | 建立按环节耗时、帧数和 CPU/GPU 的基线；先修吞吐退化最大的阶段。 | 对比同片段的原播与增强，分别给出 720p/1080p/4K、窗口/全屏结果；4K 若未达目标应自动回退，不把“能打开”记为“实时跑满”。 |

帧率统一用可见、未遮挡的原版 Chrome，通过真实扩展开关采集。保持相同片段、质量、窗口状态、显示刷新率和弹幕设置，分别记录原播放器帧率、Canvas 提交（含生成帧计数）、PresentMon 交换链实显及每秒掉帧。页面动画可能抬高交换链计数，不能单凭 PresentMon 判定独立视频帧数；报告应标记污染区间，并结合 Canvas 计数核对。音画同步本轮只观察是否继续播放，不作为同步已修复的结论。
