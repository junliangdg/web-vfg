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
| [Chrome 扩展](../chrome-extension) | Service Worker 通过 Native Messaging 管理会话。内容脚本用 `requestVideoFrameCallback` 记录媒体时间戳，再用 `VideoFrame.copyTo()` 异步读回。兼容的 BT.709 源优先保留 NV12 或 I420，其余可读 SDR 源走 RGBA。优先直连本机双向 WebSocket；站点未授予回环访问权限或握手失败时回退到可转移 `ArrayBuffer` 的扩展 iframe，最后使用扩展 Port。 |
| [C++ Host](../src/native_host.cpp) | `webvfg-native-host.exe` 用 Boost.Beast 在 IPv4 回环建立 WebSocket，按连接方式校验当前视频文档或扩展的 Origin 与各自的短效票据。Host 收帧后写共享内存，经管道通知 GPU Worker。收到 HEVC 码流后封装为 fMP4，并沿同一 WebSocket 回传。 |
| [C++ GPU Worker](../src/frames.cpp) | `vfg-frames.exe` 从共享内存取帧并上传 D3D11，用 CUDA 互操作调用 NVIDIA Maxine VFG。连续输入可输出中间帧和当前帧，画面间断时重置帧对。D3D11 在 GPU 上把结果转换为全范围 BT.709 NV12，NVENC 直接编码该纹理。 |
| [网页回显](../chrome-extension/frame-player.js) | 扩展将 fMP4 片段追加到 MSE，由页面内独立静音 `<video>` 播放。显示增强画面时隐藏原视频的画面区域，原元素继续提供音频、控件和媒体时钟。 |

无损指 HEVC 往返保持编码输入的 NV12 像素值。取帧格式转换、VFG 生成和 RGB 到 NV12 转换属于编码之前的处理。

## 会话与流量控制

扩展在已获授权的文档和开放 Shadow DOM 中，按可见面积和播放状态选取视频。连续源帧的媒体时间戳和呈现序号用于判断帧率。Host 同时接受一个增强会话。播放器重建后扩展尝试重绑，分辨率变化后重新配置编码器、fMP4 初始化段和 MSE。

页面最多保留一张等待读回的源帧、一次正在进行的读回和一个已读回的待发送包。待发送槽有空时，单路读回不等待上行额度；发送仍受额度约束，过期或失效的等待帧会丢弃。后台收齐、校验并写完共享内存后立即发送 `accepted`，释放上行额度。Host 同时允许一组正在处理和一组已收齐等待，输出可与下一组接收重叠。GPU Worker 超时后由 Host 终止并结束会话，扩展恢复原画面。

Host 分块接收但只提交完整的 WebSocket 消息。回显直接把 HEVC 样本写入最终 fMP4 缓冲区，每组作为一条 WebSocket 消息发送；TCP 缓冲调优不改变消息边界或应用层队列上限。

播放器容器全屏时对齐增强画面。原生 `<video>` 全屏或画中画期间显示原画面，退出后尝试继续增强。

## 验收与回归

| 场景 | 预期与验证方式 |
| --- | --- |
| 门槛与设置 | 各档横竖屏尺寸和帧率在边界内，超出所选任一门槛时回原画面。更改设置后重新检查当前会话，重启扩展后读取已保存的设置。由 `node tools/check-mvp-policy.mjs` 检查门槛、拖动后重新检测和设置持久化。 |
| 播放与恢复 | 在可见原版 Chrome 中用真实按钮开启增强。检查原控件和音频、拖动进度、切清晰度、播放器重建、进出全屏及关闭增强后的恢复。 |
| 像素与绿屏 | 用源码构建的像素校验比较上行与后台收到的 NV12 字节，以及编码前与解码后的 NV12。离线包用彩条样片确认插帧实际生效后继续播 10 秒，并检查第 10 秒的颜色。 |
| 性能 | 用相同样片、设置和显示刷新率对比源帧接纳率、队列丢帧、各阶段 P95 与 PresentMon 实显。页面帧回调和 Windows 实显分别报告。 |
| 离线安装 | CI 检查 ZIP 包含两个 C++ 可执行文件和所需 VFG 运行库，并排除 Python 运行时及其依赖。手工升级时重新运行安装入口，并确认 Chrome 注册指向新版 Host。 |

## 维护约定

涉及行为的变更先更新对应需求与验收条件，再改实现。跨扩展和后台的改动同时核对消息字段、上行接纳时机和错误恢复。验证范围按所改链路选择，性能结论标明样片、分辨率、源帧率和测量阶段。

C++ 自有函数、方法、参数和局部变量用 `lowerCamelCase`，例如 `copyPixels()` 和 `inputWidth`。类型用 `PascalCase`，例如 `FrameWorker`。私有数据成员用小驼峰加 `_` 后缀，例如 `pixelCount_`。[clang-tidy 配置](../.clang-tidy)检查这套约定。JavaScript 用 `lowerCamelCase`，Python 构建工具用 `snake_case`，PowerShell 命令用 `Verb-Noun`。跨进程消息字段、环境变量、平台入口和第三方 API 以各自接口约定为准。

## 安装包与发布

产品版本只在 [CMakeLists.txt](../CMakeLists.txt) 的 `project(web_vfg VERSION …)` 中定义。发布补丁版时将第三段加 1。CMake 生成扩展清单和两个原生可执行文件的 Windows 版本信息。打包脚本核对两者并用同一版本命名 ZIP，CI 要求发布标签为 `v` 加该版本。

