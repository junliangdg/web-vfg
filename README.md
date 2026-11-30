# Web VFG · 网页视频插帧

Web VFG 是 Windows 上基于 NVIDIA RTX 的 Chrome 网页视频实时插帧扩展。视频帧在本机处理，以源帧率的两倍为目标，例如 30 → 60 FPS。增强画面在原网页内播放，保留原播放器的音频、控件和进度条。

## 安装和使用

1. 从仓库下载 `web-vfg-*-windows-x64.zip`，完整解压到固定目录。
2. 双击 `Install-Web-VFG.cmd`，阅读包内的 NVIDIA 许可条款，同意后输入 `ACCEPT`，完成本机后台注册。安装包自带插帧运行库，支持离线安装，无需 Python。
3. 打开 Chrome 扩展管理页（`chrome://extensions`），开启「开发者模式」，点击「加载已解压的扩展程序」，选择包内的 `chrome-extension` 文件夹。
4. 刷新视频页并以 1× 播放。在 Web VFG 弹窗点击「增强当前视频」或「自动检测并增强」，按提示允许站点访问。若弹窗显示「授权检测嵌入视频」，点击并确认对嵌入播放器站点的授权。

Chrome 会按需启动本机后台。扩展会记住已启用的网站、自动增强开关、开启阈值和性能统计设置。点击「关闭并恢复原视频」可恢复原画面，并关闭自动增强。

## 使用条件

- **系统和浏览器：** Windows x64、Chrome 148 或更新版本。
- **显卡和驱动：** Ada Lovelace 或 Blackwell 架构的 NVIDIA GPU（如 GeForce RTX 40 / 50 系列），以及兼容 Maxine VFG 和 NVENC 无损 HEVC 的驱动。[NVIDIA VFG 硬件要求](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html#hardware-requirements)
- **视频：** Chrome 可读取的非 DRM SDR 视频，以 1× 播放。已在 YouTube 1440p30 和本地 SDR 样片上验证；能否增强取决于当前视频轨道、站点和硬件。
- **开启阈值：** 源分辨率可选 720P、1080P、1440P、2160P；源帧率可选 24、30、45、60 FPS。默认上限为 **1440P / 45 FPS**，包含边界。这些是源视频的筛选阈值，不是性能保证；超出阈值或无法增强时仍可播放原视频。

扩展在 Chrome 允许时直连本机后台，否则自动使用扩展中继。若 Chrome 无法读取跨域视频，扩展会用播放器当前选中的媒体地址尝试 CORS 兼容；站点不允许时恢复原播放方式。

## 测试截图

本地 1080p30 SDR 样片开启插帧后，原播放器的控件仍然可用。左上角的性能面板显示输入帧率、页面帧回调速率和各阶段的近 5 秒 P95 延迟。帧回调速率不等于屏幕实际显示帧率。

![本地 1080p30 样片开启 Web VFG，左上角显示 30 FPS 输入和约 60 FPS 页面帧回调](docs/images/vfg-playback.png)

扩展弹窗显示默认开启阈值和当前增强状态，可调整阈值、切换性能统计或恢复原视频。

![Web VFG 弹窗显示已就绪，源分辨率上限为 1440P，源帧率上限为 45 FPS](docs/images/extension-popup.png)

[升级与卸载](docs/windows-package.md) · [项目设计与源码构建](docs/web-vfg-design.md)
