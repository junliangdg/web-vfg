# Web VFG 帧流水线设计

本页描述从 Chrome 取帧到增强画面回显的生产链路及资源归还时点。[产品规格](web-vfg-design.md) · [验证指南](verification.md) · [历史实验与实测](frame-pipeline-experiments.md) · [实施计划](implementation-plan.md)

## 双 WebSocket 与配置

扩展 Service Worker 通过 Native Messaging 启动 Host 并管理会话。获准访问回环后，视频文档的 ISOLATED 内容脚本先连 `/frames`，再连 `/output`。Host 分别校验视频文档的 Origin 和一次性短效票据，两条连接都就绪后才开始读取上行。`/frames` 传配置、诊断开关、二进制源帧及反向的 `accepted`。`/output` 下发配置、诊断和 fMP4，来自 Chrome 的应用消息会关闭会话。[回环授权与 CSP](web-vfg-design.md#严格-csp-与回环授权) · [Host 握手与接收](../src/native_host.cpp)

`configure` 携带补齐后的偶数宽高与 `generation`。Host 的配置响应带同一代号、尺寸、HEVC MIME 类型和 Base64 编码的 fMP4 初始化段。页面校验响应后创建 MSE。

输入二进制消息包含 12 字节头和紧凑的像素数据。头部按小端顺序写入 4 字节标志和 8 字节浮点源 PTS，单位为秒。NV12 标志值为 `2`，I420 为 `8`，RGBA 的格式位为 `0`，不连续标志值为 `1`。Host 接纳后以 JSON `accepted` 回送同一 PTS。每个源帧的结果按序回传，包含 56 字节的二进制头和一组 fMP4 媒体片段。头部标记该组含一帧或两帧，以及以 90 kHz 时钟计量的首帧时间戳和单帧时长。[内容脚本收发](../chrome-extension/frame-player.js) · [Host 消息解析与封装](../src/native_host.cpp)

```mermaid
flowchart LR
    A[源视频与有界读回] -->|/frames 原始像素| B[Host 异步收包与输入 FIFO]
    B --> C[两个共享输入槽]
    C -->|/frames accepted| A
    C --> D[VFG 与同步 NVENC]
    D -->|共享 HEVC 槽与管道描述符| E[Host 有界 FIFO 与 fMP4 封装]
    E --> F[Host 下行 FIFO]
    F -->|/output| G[Chrome 收包与 MSE 追加]
    G --> H[增强视频解码与合成]
```

### 开启时的 Worker 预热

扩展发出 `prepare`，携带会话所有者、文档 Origin 和偶数尺寸。Host 空闲时在 GPU 工作线程启动 `vfg-frames.exe`，初始化 D3D11、NVIDIA VFG、NVENC 和共享槽，等待 HEVC 序列头。同一候选的重复请求共享四秒有效期，新候选、`cancel-prepare` 或 Host 定时器可释放待用 Worker。

`start` 携带候选尺寸，Host 在 `/frames` 握手通过后把匹配的预热 Worker 交给会话。配置处理和预热共用执行队列，点击时若初始化仍在进行，配置可接着等待。配置尺寸不符、预热失效或初始化失败时走冷初始化，配置回应的 `prewarmed` 表示实际命中。断线终止所属 Worker 并恢复原画面。[预热启用条件](web-vfg-design.md#加速开启插帧) · [预热 A/B](frame-pipeline-experiments.md#gpu-worker-预热实测)

## 页面取帧与上行

`requestVideoFrameCallback` 记录源 PTS 和呈现序号。页面最多并行两个读回槽，并保留一张等待读回的 `VideoFrame`。兼容的 BT.709 限范围 NV12 优先用共享缓冲异步读回，可读的 I420、RGBA 和共享读回失败后的路径使用普通缓冲。每次读回结算后关闭源帧，结果按采集顺序交付。后序读回先完成时保留槽位等待前序。共享像素在有额度时整段复制进普通发送包，每帧调用一次 `WebSocket.send()`。

| 上行约束 | 条件与处理 |
| --- | --- |
| 待 Host 接纳 | 最多四帧。每条顺序匹配的 `accepted` 归还一帧额度。 |
| 待回包与待 MSE 追加 | 合计最多八组。旧结果在收包时结算，送入 MSE 的片段到 `updateend` 才完成结算。 |
| Chrome 已提交的字节 | 发送前检查 `bufferedAmount`。通用水位为配置宽 × 高 × 4 字节，提交一整帧后可能超过水位。 |
| 1440p30 读回让行 | 配置像素数等于 2560 × 1440、积压至少 128 KiB 且实测源帧间隔在 31–36 ms 时，留约 5 ms 给上一次 WebSocket 续写。 |
| 4K 共享 NV12 组包让行 | 共享像素数据达到 3840 × 2160 的 NV12 大小且队头已有发送额度时，积压 128 KiB 至不足 2 MiB 给 8 ms 预算，至少 2 MiB 给 16 ms 预算。两档从第一次让行起算，积压解除或预算用完后在下一次调度重查，ACK、回包或单个定时器可触发重查。 |

背压下优先保留较新的未发送帧。4K 的排队帧龄上限为 90 ms，较小尺寸取 40 ms 与 1.5 个源帧间隔中的较小值，帧率未估出时以 60 FPS 代入。受阻且过期的帧会被丢弃，已等待组包且仍处于高积压的过期队头也会释放。丢帧使下一组按不连续处理。普通读回、整包复制、Mojo 续写、WebSocket 消息回调和 MSE 调度仍共用页面线程。[页面上行实现](../chrome-extension/frame-player.js) · [1440p30 读回避让实测](frame-pipeline-experiments.md#mojo-续写排队与读回避让) · [4K 组包让行实测](frame-pipeline-experiments.md#2-mib-积压下的-16-ms-总让行)

## Host 接纳、GPU 处理与下行

| 阶段 | 并发、上限与归还时点 |
| --- | --- |
| Host 收包与接纳 | 同时挂一个异步读，单次分块读取最多 256 KiB，收齐才把消息交给 FIFO。FIFO 最多保留四条待处理的完整消息，满时停读。Host 校验顺序到达的帧并写入两个共享输入槽之一，写完沿 `/frames` 发送 `accepted`。 |
| GPU Worker | 一次派发一组，派发前预留两个共享 HEVC 输出槽之一。D3D11 上传读完共享输入像素后沿管道通知 Host 归还输入槽。VFG 和单会话同步 NVENC P4 无损 HEVC 按序执行，连续输入依次输出中间帧和当前帧，间断时重置帧对并以 IDR 重新开始。 |
| fMP4 封装 | Worker 按编码顺序写出码流描述符，Host 校验组号、槽号、输出帧数和长度。单独的封装线程从共享 HEVC 槽生成 fMP4，完成后归还槽位，封装上一组可与 GPU 处理下一组重叠。 |
| Host 下行 | `/output` 的执行线程以 FIFO 顺序写回，同一连接一次异步写一条消息。GPU 已预留、待封装和封装中的结果与下行待写及在写数据共同受四个视频组、十二条消息的上限约束。单组封装完成时把预留转交给下行，下行写完才归还 Host 端总额度。`/frames` 的 TCP 发送缓冲设为 2 MiB，`/output` 使用 Windows 默认值。 |
| Chrome 追加 | 完整回包以 `ArrayBuffer` 交给页面，按 FIFO 匹配源帧。单个 `SourceBuffer` 串行追加和清理，`updateend` 归还已追加媒体片段的页面额度并推进队列。 |

下行慢时，Host 暂停派发新的 GPU 工作，输入槽和收包 FIFO 填满后停读。MSE 追加慢时，页面的八组总额度会被占用并将背压传回取帧。Host 与 GPU Worker 在启动时校验内部 IPC 版本，两者成对构建和安装。[Host](../src/native_host.cpp) · [内部 IPC](../src/frame_ipc.h) · [Worker](../src/frames.cpp) · [生产同步版验证](frame-pipeline-experiments.md#生产收敛与复测)

## 播放缓冲与资源清理

4K 档按 MSE 追加间隔及各组新增时长估算供帧缺口，缓冲目标上限为 150 ms。4K30 通常在约一组连续数据可播时起播，欠载时提高目标，稳定后逐步回落。该档的静音增强画面在 0.98×、1× 和 1.02× 间调节，原视频和音频维持 1×。4K 以下的高帧率档在源帧间隔不超过 20 ms 时采用 19 ms 起播门槛和 43 ms 预留。1440p30 使用 100 ms 固定播放预留。各档起播均需约两个输出帧时长的连续数据。[MSE 实现](../chrome-extension/frame-player.js) · [自适应缓冲 A/B](frame-pipeline-experiments.md#自适应-mse-播放缓冲)

- **暂停、seek 与同尺寸重绑。** 页面增加 `epoch`，立即清理尚未发送的等待帧、已结束的待发读回和未开始追加的旧片段，关联的待发送定时器一并清理。在途 `copyTo()` 结算后归还原槽。已发帧的 ACK 和回包仍按 FIFO 结算，旧画面作废。在途追加完成时归还自身额度，完成记录从新播放段的缓冲估算和统计样本中排除。同文档同尺寸、已配置的替代播放器复用双连接、Worker 和 MSE 时间线。恢复时以原画面等新增强画面，首组重置帧对。
- **尺寸重配。** 页面在 `configure` 推进 `generation`，释放旧 MSE 的队列和回调。Host 在旧输入处理和旧槽封装完成后才切换映射与时间线，按序把新配置送到 `/output`。页面按新代号和宽高匹配响应，重建 MSE 并重新估算播放缓冲。
- **结束与错误恢复。** 任一握手失败或连接断开、浏览器读回三秒未结算、Worker 超时、内部协议不匹配、描述符或封装失败时终止增强并恢复原画面。释放所属队列、定时器和 Worker，共享映射由仍在使用的封装任务持有至退出。[回归检查](verification.md#验收与回归)
