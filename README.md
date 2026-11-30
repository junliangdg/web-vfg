# Web VFG · 网页视频插帧

Web VFG 是 Windows 上基于 NVIDIA RTX 的 Chrome 网页视频实时插帧扩展。支持的视频以源帧率的两倍为目标，例如 30 FPS 插帧到 60 FPS。增强画面在原网页内播放，保留原播放器的音频、控件和进度条。

## 安装和使用

1. 从仓库的 Releases 下载 Windows x64 ZIP，完整解压到固定目录。
2. 双击 `Install-Web-VFG.cmd`，阅读并接受包内的 NVIDIA 许可条款，完成本机后台注册。安装包已包含插帧运行库，可以离线安装。
3. 在打开的 Chrome 扩展管理页开启「开发者模式」，点「加载已解压的扩展程序」，选择包内的 `chrome-extension` 文件夹。
4. 刷新视频页，以 1× 播放，在 Web VFG 弹窗点「增强当前视频」或「自动检测并增强」，并允许该站点权限。点击「关闭并恢复原视频」可随时恢复。

扩展会记住所启用的网站、自动增强开关和性能统计设置。完成安装后，Chrome 会按需启动本机后台。安装和播放无需 Python。

## 使用条件

- Windows x64 和 Chrome 148 或更新版本。
- NVIDIA Maxine VFX 插帧（VFG）需要 Ada Lovelace 或 Blackwell 架构的 GPU，对应 GeForce RTX 40 系列和 RTX 50 系列。请使用兼容 VFG 和 NVENC 无损 HEVC 的 NVIDIA 驱动。[NVIDIA VFG 硬件要求](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html#hardware-requirements)
- 视频需为浏览器可读取的非 DRM SDR 视频。扩展弹窗可设置开启阈值，源分辨率可选 720P、1080P、1440P、2160P，源帧率可选 24、30、45、60 FPS。默认 1440P、45 FPS，包含边界。超出上限或暂时无法增强时仍可播放原视频。

扩展会自动识别嵌入播放器。弹窗显示「授权检测嵌入视频」时，点击并确认 Chrome 提示即可。对于 Chrome 拒绝读取的跨域视频，扩展会用原播放器当前选中的地址尝试 CORS 兼容并恢复进度。服务器允许后，下次会尽量在加载前启用兼容。失败时会恢复原来的加载方式和播放。

## 测试截图

本地 1080p30 SDR 样片开启插帧后，页面仍保留原播放器的控件。画面左上角显示 Chrome 页面帧回调和各阶段延迟。

![Chrome 播放本地测试样片，左上角显示 VFG 和 HEVC 的实时统计](docs/images/vfg-playback.png)

扩展弹窗显示增强状态，可开关性能统计或恢复原视频。

![扩展弹窗显示实时 VFG 无损 HEVC 回显已就绪](docs/images/extension-popup.png)

[升级和卸载](docs/windows-package.md) · [项目设计](docs/web-vfg-design.md)
