# Web VFG 仓库约定

## 按任务查阅文档

- 产品行为、当前架构、编码风格和验收项见 [技术规格](docs/web-vfg-design.md)。
- 取帧、双 WebSocket、Host 处理和 MSE 的并发与背压改动见 [帧流水线设计](docs/frame-pipeline-redesign.md)。
- 计划、原型状态和历史实测见 [实施计划](docs/implementation-plan.md)。判断当前行为时，对照技术规格和源码。

## 行为变更

- 涉及用户可见行为、协议、兼容性或性能目标时，先在相关文档写清目标行为、失败后的恢复方式和可检查的验收条件，再改代码。交付时同步现行规格，并记录实际验证结果。局部重构和文案修正按影响范围验证。
- 修改扩展与 Host 之间的帧链路时，两端一起核对握手与授权、消息格式、帧序、`accepted` 和额度归还。涉及队列或缓冲时，验证慢消费者、seek、重配和断线时的资源释放与原视频恢复。

## 本地验证

| 变更范围 | 验证入口 |
| --- | --- |
| 源视频门槛、设置或跨域试读 | `node tools/check-mvp-policy.mjs` |
| 取帧、连接、帧序或回显 | `node tools/check-frame-pipeline.mjs`，实际 Chrome 的 CSP、权限和播放按规格中的验收项补测 |
| C++ Host 或 GPU Worker | `cmake --preset windows-dev`，`cmake --build --preset windows-release`，按改动范围做实播或像素校验 |
| 性能 | 用同一样片、媒体区间、分辨率、源帧率和测试环境做 A/B，记录受影响阶段的延迟、接纳或丢帧与实显指标 |

记录实际执行的检查、结果及未验证项。浏览器、显卡、驱动和显示配置会影响实播结果。 [验收表](docs/web-vfg-design.md#验收与回归) · [构建说明](docs/web-vfg-design.md#从源码构建) · [性能复测](docs/web-vfg-design.md#性能复测)
