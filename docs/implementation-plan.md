# Web VFG 实施计划

> 现行生产配置见[严格 CSP 下的流水线](#严格-csp-下的端到端高吞吐流水线)，完整行为和恢复规则见[技术设计](web-vfg-design.md)。早期单连接、网页 Worker、iframe 和 Port 路线保留为历史记录。

## 网页取帧与 HEVC 回显 WebSocket 直连

本节记录早期单连接直连和中继的方案及 1440p30 实播结果。现行双 WebSocket 直连及实测见[流水线设计](frame-pipeline-redesign.md)。

### 实测依据

Windows 11 和 Chrome 158 上的本机回环测试使用合成二进制数据对比传输时延。每次发一包，C++ 收齐后回复小 ACK，每组记录 48 个预热后的样本。后续有界连续发包的结果见[双向吞吐测试](frame-pipeline-redesign.md#websocket-持续吞吐实测)。

| 负载与指标 | 扩展 iframe 中继 | 内容脚本直连 |
| --- | ---: | ---: |
| 1440p NV12 等量数据，页面发出到 C++ 收齐 P95 | 35.8 ms | 18.6 ms |
| 4K NV12 等量数据，ACK 往返 P50 | 77.6 ms | 37.7 ms |

4K 等量数据用于测量大包传输。测试时的 MVP 视频输入上限为 2560×1440 或竖屏 1440×2560。模拟公网 HTTPS 页面的测试中，Chrome 已授予站点回环权限、Host 接受会话绑定的网页 Origin 后，直连成功。原始数据保存在本地构建目录的 `build/websocket-benchmark/followup.json` 和 `public-https.json`。

### 拟改行为

- Service Worker 通过 Native Messaging 启动 Host 并管理会话。内容脚本优先与 C++ Host 建立一条双向回环 WebSocket。内容脚本在 `VideoFrame.copyTo()` 完成后通过该连接上传原始帧 `ArrayBuffer`，Host 通过同一连接发回 VFG 处理后的无损 HEVC fMP4 片段，由内容脚本追加到网页播放器的 MSE。
- C++ Host 对直连同时校验握手携带的网页 Origin 和独立短效票据。Origin 绑定到当前授权的视频文档；扩展中继的票据不交给内容脚本。
- 非回环页面仅在 Chrome 已授予回环访问权限时尝试直连，不主动触发权限提示。权限不可用或直连握手失败时，上下行一起回退到扩展 iframe，再回退到扩展 Port；未开始传帧的握手可以由中继接管，传帧后仍沿用断线恢复原视频的流程。
- 将单路像素读回与 `accepted` 和回复额度分开。一次读回完成后至多留一个待发送包，待发送槽未满即可读回；额度恢复后优先发送槽内仍有效的包，过期和跨 seek 或配置的包不发送。后台仍按源帧顺序接纳。

### 验收条件

- 在已授权的 HTTPS 视频文档内验证取帧上行、`accepted` 确认和 HEVC 回显共用同一条直连 WebSocket。覆盖回环权限待询问、被拒绝、直连握手失败和 iframe 不可用的场景，验证上行和回显一起走对应的中继。用错误 Origin、错误或过期票据验证 Host 拒绝直连。
- 在同一机器、Chrome 版本和发包条件下，用 1440p NV12 等量合成数据对比直连与 iframe 中继的页面发出到 C++ 收齐 P95。两条路径的持续吞吐用连续发包另测。
- 用可读取的 1440p30 SDR 样片验证直连、iframe 中继和扩展 Port 回退的实际播放，记录源帧接纳率、队列丢帧和 Host 发出 HEVC 片段到内容脚本收到的 P95。与 iframe 基线相比，源帧接纳率和队列丢帧不得退化。
- 模拟上行额度占满，确认仍可提前读回一帧，额度恢复后按序发送；模拟持续背压、过期、seek 和分辨率切换，确认不积攒多余的读回包，不把丢帧两侧误当成相邻帧。

### 验收结果

使用默认构建目录的 0.6.9 Host 与扩展、Chrome 158.0.8127.37、RTX 4070 Ti 和 PresentMon 2.6.0，在 [同一 YouTube 视频](https://www.youtube.com/watch?v=GsAyY1CoCGM) 锁定 2560×1440、30 FPS，按直连→iframe、iframe→直连顺序各测一次。接纳和传输延迟统计取相同的 16–24 秒片段，丢帧和实显统计取约 10 秒的采集窗口。

| 指标 | 直连，两轮 | iframe 回退，两轮 |
| --- | ---: | ---: |
| 源帧接纳 | 239/240、240/240 | 240/240、240/240 |
| 扩展队列丢帧 / 回显播放器丢帧 | 1/17、0/16 | 0/18、0/22 |
| 取帧→Host 收齐 P95 | 49.5、49.4 ms | 52.7、46.2 ms |
| Host 发出→页面收到 P95 | 25.2、29.4 ms | 30.6、31.3 ms |
| PresentMon 主视频交换链实显 FPS | 59.68、60.12 | 59.96、59.89 |

直连移除了页面→iframe WebSocket 的 6.4–6.7 ms P95，并降低回包延迟；取帧→Host 收齐没有稳定改善。四轮实显帧间隔 P95 均约 25 ms，最长 35–60 ms，无法视为稳定 60 FPS。该视频菜单未提供 60 FPS 源轨。本次汇总保存在 `build/youtube-2k30-v069-ab-summary.json`，各轮包含 `run.json`、`present.csv` 和恢复原画面的验证结果。

另在拒绝回环权限且阻止 iframe 的独立配置中验证 Port 回退：接纳 232/240，扩展队列丢 11 帧，Host 发出→页面收到 P95 为 43.0 ms，PresentMon 记录 56.78 FPS。Port 能正常回显和恢复原画面，但不满足此样片的 60 FPS 目标。

### 直连尾延迟复测

同环境、同视频与片段，用 Chrome 媒体时间戳对齐 PresentMon：旧版基线 22 次 `waiting` 中，17 次下一回包未到、18 次匹配到至少一个实显长间隔（≥24 ms，按时钟及两端帧时间戳匹配）。19 次发生时缓冲不足一帧，其中 14 次下一回包还未到。一个回包间隔为 73.3 ms 的样本中，Host 写回耗时 43.7 ms；另一个间隔为 76.3 ms 的样本中，WebSocket 发出到 Host 收齐耗时 53.9 ms。Host 输出队列基线 P95 仅 0.25 ms，写回和上行尾部都是抖动来源。

| 直连版本 | 上行 / 回包 P95 | `waiting` / 回显丢帧 | PresentMon FPS |
| --- | ---: | ---: | ---: |
| 优化前基线 | 40.0 / 30.9 ms | 22 / 23 | 60.07 |
| 仅 WebSocket 写分片 4→128 KiB | 22.2 / 21.7 ms | 12 / 14 | 59.98 |
| 加 2K30 直连 100 ms 播放缓冲，带追踪两轮 | 21.5–27.0 / 24.5–28.6 ms | 0 / 0、0 / 0 | 59.99、59.99 |
| 最终版，不启用 Chrome 媒体追踪三轮 | 19.5–30.6 / 21.0–24.6 ms | 4 / 10、0 / 1、0 / 0 | 58.99、60.02、60.00 |

两轮带追踪的缓冲版各完整接纳 240/240；60 个能对齐的剩余长间隔均未跳过 HEVC 帧。无追踪异常轮接纳 238/240，浏览器源视频掉了两帧，出现 135 ms 源帧回调间隔，回包间隔 107.3 ms、实显间隔最长 130.0 ms。最终版取帧→MSE 预期呈现 P95 为 145–155 ms，基线为 130 ms。逐帧与 P99 详情见 `build/youtube-2k30-tail-summary.json`。

### 上下行拷贝与读写优化复测

当时的 Host 以最多 256 KiB 的目标缓冲分块收取 WebSocket 消息，收齐后才交给 GPU Worker。测试以每组 fMP4 一条 WebSocket 消息下发，关闭自动分片，使用 2 MiB TCP 发送缓冲和 100 ms 播放预留。HEVC NAL 直接写入最终 `mdat` 后回填 `trun`，省去复制整个样本区。现行生产 `/output` 使用 Windows 默认发送缓冲，`/frames` 使用 2 MiB。[生产下行缓冲 A/B](frame-pipeline-redesign.md#生产-vfg-和-hevc-下行发送缓冲-ab)

用默认构建目录的 Host 与扩展、同环境和同一 YouTube 2K30 视频对比直连前后各两轮。接纳及传输取媒体时间 16–24 秒，PresentMon 记录约 10 秒。

| 指标 | 优化前，两轮 | 优化后，两轮 |
| --- | ---: | ---: |
| 取帧→Host 收齐 P95 | 33.0 / 26.9 ms | 24.5 / 22.9 ms |
| WebSocket 发出→Host 收齐 P95 | 22.9 / 18.4 ms | 15.5 / 14.8 ms |
| Host 发出→页面收到 P95 | 24.4 / 19.6 ms | 20.4 / 17.2 ms |
| Host WebSocket 写完成 P95 | 22.9 / 17.7 ms | 6.1 / 6.1 ms |
| 取帧→页面收到 P95 | 71.0 / 59.8 ms | 59.9 / 52.1 ms |
| 取帧→MSE 预期呈现 P95 | 155.0 / 135.1 ms | 155.0 / 135.0 ms |
| PresentMon 实显 FPS | 60.00 / 59.99 | 59.97 / 59.96 |
| 实显最长帧间隔 | 35.1 / 30.0 ms | 25.0 / 25.1 ms |

直连四轮均接纳 240/240，扩展队列无丢帧，MSE 无 `waiting`，所有完整秒桶均实显 60 帧。回显播放器丢帧从 1/0 降为 0/0；平均实显 FPS 已接近 2× 上限，没有提升。上行 WebSocket P99 有一轮由 36.2 ms 增至 40.4 ms，不能认为上行尾部已消除。传输节省未缩短受播放缓冲调度的 MSE 预期呈现延迟。

新版 iframe 回退同样接纳 240/240、无扩展队列丢帧，取帧→Host 与 Host 发出→页面 P95 分别为 37.0 和 27.2 ms，实显 59.86 FPS，但有 12 次 `waiting` 和 13 张回显丢帧。增强播放和恢复原视频均正常。独立本地 1440p30 样片的 24 张上行 NV12 帧均逐字节匹配，28 张解码后的 HEVC 帧与编码输入按 PTS 匹配。汇总见 `build/youtube-2k30-link-summary.json`。

### 单连接上行热点与优化顺序

同一 YouTube 视频锁定 2560×1440、30 FPS，统计 16–24 秒；复用优化后两轮，加测一轮直连和一轮 Host 分块追踪。四轮各接纳 240/240，稳态没有新分配的上行大包、待发送积压、源帧或回显丢帧，也没有 MSE `waiting`；实显约 60 FPS。优化目标是缩短延迟、减少长尾并给高源帧率留余量，不是把 30→60 的平均帧率再加倍。

| 阶段 | 四轮直连 P95 | 结论 |
| --- | ---: | --- |
| `VideoFrame.copyTo()` 读回 | 12.8–13.4 ms | 本样片几乎全在调用返回之前，单把 Promise 回调搬走没有收益 |
| 读回完→发送 | 0.1 ms | 单路读回、待发送槽、两帧上行额度已足够 |
| `WebSocket.send()` 调用 | 1.3–1.6 ms | 已包含在下一行，返回不代表发完 |
| WebSocket 发出→Host 收齐 | 14.8–20.7 ms | P99 21.7–40.4 ms，是最大的波动源 |
| Host 收齐→接纳 | 0.61–0.98 ms | 共享内存拷贝约 0.6 ms P95；个别轮 Host 入队 P99 约 13 ms |
| 取帧回调→Host 收齐 | 22.9–28.0 ms | 逐帧直接计算，不能相加各阶段 P95 |

Host 分块追踪覆盖 240 帧：除 1 帧外，Host 在页面调用 `send()` 之前已挂读；发出到首个有数据的读完成回调 P95 0.20 ms，首块→收齐 P95 19.40 ms，每帧读完成回调数 P95 为 170，帧内最大相邻读回调间隔 P95 12.16 ms。最慢帧的首块为 0.22 ms，余下 38.04 ms 才收完。当前观测只能把长尾定位于首块之后；不能据此区分 Chrome 分段供数、TCP 或 Host I/O 回调调度。四轮统计与逐帧追踪见 `build/youtube-2k30-uplink-hotspots-summary.json` 和 `build/youtube-2k30-uplink-chunk-trace/read-analysis.json`。

按实测优先级推进：

1. **先验证单连接收包尾部。** 对齐 Chrome 的发送/网络事件和 Host 分块追踪，辨别发端停供与收端回调停顿。收端出现停顿时，先 A/B Beast 读路径与 I/O 完成开销。NV12 1440p30 的理论上行负载为 165.9 MB/s，该片段的 fMP4 回显约 61.2 MB/s。是否需要拆连接或减少上行字节，由[对应负载和连接方式的持续吞吐实测](frame-pipeline-redesign.md#websocket-持续吞吐实测)决定。
2. **用搬移代替增加并发读回。** 当前 `copyTo()` 返回前已消耗大部分时间；可 A/B 使用一个 Dedicated Worker 接收转移所有权的 `VideoFrame`、串行读回并复用缓冲，测试是否减少页面长任务及收包尾部。先保留页面原有直连，计入 Worker 来回转移；如果实测有益且同一网页 Origin、CSP、回环权限及回退均能保留，再验证将唯一的直连 socket 移入 Worker。Worker 不能保证加快 GPU 读回。仅在高帧率确实出现读回阻塞时试两路有界读回，保留序号和过期规则，禁止多帧无界排队。
3. **暂缓复杂数据复用或通用无损压缩。** 页面已直接写入复用的上行包。对同段 16.000–17.033 秒的 32 张实际 NV12 帧，16/32/64 像素块完全相同的可省字节平均为 2.19%/0.77%/0.06%（未扣块索引）。离线 JS/Node 测试中，逐帧 Zstd -5 的压缩字节量按源帧率折算约为 120.4 MB/s。若实际吞吐显示需要压缩上行，再用同样片 A/B 测量编码、解码及端到端 P95/P99。
4. **Host 复用优先于增开 VFG Worker。** Host 已把 I/O 与 GPU Worker 并行，单个视频的相邻帧与 VFG 状态必须有序。若仍需消除入队长尾，可试预分配两槽共享输入，先接收/校验头部、再将像素读入独占槽，收齐校验后公布，等 GPU Worker 读取完才释放；不扩大在途整帧数量。即使完全省去共享内存 `memcpy`，当前 P95 直接收益也约 0.6 ms，不能代替收包优化。

复测保持同片段、同 Chrome、同画质、单连接及 100 ms MSE 缓冲。比较取帧→收齐 P95/P99、帧内回调间隔、源帧接纳与丢帧、PresentMon 实显长间隔；区分延迟波动与持续吞吐。`WEBVFG_UPLINK_TRACE_SOCKET_READS=1` 开启 Host 分块诊断；单独以 `WEBVFG_UPLINK_SAMPLE_NV12=1` 采样，采样轮不纳入延迟对比。

### Chrome 续写长尾定位与 A/B

用 Chrome NetLog 的 `WEBSOCKET_SENT_FRAME_HEADER` 和 `SOCKET_BYTES_SENT`，按同连接的二进制消息序号、长度和时钟对齐到 Host 逐帧接收时间。对帧内 Host 读回调间隔，按前后累计 payload 字节数定位 Chrome 对应片段。两轮直连基线各对齐 240 帧：73 个至少 5 ms 的读间隔中，73 个都等到 Chrome 生成下一片段头；对应的写记录和 Host 读完相差不超过 2 ms（NetLog 为 1 ms 分辨率）。末次 Chrome 写→Host 收齐 P95 约 1.1 ms。最慢的 16.333 秒帧上行近 45 ms，其中一次 Host 读间隔约 18.8 ms，Chrome 约 18.1 ms 后才写下一段。没有观察到 Chrome 已及时写完相应字节、Host 随后长时间不读的样本。长尾发生在 Chrome 供数一侧；这不能进一步确认是渲染线程、Mojo 管道还是 Chrome 网络服务调度。

保持单条 WebSocket、原队列与缓冲，交替实测默认直连和将发送移出取帧回调的 `scheduler.postTask()` 直连。每轮同一 16–24 秒窗口均接纳 240/240，源帧与扩展队列均无丢帧。

| 方案 | 取帧→Host P95 / P99，两轮 | PresentMon FPS | 回显丢帧 / MSE waiting | 最长实显间隔 |
| --- | ---: | ---: | ---: | ---: |
| 默认直连 | 31.6 / 49.4、28.9 / 43.2 ms | 60.04、60.01 | 0 / 0、1 / 0 | 35.0、30.0 ms |
| 直连独立发送任务 | 30.0 / 50.2、31.1 / 53.0 ms | 59.99、59.95 | 1 / 0、0 / 0 | 35.0、35.0 ms |

独立发送任务未稳定改善 P95，P99 反而偏高，不进入默认路径。YouTube CSP 拒绝内容脚本的 Blob Worker，未放宽站点策略。用原有 iframe 中继做独立对照，窗口→Dedicated Worker 的取帧→Host P95/P99 从 39.0/56.4 变为 40.1/54.2 ms，仍有 13 次 `waiting`，也不替代直连。下一步应对齐 Chrome renderer/网络服务的任务执行或 Mojo watcher 时间，验证具体调度点后再做优化；不加 WebSocket、队列或 Host 读线程。

关闭两侧网络追踪后重跑默认直连：取帧→Host P95/P99 为 27.4/46.7 ms，接纳 240/240，源帧与扩展队列零丢帧，回显丢 1 帧，无 `waiting`。PresentMon 实显 59.955 FPS，每个完整秒桶 60 帧，最长间隔 30.0 ms；平均接近 60 FPS，但不是严格均匀的 16.67 ms 帧间隔。

`WEBVFG_UPLINK_NETLOG=1` 同时开启两侧追踪；`node tools/analyze-uplink-netlog.mjs <报告目录>` 输出逐帧对齐。实验直连用 `WEBVFG_UPLINK_DEFER_SEND=1`，仅改基准目录内扩展副本。NetLog 仅作本地诊断，直接分享原始日志前应移除会话地址与普通网页请求。汇总见 `build/youtube-2k30-netlog-summary.json`。

### Mojo 续写排队与读回避让

同一 YouTube 2K30 片段，按发送序号/PTS 对齐 `CrRendererMain` 的 `WebSocketSend`，按每分片 payload 和时间对齐 Mojo watcher、Chrome 网络服务写分片和 Host 分块读回调。补测任务流也对齐了 240 张源帧。帧内 60 个至少 5 ms 的读间隔中，有 17 个可匹配渲染线程 watcher 的投递和执行，排队 P95 **18.07 ms**；另有 43 个可匹配网络服务 watcher 的任务流，排队 P95 **0.062 ms**。全部 60 个分片续写都在网络服务 watcher 内发生，回调进入到生成分片头 P95 **0.045 ms**。Chrome 发布版没有在本次追踪输出每个管道字节的可写通知，不能对未匹配的间隔作同样归因。

已确认的一类长尾发生在 **Mojo 已经投递续写，渲染线程尚未执行**。7 个任务流样本的间隔至少一半与采集回调内 `GpuChannel::WaitForGetOffsetInRange` 重叠；最长匹配案例中渲染 watcher 等 18.07 ms、GPU 等待重叠 13.76 ms，随后约 0.05 ms 即恢复网络分片。另一轮基础追踪的 21.400 秒帧有一次 24.34 ms 读间隔，其中 20.68 ms 为该类 GPU 等待。未证明所有长尾都来自读回或 Mojo 自身。

只对 2K30 直连启用读回避让：当上一帧仍有至少 128 KiB 待 Chrome 发送时，占用原有一格待取帧槽保留当前 `VideoFrame`，先让续写执行；不再堵塞或 5 ms 预算到点后继续既有单路 `copyTo()`。计时器遵循浏览器调度，5 ms 不是硬实时保证。单 WebSocket、帧序、槽上限、发送额度、回退和 100 ms MSE 缓冲都不变。匹配到读回阻塞的长间隔在简化追踪的两轮中由 5/55 降至 0/45；两轮均为 240/240。性能对照不使用高开销 Chrome 和网络追踪：

| 指标 | 原路径，无重型追踪三轮 | 读回避让，无重型追踪三轮 |
| --- | ---: | ---: |
| 取帧→Host P95 | 23.2 / 28.8 / 22.9 ms | 26.9 / 28.2 / 28.4 ms |
| 取帧→Host P99 | 38.5 / 47.5 / 40.8 ms | 32.3 / 34.2 / 46.5 ms |
| PresentMon 实显 FPS | 60.01 / 60.02 / 59.96 | 59.98 / 59.94 / 60.00 |
| 实显帧间隔 P95 | 25.0 / 25.0 / 25.0 ms | 25.0 / 25.0 / 20.0 ms |
| 最长实显间隔 | 30.0 / 30.0 / 35.0 ms | 30.0 / 30.0 / 25.1 ms |
| 回显丢帧 | 0 / 1 / 0 | 0 / 0 / 0 |

六轮均接纳 240/240，源帧与队列无丢帧，MSE 无 `waiting`。避让版每个完整秒均 60 实显帧；实显间隔仍不均匀。取帧→Host 的三轮 P99 中位数从 40.8 降到 34.2 ms，但 P95 中位数从 23.2 增到 28.2 ms，且 P99 并非逐轮改善。此改动以小范围平均延迟成本换取尾部稳定，不提升已接近上限的平均 FPS。

用 `WEBVFG_UPLINK_CHROME_TRACE=1` 记录 Chrome 线程、NetLog 和 Host 分块，另设 `WEBVFG_UPLINK_TRACE_TASK_FLOW=1` 采集任务流；先生成 `alignment.json`，再用 `node tools/analyze-uplink-chrome.mjs <报告目录>` 输出线程对齐。A/B 仅在基准副本通过 `WEBVFG_UPLINK_UNGUARDED_READBACK=1` 关闭避让。逐帧报告位于 `build/youtube-2k30-mojo-*/thread-alignment.json`，实播对照汇总为 `build/youtube-2k30-mojo-ab-summary.json`。

## 外部 C++ 读取 NV12 上行

**状态为上行原型已验证，扩展与 Host 集成待验证。** 将这条路径作为 Windows 上的可选上行方式，保留现有 WebSocket 作为会话回退。适用范围先限定为 Chrome 可读取的原生 NV12 SDR 视频。

### 实测依据

在 Windows 上用未修改的 Chrome for Testing 148.0.7778.97 播放 YouTube 的 3840×2160、30 FPS 视频。Chrome 用 D3D11 硬解 AV1，MV3 测试扩展的隔离世界内容脚本通过 `VideoFrame.copyTo()` 写入预分配的 `ArrayBuffer`。两条路径各测两轮并交换顺序，每轮统计预缓冲后的 16–24 秒、240 个源 PTS。两边各有两个在途额度。延迟从 `requestVideoFrameCallback` 进入计到 C++ Host 拿到完整 NV12，测试期间关闭插帧和回显。[测试视频](https://www.youtube.com/watch?v=GsAyY1CoCGM) · [逐帧报告](../build/websocket-benchmark/youtube-arraybuffer-host-chrome148.json)

| 指标 | 外部 C++ `ReadProcessMemory` | 单条本机 WebSocket |
| --- | ---: | ---: |
| 源帧接纳率，两轮合计 | 436/480（90.8%） | 225/480（46.9%） |
| 取帧到 Host 可用 P95，各轮 | 37.1 / 29.7 ms | 110.6 / 131.1 ms |
| 取帧到 Host 可用 P95，合并 | 36.3 ms | 124.9 ms |
| `copyTo()` 完成耗时 P95，合并 | 32.5 ms | 30.6 ms |
| 发布帧或调用 `send()` 到 Host 可用 P95，合并 | 4.4 ms | 94.7 ms |

外部读取收齐了全部 436 张触发采集回调的帧，另有 44 个源 PTS 未进入回调，平均接纳 27.25 FPS。WebSocket 有 146 张触发回调的帧因在途额度用满而跳过。另抽检 3 张 YouTube 帧，每张 12,441,600 字节，C++ 读出的 Y、UV 全平面 SHA-256 均与同一 `VideoFrame` 的第二次 `copyTo()` 一致。独立本地样片还做了逐字节验证，7/7 帧完全一致，外部读取与 WebSocket 的合并 P95 分别为 27.3 和 85.4 ms，接纳率分别为 394/420 和 241/420。[本地样片报告](../build/websocket-benchmark/arraybuffer-host-chrome148.json)

### 拟改行为

- 内容脚本为每个会话预分配两个 NV12 槽，保持单路 `copyTo()`。写完整帧后发布该槽的序号、PTS 和负载长度，收到 Host 的读取确认后才复用。按源 PTS 顺序交付，槽满时沿用在途上限和过期帧规则。4K NV12 每帧 12,441,600 字节，Windows 只读调用会把它复制到 Host 自有缓冲，随后交给现有 NV12 输入处理。
- 外部 Host 只读取当前授权会话由扩展主动登记的缓冲。实验在独立 Chrome 配置中通过 CDP 确定测试页渲染进程并传回小型确认消息，像素由 `ReadProcessMemory` 上行。产品集成先验证如何将授权文档、渲染进程和缓冲生命周期可靠绑定，以及能否复用现有扩展和 Host 的会话控制通道完成确认。
- 导航、更换渲染进程、拖动进度或分辨率变化时使旧槽和旧帧序失效。进程或缓冲无法确认、读取不完整、确认超时等情况切回现有 WebSocket 上行，并从新的帧对起点继续。集成阶段继续用现有 HEVC WebSocket 下行和 MSE 回显。

### 验收条件

- 在原版 Chrome 和目标 RTX 上，用同段 1440p30、4K30 NV12 交替对照。按源 PTS 记录接纳率、回调缺口、在途额度丢帧、整帧可用 P95/P99 和 CPU 占用。按 PTS 校验完整 Y、UV 字节。先复现纯上行收益，再开启 VFG 和回显比较实显间隔、MSE `waiting` 和端到端延迟。
- 覆盖多标签、渲染进程切换或退出、读到一半停止、拖动进度和切清晰度。验证过期帧无法进入 Host 队列，确认与槽复用匹配，失败时可回到 WebSocket 并继续增强。

## 降低取帧读回数据量

**实施计划。默认使用 `VideoFrame.copyTo()`，优先优化原生 NV12/I420 的读回和传输。WebGPU 重建 NV12 已在隔离原型验证，因与原生像素存在色差，保留为画质和性能对照。**

### 依据

此前在 RTX 4070 Ti 上测得 1440p30 的 `VideoFrame.copyTo()` 读回 P95 为 12.8–13.4 ms，上行 WebSocket 是最大的波动源。同分辨率下，RGBA 读回改为紧凑 NV12 可减少 62.5% 的像素负载，原生 NV12/I420 改走 WebGPU 的每帧字节数相同。1440p60 和 4K30 的原始 NV12 上行理论负载分别为 331.8 和 373.2 MB/s。对应档位能否持续运行，以[WebSocket 独立实测](frame-pipeline-redesign.md#websocket-持续吞吐实测)和完整播放结果为准。[单连接上行时延](#单连接上行热点与优化顺序)

独立取帧原型用 Chrome 158、Intel 核显及 D3D11 硬解播放同一段 4K30 SDR 样片。两条路径都从带媒体时间戳的 `VideoFrame` 开始，每次处理一帧，计时到 JS 持有完整的可发送字节。两轮交换顺序，每轮统计 390 张源帧，关闭 WebSocket 和后端处理。

| 4K30 取帧指标 | 原生 NV12 `copyTo()`，两轮 | WebGPU 生成 NV12，两轮 |
| --- | ---: | ---: |
| 按源视频时间戳取到的帧数 | 206/390、223/390 | 387/390、390/390 |
| 整帧字节就绪 P95 | 77.7、67.7 ms | 27.8、20.2 ms |
| 整帧字节就绪 P99 | 83.9、72.9 ms | 30.5、29.2 ms |
| 最长连续漏帧数 | 7、6 | 1、0 |

逐帧结果见本地构建报告 `build/websocket-benchmark/frame-readback-4k30-cadence.json`。单独的同帧像素抽检中，WebGPU 输出与解码器原生 NV12 的平均绝对差约为 5.6 个 8 位码值，详见 `build/websocket-benchmark/frame-readback-nv12-ab.json`。默认路径以原生读回的像素为基准，传输与无损 HEVC 往返分别做逐字节校验。

[扩展取帧逻辑](../chrome-extension/frame-player.js#L1004)的 `nativeYuv` 要求 matrix、transfer 和 primaries 均为 BT.709，`fullRange === false`，且 `visibleRect` 尺寸等于输入、起点为偶数偏移。满足条件且 `frame.format` 为 NV12 或 I420 时原样 `copyTo()`；否则用 `rgbaCopy`（`{ format: 'RGBA', colorSpace: 'srgb' }`）请求 Chrome 转换后读回 4 B/px。[`nativeHdr()`](../chrome-extension/frame-player.js#L150) 对 PQ/HLG 源直接保留原视频。

[取帧包头](../chrome-extension/frame-player.js#L1024)的 `formatFlags` 对 NV12 为 2、I420 为 `i420InputFlag`（8）、RGBA 为 0。[Host 收包](../src/native_host.cpp#L182)校验 `flags & ~11U` 和负载长度。[帧上传](../src/frames.cpp#L194)分别走 `pushNv12`、`pushI420` 或 RGBA 路径；YUV 由 [`Nv12` 和 `I420` 像素着色器](../src/nvidia.cpp#L253)转换。

### 拟改行为

#### WebGPU 隔离对照实验

- 对 Chrome 可读取的非 DRM SDR 样片，实验显式选择取帧路径。沿用 `requestVideoFrameCallback` 和源帧 PTS，将该次采集保留的 `VideoFrame` 传给 `importExternalTexture()`，使延迟提交的 GPU 任务仍对应同一张源帧。
- 着色器输出 8 位 BT.709 有限范围 NV12。按当前配置将宽高补至偶数，先写紧凑 Y 平面，再按 2×2 像素采样写交错 UV 平面。覆盖可见区域裁剪、奇数边缘补齐及宽度为 `4n+2` 的行尾，负载严格为补齐后的 `宽 × 高 × 3 / 2` 字节。
- 会话内复用计算管线、打包缓冲和读回缓冲。GPU 提交后等待 `mapAsync(GPUMapMode.READ)`，把映射结果写入现有 12 字节包头后的像素区，再解除映射。通过现有 NV12 标志和单条双向 WebSocket 发送，复用 Host 的长度校验、VFG 和无损 HEVC 回显。沿用单路读回、待发送槽、发送额度和过期帧规则。
- 实验切回 `copyTo()` 时按源格式走 NV12、I420 或 RGBA，使旧路径的在途结果失效并将下一张有效帧标为帧对起点。拖动进度时丢弃旧结果，分辨率变化时按新尺寸重建缓冲。跨域读取受限、DRM 和 HDR 继续按现有规则处理。

#### A2：放宽 `copyTo()` 路径的原生 YUV 条件

- 扩展 NV12/I420 原样读回的条件：矩阵允许 BT.709 和 BT.601（`bt470bg`、`smpte170m`），range 允许 limited 和 full。维持尺寸和偶数偏移要求。包头新增矩阵和 range 标志，Host 校验允许的标志组合。`Nv12` 和 `I420` 着色器按常量缓冲中的矩阵和 range 参数转换，结果与现有 BT.709 limited 路径一样进入 VFG 的 RGBA 输入。
- 预计受影响的 2K 源每帧从 14.75 MB 降到 5.53 MB，不再请求 Chrome 做 YUV 到 RGB 的转换。现有 BT.709 limited 路径不变。
- 矩阵或 range 参数错误会导致偏色。Chrome 如何处理未标注的色彩字段（`null`）待验证；未标注时仍走 RGBA。primaries 或 transfer 非 BT.709 的 SDR 源先保留 RGBA，另行评估。

#### A3：10-bit SDR 源保留 I420P10

- 对 `frame.format === 'I420P10'` 且非 PQ/HLG 的 SDR 源，满足 A2 的色彩和几何条件时原样 `copyTo()`。每样本 2 字节，低 10 位有效。新增格式标志，Host 按 R16 纹理平面上传，着色器按低 10 位有效值归一化。NV12/P010 类 GPU 帧若未暴露可原样读回的格式，仍走 RGBA。
- 2K I420P10 按 2560×1440×1.5×2 字节计算，每帧约 11.06 MB，低于 RGBA 的 14.75 MB，并保留 10-bit 精度。2K30 的理论上行负载约为 331.8 MB/s。可支持的档位待持续吞吐与完整播放实测。
- 网页的 10-bit 源可能以 HDR 为主，PQ/HLG 源由 `nativeHdr()` 排除。先统计 10-bit SDR 源的占比，再决定是否实现。

#### A1：WebCodecs VideoEncoder 上行（数据量收益最大，改动最大）

- 采集到的 `VideoFrame` 直接交给 `encoder.encode(frame)`，不调用 `copyTo()`，上行发送 `EncodedVideoChunk`。用 `VideoEncoder.isConfigSupported()` 探测配置，优先 HEVC 或 H.264，设 `hardwareAcceleration: 'prefer-hardware'`、`latencyMode: 'realtime'`，目标为无 B 帧。使用高码率；支持 `bitrateMode: 'quantizer'` 时可用低 QP。
- Host 拟用 NVDEC 解码到 D3D11/CUDA 后接入现有 VFG，目标是省去共享内存像素拷贝和 D3D11 像素上传。不支持编码、编码出错或输出异常时，恢复当前会话可用的原始帧取帧路径。
- seek、分辨率切换、epoch 变化或丢帧后请求关键帧。限制 `encodeQueueSize`，不无界积压帧。透传 PTS，沿用帧序和过期规则，处理 Host 解码器重建。
- 待验证：Windows 上 Chrome 是否实际走硬件编码、硬件解码帧送编码时是否免 CPU 读回、输出是否无 B 帧、编码延迟，以及二次有损编码对 VFG 结果的影响。有损上行不适用现有 `WEBVFG_UPLINK_VERIFY_PIXELS=1` 逐字节校验，改用 PSNR/SSIM 等质量指标。

#### 实施顺序

1. 在目标 RTX 和原版 Chrome 上优化原生 `copyTo()` 读回、上行和回显的调度，按同一源 PTS 窗口验收画质、取帧和实显。
2. 根据 RGBA 回退的频率和原因决定 A2/A3 的优先级。原始 NV12 上行仍受带宽限制的档位单独评估 A1 压缩上行。
3. 当前媒体轨具备可观察的压缩分片时，可独立评估 [MSE 源视频分片透传](#mse-源视频分片透传备选上行)。

### 验收条件

- **取帧连续性。** 在目标 RTX 和原版 Chrome 上用相同的 1440p30、4K30 SDR 样片交替测试两条路径。独立取帧时关闭 WebSocket，按源 PTS 统计覆盖率、最长连续漏帧数和整帧字节就绪 P95/P99，计入映射及最后一次 JS 复制。以 4K30 的 33.3 ms 帧预算衡量按时完成率，确认 WebGPU 改善受读回限制的档位，且 1440p30 的覆盖率不退化。
- **颜色、尺寸与字节。** 用灰阶、彩条、肤色及行尾带标记的样片验证黑白电平、色相、UV 顺序及色度采样位置。覆盖裁剪、奇数宽高和 `4n+2` 宽度，核对各行末尾及负载长度。按同一 PTS 记录与参考帧的误差，检查偏色、压黑、过曝和错行。分别校验网页生成的 NV12 与 Host 收到的字节，以及 NVENC 输入与 HEVC 解码输出。
- **回退和实播。** 验证 WebGPU 初始化失败、设备丢失、读回中拖动进度及切换分辨率。确认回退后可继续增强，无旧 PTS 混入或跨间断插帧。启用单 WebSocket、VFG 和回显后，在同一片段对比源帧接纳、每秒上下行字节、MSE 等待和 PresentMon 实显，确认现有 1440p30 播放表现与恢复原视频的功能。
- A2/A3：用 BT.601、full range、10-bit SDR 本地样片，对比原 RGBA 路径的色彩结果，给出允许误差并报告实测误差。上行字节、`copyTo()` P95/P99 和取帧→Host 收齐 P95/P99 均应下降，源帧接纳率和丢帧不得退化。现有 BT.709 limited NV12/I420 样片的结果与改动前一致。
- A1：在同片段、同 Chrome、单连接下与 NV12 直连做 A/B。比较上行字节、取帧→Host 收齐 P95/P99（含编码耗时）、源帧接纳、MSE `waiting`、PresentMon 实显 FPS 和长间隔。按 PTS 对齐编码前与 Host 解码后的帧，记录 PSNR/SSIM。验证不支持编码、编码出错或输出异常时可回退，seek 和分辨率切换时可恢复或回退，且不接纳过期帧。

## MSE 源视频分片透传（备选上行）

**状态为隔离原型已验证，正式扩展与 Host 集成待评估。** 当当前媒体轨满足取流和硬解条件时，直接复用网站的源编码。`VideoFrame` 取帧是通用入口，也是压缩透传不可用时的回退路径。

### 实测依据

在 Chrome for Testing 148.0.7778.97 上预缓冲同一段 YouTube 2560×1440、30 FPS、非 DRM AV1 视频，统计媒体时间 16–24 秒的 240 个源样本。隔离原型使用本机 WebSocket，分别测量 NV12 与源 AV1 透传的纯收包，以及源 AV1 透传开启 FFmpeg D3D11VA 硬解后的 GPU 出帧。各对照模式各跑两轮，测量终点为 Host 收齐或 GPU 解码完成。[测试视频](https://www.youtube.com/watch?v=GsAyY1CoCGM) · [纯收包报告](../build/websocket-benchmark/youtube-chrome148-mse-1440p-receive-only-isolated.json) · [硬解报告](../build/websocket-benchmark/youtube-chrome148-mse-1440p-hardware-decode-isolated.json)

| 指标 | 两轮结果 |
| --- | --- |
| NV12 与源 AV1 窗口折算上行 | 145.15–146.53 MB/s 与 1.25 MB/s，减少约 99.1%。计入启动预读分片后为 2.06 MB/s |
| 纯收包覆盖率 | NV12 接收 212/240、210/240，源 AV1 分片各覆盖 240/240 |
| 源 AV1 `send()` 到 Host 收齐 P95 | 纯收包为 16.2–17.1 ms，开启硬解为 16.8–19.7 ms |
| 收齐分片到该分片首帧完成 P95 | 3.8–4.6 ms |
| 收齐分片到窗口内对应帧完成 P95 | 224.9–231.7 ms。`send()` 到对应帧完成 P95 为 241.7–244.5 ms |
| Host 硬解输出 | 两轮各 240/240，解码丢帧为 0 |

每轮有两个覆盖窗口的完整分片，每个分片含 160 帧。分片级 P95 为两片中较慢的一片，逐帧延迟包含前序样本的解码时间。预读分片可以早于浏览器呈现相应帧到达 Host，实际播放延迟仍需在完整链路测量。

首个匹配帧以 Host 输出的分辨率和 PTS 与 Chrome 呈现的源帧一致为准。从操作到 Host 解出首个匹配帧，缓冲区内拖到 3 秒约 347 ms，1440p 切到 1080p 约 752 ms，切回 1440p 约 860 ms，缓冲区外拖到 22 秒约 1,461 ms。[恢复实测](../build/websocket-benchmark/youtube-chrome148-mse-1440p-hardware-decode-isolated.json)

### 适用条件与回退

- 在已授权页面尽早观察源播放器的 `SourceBuffer.appendBuffer()`，缓存当前视频轨的初始化段，按容器边界拼出完整分片。直接 `<video src>` 播放没有这个取流入口，Dedicated Worker 内的 MSE 超出页面钩子的观察范围。中途启用时可能已错过初始化段，YouTube 晚注入实测遇到过这一情况。[晚注入实测](../build/websocket-benchmark/youtube-chrome148-mse-1440p-actions.json)
- 首批评估范围为未加密的单视频轨 fMP4 AV1，要求 Host 支持对应编码配置的硬解。WebM、音视频混封和其他编码单独验证。通过现有本机 WebSocket 传输初始化段及有界的源分片，携带轨道配置和 PTS，限制在途字节和时间范围。
- 拖动、切换画质或重建播放器时，使旧轨道和旧时间线上的在途数据失效，从当前轨道的有效初始化段及随机访问点重启。无法获取正确分片、Host 硬解失败或恢复超时时，按会话回退到现有 `VideoFrame` 路径。

### 集成验收

- 按当前媒体轨验证启用和回退，覆盖直接播放、晚启用、Worker MSE、容器或编码变化、缓冲区内外拖动及画质切换。按 PTS 和分辨率校验首个恢复帧与窗口内帧覆盖率，确认旧帧不会进入新会话。
- 在目标 RTX 上确认硬解输出纹理能接入 VFG，校验色彩和时间戳，并测量浏览器与 Host 同时解码的 GPU 开销。完整链路按同片段对照上行字节、接纳率、回显延迟、音画同步和实显间隔，再决定适用范围。

## 缩短插帧开启时间

按实际分辨率将 D3D11、NVIDIA VFG 和 NVENC 初始化提前到已获授权的播放器弹窗检查。第 10 个有效源帧率样本到达时唤醒扩展复查，以缩短自动开启等待。现行行为和异常恢复见[加速开启插帧](web-vfg-design.md#加速开启插帧)，协议和验证记录见[开启时的 Worker 预热](frame-pipeline-redesign.md#开启时的-worker-预热)。

## 回显末端自适应缓冲（方案 A）

本节记录早期针对 1440p30 和高帧率源的滑动分位数及跳帧构想。已采用的生产方案针对 4K，以 MSE 追加后的供帧缺口调整目标，目标上限为 150 ms。1440p30 直连仍使用 100 ms 固定预留。[自适应实现及 A/B](frame-pipeline-redesign.md#自适应-mse-播放缓冲)

### 依据

当时的 `mseOutput()` 在启动时等缓冲达到 `startupLead` 后才 `play()`。稳态下，`updateBuffer()` 在领先量超过 `catchUpAt` 时设 `playbackRate` 为 1.02（`directQhd`、`lowLatency`）或 1.06（其余模式），回落到 `stopAt` 后恢复 1.0。

当时各模式的领先量配置如下。

| 模式 | 选择条件 | 目标 / 启动领先量 | 抖动估计 |
| --- | --- | --- | --- |
| `directQhd` | 直连、2560×1440、帧间隔 31–36 ms | `directQhdLeadMs` = 100 ms / 100 ms | 不使用 |
| `lowLatency` | 帧间隔 ≤20 ms | `asyncHevcTargetLeadMs` = 43 ms / `asyncHevcStartupMs` = 19 ms | `sourceJitterMs`、`jitterHoldUntil` |

模式由 `playbackMode` 回调按帧间隔和传输方式选择。`lowLatency` 用 `sourceJitterMs` 做指数衰减估计（上限 20 ms），并在 `waiting` 后设 `jitterHoldUntil` 保持 1.5 s。`directQhd` 的 `waiting` 也会设置 `jitterHoldUntil`，其目标和追帧阈值来自固定配置。

MSE `<video>` 由 Chrome 合成线程按 vsync 出帧，不依赖页面主线程。这是保留 MSE 回显的原因。

已有实测：

- [直连尾延迟复测](#直连尾延迟复测)：最终版取帧→MSE 预期呈现 P95 为 145–155 ms，基线为 130 ms。
- [上下行拷贝与读写优化复测](#上下行拷贝与读写优化复测)：优化后 Host 发出→页面收到 P95 为 20.4 / 17.2 ms，但取帧→MSE 预期呈现 P95 仍为 155.0 / 135.0 ms。传输节省没有缩短受播放缓冲调度的呈现延迟。

当时关注的问题包括以下几项。

- 目标按最坏情况写死。抖动小时，仍付出全部缓冲延迟。
- 缓冲越大，回显画面相对原视频音频越晚。回显回调将音画偏差记为 `audioTime - entry.pts`。
- 追帧只能变速；严重缺帧时只能进入 `waiting`。

设计原则：抖动缓冲只放在链路末端。

- 当时的方案沿用取帧端 1+1 有界槽位（`waitingInput`、`readyInput`）和过载时丢旧保新。
- 未读回的 `VideoFrame` 占用 Chrome 解码输出池，积压会使原视频解码停顿。缓冲不提高吞吐。
- 上游抖动下降后，末端目标应自动变小，无需再改常量。

### 拟改行为

```mermaid
flowchart LR
  A[回包 append] --> B[记录到达间隔偏差]
  B --> C[滑动窗口 P95/P99]
  C --> D["目标 = P99 + 1 帧<br/>取整并限幅"]
  D --> E{领先量与目标}
  E -- 略高 --> F[小幅变速]
  E -- 远高 --> G[跳到 缓冲末尾 - 目标]
  E -- waiting --> H[提高目标并保持]
```

- **统一目标计算。** directQhd 与 lowLatency 改用同一套目标；其余模式是否纳入待定。在 `mseOutput()` 内按到达时间维护滑动窗口（例如最近 2–4 秒或 120 个回包）。样本为回包到达间隔相对名义组时长（`entries.length × duration`）的偏差，取 P95/P99。到达时间可用 `append()` 时刻或现有 `entries[].receivedAt`。
- **目标领先量。** 目标 = 抖动 P99 + 1 帧，按帧数向上取整，限定在 2–6 帧；上下限待 A/B 确定。启动领先量使用同一目标，并保留最小 2 帧。替代写死的 `directQhdLeadMs` 和 `asyncHevcTargetLeadMs`；旧常量仅作为窗口样本不足时的初值。
- **目标调整。** 目标增大立即生效。减小需要连续一段时间（例如 2 秒）低于阈值，并逐帧回调，避免振荡。出现 `waiting` 时提高目标，并沿用 `jitterHoldUntil` 保持。
- **追帧。** 领先量略高于目标时，用接近 1.0 的小幅变速（例如 1.02）。超过上限较多（例如目标 + 3 帧）时，把 `currentTime` 直接跳到缓冲末尾减目标领先量的位置并计数，不长时间变速。
- **新增统计。** 当前目标领先帧数、窗口抖动 P95/P99、跳帧次数、目标调整次数，写入 `quality()` 与诊断记录。
- **不改。** MSE 回显方式、上行队列和槽位、单 WebSocket、Host 协议。

推算（待实测）：

- 2K30 源经 VFG 输出 60 FPS，每帧约 16.7 ms；2–6 帧对应约 33–100 ms。上限 6 帧约等于现有 100 ms 固定目标，抖动小时才有收益。
- 前文 Host 发出→页面收到 P95 约 17–20 ms，按此推算稳态目标可能落在 2–3 帧。实际值取决于回包间隔偏差 P99，需由新统计确认。
- 跳帧会丢弃已缓冲的回显帧，对实显连续性的影响待验证。

### 验收条件

- 同一 YouTube 2K30 片段、同 Chrome、单连接直连，与现状（100 ms 固定目标）交替各测至少两轮；另测一个 60 FPS 源（lowLatency 模式）。
- 比较：取帧→MSE 预期呈现 P50/P95、音画偏差 P50/P95、MSE `waiting` 次数、回显丢帧、PresentMon 实显 FPS / 帧间隔 P95 / 最长间隔、追帧次数与时长、跳帧次数、目标领先帧数分布。
- 通过标准：取帧→MSE 预期呈现 P95 和音画偏差 P95 下降；`waiting`、回显丢帧、实显最长间隔不退化；2K30 源每个完整秒桶仍为 60 实显帧。
- 场景：seek、暂停/继续、分辨率切换、iframe 与 Port 回退；人为注入上行抖动（例如开启网络追踪）时，目标能增大并在抖动消失后恢复，无持续变速或反复跳帧。

## 严格 CSP 下的端到端高吞吐流水线

### 已保留的生产改动

- 严格 CSP 下在 ISOLATED 内容脚本中取帧、收发和回显，沿 `/frames` 上行、`/output` 下行。浏览器帧路径不创建 Worker，扩展 Service Worker 负责会话管理。两个握手各自验证 Origin 和票据。Host 经本机 GPU 进程执行 VFG 和同步 NVENC P4 无损 HEVC，按组回传 fMP4。
- 取帧最多两个有序异步读回槽和一张等待读回的源帧，关闭已完成读回的 `VideoFrame`，有发送额度时再组装共享 NV12。MSE 由 `updateend` 归还额度并推进追加。seek 清理排队旧片段，在途旧追加完成时归还自身额度。重配重建 MSE，任一连接断开或读回超时结束增强并恢复原画面。
- Host 写入双共享输入槽即接纳。GPU 依序将每组码流写入两个共享 HEVC 输出槽之一，独立封装线程与下一组 GPU 处理重叠。页面仍整帧发送，4K 共享 NV12 上行积压达到 2 MiB 时按 16 ms 总预算让给 Chrome 续写。[生产收敛与验证](frame-pipeline-redesign.md#生产收敛与复测)
- 4K 使用目标上限 150 ms 的自适应 MSE，4K30 约一组可播数据起播，静音回显按供帧情况在 0.98× 至 1.02× 间调节。1440p30 保留 100 ms 固定预留。生产 `/output` 使用 Windows 默认 TCP 发送缓冲，`/frames` 使用 2 MiB。
- 原样回送 Host、消息切分、原始轨回显预留和网络诊断用于开发验证。三槽读回、NVENC 双条带与两组在途异步 NVENC 保留为独立实验。

同一 `build/4K30FPS.mp4` 的 5–70 秒生产长测接纳 1,917/1,950，PresentMon 实显 57.76 FPS，`waiting` 85 次。独立追踪测得取帧至实显 P95/P99 为 314.90/340.02 ms。固定 110 ms 的历史对照等待 115 次，实显 57.64 FPS，延迟 P95/P99 为 310.00/339.98 ms。采用自适应档以减少欠载等待，该样片仍有实显长尾，未达到稳定 60 FPS。[实测与保留依据](frame-pipeline-redesign.md#近期生产改动复核)

当前同步构建的扩展回归、双 WebSocket 流控及像素校验已通过。同步版在真实 YouTube 4K30 的两个有效播放区间完成 109 秒完整回显采样，逐段接纳和延迟见[同步版真实网页长测](frame-pipeline-redesign.md#同步版真实网页长测)。上段样片与固定缓冲对照见[生产自适应复测](frame-pipeline-redesign.md#自适应-mse-播放缓冲)。

[详细设计](frame-pipeline-redesign.md) · [回归与性能验收方法](frame-pipeline-redesign.md#回归与性能验收方法)

### 实施顺序和验收

后续实验分别测只取帧、现行双连接的单向和双向传输、Host 处理及完整回显。实播按源 PTS 对齐，区分冷启动、稳态和重配。对比上游改动时固定 MSE 缓冲策略和参数。 [传输测试](frame-pipeline-redesign.md#websocket-持续吞吐实测)

| 测得瓶颈 | 单独验证的改动 | 判定依据 |
| --- | --- | --- |
| 读回耗时或页面调度 | 对照现行共享 NV12 的两槽与一槽，分别测同步调用、异步读回和包复制。 | 像素一致，源 PTS 覆盖率或页面线程尾延迟有稳定改善，最长连续漏帧和实显节奏保持稳定。 |
| 原始像素上行容量 | 扩展原生 YUV 覆盖，对带宽仍不足的档位独立试验硬编码上行或源分片透传。 | 上行字节下降，目标档位的接纳率或端到端尾延迟改善。验证画质、回退和 seek 恢复。 [读回与上行实验](frame-pipeline-redesign.md#页面取帧和传输) |
| Host 相邻组互相等待 | 分离输入提交、结果回收和封装。用同步 NVENC 验证槽位交接，再按测量结果试异步编码。 | 额度内能跨组重叠，输出满时已派发组能完成。验证取消可收尾、无槽泄漏，以及按 PTS 对齐的无损 HEVC 像素一致。 [Host 与 GPU 子进程的 IPC](frame-pipeline-redesign.md#host-与-gpu-子进程的-ipc) |
| 回显追加积压 | 将页面收包与 MSE 追加分开，按组数、字节和帧龄限流。若需改协议，再引入资源额度和换代标识。 | 注入慢 `updateend`、停止读和迟到结果，验证内存有界、旧代只结算自身资源、回显可从 IDR 恢复或按超时回原画面。 [额度归还与换代](frame-pipeline-redesign.md#额度归还与换代) |

只有在目标档位持续达到设定接纳率、出帧节奏和帧龄预算，且压力测试的内存峰值可控时，才提高默认档位。
