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
- 视频需为浏览器可读取的非 DRM SDR 视频。源视频上限为 2560×1440、45 FPS，包含边界。超出上限或暂时无法增强时仍可播放原视频。

[升级和卸载](docs/windows-package.md) · [项目设计](docs/web-vfg-design.md)
