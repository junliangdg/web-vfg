# 严格 CSP 下的端到端高吞吐流水线

当前帧链路是隔离世界内容脚本与本机 Host 之间的双 WebSocket 直连。以这条路径做性能基线，优先解决有测量依据的阶段等待。目标是在目标分辨率和帧率下持续接纳源帧、稳定显示增强画面，并限制队列字节数和帧龄。下游短时抖动可由有界队列吸收，持续超载时应减载或恢复原画面。 [现行技术设计](web-vfg-design.md) · [实施顺序](implementation-plan.md#严格-csp-下的端到端高吞吐流水线)

## 当前链路与并发

Service Worker 通过 Native Messaging 启动 Host 并管理会话。内容脚本在获准访问回环后先连 `/frames`，再连 `/output`。Host 分别校验视频文档 Origin 和会话票据。`/frames` 承载源帧、上行配置及反向 `accepted`，`/output` 回传初始化配置及 fMP4。任一连接失败或断开时恢复原画面。严格 CSP 下，已获回环权限的隔离世界内容脚本可在页面禁用 Worker、iframe 和页面回环请求时建立直连。回环权限、嵌入文档的 Permissions Policy 和页面对 MSE `blob:` URL 的限制仍要分别验证。 [连接与权限](web-vfg-design.md#严格-csp-与回环授权) · [双连接实现](../chrome-extension/frame-player.js#L230)

```mermaid
flowchart LR
    A[源视频与有界读回] -->|/frames 原始像素| B[Host 异步收包与输入 FIFO]
    B --> C[共享输入槽]
    C -->|/frames accepted| A
    C --> D[VFG 与同步 NVENC]
    D --> E[Host 封装 fMP4]
    E --> F[Host 下行 FIFO]
    F -->|/output| G[Chrome 收包与 MSE 追加]
    G --> H[增强视频解码与合成]
```

| 阶段 | 当前缓冲、并发及满载行为 |
| --- | --- |
| 页面取帧 | `requestVideoFrameCallback` 最多发起两个在途读回，并保留一张等待读回的 `VideoFrame`。兼容的 NV12 优先读回到共享缓冲，再复制到普通发送包。I420、RGBA 和共享读回失败后的普通路径仍可能在 `copyTo()` 返回前占用页面线程。结果按采集顺序交付，后序读回先完成时仍等前序结果。 [读回代码](../chrome-extension/frame-player.js#L1073) |
| Chrome 上传 | 每帧一条二进制消息，`send()` 表示提交给 Chrome。最多四帧待 `accepted`，待回包及待 MSE 追加合计最多八组。`bufferedAmount` 在发送前检查已有积压，当前按 `宽 × 高 × 4` 字节设水位，提交一帧可越过该水位。额度不足时暂存，受阻且过期的包会被丢弃。 [发送额度](../chrome-extension/frame-player.js#L958) · [待发调度](../chrome-extension/frame-player.js#L1000) |
| Host 上行 | 每次只挂一个异步读，以最多 256 KiB 的目标缓冲逐块收取完整消息。最多四条完整消息等待派发，队列满时暂停挂读。收包可和上一组处理重叠。派发后校验并拷贝到共享输入槽，再回送 `accepted`。 [收包调度](../src/native_host.cpp#L393) · [接纳时点](../src/native_host.cpp#L195) |
| Host 处理 | 单个共享像素槽、同步请求与结果管道。每组依次执行 D3D11 上传、有序 VFG、CUDA 输出同步和 NVENC 同步取码流。连续输入组依次编码中间帧、当前帧，两次共用一套编码纹理和码流缓冲。Host 读完该组并完成封装后才派发下一组。 [处理派发](../src/native_host.cpp#L485) · [Worker 循环](../src/frames.cpp#L192) · [NVENC](../src/lossless_hevc.h#L119) |
| Host 下行 | 专用 I/O 线程按 FIFO 回传，一组 fMP4 一条消息，同一 socket 一次一个异步写。达到四个视频组或十二条下行消息时暂停派发。高水位计入待写和在写的数据。 [下行水位](../src/native_host.cpp#L393) · [下行写入](../src/native_host.cpp#L545) |
| Chrome 接收与回显 | 完整消息以 `ArrayBuffer` 交付。页面回调按 FIFO 匹配结果，入队后尝试调用 `appendBuffer()`。单个 `SourceBuffer` 一次执行一次追加或删除，`updateend` 后释放已完成的片段额度并推进队列。追加、解码和屏幕实显分别计时。1440p30 和 4K 的播放预留分别约 100 ms 和 110 ms。 [回包](../chrome-extension/frame-player.js#L1304) · [MSE](../chrome-extension/frame-player.js#L352) |

### 仍会相互等待的阶段

- 普通读回、共享读回后的像素复制、WebSocket 消息回调和 MSE 调度都占用页面线程。历史单连接追踪观察到一类上行续写的长间隔与读回等待重叠。当前仍有 1440p30 的读回避让，上一帧积压至少 128 KiB 时，给续写约 5 ms 的调度机会。共享 NV12 上线后，应复测同步调用、异步读回、包复制和网络供数各自的耗时。 [历史追踪](implementation-plan.md#mojo-续写排队与读回避让) · [避让条件](../chrome-extension/frame-player.js#L985)
- Host 的 `accepted` 走 `/frames`，已与 `/output` 的大视频包分流。下行积压仍会通过应用层传播。下行达到高水位时暂停派发，输入 FIFO 随后填满才停读。Chrome 侧 `updateend` 变慢时，待追加片段占用八组总额度，也会压低上行接纳率。 [Host 派发与确认](../src/native_host.cpp#L485) · [Chrome 发送额度](../chrome-extension/frame-player.js#L958)
- 普通 seek 增加页面 `epoch`，清除未发的等待帧和待发包，已发请求仍按 FIFO 结算，旧结果在页面丢弃。尺寸重配才推进配置消息的 `generation` 并重建 MSE。端到端媒体序号和代标识属于协议演进。 [重置与重配](../chrome-extension/frame-player.js#L812) · [旧回包处理](../chrome-extension/frame-player.js#L1370)

## WebSocket 持续吞吐实测

已有的严格 CSP 合成对照使用 Intel Core Ultra 5 135U 和 headless Chrome，三轮各测 10 秒。上行为 5,529,600 字节的 1440p NV12 等量包，下行为 2,000,000 字节的合成包。双直连组上行 **103.4–134.4 MB/s**、下行 **110.4–157.0 MB/s**，单 WebSocket 的 Port 中继组上行 **75.2–99.0 MB/s**、下行 **80.6–105.6 MB/s**。该对照同时改变了连接拓扑和转发路径。下行按收到完整 `Blob` 计量，未计完整字节物化、读回、VFG 或 MSE。数据来自本地构建报告 `build/stage0-transport/port-compare-pHzSz9/report.json`。

另一次双连接页面压测以 `ArrayBuffer` 接收，下行约 **157–164 MB/s** 时，上行约 **150–160 MB/s**。该组的页面执行环境和流控设置与严格 CSP 对照不同。数据来自本地构建报告 `build/stage0-transport/direct-split-page-dh1gB0/report.json`。

现有结果支持把双直连作为优化基线，并用目标 RTX 的实播判断可达档位。Port 中继会增加跨上下文的消息交接，`ArrayBuffer` 通过扩展消息传递时发生复制。早期 Port 提案可作为回环授权无法满足时的独立兼容性实验，届时应验证生命周期、复制成本及回显策略。 [Chrome 扩展消息的结构化克隆](https://developer.chrome.com/blog/structured-clone-messaging#unsupported-types) · [已有实播记录](web-vfg-design.md#性能复测)

复测现有两条直连的纯上行、纯下行和双向负载。使用预分配缓冲，按实播的 HEVC 片段分布模拟下行。分别记录接收方有效 MB/s、`bufferedAmount`、`accepted` 等待、Chrome 供数空窗和 Host 挂读间隔。补测目标档位的实播，并区分传输容量、GPU 或回显背压造成的供数不足。 [性能工具](web-vfg-design.md#性能复测)

### 各档位的理论负载

| 源档位 | NV12/I420 每帧 | NV12/I420 上行 | RGBA 上行 | VFG 输入 / NVENC 输出目标 |
| --- | ---: | ---: | ---: | ---: |
| 1080p30 | 3.11 MB | 93.3 MB/s | 248.8 MB/s | 30 / 60 FPS |
| 1440p30 | 5.53 MB | 165.9 MB/s | 442.4 MB/s | 30 / 60 FPS |
| 1440p60 | 5.53 MB | 331.8 MB/s | 884.7 MB/s | 60 / 120 FPS |
| 4K30 | 12.44 MB | 373.2 MB/s | 995.3 MB/s | 30 / 60 FPS |
| 4K60 | 12.44 MB | 746.5 MB/s | 1,990.7 MB/s | 60 / 120 FPS |

上表按十进制 MB 计算原始像素负载。实际无损 HEVC 下行大小随内容变化，高纹理和 IDR 应分别测量。60 FPS 源要求稳态平均每 16.7 ms 接纳一组，要观察 120 FPS 实显需使用能够呈现该帧率的显示配置。原视频解码、VFG、转色、NVENC 与增强视频解码还可能争用显存带宽。应同时测各阶段独跑和重叠后的速率。

## 按实测瓶颈改造

### 页面取帧和传输

- 读回或页面调度受限时，先对照现行共享 NV12 两槽和一槽，拆开 `copyTo()` 调用、Promise 等待和 `pixels.set()` 的耗时。以源 PTS 覆盖率、最长连续漏帧和端到端尾延迟判断槽位收益。后序读回先完成时仍按序发布。过期读回结果可作废，目的缓冲须等相应 Promise 结算后才能复用。
- 上行带宽受限时，优先验证能否扩展原生 YUV 覆盖，Host 转色要匹配色彩矩阵、范围及平面布局。原始像素仍超过目标容量的档位，再分别评估 WebCodecs 硬编码上行和站点源分片透传，计入硬解、画质、seek 与回退开销。 [读回和压缩上行计划](implementation-plan.md#降低取帧读回数据量) · [源分片实验](implementation-plan.md#mse-源视频分片透传备选上行)
- 追踪 `send()`、Host 挂读和分块到达，定位发端供数还是收端停读。若收包缓冲分配或共享内存拷贝开销显著，试预分配或将已校验包头的像素直接读入独占槽。完整校验后才发布给 GPU。实际控制消息尾延迟超出帧龄或恢复预算时，再测试缩小已提交字节窗口或应用层切块。Beast 的分块读和单条 WebSocket 消息的协议分片都无法在该消息中穿插应用层消息。 [分块接收代码](../src/native_host.cpp#L449) · [WebSocket 分片规范](https://www.rfc-editor.org/rfc/rfc6455#section-5.4)

### Host 与 GPU 子进程的 IPC

先量出接纳、D3D11 上传、VFG、NVENC 提交与取码流、管道传输、封装和写回各段耗时。确认 GPU 经常等待上一组的回收或封装时，按以下顺序试验。

1. 分离输入提交和结果回收，先试两个独占共享输入槽，保留同步 NVENC 作为对照。Host 完整写入后再发布描述符。GPU Worker 最后一次读取共享像素后归还输入槽。若使用异步读取共享内存的路径，归还要等相应的消费完成信号。`accepted` 表示已接纳，输入槽释放表示消费者已结束使用。
2. 单独测试按序封装和独立的有界 fMP4 队列。若码流管道写入仍拖住下一组提交，再试有界共享 HEVC 槽，管道传短描述符。发布与回收要保证跨进程可见性，封装完成后释放共享码流槽，WebSocket 写完成或取消后释放 fMP4 缓冲。 [现行同步管道](../src/frame_worker.cpp#L151) · [现行封装](../src/frame_mp4.cpp#L155)
3. 若同步取码流仍是主要等待，且目标驱动支持异步编码，用同一个 NVENC 会话按顺序提交和回收。以两组在途为起点，按 SDK 要求和实测配置独立编码表面、码流缓冲与事件。保留单路有序 VFG 和现有 CUDA 输出同步，确保上一组的编码表面不会被下一组覆盖。保持无 B 帧与关闭 lookahead，按 PTS 校验无损 HEVC 往返的 NV12 像素。 [VFG 同步点](../src/nvidia.cpp#L191) · [NVENC 配置](../src/lossless_hevc.h#L47)

分别拖慢结果回收、封装和写回，观察仍处于额度内的新组能否继续提交。输出容量用完时暂停新组，已提交的组仍应能发布完成消息。用最老未完成任务的进展计时，并验证取消、超时或子进程退出时挂起的 IPC 操作可结束，资源可回收。

### 额度归还与换代

- 当页面收包回调过长或 MSE 经常占满当前窗口时，把收包回调缩到校验和入队，再由单个短任务推进 MSE。保留原有播放预留完成 A/B。追加等待字节、`SourceBuffer` 操作完成和已缓冲的可播放时长各自计量。成功追加才推进可播放位置，错误或中止时回收该操作占用的资源。
- 先为各队列设组数、字节和最老帧龄预算，并为已派发工作预留可完成的输出容量。队列条数取达到目标吞吐所需的最小值。需要跨进程或 WebSocket 扩大重叠时，再为相应资源引入显式额度。每项额度在下游预留后才发放，在对应消费者释放后才归还。Host 写完只释放 Host 缓冲，页面追加完成才释放页面的待追加预算。
- 新协议可用 `generation/seq` 标识媒体和完成事件，关联各端独立的额度账目。如在 `/frames` 上新增 Chrome 发往 Host 的取消或下行额度归还消息，测试这些消息排在大上行包后或 Host 暂停挂读时的等待，保留已授信数据的接收容量和本地结束会话的路径。现行 `/output` 只接收协议控制帧，收到 Chrome 发来的应用数据会关闭会话。 [当前 `/output` 读路径](../src/native_host.cpp#L332)
- 积压超过帧龄预算时优先淘汰尚未提交的过期源帧，下一组标记不连续。若必须丢弃已编码的参考链，从新 IDR 恢复。换代时停止接纳旧代，已经在途的操作继续计入总预算，迟到或重复的回包只结算一次且只归还所属代的额度。新代从实际空出的容量启动，无法按预算清理时结束增强并恢复原画面。

## 回归与性能验收方法

- 使用同一源轨、媒体区间、Chrome、驱动、GPU、显示刷新率和播放预留交替做 A/B。先测 1080p30 基线，再测受影响的 1440p30、1440p60 或 4K30 档位，并加一组高纹理样片。先用低开销计时确认收益，再单独做深度追踪和逐字节校验。
- 记录源 PTS 覆盖率、接纳率、最长连续漏帧、各段 P50/P95/P99、队列组数和字节峰值、最老帧龄、MSE `waiting`、音画偏差与 PresentMon 实显帧间隔。端到端延迟按帧计算。页面帧回调、`updateend` 和 Windows 实显分别报告。
- 对改动的阶段注入慢 GPU、慢封装、慢读、慢 MSE 或进程退出。验证内存有界、可取消、超时可恢复。覆盖暂停、seek、重配、结果迟到、严格 CSP、回环分别允许与拒绝，以及 MSE 的 `blob:` 被阻止。两条连接启动与断开及帧序可先跑现有回归脚本。 [帧链路回归](../tools/check-frame-pipeline.mjs) · [浏览器基准](../tools/measure-uplink.mjs) · [汇总工具](../tools/summarize-uplink.mjs)
