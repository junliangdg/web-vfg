# Web VFG 验证指南

现行产品行为、协议和恢复规则见[规格与设计](web-vfg-design.md)。验证按改动范围选取，交付时记录实际执行的检查、结果、测试环境和未验证项。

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

也可传入 YouTube `watch` URL。默认锁定 1440p，设置 `WEBVFG_BENCH_HEIGHT=2160` 可测 4K。测量前验证源帧率，在独立测试配置中授予站点回环权限。本地生产链路可设置 `WEBVFG_BENCH_STRICT_CSP=1`。[独立 4K30 原样回送基准](#4k30-原样回送基准)

A/B 各组使用新报告目录，交替运行并保持源轨、媒体区间、分辨率、源帧率、Chrome、驱动、GPU 和显示刷新率一致。比较上游改动时固定 MSE 播放预留。按源 PTS 对齐各组，区分冷启动、稳态和重配。记录源 PTS 覆盖率、接纳率、最长连续漏帧、各段 P50/P95/P99、队列组数和字节峰值、最老帧龄、MSE `waiting`、音画偏差及 PresentMon 实显帧间隔。端到端延迟按帧计算，页面帧回调、`updateend` 和 Windows 实显分别报告。基准报告单列槽内等待、码流回收和交付、fMP4 封装排队及耗时。[视频统计口径](web-vfg-design.md#视频统计) · [浏览器基准脚本](../tools/measure-uplink.mjs) · [汇总脚本](../tools/summarize-uplink.mjs)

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
