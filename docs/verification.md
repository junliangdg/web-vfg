# Web VFG 验证指南

现行产品行为、协议和恢复规则见[规格与设计](web-vfg-design.md)。验证按改动范围选取，交付时记录实际执行的检查、结果、测试环境和未验证项。

[验收与回归](#验收与回归) · [性能复测](#性能复测) · [跨域兼容](#跨域兼容验收补充) · [专项验收](#专项验收与实测记录) · [历史实验复现](#历史实验复现)

## 验收与回归

```powershell
node tools/check-mvp-policy.mjs
node tools/check-frame-pipeline.mjs
```

策略脚本覆盖源视频门槛、设置和跨域试读。帧流水线脚本覆盖帧链路、生成轨、短缺口参考和资源释放。Windows 标签 CI 运行这两项回归和发行打包。涉及 C++ Host 或 GPU Worker 时运行 `cmake --preset windows-dev` 和 `cmake --build --preset windows-release`，按改动范围做实播或像素校验。[策略回归](../tools/check-mvp-policy.mjs) · [帧流水线回归](../tools/check-frame-pipeline.mjs) · [构建与注册](development.md#从源码构建)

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
| HEVC 解码能力 | 注入支持、不支持和检测异常结果，核对检测参数与实际解码配置一致。等待检测时不上传源帧。失败时核对中英文提示、双连接关闭和原视频继续播放。模拟等待期间停止、断线、超时和重配，迟到结果不能创建输出轨或影响新配置。用本机 Edge 播放 1080p30 SDR 样片，核对弹窗提示 HEVC 配置不受支持，原控件与播放进度继续可用。 |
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

| 局部变更 | 验收条件 |
| --- | --- |
| 页面冻结 | 记录冻结前、解冻时和前台的原视频暂停状态。浏览器冻结导致的暂停只在相同播放进度、视频和有效自动跟随下续播一次。对照冻结前手动暂停、换源、关闭增强、浏览器拒绝播放，均不得反复调用播放。 |
| 后台恢复和退出 | 同一带音轨样片连续短时最小化和最小化超过 30 秒。隐藏时停止上传，短时复用，长时 Worker 退出。回前台无需点击，新插帧计数持续增长，原视频时钟正常。单独验证后台断线、冻结恢复、长暂停后手动续播、过期读回、重试上限和不可重试错误。关闭后保持弹窗打开超过预热期限，Host 与 Worker 均退出，原视频继续且不会再次增强。验证未使用时查询不启动 Host，空闲回收不影响活动会话。 |
| Host 退出 | 用 `node tools/check-host-shutdown.mjs [HOST.exe]` 验证空闲、仅上行、仅下行和两路同时有未完成 HTTP 请求的情况。等同端口一次完整的权限探测成功后，保持不完整连接，关闭 Native Messaging 输入。Host 须以状态码 0 退出，所有测试连接关闭；任一场景从关闭输入到进程退出须少于 2 秒。修复前后使用同一夹具记录实测耗时。 |
| 跨域规则清理 | 模拟 HLS 直播刷新失败且 Chrome 拒绝第一次删除。确认用原规则 ID 重试后剩余 0 条，原文档和规则令牌收到一次恢复通知。模拟连续两次删除失败，确认取消试读与刷新、仍请求恢复并保留规则 ID，后续清理成功时不重复通知。 |
| 跨域失败后重试 | 连续删除失败后手动重试和补授权续试须先清旧规则再安装，持续失败须报告错误。活动规则不可重复安装。已读帧但文档变化、权限不足或后台未确认时保留原播放器并说明原因。 |
| 帧头与下行载荷 | 用 `node tools/check-frame-input.mjs` 检查实际 Host 的原有 12 字节上行和 56 字节下行布局、回包张数、保留位、tick、时长和 `accepted` 顺序。帧流水线脚本注入 56 字节纯头包和携带 6 字节 HEVC 的回包，载荷应分别为 0 和 6 字节，生成轨写入与资源结算继续按原顺序。 |

### 下行缓冲与原帧移交

逐包扩容和分档扩容分别记录未命中数、超过 1 ms 的封装次数和 P99。检查分档容量不写入帧长，纯头回包仍为 56 字节。

用同一 4K60 源区间和设备交错 A/B/B/A。Host 分别统计缓冲命中、封装、ACK、完整回包 P95/P99 与交付数，核对帧序、长度和像素。验证下行慢读、重配、断线、关闭诊断后头字段清零，失败恢复原画面。扩展用相同 Host 对照源帧克隆次数、接纳、写轨、匹配呈现与延迟，覆盖 NV12、I420、RGBA、旧读回、暂停、seek、重配和断线，确认不提前关闭或遗留帧。局部成本和实显收益分开报告。

### 播放器扫描与 Worker 完成通知

在 Chrome 对有嵌套开放 Shadow DOM 和内嵌文档的页面验证候选身份、顺序、过滤和替换。固定节点数和候选分布交错测量扫描时间，覆盖小页面和大页面。用同一 4K60 样片交错对照，记录码流复制完成到 Host 读齐、封装和完整回包的 P95/P99。核对帧序、字节数、像素往返、`accepted`、慢下行、重配和断线恢复。可见 Chrome 按同一源 PTS 比较写轨和实显。

### 原生 YUV 上行隔离验收

真实网页按报告中指定的源 PTS 半开区间统计已发送帧。分别列出完整回显和只上行的历史实验，排除本地样片、探针、重复报告和未覆盖区间的轮次。按实际上传格式统计 NV12、I420、RGBA 的帧数，按 RGBA 原因和原始格式拆分，按补齐后的输入尺寸计算相对 4:2:0 的额外像素字节。缺失原因记为未知。读回尝试单列，不替代发送统计。

`node tools/summarize-readback.mjs` 后接一个或多个网页实测的 `run.json` 或仅上行的 `report.json` 路径。同组有报告缺少尝试记录时，`rgbaAttempts` 输出 `null`。本机复核历史清单使用以下命令。

```powershell
$files = (Get-Content -Raw build/yuv-coverage/web.json | ConvertFrom-Json).p
node tools/summarize-readback.mjs $files
```

对失败重试注入共享和普通缓冲失败、冷却中连续帧、并发探测、格式变化、seek 和重配，核对超时、快照复用、首帧标志、帧序和释放。对新矩阵或量程优先用离线 Host 颜色检查。仅为离线无法验证的浏览器原插色差及实际显示做针对性采样，在同一环境按相同媒体段交错比较。样本实际格式不符、原插或相对源最大通道差超过 3、接纳或实显回退、缺少证据的组合保留原行为。

2026-12-27，[真实网页回退统计与原生读回扩展](experiments/capture-transport.md#真实网页回退统计与原生读回扩展)记录 47 份完整报告及三组候选的色彩与实显。仅新增标志 98。原生颜色、帧流水线、源策略、Windows 开发配置和 Release 构建通过。构建输出与源码取帧脚本 SHA-256 一致。未在其他设备和站点复测。

首轮用独立扩展副本比较改前基线 A、只分离显示和上传选择的 D、启用候选的 B。用严格 CSP 的可见 Chrome 核对实际解码布局、颜色、每组标志和长度。比较 709 限范围与全范围、SMPTE 170M、BT.470BG、奇数宽高，检查恢复、未知颜色及旧能力回退。对静态色条用两种画布读法各比较至少 24 对原帧与生成帧，核对时间戳与可见尺寸。原插、灰阶及相对源的色块中心通道均值误差均不超过 3 码值。源读法不一致时以同片独立解码参考复核。另逐字节检查两个布局的奇宽、奇高和两者组合、边缘与失败清理。

仅对通过色彩的组合做合入判定。相同素材、尺寸、帧率、时段与设备交错 A/B/B/A，关闭像素采样，核对读回、发送至 ACK、完整回包、接纳、漏帧、配对、实显延迟 P95/P99 和最长实显间隔。性能变差、实显或颜色证据不足的组合均保留生产路径。帧链路回归覆盖慢消费、seek、重配、断线和资源归还。

若 601 矩阵直传后出现显示长间隔，单独测量保留原始 NV12 本地引用的 E。复用相同色条、动态片段与对照顺序，不把同期其他版本的样本并入 E。若奇数尺寸没有有效的 PresentMon 显示时刻，用相同偶数显示区域对照，保留缺失记录。

720p60 对照若在启动追踪时出现预留升高，保留原批全部结果，另按 AEEA、EAAE 将 Chrome 追踪启动提前至媒体 2.8 秒，PresentMon 与统计窗口保持原样。核对 5.5 秒起点写轨预留、全段读回和显示分位，不跨批汇总。若实显长尾仍稳定增加，暂不合入。

[隔离试验和合入判定](experiments/capture-transport.md#原生上行与本地显示分离)记录每种色彩组合、实际输入布局及实显证据。

#### 720p60 长间隔与奇数尺寸复核

以相同源 PTS 同时对齐源回调、写轨、DComp 提交、DXGI 调用、渲染完成和实际显示。独立诊断轮记录 GPU 频率和功耗状态，移动增强开启时刻以区分媒体时间和经过时间。验证时保留原始长间隔，不用改变系统频率或忽略异常帧的方式消除差异。若定位到一次性事件，同时报告含事件的启动批和提前预热的同片稳态批。按版本交错比较固定区间，确认接纳、配对、色差、读回、完整回包、实显 P95/P99 与最长间隔。

奇数尺寸先核对交换链模式、丢弃标志、渲染完成与实际呈现时刻。仅接受可追溯至同一帧的显示证据，不用写轨、提交或回调替代。采集条件变化时重新测量基线，实际显示尺寸、裁切与原帧内容不得因测量改变。任一必需条件缺证据仍保留原路径。

关闭视频叠加层仅用于独立诊断。若 DXGI 调用位于 DComp 提交之前，必须有同一 GPU 线程的唯一 `DXGISwapChainImageBacking::Present` 区间包含该调用，紧接着在 100 µs 内进入 DComp，且资源到提交间无第二次呈现或视频叠加。沿用单交换链、单模式、唯一显示时刻和资源匹配要求。用 `node tools/check-display-frames.mjs` 验证歧义、丢弃和缺失时刻。单独报告这一合成方式的 A/B，不能代替默认合成方式的验收。

720p60 的预热复测在播放到 14 秒后跳回 1 秒，再取同一统计窗口。另在源就绪后等待 13 秒再首次播放，按 A/B/B/A 复核无跳转的结果。补测奇数显示尺寸与偶数可见矩形并存时，新增 601 路径仍须回退。保留默认 Chrome 合成方式，按前述固定区间统计，不删除长间隔或将未匹配帧补作实显。

2026-12-27，F 的[色彩与实显结果](experiments/capture-transport.md#最终候选的-601-矩阵验证)通过本机复核。合入后 `node tools/check-mvp-policy.mjs`、`node tools/check-frame-pipeline.mjs`、`node tools/check-display-frames.mjs`、`node tools/check-frame-input.mjs`、Windows 开发配置和 Release 构建通过。生成的取帧脚本与候选一致。严格 CSP 下实播 601 混合标注，暂停后持帧为零，前后跳转后继续使用 NV12。Host 断开后原视频可用，重连后恢复增强，见 `build/yuv-follow/recovery-production/steps.json`。默认视频叠加下奇数尺寸缺少有效显示时刻，其他驱动与显示设备未复核。

### Chrome 后台恢复与进程退出

按[构建与注册](development.md#从源码构建)准备同版本的扩展和 Host。使用可读的本地 SDR 样片、独立的新报告目录和可见 Chrome。进程断言按名称枚举，测试时避免同时运行其他 Web VFG 会话。测试不需要 PresentMon。

```powershell
node tools/measure-uplink.mjs build/web-vfg-1080p30-audio.mp4 --lifecycle build/lifecycle-1080p30 30
node tools/measure-uplink.mjs build/4K30FPS.mp4 --lifecycle build/lifecycle-4k30 30
```

[实播脚本](../tools/check-browser-lifecycle.mjs)只操作独立配置的测试浏览器。它循环播放样片，通过真实弹窗启用和关闭增强，短时最小化两次，单独终止测试会话模拟后台断线，再强制冻结并解冻测试页。长时最小化后在约 33、65 秒检查进程。测试暂停 32 秒后模拟用户续播，最后关闭增强并保持弹窗打开。每步在 `states.json` 记录播放进度、音频解码字节、可见状态、接纳与插帧计数及进程。恢复计时从请求窗口恢复或手动续播到轮询观察到新的可见插帧，包含轮询等待，不能用作逐帧实显延迟。

## 性能复测

用可读取的 1080p30 SDR 样片建立基线，再测受影响的 1440p30、1440p60 或 4K30 档位。涉及传输或编码容量时加测高纹理样片。先注册本机后台，再用 Node.js 22+ 和可见原版 Chrome 走真实扩展弹窗流程。脚本使用独立 Chrome 配置，输出目录须为新目录。[构建与注册](development.md#从源码构建)

```powershell
$sample = 'D:\videos\sample-1080p30.mp4'
node tools/measure-uplink.mjs $sample build/sdk-cache/PresentMon-2.6.0-x64.exe build/mvp-1080p30
node tools/summarize-uplink.mjs build/mvp-1080p30
```

也可传入 YouTube `watch` URL。默认锁定 1440p，`WEBVFG_BENCH_HEIGHT` 可设为 720、1080、1440 或 2160。60 FPS 源在命令的输出目录后追加参数 `60`。测量前验证源帧率，在独立测试配置中授予站点回环权限。本地生产链路可设置 `WEBVFG_BENCH_STRICT_CSP=1`。[独立 4K30 原样回送基准](experiments/capture-transport.md#4k30-原样回送基准)

A/B 各组使用新报告目录，交替运行并保持源轨、媒体区间、分辨率、源帧率、Chrome、驱动、GPU 和显示刷新率一致。比较上游改动时固定回显调度参数。按源 PTS 对齐各组，区分冷启动、稳态和重配。记录源 PTS 覆盖率、接纳率、最长连续漏帧、各段 P50/P95/P99、队列组数和字节峰值、最老帧龄、插帧超时、音画偏差及 PresentMon 实显帧间隔。端到端延迟按帧计算，写轨、页面帧回调和 Windows 实显分别报告。[视频统计口径](web-vfg-design.md#视频统计) · [浏览器基准脚本](../tools/measure-uplink.mjs) · [汇总脚本](../tools/summarize-uplink.mjs)

普通测量按组校验 NV12、I420 或 RGBA 的上行字节数，NV12 像素校验与采样仍要求全程 NV12。汇总的 `stageFps` 使用整段墙钟窗口，`inputFormats` 和 `outputFps` 使用固定源 PTS 区间。后者只比较两端时间齐全的同一批回包，旧报告缺字段时显示空值。详情见[分段诊断](frame-pipeline.md#分段诊断)。

Host/Worker 离线分段使用 `measure-frame-stages.mjs`，见[60 FPS 离线回放](experiments/cuda-encoding.md#复现-60-fps-离线回放)。先用低开销计时测量，再单独做深度追踪和像素校验。设置 `WEBVFG_MSE_TRACE=1` 记录 Chrome 媒体追踪。逐帧归因只使用可靠匹配的帧。

源码构建还可用 `WEBVFG_UPLINK_VERIFY_PIXELS=1` 单独核对 NV12 上行与无损 HEVC 编解码的像素字节。校验时会读回编码输入纹理，耗时不计入性能基准。

历史实播对照及原始报告位置见[早期严格 CSP 实播](experiments/capture-transport.md#早期严格-csp-实播对照)、[HEVC 下行与 MSE](experiments/playback-display.md#hevc-下行与-mse-播放缓冲)和[同步版真实网页长测](experiments/capture-transport.md#同步版真实网页长测)。

## 跨域兼容验收补充

历史环境、实测结果和本机报告见[跨域取帧与 HLS 实测](experiments/capture-transport.md#跨域取帧与-hls-实测)。

### Blob、MSE、多域跳转和带凭据的播放器

- 普通 Blob、已撤销对象地址的 MSE、Blob 子页面内的 MSE 均验证真实取帧与插帧。检查短暂缺帧恢复、受限帧拒绝、零补头规则、子页面实际来源校验及授权。
- 对同源 srcdoc 和空白子页面测试 MSE 播放器选择，验证沙箱不透明来源和隐藏框架不会被选中。对合成登录环境验证允许凭据时原页面可读且扩展后台请求保持匿名。
- 多个 HTTPS 域名依次 302 跳转到 HLS 或 MP4 时验证逐站授权、临时地址精确匹配、最终响应允许来源、原地址与进度恢复。测试未授权、改向、换源、循环、次数超限和未显式声明的带凭据请求均不会错误使用临时地址。地址及签名不得写入诊断。
- 显式带凭据跨多个域名时，分别测试跳转已声明正确来源、跳转缺少允许来源、目标须登录、入口报错 4 和播放后才声明模式。检查每一站的授权提示、拒绝和撤权。测试缺失或重复允许凭据、冲突来源、重复 Location、仅跳转事件、最终响应证据不足和切换模式均会停止。实播验证试读成功后再增强，退出后原属性恢复且规则为零。
- 对 302 本身没有 CORS 头且未触发跳转事件的响应，验证唯一 Location 可以继续匿名试读，重复 Location、凭据头、来源冲突、非跳转状态和错误 4 初始源不得使用此回退。
- 验证显式 use-credentials 已可读、播放后设置、首帧报错 4、需页面身份的清单、缺少允许凭据或已有冲突来源。成功后保持模式，失败保留原播放器，禁止扩展读写凭据。

见[相应实测记录](experiments/capture-transport.md#blobmse多域跳转和带凭据的播放器实测)。

### 同源入口、匿名播放器、重定向、长片和直播

- 同源入口引用外站分片，或原播放器预设匿名 CORS 且报错 4，验证用户点击、逐站授权、试读成功才重载。验证播放后设置匿名属性的播放器能恢复原属性和原播放。
- 测试同源转 CDN、CDN 内部跳转，核对相对分片基址、域名授权、拒绝降级和未经授权的外站跳转、重定向次数上限，禁止放宽允许来源。
- 超过 5000 个分片时检查精确枚举和真实 Chrome 安装结果。分片刚好占满配额时验证为后续密钥预留空间。签名、大小写、路径、片段及特殊字符变化不能误命中，配额不足或正则不支持时不能部分安装。
- 滚动直播跨过首个窗口后继续读帧，检查不同目标时长、提前检查未更新时的复查、窗口淘汰、转点播、撤权、停止与迟到刷新，失败后回退且无遗留规则。
- 直播普通密钥轮换时验证 Chrome 原生加载，不安装新密钥规则。之前已为密钥补头、媒体与密钥在相邻窗口互换用途时，验证终止和清理。

### 已有跨域试读验收项

回放 Keynote 类型、完整 16 字节的 `206` 密钥，分别验证缓存重验证、独立子清单与密钥、原片报错 4。让同一密钥请求的失败通知晚于试读结果，验证 150 毫秒内可续试，超时、错配、取消及响应不合规时不添加密钥规则。

使用原播放器能播放且无法直接取帧的点播，验证以下条件。

- 入口、子清单、密钥或分片带 URL 片段时精确匹配实际网络地址，保留编码的井号、签名和播放时间。去掉片段后同一地址声明为媒体与密钥须拒绝。
- 无后缀的文本或二进制清单先识别正文。后台 403 时验证原文档匿名可读的清单能继续处理，XHR 规则不能覆盖通用类型。校验 206 正文长度，缺损时完整重试一次。普通非清单媒体不生成附加规则。
- 16 字节下载类型、自定义应用类型、参数前连续空格或制表符和大小写变化可用。对缺少长度依据、自相矛盾或文档类型的响应停止补头。验证授权边界、原播放与停止后的规则清理。
- 大面积不可增强视频或已补头失败的视频与较小的可自动补头视频共存，检查同一文档和不同框架中的选择顺序。
- 变量用于子清单、密钥、初始化和媒体分片时，验证展开、授权、父子作用域和精确匹配。未导入、重定义、递归、超限、协议错误和无法确认的参数变量应停止解析。

## 历史实验复现

压缩源硬解、页面调度、720p MSE 缺口回放、旧后端像素对照、生成轨隔离试验、HTTP POST 上行和原样回送的工具及原始命令均保存在 Git 提交 `d757d0e50c08a4d5ebb4ad8a8d61dd2f93c91be7`。用独立工作树复现，构建与报告都写在该工作树下。

```powershell
git worktree add --detach ../web-vfg-experiments d757d0e50c08a4d5ebb4ad8a8d61dd2f93c91be7
```

在该工作树查看 `docs/verification.md` 和 `docs/frame-pipeline-experiments.md` 的对应章节。部分隔离构建另需 Git 对象 `264b902`。样片、SDK 缓存和原始报告位于各次实验所列的本机 `build` 路径，按章节准备。

## 专项验收与实测记录

### 播放器扫描与 Worker 完成通知回归

2026-12-27，Windows x64 Release、RTX 4070 Ti、驱动 621.47、Chrome 159.0.8154.113。两项优化前的基线已包含下行缓冲复用和原帧移交。[A/B 数据与范围](experiments/capture-transport.md#播放器扫描与-worker-完成通知)

- `windows-dev` 配置、`windows-release` 构建、MVP、帧流水线、生成轨输出和调度、30 分钟虚拟时钟、4K 读回、显示映射及缺口参考回归通过。
- 独立 Chrome 的嵌套 Shadow DOM、同源内嵌文档、候选顺序、移除与重挂载检查通过。可见严格 CSP 页实播确认能发现播放器、完成增强并恢复源画面。
- 原生分片输入和关闭回归通过。合并版通过 1440p 和 4K 前后 seek、排队重配、暂停下行、上下行单路断开和重启。新 Host 配旧 Worker、旧 Host 配新 Worker 的两种会话均通过 NV12、RGBA、重配和重连。
- 4K HEVC 两组各 9 张生成帧，编码前、完整解码后和从 IDR 重启解码均逐字节一致。`build/gap-reference-pixels-1798348458485` 保存输出。

### 下行视频缓冲复用和原帧移交回归

2026-12-27，Windows x64 Release、RTX 4070 Ti、驱动 621.47。[4K60 A/B 方法、结果与报告路径](experiments/capture-transport.md#4k60-下行缓冲与原帧移交)

- `cmake --preset windows-dev` 与 `cmake --build --preset windows-release` 通过。离线回放临时启用 `WEBVFG_FRAME_STAGE_CHECK`，最终关闭并重建。未修改本机注册。
- Node 的 `check-mvp-policy`、`check-frame-pipeline`、`check-track-output`、`check-track-scheduling`、`check-track-clock`、`check-gap-reference`、`check-4k-readback` 和 `check-display-frames` 通过。夹具核对 NV12、I420、RGBA 完成后只保留一个本地帧且未克隆，检测重复关闭与用已关闭帧构造新帧。30 分钟虚拟时钟释放 108000 组，最终持有 0 张。
- 最终 Host 的 `check-frame-input`、`check-host-shutdown` 和 `check-worker-session` 两种模式通过。覆盖分片、纯头、关闭诊断后的发送时间与包号清零，1440p 与 4K 前后跳转、排队重配、暂停下行、单侧断开和重启。`check-gap-reference-pixels` 的 4K 两组各 9 张生成帧，编码前、解码后以及从 IDR 重启解码均逐字节一致。报告位于 `build/gap-reference-pixels-1798347500383`。

### 原生 YUV 隔离复核

2026-12-26 至 27 日，生产、D 和 E 的帧流水线回归通过，含慢写、seek、重配、断线与资源释放。D 和生产另通过源门槛与跨域策略检查。原生 `node tools/check-frame-input.mjs` 通过分片长度、FIN、三次配置、按序 ACK 和重启。生成轨测试单独检查 copyTo 源格式与本地原帧格式，覆盖 I420 平面上传、奇数尺寸、裁剪和 601 回退。

E 在真实 Chrome 混合标注片上暂停后持有帧归零，向前和向后跳转均恢复增强。停止该测试会话后显示原画面，自动重连继续接纳 NV12，见 `build/yuv-test/recovery-E/steps.json`。隔离用例另模拟共享和普通 NV12 相继失败、同帧 RGBA、seek 作废和画布失败。因[色彩与实显验收结果](experiments/capture-transport.md#原生上行与本地显示分离)，生产取帧逻辑不变。

按专题查找环境、验收条件与逐轮数据。历史命令使用各节注明的版本。[实验总索引](frame-pipeline-experiments.md)

### 后台恢复、预热和空闲回收

2026-12-26，Windows x64、Chrome 159.0.8154.113、Node.js 24.19.0。使用本机开发扩展、已注册的 Release Host、两档带音轨的本地样片和独立 Chrome 配置。1080p30 另设 `WEBVFG_BENCH_STRICT_CSP=1`。以下为[生命周期实播](#chrome-后台恢复与进程退出)单轮观察到新插帧的耗时，单位为毫秒。

| 样片 | 短时最小化两次 | 后台断线 | 页面冻结 | 最小化 65 秒 | 暂停 32 秒后手动续播 |
| --- | --- | --- | --- | --- | --- |
| [1080p30 严格 CSP](../build/lifecycle-1080p30-strict-1226/states.json) | 494、511 | 671 | 659 | 975 | 631 |
| [4K30](../build/lifecycle-4k30-1226/states.json) | 513、496 | 674 | 663 | 817 | 630 |

- 修改前[后台断线](../build/review-disconnect-1226-a/states.json)回到前台后约 6.9 秒仍无增强画面。[关闭增强](../build/review-stop-1226-a/states.json)后 1 秒发现新预热 Worker，7 秒时 Host 仍在。首次冻结测试发现浏览器会暂停原视频，[事件记录](../build/lifecycle-1226-b/states.json)显示冻结前在播、解冻时已暂停。
- 两档短时最小化均停止接纳新帧并复用原进程。长时最小化约 33 秒时 Worker 已退出，约 65 秒时 Host 也已退出。恢复后分别观察到插帧计数从 3 增至 63、从 5 增至 67，原视频进度与音频解码字节继续增加。
- 两档手动暂停 32 秒时均未自行续播，GPU Worker 已退出。手动续播后恢复增强。关闭增强并保持同一弹窗打开，约 1 秒和 7 秒两次检查均无 Host 或 Worker，原视频均为 `readyState 4`，音频解码字节继续增加。
- Windows 开发配置与 Release 构建通过。原生退出四个场景耗时 1.8–2.7 毫秒，均正常退出。帧头和分片、三代配置、ACK、断点 IDR、合成会话、1440p 与 4K 样片前后跳转、排队重配、慢下行、两路分别断开及重新启动均通过。
- 策略和帧流水线回归覆盖空闲状态查询、预热取消、重试上限与恢复、冻结前暂停、换源、跳转、拒绝续播、过期读回与慢写轨。调度、长时生成轨时钟和 27 个历史统计窗口回放通过。系统休眠仅模拟时钟跳变，未让 Windows 实际休眠。未测标签页被丢弃后重新加载或真实跨域直播的长时间后台恢复。

### Host 退出与未完成握手

2026-12-26，Windows x64 10.0.26300、Node.js 24.19.0，使用同机 Release 二进制与同一夹具。每个场景启动独立 Host，修复前后各测五次。从关闭 Native Messaging 输入计时至子进程退出事件，单位为毫秒。

| 场景 | 修复前中位数（范围） | 修复后中位数（范围） |
| --- | ---: | ---: |
| 空闲 | 2.2（2.1–2.3） | 2.2（2.0–2.3） |
| 仅上行等待 HTTP 头 | 2.6（2.5–2.8） | 2.6（2.5–3.3） |
| 仅下行等待 HTTP 头 | 4003.8（4002.9–4018.6） | 1.7（1.6–2.0） |
| 两路均等待 HTTP 头 | 4004.5（4001.6–4013.1） | 1.9（1.7–2.0） |

- 两个含下行等待的场景在修复前均五次超出 2 秒。修复后 20 次均低于门槛，进程以状态码 0 退出，测试连接全部关闭。[原生退出回归](../tools/check-host-shutdown.mjs)
- Windows 配置、Release 构建、MVP 策略、帧流水线、原生分片与帧头检查通过。合成会话和 1440p、4K 样片会话通过，覆盖前后向 seek、排队重配、慢下行、上下行分别断开、Worker 退出和重新建立会话。
- 24 组原生上行校验通过，色块与参考的最大通道误差为 0，FFmpeg 7.1 解码的 23,003,136 字节与编码前 NV12 完全一致。真实 Chrome 原画面恢复未复测。[像素报告](../build/host-shutdown-pixels-1798259845516/native-colors.json)

### HLS 密钥试读与重试回归

Windows、Chrome 159.0.8154.113，使用独立配置、本机 Host 和 1280×720、24 FPS 的合成 AES-128 HLS 点播。密钥响应为 `application/vnd.apple.keynote`、`206`、`Content-Length: 16`、`Content-Range: bytes 0-15/16` 和 `Vary: Origin`。以下延迟和规则删除错误均由测试注入，未在用户原站验证触发原因。

- 同一 CDN 的无缓存、304 重验证、带 Vary 的 304 和新鲜缓存四种组合，早期成功快照、本次修复前和修复后均能增强。修复后分别显示 81、83、86、85 张插帧，退出后原视频均为 `readyState 4`，剩余规则为零。[早期快照](../build/hls-smoke-yodLgq/run) · [修复前](../build/hls-smoke-zY0kI2/run) · [修复后](../build/hls-smoke-lI4wIM/run)
- 延后 60 毫秒处理密钥请求失败事件，修复前报加密 HLS 试读失败，修复后显示 81 张插帧，退出后剩余规则为零。[修复前](../build/hls-smoke-RNnbaa/run/samekeynote304vary.json) · [修复后](../build/hls-smoke-uvAbm9/run/samekeynote304vary.json)
- 第一次密钥规则安装失败且接下来两次删除均失败。修复前重试没有启动新试读，修复后先清理 4 条旧规则，再启动新试读并显示 184 张插帧。另一次在片尾前停止，确认恢复原 CORS 属性、播放进度继续且剩余规则为零。[修复前](../build/hls-smoke-pkE0Ne/run/samekeynote.json) · [修复后](../build/hls-smoke-DHQUb5/run/samekeynote.json) · [恢复复测](../build/hls-smoke-yclEs5/run/samekeynote.json)
- 跨来源子清单和独立密钥服务器已获授权时，原片报 `MediaError 4` 的手动试读和原片可播的自动试读分别显示 141 和 63 张插帧。退出后各自恢复原状态。缺少长度与范围的 Keynote 响应仍被拒绝，三组均未遗留规则。[实播报告](../build/hls-smoke-KLPCK3/run)
- `node tools/check-mvp-policy.mjs`、`node tools/check-frame-pipeline.mjs` 和 `cmake --build --preset windows-release` 通过。策略回归覆盖同一请求的迟到通知、错配、超时、取消、无效长度、规则清理持续失败、补授权续试、文档变化和后台未确认。暂停和跳转期间的重试通过策略回归，未在原站实测。

### HEVC 解码能力检测

- `node tools/check-mvp-policy.mjs`、`node tools/check-frame-pipeline.mjs`、`node tools/check-track-scheduling.mjs` 和 `node tools/check-track-clock.mjs` 通过。检测参数与实际解码配置一致，覆盖中英文不支持提示、检测异常、等待期间停止、断线、超时，以及旧配置结果迟到。`cmake --preset windows-dev` 和 `cmake --build --preset windows-release` 通过。
- Windows、RTX 4070 Ti（驱动 621.47）。独立 Edge 159.0.4402.78 配置播放本地 1080p30 SDR 样片。两条 WebSocket 握手成功，Host 返回 `hvc1.1.6.L150.90`，浏览器返回不支持。弹窗显示 HEVC 解码配置提示并提供重试入口。源帧上传量为 0，两条连接均关闭，原视频进度和控件正常。[Edge 报告](../build/edge-vfg-hevc-smoke-ku4YyI/result.json)
- 同机 Chrome 159.0.8154.113 使用同一样片成功显示增强输出，关闭增强后原视频继续播放。实播范围为这台机器的 1080p30 启动与回退，4K 启动耗时和其他设备的解码支持待测。[Chrome 报告](../build/chrome-vfg-hevc-smoke-rTWdni/result.json)

### 跨域规则清理与帧头整理

- `node tools/check-mvp-policy.mjs` 和 `node tools/check-frame-pipeline.mjs` 通过。新增断言在修复前分别观察到一次删除后即退出和载荷 `[24, 30]`，修复后验证两次删除尝试、原文档一次恢复通知、后续清理，以及载荷 `[0, 6]`。现有回归覆盖双 WebSocket 握手、回环授权门槛、帧序、接纳额度、慢写轨、seek、重配、换播放器和断线清理。
- `cmake --preset windows-dev` 通过。默认 `windows-release` 链接时原 Host 正在使用目标文件，另以 `cmake --preset windows-dev -B build/local-cleanup-wire-verification` 和 `cmake --build build/local-cleanup-wire-verification --config Release` 完成构建。用该构建运行 `check-frame-input.mjs` 和 `check-worker-session.mjs`，实际 Host 与 GPU Worker 的分片、精确长度、FIN、ACK、帧头字段、像素格式切换、帧对重置、重配和重连均通过。
- Windows、Chrome 159.0.8154.113、RTX 4070 Ti（驱动 621.47）。用独立 Chrome 配置与测试 Host，在严格 CSP 的本地 1080p30 带音轨样片中验证双连接直连和增强播放。24 张 NV12 上行样本逐字节一致，32 张 HEVC 解码帧按 PTS 匹配。关闭增强后恢复原视频，音频和控件可用。[实播报告](../build/local-cleanup-wire-verification/chrome-strict-audio-d8000079/run.json) · [像素校验](../build/local-cleanup-wire-verification/chrome-strict-audio-d8000079/pixels.json)
- 同一样片关闭像素诊断后通过常规严格 CSP 实播，PresentMon 采集和 `summarize-uplink.mjs` 汇总成功，测得下行 HEVC 载荷 4.154 MB/s。[实播报告](../build/local-cleanup-wire-verification/chrome-strict-playback-a883003c/run.json) · [汇总](../build/local-cleanup-wire-verification/chrome-strict-playback-a883003c/summary.json)
- 规则删除失败和持续失败通过离线故障注入验证。网页 HLS 的 Chrome 故障注入与跨设备实播仍待验证。

### 取帧与传输

[专题全文](experiments/capture-transport.md)

- <a name="带凭据跨站重定向实测"></a>[带凭据跨站重定向实测](experiments/capture-transport.md#带凭据跨站重定向实测)
- <a name="扩展覆盖实测"></a>[扩展覆盖实测](experiments/capture-transport.md#扩展覆盖实测)
- <a name="本机结果"></a>[跨域试读本机结果](experiments/capture-transport.md#跨域试读本机结果)
- <a name="hls-跨域试读"></a>[HLS 跨域试读](experiments/capture-transport.md#hls-跨域试读)
- <a name="hls-跨域子清单和独立密钥授权"></a>[HLS 跨域子清单和独立密钥授权](experiments/capture-transport.md#hls-跨域子清单和独立密钥授权)
- <a name="原始-mediaerror-4-的手动试读和增强"></a>[原始 MediaError 4 的手动试读和增强](experiments/capture-transport.md#原始-mediaerror-4-的手动试读和增强)
- <a name="补头启动独立分片和缓存"></a>[补头启动、独立分片和缓存](experiments/capture-transport.md#补头启动独立分片和缓存)
- <a name="密钥响应误标为-keynote"></a>[密钥响应误标为 Keynote](experiments/capture-transport.md#密钥响应误标为-keynote)
- <a name="4k30-客户端调度与下行背压"></a>[4K30 客户端调度与下行背压](experiments/capture-transport.md#4k30-客户端调度与下行背压)
- <a name="页面主线程开销复核"></a>[页面主线程开销复核](experiments/capture-transport.md#页面主线程开销复核)
- <a name="2026-12-19-主线程-ab-结果"></a>[2026-12-19 主线程 A/B 结果](experiments/capture-transport.md#2026-12-19-主线程-ab-结果)
- <a name="本机回调与合成提交"></a>[本机回调与合成提交](experiments/capture-transport.md#本机回调与合成提交)
- <a name="单路径两项-p0-复核"></a>[单路径两项 P0 复核](experiments/capture-transport.md#单路径两项-p0-复核)
- <a name="2026-12-19-单路径离线结果"></a>[2026-12-19 单路径离线结果](experiments/capture-transport.md#2026-12-19-单路径离线结果)
- <a name="压缩源独立硬解"></a>[压缩源独立硬解](experiments/capture-transport.md#压缩源独立硬解)
- <a name="源帧交付与共享打包"></a>[源帧交付与共享打包验收](experiments/capture-transport.md#源帧交付与共享打包验收)
- <a name="worker-读回复测"></a>[Worker 读回复测](experiments/capture-transport.md#worker-读回复测)
- <a name="源回调与读回恢复"></a>[源回调与读回恢复](experiments/capture-transport.md#源回调与读回恢复)
- <a name="2026-12-18-离线复测"></a>[2026-12-18 离线复测](experiments/capture-transport.md#2026-12-18-离线复测)
- <a name="720p-原生-yuv-与取帧回调"></a>[720p 原生 YUV 与取帧回调](experiments/capture-transport.md#720p-原生-yuv-与取帧回调)
- <a name="2026-12-18-离线结果"></a>[2026-12-18 离线结果](experiments/capture-transport.md#2026-12-18-离线结果)
- <a name="http-post-上行隔离对照"></a>[HTTP POST 上行隔离对照](experiments/capture-transport.md#http-post-上行隔离对照)
- <a name="4k60-轻量移交复核"></a>[4K60 轻量移交复核](experiments/capture-transport.md#4k60-轻量移交复核)
- <a name="4k60-周期性长停顿追踪"></a>[4K60 周期性长停顿追踪](experiments/capture-transport.md#4k60-周期性长停顿追踪)
- <a name="4k60-首块与选择性让行"></a>[4K60 首块与选择性让行验收](experiments/capture-transport.md#4k60-首块与选择性让行验收)
- <a name="4k60-前包续传与已完成槽复用"></a>[4K60 前包续传与已完成槽复用](experiments/capture-transport.md#4k60-前包续传与已完成槽复用)
- <a name="4k60-上行与源回调覆盖"></a>[4K60 上行与源回调覆盖](experiments/capture-transport.md#4k60-上行与源回调覆盖)
- <a name="直收后的接纳与回包长尾"></a>[直收后的接纳与回包长尾](experiments/capture-transport.md#直收后的接纳与回包长尾)
- <a name="websocket-直收与背压下的读回"></a>[WebSocket 直收与背压下的读回](experiments/capture-transport.md#websocket-直收与背压下的读回)
- <a name="共享输入直传与读回并发"></a>[共享输入直传与读回并发](experiments/capture-transport.md#共享输入直传与读回并发)
- <a name="4k30-原样回送基准"></a>[4K30 原样回送基准](experiments/capture-transport.md#4k30-原样回送基准)

### 生成轨与实显

[专题全文](experiments/playback-display.md)

- <a name="全分辨率生成轨验收"></a>[全分辨率生成轨验收](experiments/playback-display.md#全分辨率生成轨验收)
- <a name="2026-12-23-统一回显结果"></a>[2026-12-23 统一回显结果](experiments/playback-display.md#2026-12-23-统一回显结果)
- <a name="webgpu-rice-隔离对照"></a>[WebGPU Rice 隔离验收](experiments/playback-display.md#webgpu-rice-隔离验收)
- <a name="裸-nv12-回显隔离试验"></a>[裸 NV12 回显验收](experiments/playback-display.md#裸-nv12-回显验收)
- <a name="面板帧率统计"></a>[面板帧率统计](experiments/playback-display.md#面板帧率统计)
- <a name="2026-12-19-面板离线-ab"></a>[2026-12-19 面板离线 A/B](experiments/playback-display.md#2026-12-19-面板离线-ab)
- <a name="720p60-独立显示核对"></a>[720p60 独立显示核对](experiments/playback-display.md#720p60-独立显示核对)
- <a name="2026-12-19-逐帧复核结果"></a>[2026-12-19 逐帧复核结果](experiments/playback-display.md#2026-12-19-逐帧复核结果)
- <a name="仅回传插帧的隔离验收历史"></a>[仅回传插帧的隔离验收（历史）](experiments/playback-display.md#仅回传插帧的隔离验收历史)
- <a name="生成轨调度与兼容性复核"></a>[生成轨调度与兼容性复核](experiments/playback-display.md#生成轨调度与兼容性复核)
- <a name="4k60-写入时刻与间隔"></a>[4K60 写入时刻与间隔](experiments/playback-display.md#4k60-写入时刻与间隔)
- <a name="解码完成时间与读回竞争"></a>[解码完成时间与读回竞争](experiments/playback-display.md#解码完成时间与读回竞争)

### CUDA 与编码

[专题全文](experiments/cuda-encoding.md)

- <a name="cuda-生产链路验收"></a>[CUDA 生产链路验收](experiments/cuda-encoding.md#cuda-生产链路验收)
- <a name="cuda-worker-构建目标整理"></a>[CUDA Worker 构建目标整理](experiments/cuda-encoding.md#cuda-worker-构建目标整理)
- <a name="当前离线复测"></a>[当前离线复测](experiments/cuda-encoding.md#当前离线复测)
- <a name="2026-12-21-生产切换结果"></a>[2026-12-21 生产切换结果](experiments/cuda-encoding.md#2026-12-21-生产切换结果)
- <a name="2026-12-21-cuda-后端整理复核"></a>[2026-12-21 CUDA 后端整理复核](experiments/cuda-encoding.md#2026-12-21-cuda-后端整理复核)
- <a name="2026-12-22-统一-cuda-发行依赖复核"></a>[2026-12-22 统一 CUDA 发行依赖复核](experiments/cuda-encoding.md#2026-12-22-统一-cuda-发行依赖复核)
- <a name="4k30-排队和下行长尾"></a>[4K30 排队和下行长尾](experiments/cuda-encoding.md#4k30-排队和下行长尾)
- <a name="双原帧差值回传隔离试验"></a>[双原帧差值回传验收](experiments/cuda-encoding.md#双原帧差值回传验收)
- <a name="vfg-等待与推理长尾"></a>[VFG 等待与推理长尾](experiments/cuda-encoding.md#vfg-等待与推理长尾)
- <a name="gpu-boost-开关验收历史"></a>[GPU Boost 开关验收（历史）](experiments/cuda-encoding.md#gpu-boost-开关验收历史)
- <a name="2026-12-18-阻塞定位"></a>[2026-12-18 阻塞定位](experiments/cuda-encoding.md#2026-12-18-阻塞定位)
- <a name="设备级-boost-离线-ab"></a>[设备级 Boost 离线 A/B](experiments/cuda-encoding.md#设备级-boost-离线-ab)
- <a name="复测方法"></a>[复测方法](experiments/cuda-encoding.md#复测方法)
- <a name="4k60-短缺口与强制-idr"></a>[4K60 短缺口与强制 IDR 验收](experiments/cuda-encoding.md#4k60-短缺口与强制-idr-验收)
- <a name="4k-周期关键帧间隔对照"></a>[4K 周期关键帧间隔对照](experiments/cuda-encoding.md#4k-周期关键帧间隔对照)
- <a name="同步-nvenc-重叠对照"></a>[同步 NVENC 重叠对照](experiments/cuda-encoding.md#同步-nvenc-重叠对照)
- <a name="4k60-worker-耗时对照"></a>[4K60 Worker 耗时对照](experiments/cuda-encoding.md#4k60-worker-耗时对照)
- <a name="复现-60-fps-离线回放"></a>[复现 60 FPS 离线回放](experiments/cuda-encoding.md#复现-60-fps-离线回放)
- <a name="cuda-后端离线里程碑"></a>[CUDA 后端离线里程碑](experiments/cuda-encoding.md#cuda-后端离线里程碑)
- <a name="离线复现"></a>[离线复现](experiments/cuda-encoding.md#离线复现)
- <a name="首轮实际结果"></a>[首轮实际结果](experiments/cuda-encoding.md#首轮实际结果)
- <a name="cuda-实验-worker-验收"></a>[CUDA 实验 Worker 验收](experiments/cuda-encoding.md#cuda-实验-worker-验收)
- <a name="实验构建与复测命令"></a>[实验构建与复测命令](experiments/cuda-encoding.md#实验构建与复测命令)
- <a name="实验-worker-实际结果"></a>[实验 Worker 实际结果](experiments/cuda-encoding.md#实验-worker-实际结果)
- <a name="cuda-后端耗时与内存验收"></a>[CUDA 后端耗时与内存验收](experiments/cuda-encoding.md#cuda-后端耗时与内存验收)
- <a name="cuda-解耦与无退化验收"></a>[CUDA 解耦与无退化验收](experiments/cuda-encoding.md#cuda-解耦与无退化验收)
- <a name="cuda-长尾与内存复核"></a>[CUDA 长尾与内存复核](experiments/cuda-encoding.md#cuda-长尾与内存复核)
- <a name="cuda-收发和双槽复核"></a>[CUDA 收发和双槽复核](experiments/cuda-encoding.md#cuda-收发和双槽复核)
- <a name="cuda-后端-boost-对照与资源审查"></a>[CUDA 后端 Boost 对照与资源审查](experiments/cuda-encoding.md#cuda-后端-boost-对照与资源审查)

## 历史功能验证记录

- <a name="实验工具清理复核"></a>[实验工具清理复核](development.md#实验工具清理复核)
- <a name="720p-分段统计与孤立漏帧"></a>[720p 分段统计与孤立漏帧](experiments/playback-display.md#720p-分段统计与孤立漏帧)
- <a name="ci-标签发布验证记录"></a>[CI 标签发布验证记录](development.md#ci-标签发布验证记录)
- <a name="ci-依赖缓存验证记录"></a>[CI 依赖缓存验证记录](development.md#ci-依赖缓存验证记录)
- <a name="发行包许可证验证记录"></a>[发行包许可证验证记录](development.md#发行包许可证验证记录)
- <a name="播放器重绑验证记录"></a>[播放器重绑验证记录](experiments/playback-display.md#播放器重绑验证记录)
- <a name="双语功能验证记录"></a>[双语功能验证记录](experiments/playback-display.md#双语功能验证记录)
- <a name="视频统计验证记录"></a>[视频统计验证记录](experiments/playback-display.md#视频统计验证记录)
- <a name="开发依赖验证记录"></a>[开发依赖验证记录](development.md#开发依赖验证记录)
- <a name="扩展弹窗重构"></a>[扩展弹窗重构](experiments/playback-display.md#扩展弹窗重构)
- <a name="自动增强主开关"></a>[自动增强主开关](experiments/playback-display.md#自动增强主开关)
- <a name="扩展图标"></a>[扩展图标](experiments/playback-display.md#扩展图标)
