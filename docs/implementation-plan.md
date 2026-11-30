# Web VFG 实施计划

## 网页取帧与 HEVC 回显 WebSocket 直连

**状态为待实施。**

### 实测依据

Windows 11 和 Chrome 158 上的本机回环测试使用合成二进制数据评估取帧上行。每次发一包，C++ 收齐后回复小 ACK，每组记录 48 个预热后的样本。

| 负载与指标 | 扩展 iframe 中继 | 内容脚本直连 |
| --- | ---: | ---: |
| 1440p NV12 等量数据，页面发出到 C++ 收齐 P95 | 35.8 ms | 18.6 ms |
| 1440p NV12 等量数据，有效吞吐 | 154 MiB/s | 303 MiB/s |
| 4K NV12 等量数据，ACK 往返 P50 | 77.6 ms | 37.7 ms |

4K 等量数据用于测量大包传输。MVP 的视频输入上限为 2560×1440 或竖屏 1440×2560。模拟公网 HTTPS 页面的测试中，Chrome 已授予站点回环权限、Host 接受会话绑定的网页 Origin 后，直连成功。原始数据保存在本地构建目录的 `build/websocket-benchmark/followup.json` 和 `public-https.json`。

### 拟改行为

- Service Worker 通过 Native Messaging 启动 Host 并管理会话。内容脚本优先与 C++ Host 建立一条双向回环 WebSocket。内容脚本在 `VideoFrame.copyTo()` 完成后通过该连接上传原始帧 `ArrayBuffer`，Host 通过同一连接发回 VFG 处理后的无损 HEVC fMP4 片段，由内容脚本追加到网页播放器的 MSE。
- C++ Host 对直连同时校验握手携带的网页 Origin 和会话短效票据。Origin 绑定到当前授权的视频文档。扩展中继继续用扩展 Origin 和会话票据握手。
- 站点未获回环访问权限或直连失败时，取帧上行和 HEVC 回显一起回退到现有扩展 iframe 中继。iframe 不可用时，两者均使用现有扩展 Port。直连与回退都沿用有界上行和 `accepted` 确认。

### 验收条件

- 在已授权的 HTTPS 视频文档内验证取帧上行、`accepted` 确认和 HEVC 回显共用同一条直连 WebSocket。覆盖回环权限待询问、被拒绝、直连握手失败和 iframe 不可用的场景，验证上行和回显一起走对应的中继。用错误 Origin、错误或过期票据验证 Host 拒绝直连。
- 在同一机器、Chrome 版本和发包条件下，用 1440p NV12 等量合成数据对比直连与 iframe 中继。直连的页面发出到 C++ 收齐 P95 应下降，有效吞吐应提升。
- 用可读取的 1440p30 SDR 样片验证直连、iframe 中继和扩展 Port 回退的实际播放，记录源帧接纳率、队列丢帧和 Host 发出 HEVC 片段到内容脚本收到的 P95。与 iframe 基线相比，源帧接纳率和队列丢帧不得退化。

### 验收结果

待实施后记录验证环境、指标和报告路径，并将通过验收的行为合入[项目规格与设计](web-vfg-design.md)。
