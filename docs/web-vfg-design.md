# Web VFG MVP 规格与设计

## 需求

- 在原版 Windows Chrome 实时对网页视频插帧，目标是源帧率的 2 倍。扩展读取原视频元素的已解码帧，保留原播放器的音频、控件、进度条和源地址。
- 支持以 1× 播放、Chrome 可读取的非 DRM SDR 视频。弹窗可设置源分辨率上限（720P、1080P、1440P、2160P）和源帧率上限（24、30、45、60 FPS）。默认 1440P、45 FPS。长边、短边及帧率均包含边界，横屏和竖屏使用同一规则。
- 在当前活动标签页自动选择主视频。阈值或清晰度改变、播放器重建或切换到其他已授权站点后重新检测。超限、失败或关闭增强时恢复原画面。增强开关、已启用站点、开启阈值和统计设置跨扩展重启保存。
- 使用有界异步上行维持取帧吞吐量。增强画面通过 NVENC 无损 HEVC 返回 Chrome。安装与播放使用随包提供的 C++ 后台和 NVIDIA 运行库。
- Windows x64 上的 NVIDIA Maxine VFX 插帧（VFG）要求 Ada Lovelace 或 Blackwell 架构的 GPU，对应 GeForce RTX 40 系列和 RTX 50 系列。驱动需支持 VFG 和 NVENC 无损 HEVC。[NVIDIA VFG 硬件要求](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html#hardware-requirements)

## 架构

| 组件 | 职责 |
| --- | --- |
| [Chrome 扩展](../chrome-extension) | Service Worker 通过 Native Messaging 管理会话。唯一帧链路是 ISOLATED 内容脚本到本机后台的双 WebSocket 直连。内容脚本用 `requestVideoFrameCallback` 记录媒体时间戳，优先将兼容的 BT.709 NV12 异步读回到两个可复用的共享缓冲。共享缓冲不可用时用普通缓冲读回，其他可读 SDR 帧沿同一链路上传 I420 或 RGBA。 |
| [C++ Host](../src/native_host.cpp) | `webvfg-native-host.exe` 在 IPv4 回环分别监听上行和 HEVC 下行 WebSocket。分配端口时排除 Chrome 默认限制的端口。两个握手各自校验当前视频文档的 Origin 和一次性短效票据。Host 收帧后写共享内存，经管道通知 GPU Worker，再把 HEVC 封装成 fMP4 发到下行连接。 |
| [C++ GPU Worker](../src/frames.cpp) | `vfg-frames.exe` 从共享内存取帧并上传 D3D11，用 CUDA 互操作调用 NVIDIA Maxine VFG。连续输入可输出中间帧和当前帧，画面间断时重置帧对。D3D11 在 GPU 上把结果转换为全范围 BT.709 NV12，NVENC 直接编码该纹理。 |
| [网页回显](../chrome-extension/frame-player.js) | 扩展将 fMP4 片段追加到 MSE，由页面内独立静音 `<video>` 播放。显示增强画面时隐藏原视频的画面区域，原元素继续提供音频、控件和媒体时钟。 |

无损指 HEVC 往返保持编码输入的 NV12 像素值。取帧格式转换、VFG 生成和 RGB 到 NV12 转换属于编码之前的处理。

## 会话与流量控制

扩展在已获授权的文档和开放 Shadow DOM 中，按可见面积和播放状态选取视频。连续源帧的媒体时间戳和呈现序号用于判断帧率。Host 同时接受一个增强会话。播放器重建后扩展尝试重绑，分辨率变化后重新配置编码器、fMP4 初始化段和 MSE。

页面有两个读回槽及一个等待读回的源帧位置。读回结束即关闭源帧，结果按采集顺序交付。有发送额度时才复制共享 NV12 像素进发送包。上行最多有四帧等待 Host 接纳，等待回包和 MSE 追加合计最多八组。背压时优先保留较新的未发送帧。过期帧、seek 前的未发送帧和还未开始追加的回包会丢弃，已发帧继续按序结算，下一个源帧从新的帧对和 IDR 开始。Host 收齐、校验并写完共享内存后沿上行连接发送 `accepted`，下行独立回传配置和画面。任一连接断开、浏览器读回 3 秒未结算或 GPU Worker 超时时结束会话并恢复原画面。

单个 MSE `SourceBuffer` 串行执行追加或清理，`updateend` 推进队列并归还已追加片段的额度。seek 时立即释放排队的旧片段，在途旧追加完成后归还自身额度，其时序样本从新一轮自适应计算中排除。重配或关闭时释放旧 MSE 的队列与回调。

Host 分块接收，只提交完整的 WebSocket 消息。回显直接把 HEVC 样本写入最终 fMP4 缓冲区，每组作为一条 WebSocket 消息发送。`/frames` 的 TCP 发送缓冲设为 2 MiB，`/output` 使用 Windows 默认值。应用层队列限制在四组待回显 HEVC 或十二条待发送消息。慢消费者触发背压，断线时结束会话并恢复原画面。[生产下行缓冲 A/B](frame-pipeline-redesign.md#生产-vfg-和-hevc-下行发送缓冲-ab)

播放器容器全屏时对齐增强画面。原生 `<video>` 全屏时将现有增强画面放到全屏顶层，控件活动时为原生控件留出底部区域。进入或退出同一播放器的全屏时继续使用当前媒体会话。画中画、全屏顶层不可用或切到其他元素全屏时显示原画面。

### 严格 CSP 与回环授权

用户点击「增强当前视频」后，扩展在可见播放器文档就绪时查询 Chrome 的 `loopback-network` 权限。状态为「询问」时，同一文档的 ISOLATED 内容脚本发送带短效票据的 IPv4 回环 HTTP `HEAD` 请求触发 Chrome 授权，用 HTTP `204` 和 `X-Web-VFG-Probe` 校验本机 Host 的响应。授权完成或探测验证可达后继续启动。Chrome 已拒绝时可从弹窗打开站点设置，原视频继续播放。跨域嵌入播放器还需授予扩展访问嵌入站点的权限，且嵌入文档的 Permissions Policy 允许回环访问。[权限与会话调度](../chrome-extension/worker.js) · [文档内探测](../chrome-extension/frame-player.js)

内容脚本先连接 `/frames` 供源帧上传，再连接 `/output` 接收 HEVC，两个握手完成后才启动帧传输。握手失败报告出错方向，结合 Host 的握手状态、Chrome `net::ERR_*` 和适用时的同端口 HTTP 探测。`net::ERR_BLOCKED_BY_CLIENT` 表示 Chrome 客户端拦截，可进一步检查请求拦截扩展或 DevTools 的屏蔽规则。授权未完成、任一 WebSocket 失败或断开时保留或恢复原画面。在页面 CSP 禁止网页 Worker、iframe 和页面回环请求时，获准访问回环的 ISOLATED 内容脚本仍可建立直连。浏览器帧路径在内容脚本中运行，无需创建 Worker。HEVC 回显需页面的 `media-src` 允许 MSE 使用的 `blob:` 地址。[连接诊断](../chrome-extension/worker.js) · [双连接握手与回显](../chrome-extension/frame-player.js)

## 跨域视频兼容

Chrome 拒绝读取解码帧时，扩展从播放器确认当前选中的原始 HTTP(S) 媒体地址。临时视频元素依次试读匿名和带凭据 CORS，检查当前播放位置能否构造 `VideoFrame`。试读成功后才用同一 URL 重载原播放器并恢复进度、播放状态和速率。试读期间原视频继续播放。重载、续播或后续读帧失败时，扩展尝试恢复原播放方式。`blob:`、`srcObject`、已设置 CORS 仍不可读和受保护的源无法使用这个重试流程。[源地址试读与恢复](../chrome-extension/media-cors.js)

两种试读均失败时，符合条件的跨域 HTTPS 地址可用 `declarativeNetRequest` 会话规则补充 `Access-Control-Allow-Origin`。规则匹配当前标签页、播放器发起方主机、精确 URL（含查询参数）及 `GET` 媒体请求，允许来源限定为播放器的精确 Origin。已声明允许来源、发生重定向或带有不兼容凭据头的响应保留原样。补头后先匿名试读，响应允许凭据时才尝试带凭据读取。已有播放器和 CDN 权限时自动尝试，缺少权限时从「重试增强」请求授权。[精确规则与授权](../chrome-extension/worker.js) · [弹窗](../chrome-extension/popup.js)

### HLS 点播与 AES-128

HLS 入口已取得 CORS 响应、Chrome 仍无法完成试读时，扩展解析可确认的点播清单，为同一 CDN 来源的子清单、初始化分片和媒体分片生成精确规则。清单读取使用匿名 `Range: bytes=0-`，收到 HTTP `206` 时校验是否覆盖完整正文。后台读取返回 HTTP `403` 时，在原播放器文档的 ISOLATED 世界匿名重试，按该清单 URL 和响应类型临时补头并暴露 `Content-Range`。这组临时规则在读取后移除。地址去重后按 Chrome 实际剩余的会话规则和正则规则配额安装。直播、变量地址、跨来源的子清单或分片、重定向、清单失效和配额不足均会结束试读并保留原视频。[清单分析与分片规则](../chrome-extension/worker.js)

普通 `METHOD=AES-128` 支持默认或显式 `identity` 密钥格式。扩展观察到清单声明的同 CDN 密钥请求因缺少允许来源而失败，且响应为 `application/octet-stream`、`Content-Length: 16` 时，为该精确媒体请求补头并匿名重试一次。已声明允许来源、带有凭据头或发生重定向的响应保留原样。密钥由 Chrome 原生媒体管线读取和解密，扩展只观察响应头与请求状态。独立密钥来源需由服务器允许播放器来源，密钥 HTTP `403`、不符合补头条件且无法读取的响应或重试失败时保留原视频。[密钥响应识别与重试](../chrome-extension/worker.js)

试读失败、关闭增强、播放器换源、导航、关闭标签页或撤销权限时移除相应会话规则。Service Worker 重启时移除上一实例留下的会话规则。诊断优先报告实际观察到的 HTTP 状态、重定向、Range 异常或 Chrome 网络错误。`MediaError 4` 表示 Chrome 未能加载该媒体，可结合第一条失败的清单、分片或密钥请求区分原因。[规则清理与诊断](../chrome-extension/worker.js)

## 界面语言与本机诊断

- 扩展支持简体中文和英文，使用 Chrome 的界面语言，缺少对应语言资源时使用英文。扩展名称、描述、弹窗、视频统计、权限提示、失败和恢复提示都使用 Chrome i18n 资源。
- C++ Host 和 GPU Worker 使用英文诊断。Native Messaging 与 WebSocket 的错误回复提供稳定的 `errorCode` 和英文 `error` 诊断字段。Native Messaging 使用 `runtime_missing`（运行组件缺失）、`invalid_request`（请求无效）和 `native_request_failed`（请求执行失败）。WebSocket 使用 `invalid_configuration`（配置无效）、`invalid_frame`（源帧无效）、`initialization_failed`（初始化失败）、`frame_processing_failed`（处理失败）和 `worker_timeout`（处理超时）。扩展根据错误码显示各语言的操作提示。旧 Host 仅返回 `error` 或收到未知错误码时，扩展显示本地化的通用提示，诊断保留底层信息。
- Windows 发行 ZIP 保留 `chrome-extension/_locales/en/messages.json` 和 `chrome-extension/_locales/zh_CN/messages.json`，并在构建和发布验证中检查语言资源。

## 验收与回归

| 场景 | 预期与验证方式 |
| --- | --- |
| 门槛与设置 | 各档横竖屏尺寸和帧率在边界内，超出所选任一门槛时回原画面。更改设置后重新检查当前会话，重启扩展后读取已保存的设置。由 `node tools/check-mvp-policy.mjs` 检查门槛、拖动后重新检测和设置持久化。 |
| 视频统计 | 未选择档位时默认关闭。中英文弹窗可切换三档，立即应用到当前会话并保存选择。简洁帧率显示实测 `30 → 60 FPS`，输出降至 47 FPS 时显示 `30 → 47 FPS`。等待输出和会话内恢复原画面时显示 `30 → — FPS`。暂停和后台隐藏，拖动或重配后重新采样。简洁档和关闭档不主动启用 Host 诊断。 |
| 播放与恢复 | 在可见原版 Chrome 中用真实按钮开启增强。检查原控件和音频、拖动进度、切清晰度、播放器重建、进出全屏及关闭增强后的恢复。 |
| 回环与 CSP | 在禁用页面 Worker、iframe 和页面回环请求、允许 MSE 回显的 CSP 下，分别验证 Chrome 授权提示、允许与拒绝。检查两条 WebSocket 都返回 `101` 后才上传帧，任一握手失败或断开时恢复原画面。用 `node tools/check-frame-pipeline.mjs` 检查授权门槛、握手顺序、NV12 有序读回、读回超时恢复、慢 MSE 的额度归还和 seek、重配、关闭。 |
| 跨域直链 | 验证匿名、带凭据和缺失 CORS 头的媒体。确认扩展在已有站点权限时自动补头，仅重载试读成功的原地址，失败时继续原播放。用 `node tools/check-mvp-policy.mjs` 检查试读状态与规则范围。 |
| HLS 点播 | 验证明文和 AES-128 点播可试读与拖动，附加规则覆盖入口之后的清单与分片。覆盖后台 `403` 后页内重试、实际配额不足、密钥缺头后重试一次及独立密钥来源、持续 `403` 等失败场景。检查失败或离开文档后规则清理。 |
| 像素与绿屏 | 用源码构建的像素校验比较上行与后台收到的 NV12 字节，以及编码前与解码后的 NV12。离线包用彩条样片确认插帧实际生效后继续播 10 秒，并检查第 10 秒的颜色。 |
| 性能 | 用相同样片、设置和显示刷新率对比源帧接纳率、队列丢帧、各阶段 P95 与 PresentMon 实显。页面帧回调和 Windows 实显分别报告。 |
| 开发依赖 | 缺少 NVENC 头文件时，CMake 配置自动下载固定版本并校验 SHA-256。默认开发构建仅用 CMake 自动下载、校验 VFX wheel 并提取 DLL 和许可文件，无需安装 Python。缓存就绪后可离线重新配置和构建，删除单个运行库文件后可用缓存 wheel 补齐。已有 Video Codec SDK 可通过 `NVENC_ROOT` 使用。 |
| 离线安装 | CI 检查 ZIP 包含两个 C++ 可执行文件和所需 VFG 运行库，并排除 Python 运行时及其依赖。手工升级时重新运行安装入口，并确认 Chrome 注册指向新版 Host。 |
| 双语安装指南 | 发行 ZIP 根目录包含默认英文 `README.md` 和简体中文 `README.zh-CN.md`。两份指南顶部使用相对链接互相切换，解压后从任一版本都能打开另一版本。打包脚本校验两份文件及其切换链接。 |
| 双语界面 | 简体中文和英文环境下分别验证扩展元数据、弹窗、网页状态和关键错误提示。第三种语言使用英文。检查两套资源键和占位符一致，握手及错误分支通过字段判断。 |
| Host 诊断与语言打包 | 注入已知、未知以及旧版仅有 `error` 的失败响应，验证本地化提示与原画面恢复。检查发行 ZIP 的默认语言与两套资源路径。 |

### 双语功能验证记录

- Chrome 158 加载从 Windows 发行 ZIP 解压的扩展，验证 `zh-CN` 和 `en-US` 的扩展名称、弹窗和带参数的状态文案，并确认 `fr` 和 `zh-TW` 回退英文。两套资源各有 243 条消息，键和占位符一致，ZIP 校验与 SHA-256 均通过。
- `check-mvp-policy.mjs` 和 `check-frame-pipeline.mjs` 验证两种语言下的握手诊断、已知和未知错误码、旧 Host 的失败响应及停止增强后的恢复。包内 Host 在 Native Messaging 和双 WebSocket 上实测返回英文诊断，覆盖运行组件缺失、无效请求、无效配置、无效源帧和初始化失败。
- 解压 Windows 发行 ZIP 后，从英文和简体中文安装指南分别按顶部相对链接打开目标文件，确认双向切换通过。两份指南与源码一致，ZIP 的 SHA-256 校验通过。
- 测试机使用 Intel 核显。RTX 插帧成功后的实播画面和统计叠层尚未实测。

### 视频统计验证记录

- Chrome 158 实测三档统计的简体中文和英文文案、法语和繁体中文的英文回退，以及默认关闭和切换后保存。
- `check-mvp-policy.mjs` 检查设置持久化和当前会话更新。`check-frame-pipeline.mjs` 使用模拟帧回调验证输出 60 FPS 和 47 FPS、回退显示占位符、暂停和后台隐藏、拖动后重采样，以及仅由详细调试档启用 Host 诊断。RTX 实播未测。

### 开发依赖验证记录

- 在独立构建目录中实测 CMake 首次自动下载并校验 NVENC 头文件及 NVIDIA wheel，随后成功提取运行库。已有缓存时，验证无网络配置、缺失 DLL 的离线补齐和自定义 `NVENC_ROOT`。
- 本地 `windows-dev` 配置、Release 构建、`windows-clangd`、纯编译模式及发行打包均通过。迁移到纯 CMake 后，在 `PATH` 无 Python 的环境重新验证了离线 Release 构建、单文件补齐和发行打包。发行 ZIP 含完整的 5 个 DLL、5 份许可相关文件及两套扩展语言资源。RTX 实播未测。

## 维护约定

涉及行为的变更先更新对应需求与验收条件，再改实现。跨扩展和后台的改动同时核对消息字段、上行接纳时机和错误恢复。验证范围按所改链路选择，性能结论标明样片、分辨率、源帧率和测量阶段。

C++ 自有函数、方法、参数和局部变量用 `lowerCamelCase`，例如 `copyPixels()` 和 `inputWidth`。类型用 `PascalCase`，例如 `FrameWorker`。私有数据成员用小驼峰加 `_` 后缀，例如 `pixelCount_`。[clang-tidy 配置](../.clang-tidy)检查这套约定。JavaScript 用 `lowerCamelCase`，PowerShell 命令用 `Verb-Noun`。跨进程消息字段、环境变量、平台入口和第三方 API 以各自接口约定为准。

## 安装包与发布

产品版本只在 [CMakeLists.txt](../CMakeLists.txt) 的 `project(web_vfg VERSION …)` 中定义。发布补丁版时将第三段加 1。CMake 生成扩展清单和两个原生可执行文件的 Windows 版本信息。打包脚本核对两者并用同一版本命名 ZIP，CI 要求发布标签为 `v` 加该版本。

推送 `v*` 标签时，Windows CI 构建并检查两个本机可执行文件和 Chrome 扩展。打包与开发构建使用同一个 CMake 脚本准备固定版本的 NVIDIA 官方 wheel。发行 ZIP 包含 VFG 原生接口、VFG 功能、CUDA 运行时、图像库、`nvngxruntime.dll` 和许可文件。安装入口离线注册本机后台。

可在 GitHub Actions 的 **Windows MVP** 页面选择默认分支，手动预热 Boost 源码归档和 NVIDIA VFX wheel 缓存。这个入口只准备依赖，供后续标签构建恢复。首次启用缓存、依赖更新或缓存被清理后可重新预热。缓存未命中时，标签构建会从官方来源下载并校验 SHA-256。

当前 ZIP 通过开发者模式加载扩展，安装入口为当前用户注册本机后台。商店分发仍需为扩展 ID 注册本机组件。[安装指南](windows-package/README.zh-CN.md) · [Chrome 扩展分发](https://developer.chrome.com/docs/extensions/how-to/distribute) · [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)

确认发行方对具体版本的 NVIDIA VFG 运行库具备再分发权限后，将 GitHub Actions 仓库变量 `WEBVFG_VFX_REDISTRIBUTION` 设为 `true`。该变量启用 NVIDIA wheel 的 Actions 缓存，并允许 [Windows CI](../.github/workflows/windows.yml) 上传 ZIP 和 SHA-256，将产物发布到版本标签对应的 Release。固定版本 wheel 内附的协议可参阅 [NVIDIA 软件许可协议](https://www.nvidia.com/content/dam/en-zz/Solutions/license-agreements/enterprise-software/NVIDIA-Software-License-Agreement-2025.05.05.pdf)和 [NVIDIA AI 产品专用条款](https://www.nvidia.com/content/dam/en-zz/Solutions/license-agreements/enterprise-software/product-specific-terms-for-nvidia-ai-products-5may2025.pdf)。

用 x64 MSVC、CMake 和 PowerShell 可在本地执行 `pwsh -NoProfile -File tools/package-windows.ps1`，输出到 `build/releases`。

### 从源码构建

CMake 配置自动准备编译所需的 Boost 1.89 和固定版本的 `nvEncodeAPI.h`，并将下载缓存于 `build/sdk-cache`。已有本地 SDK 时，可用 `BOOST_ROOT` 或 `NVENC_ROOT` 指定路径。NVENC 会在指定 SDK 的 `include` 和 `Interface` 中查找头文件，找不到时使用仓库的固定版本。发行构建共用同一份固定版本头文件。

默认开发构建使用 CMake 下载并校验固定版本的 NVIDIA 官方 wheel，再提取 VFX 运行库和许可文件。已有完整运行库时直接复用。离线时可将原名 wheel 放入 `build/sdk-cache`，也可用 `cmake -D "VFX_WHEEL=<wheel路径>" -P cmake/PrepareVfx.cmake` 指定预先取得的副本。`cmake -D VFX_CACHE_ONLY=ON -P cmake/PrepareVfx.cmake` 只准备缓存。只编译时可在配置中指定 `-DWEBVFG_PREPARE_VFX_RUNTIME=OFF`，跳过运行库准备。

[开发预设](../CMakePresets.json)使用本机 Visual Studio 的 x64 工具链，Debug 和 Release 共用 `build/native-player`。注册脚本默认使用 Release 产物。个人 SDK 路径可通过继承 `windows-dev` 的 `CMakeUserPresets.json` 预设设置。

```powershell
cmake --preset windows-dev
cmake --build --preset windows-release
pwsh -NoProfile -File tools/install-native-host.ps1
```

从源码开发时，在 Chrome 加载 `build/native-player/chrome-extension`。之后修改扩展或调整版本号，运行 `cmake --build --preset windows-release`，再在 Chrome 重新加载扩展。已解压的发行包仍使用包内的 `chrome-extension`。

使用 clangd 时，在可识别 Ninja 的 Visual Studio x64 开发者 PowerShell 中运行 `cmake --preset windows-clangd`。它在 `build/clangd` 生成编译数据库，仓库的 [clangd 配置](../.clangd) 从这里读取实际编译参数。指定了自定义 SDK 路径时，生成编译数据库也使用相同路径。只运行配置命令时，CMake 只准备编译依赖。

### 性能复测

弹窗的「视频统计」分为关闭、简洁帧率和详细调试，默认关闭。切换档位会保存设置并更新当前增强会话。

简洁帧率在视频左上角显示一行 `30 → 60 FPS`。左侧基于源视频时间戳和播放帧计数估算，右侧使用约一秒内 Chrome 增强帧回调数除以经过的时间，两侧均取整。输出计入源帧和插入帧。等待首帧或会话内暂时回到原画面时，右侧显示 `—`。暂停、后台、画中画或结束增强时隐藏。跳转、切换视频或重配后清空输出采样。简洁档复用现有计数，详细诊断仅由详细调试档或显式基准测量启用。

详细调试面板标明 ISOLATED 双 WebSocket、HEVC/MSE、当前画面和上行像素格式，NV12 区分共享缓冲与普通缓冲。面板显示源帧率估算、实际发送与 Host 接纳速率、Chrome 增强帧回调速率，以及源帧回调漏采、扩展队列丢弃和 Chrome 增强视频丢帧。速率和计数使用两次面板刷新之间的时间差。

近五秒延迟 P95 使用已完成样本。读回统计取已发送的源帧，包含调用及异步等待，基准报告另列共享像素组包复制耗时。Host 分别计量输入排队、GPU 上传与 VFG、每帧组转色与编码以及下行排队。上行到 Host 收齐和 Host 开始下发到网页的跨进程时间由两端时钟估算。MSE 统计从网页收到片段到 `updateend`，端到端估算使用源帧回调时间与 Chrome 的 `expectedDisplayTime`。Windows 实显由 PresentMon 测量。

用可读取的 1080p30 SDR 样片做基准。先注册本机后台，再用 Node.js 22+ 和可见原版 Chrome 走真实扩展弹窗流程。以下脚本使用独立 Chrome 配置，输出目录须为新目录。

```powershell
$sample = 'D:\videos\sample-1080p30.mp4'
node tools/measure-uplink.mjs $sample build/sdk-cache/PresentMon-2.6.0-x64.exe build/mvp-1080p30
node tools/summarize-uplink.mjs build/mvp-1080p30
```

也可传入 YouTube `watch` URL。默认锁定 1440p，设置 `WEBVFG_BENCH_HEIGHT=2160` 可测 4K。测量前验证源帧率，在独立测试配置中授予站点回环权限。各组使用新报告目录，源帧接纳和传输延迟统计使用同一段媒体时间。本地生产链路可设置 `WEBVFG_BENCH_STRICT_CSP=1`。独立的 4K30 原样回送基准见[扩展回送基准](frame-pipeline-redesign.md#4k30-扩展回送基准)。

用 `WEBVFG_MSE_TRACE=1` 额外记录 Chrome 媒体追踪。汇总按 HEVC 时间戳及显示提交匹配源帧、回包、MSE 追加、`waiting` 与 PresentMon 实显。逐帧归因只使用可靠匹配的帧。1440p30 直连使用 100 ms 播放预留。4K 直连根据 MSE 供帧间隔调整缓冲目标，上限为 150 ms。4K30 正常从约一组连续可播数据起播，欠载时提高目标，供帧稳定后回落。静音回显在 0.98×、1× 和 1.02× 间调节，原视频和音频保持 1×。暂停续播、seek 和重配后重新计算目标，断线后恢复原画面。150 ms 是缓冲目标上限，实显延迟单独测量。

历史下行发送缓冲 A/B 使用 `native-nv12-2160p30-bt709.mp4`（4K30 H.264，fMP4 回传约 29.4 MB/s）和固定 110 ms MSE 预留。默认下行缓冲两轮在严格 CSP 下各接纳 360/360，PresentMon 为 60.04、60.27 FPS，均无 MSE 等待。独立追踪的取帧至实显 P95/P99 为 215.01/220.04 ms。[生产下行缓冲 A/B](frame-pipeline-redesign.md#生产-vfg-和-hevc-下行发送缓冲-ab)

`build/4K30FPS.mp4` 的 AV1 样片在 5–70 秒的严格 CSP 长测中，固定 110、40 和 0 ms MSE 预留分别实显 57.63、58.25 和 57.54 FPS，取帧至实显 P95 均约 300 ms。生产自适应档长测接纳 1,917/1,950，实显 57.76 FPS，`waiting` 85 次，实显帧间隔 P95/P99/最大为 34.96/45.00/134.95 ms。独立追踪的取帧至实显 P95/P99 为 314.90/340.02 ms。与同样片自适应 A/B 中的固定 110 ms 档相比，生产自适应档的等待从 115 次降至 85 次，实显延迟分位数相近，最长实显间隔从 75.07 ms 增至 134.95 ms。该样片尚未达到稳定 60 FPS。[延迟拆解与预留 A/B](frame-pipeline-redesign.md#4k30-的最低-mse-播放预留) · [自适应 MSE](frame-pipeline-redesign.md#自适应-mse-播放缓冲)

下表为 Chrome 158 的既有 PresentMon 记录，各组取媒体时间 8–20 秒。严格 CSP 组均已授予回环权限，使用 ISOLATED 异步 NV12 和双 WebSocket 直连。

| 测试 | 样片与页面策略 | 实显 FPS |
| --- | --- | ---: |
| 历史 A/B 的网页 Worker 基线 | 本地 4K30 样片，普通页面 | 59.40–59.60 |
| 历史 A/B 的 ISOLATED 直连组 | 同一本地 4K30 样片，严格 CSP | 57.45–57.67 |
| 仅保留直连后的本地回归 | 同一本地 4K30 样片，严格 CSP | 56.85、57.62 |
| 仅保留直连后的 YouTube 回归 | 2160p30，测试响应头附加严格 CSP | 57.22 |

原始汇总保存在本地构建目录的 `build/4k30-isolated-csp-summary.json` 和 `build/4k30-isolated-release-summary.json`。

源码构建还可用 `WEBVFG_UPLINK_VERIFY_PIXELS=1` 单独核对 NV12 上行与无损 HEVC 编解码的像素字节。校验时会读回编码输入纹理，耗时不计入性能基准。
