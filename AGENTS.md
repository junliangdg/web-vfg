# Web VFG 仓库约定

## 按任务查阅文档

- 产品行为、当前架构、协议和恢复规则见 [规格与设计](docs/web-vfg-design.md)。
- 取帧、双 WebSocket、Host 处理和 WebCodecs 生成轨回显的并发与背压见 [帧流水线设计](docs/frame-pipeline.md)，A/B 结果和报告路径见 [帧流水线实验与实测](docs/frame-pipeline-experiments.md)。
- 构建、注册、打包与发布见 [构建与发布](docs/development.md)，回归场景、性能复测命令及专项验收记录见 [验证指南](docs/verification.md)。
- 待推进事项及其验证条件见 [实施计划](docs/implementation-plan.md)。判断当前行为时，对照规格与源码。

## 行为变更

- 涉及用户可见行为、协议、兼容性或性能目标时，先在相关设计中写清目标行为和失败后的恢复方式，并在验证指南或专项计划中写清可检查的验收条件，再改代码。交付时同步现行规格，并在相关验证文档中记录实际结果。局部重构和文案修正按影响范围验证。
- 修改扩展与 Host 之间的帧链路时，两端一起核对握手与授权、消息格式、帧序、`accepted` 和额度归还。涉及队列或缓冲时，验证慢消费者、seek、重配和断线时的资源释放与原视频恢复。

## 编码风格

C++ 自有函数、方法、参数和局部变量用 `lowerCamelCase`，例如 `copyPixels()` 和 `inputWidth`。类型用 `PascalCase`，例如 `FrameWorker`。私有数据成员用小驼峰加 `_` 后缀，例如 `pixelCount_`。JavaScript 用 `lowerCamelCase`，PowerShell 命令用 `Verb-Noun`。跨进程消息字段、环境变量、平台入口和第三方 API 以各自接口约定为准。[clang-tidy 配置](.clang-tidy)

## 本地验证

| 变更范围 | 验证入口 |
| --- | --- |
| 源视频门槛、设置或跨域试读 | `node tools/check-mvp-policy.mjs` |
| 取帧、连接、帧序或回显 | `node tools/check-frame-pipeline.mjs`，实际 Chrome 的 CSP、权限和播放按验证指南中的验收项补测 |
| C++ Host 或 GPU Worker | `cmake --preset windows-dev`，`cmake --build --preset windows-release`，按改动范围做实播或像素校验 |
| 性能 | 用同一样片、媒体区间、分辨率、源帧率和测试环境做 A/B，记录受影响阶段的延迟、接纳或丢帧与实显指标 |

记录实际执行的检查、结果及未验证项。浏览器、显卡、驱动和显示配置会影响实播结果。[验收表](docs/verification.md#验收与回归) · [构建说明](docs/development.md#从源码构建) · [性能复测](docs/verification.md#性能复测)
