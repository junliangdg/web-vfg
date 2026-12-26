# 720p 收帧与高帧率回显诊断

按同一媒体段定位首次掉帧的阶段。[现行流水线](frame-pipeline.md) · [验证方法](verification.md#性能复测)

## 如何判定第一个掉帧点

先确认 1× 前台播放、实际源轨和设置上限。默认上限 45 FPS，测试 60 FPS 时要选 60。24/25 FPS 源和部分可变帧率区间本来就不足 30 帧/秒。29.97 FPS 或一秒窗边界也会造成读数波动。按同一播放段取至少 10 秒，同时看源 PTS 覆盖率和墙钟速率，剔除起播、暂停、缓冲、seek、换源及重配。固定帧率用实际帧周期划分 PTS 槽，可变帧率优先对照关闭增强时的源 PTS 序列。

| 观测 | 判断和动作 |
| --- | --- |
| 源 PTS 已有缺口，关闭增强也有 | 查源播放器的缓冲、丢帧和解码。源画面没送到取帧入口时，提高 Host 吞吐不能找回它。 |
| 同段相邻原始回调的 `presentedFrames` 跳号 | 有提交未采到。核对主线程长任务、回调到达时刻和隐藏原画面前后差异。当前 `callbackMisses` 只按过滤前的序号跳变计算，门槛过滤与重复 PTS 单列。PTS 跳变但序号连续要另计。 |
| `captured` 足、`sent` 少 | 按 `copyBusyDrops`、`socketBackpressureDrops`、`uplinkCreditDrops`、`replyCreditDrops`、`expiredDrops` 分流，过期时保留首次阻塞原因。前两项查读回和 WebSocket 积压，后两类额度分别查 ACK 和回包至该组原帧写轨完成的时间。 |
| 发送足、短窗 ACK 少 | [Host 写完共享输入槽才 ACK](../src/native_host.cpp#L816)。核对同 PTS 的发送、收齐、接纳和页面 ACK 到达，窗口两端扣除在途量。ACK 长期落后会占满四个额度，随后发送也会受限。 |
| ACK 足、`received` 少 | `accepted` 按源组计，`received` 按实际返回的插帧张数计。按组核对返回头、播放段和在途量。首组或重置组可只有完成头，原帧由页面写轨。 |
| 写轨约 120，面板约 100 | 在详细档顶部确认口径。使用有效回调时核对回退原因和呈现序号。使用合成提交时按插帧解码、计划与实际写轨、合成提交和增强视频丢帧分段定位。 |
| 合成约 120，回调不足 100 | 对已匹配的增强 tick，Windows 已显示但无回调计为漏采。有回调但 PresentMon 明确丢弃计为显示损失。两者可以同时发生。多链或缺事件时保留未知，详见[独立显示核对](experiments/playback-display.md#720p60-独立显示核对)。 |

[简洁面板](../chrome-extension/frame-player.js)优先显示增强视频 `presentedFrames` 增量对应的合成提交速率，序号不可用时改用有效回调速率。详细档注明当前口径与回退原因，并分列两项速率、Chrome 丢帧和序号跳变推算的回调漏采数。旧简洁档仅显示有效回调速率。有效回调须通过 tick 匹配及播放段、可见性等检查。[浏览器帧回调](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback)受绘制频率和主线程调度影响。屏幕实显以[独立显示核对](experiments/playback-display.md#720p60-独立显示核对)为准。

## 实测与复现

历史报告、测试环境和命令见[720p 源回调与读回实测](experiments/capture-transport.md#720p-源回调与读回实测)、[720p 高帧率回显与实显](experiments/playback-display.md#720p-高帧率回显与实显)和[720p Host 吞吐与 VFG 等待](experiments/cuda-encoding.md#720p-host-吞吐与-vfg-等待)。

- <a name="2026-12-19-独立显示复核"></a>[2026-12-19 独立显示复核](experiments/playback-display.md#2026-12-19-独立显示复核)
- <a name="2026-12-19-单路径复核"></a>[2026-12-19 单路径复核](experiments/capture-transport.md#2026-12-19-单路径复核)
- <a name="p0-源回调低于-30"></a>[P0 源回调低于 30](experiments/capture-transport.md#p0-源回调低于-30)
- <a name="p0-720p60-回显不足-100"></a>[P0 720p60 回显不足 100](experiments/playback-display.md#p0-720p60-回显不足-100)
- <a name="页面主线程和增强回调"></a>[页面主线程和增强回调](experiments/capture-transport.md#页面主线程和增强回调)
- <a name="源回调低于-30-fps-的复核"></a>[源回调低于 30 FPS 的复核](experiments/capture-transport.md#源回调低于-30-fps-的复核)
- <a name="生产-host-与-gpu"></a>[生产 Host 与 GPU](experiments/cuda-encoding.md#生产-host-与-gpu)
- <a name="缺一帧为何可能少三张"></a>[缺一帧为何可能少三张](experiments/playback-display.md#缺一帧为何可能少三张)
- <a name="单帧缺口-ab"></a>[单帧缺口 A/B](experiments/playback-display.md#单帧缺口-ab)
- <a name="2026-12-18-浏览器观测边界"></a>[2026-12-18 浏览器观测边界](experiments/playback-display.md#2026-12-18-浏览器观测边界)
- <a name="p2-复评"></a>[P2 复评](experiments/playback-display.md#p2-复评)
- <a name="原始方案与验收目标"></a>[原始方案与验收目标](experiments/playback-display.md#原始方案与验收目标)