推送 `v*` 标签时，Windows CI 构建并检查两个本机可执行文件和 Chrome 扩展。打包时校验固定版本的 NVIDIA 官方 wheel，复用 `build/sdk-cache` 中已校验的副本，并将 VFG 原生接口、VFG 功能、CUDA 运行时、图像库、`nvngxruntime.dll` 和许可文件放入 Windows x64 ZIP。安装入口离线注册本机后台。Python 仅用于构建阶段准备 SDK 文件，终端用户安装和播放均无需 Python。

可在 GitHub Actions 的 **Windows MVP** 页面选择默认分支，手动预热 Boost 源码归档和 NVIDIA VFX wheel 缓存。这个入口只准备依赖，供后续标签构建恢复。首次启用缓存、依赖更新或缓存被清理后可重新预热。缓存未命中时，标签构建会从官方来源下载并校验 SHA-256。

当前 ZIP 通过开发者模式加载扩展，安装入口为当前用户注册本机后台。商店分发仍需为扩展 ID 注册本机组件。[安装指南](windows-package.md) · [Chrome 扩展分发](https://developer.chrome.com/docs/extensions/how-to/distribute) · [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)

确认发行方对具体版本的 NVIDIA VFG 运行库具备再分发权限后，将 GitHub Actions 仓库变量 `WEBVFG_VFX_REDISTRIBUTION` 设为 `true`。该变量启用 NVIDIA wheel 的 Actions 缓存，并允许 [Windows CI](../.github/workflows/windows.yml) 上传 ZIP 和 SHA-256，将产物发布到版本标签对应的 Release。固定版本 wheel 内附的协议可参阅 [NVIDIA 软件许可协议](https://www.nvidia.com/content/dam/en-zz/Solutions/license-agreements/enterprise-software/NVIDIA-Software-License-Agreement-2025.05.05.pdf)和 [NVIDIA AI 产品专用条款](https://www.nvidia.com/content/dam/en-zz/Solutions/license-agreements/enterprise-software/product-specific-terms-for-nvidia-ai-products-5may2025.pdf)。

用 x64 MSVC、CMake 和 Python 3.11 或更新版本可在本地执行 `pwsh -NoProfile -File tools/package-windows.ps1`，输出到 `build/releases`。

### 从源码构建

将 Video Codec SDK 头文件放到 `build/sdk-cache/nvenc/include`，或用 `NVENC_ROOT` 指定 SDK 根目录。CMake 校验并缓存 Boost 1.89，已有本地副本可用 `BOOST_ROOT` 指定。准备 VFG 运行库时可用 `--wheel` 指定已下载的 NVIDIA 官方 wheel。

[开发预设](../CMakePresets.json)使用本机 Visual Studio 的 x64 工具链，Debug 和 Release 共用 `build/native-player`。注册脚本默认使用 Release 产物。个人 SDK 路径可通过继承 `windows-dev` 的 `CMakeUserPresets.json` 预设设置。

```powershell
cmake --preset windows-dev
cmake --build --preset windows-release
python tools/install-vfg-runtime.py
pwsh -NoProfile -File tools/install-native-host.ps1
```

从源码开发时，在 Chrome 加载 `build/native-player/chrome-extension`。之后修改扩展或调整版本号，运行 `cmake --build --preset windows-release`，再在 Chrome 重新加载扩展。已解压的发行包仍使用包内的 `chrome-extension`。

使用 clangd 时，在可识别 Ninja 的 Visual Studio x64 开发者 PowerShell 中运行 `cmake --preset windows-clangd`。它在 `build/clangd` 生成编译数据库，仓库的 [clangd 配置](../.clangd) 从这里读取实际编译参数。指定了自定义 SDK 路径时，生成编译数据库也使用相同路径。

### 性能复测

弹窗统计按阶段记录网页取帧、后台收齐、D3D11 上传与 VFG、编码、回传及 MSE 预期呈现。音画偏差以原视频媒体时钟估算。

用可读取的 1080p30 SDR 样片做基准。先注册本机后台，再用 Node.js 22+ 和可见原版 Chrome 走真实扩展弹窗流程。以下脚本使用独立 Chrome 配置，输出目录须为新目录。

```powershell
$sample = 'D:\videos\sample-1080p30.mp4'
node tools/measure-uplink.mjs $sample build/sdk-cache/PresentMon-2.6.0-x64.exe build/mvp-1080p30
node tools/summarize-uplink.mjs build/mvp-1080p30
```

也可传入 YouTube `watch` URL，在同一视频上做 A/B。默认锁定 1440p，测量前验证源帧率；`WEBVFG_BENCH_TRANSPORT=direct` 在独立测试配置中授予回环权限，`transferable` 撤回该权限，`relay` 另外阻止新 iframe 以验证 Port 回退。各组使用新报告目录，源帧接纳和传输延迟统计使用同一段媒体时间。

用 `WEBVFG_MSE_TRACE=1` 额外记录 Chrome 媒体追踪。汇总按 HEVC 时间戳及显示提交匹配源帧、回包、MSE 追加、`waiting` 与 PresentMon 实显；不能可靠匹配的帧不用于逐帧归因。2K30 直连使用 100 ms 播放缓冲以吸收传输抖动，代价是更高的取帧到回显延迟。

源码构建还可用 `WEBVFG_UPLINK_VERIFY_PIXELS=1` 单独核对 NV12 上行与无损 HEVC 编解码的像素字节。校验时会读回编码输入纹理，耗时不计入性能基准。
