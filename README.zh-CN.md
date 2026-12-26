# Web VFG · 网页视频插帧

[English](README.md) · **简体中文**

Web VFG 为 Windows 上的 Chrome 网页视频提供实时插帧。

## 亮点

- **RTX 本地实时插帧。** 用 NVIDIA RTX 显卡在本机生成中间帧，以源帧率的两倍为目标，例如 30 → 60 FPS。
- **无损 HEVC 编码。** NVENC 仅编码回传生成帧，Chrome 在本地将其与原帧交替写入视频轨。编解码往返保留编码器输入的 NV12 像素值。
- **兼容 NVIDIA RTX Video 增强。** Web VFG 插帧可搭配 RTX Video HDR 和 RTX Video Super Resolution（VSR）使用。
- **保留原播放器。** 音频、控件和进度条继续由原播放器提供。无法增强时，原视频继续播放。

## 使用条件

- Windows x64 和 Chrome 148 或更新版本，需要支持 WebCodecs HEVC 解码和 MediaStreamTrackGenerator。
- Ada Lovelace 或 Blackwell 架构的 NVIDIA 显卡，例如 GeForce RTX 40 或 50 系列，以及兼容驱动。[NVIDIA 硬件要求](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html#hardware-requirements)
- Chrome 可读取、以 1× 播放的非 DRM SDR 视频。兼容性取决于网站和视频。

## 安装

1. 下载 `web-vfg-*-windows-x64.zip`，完整解压到准备长期保留的目录。[GitHub 发行页](https://github.com/junliangdg/web-vfg/releases)
2. 双击 `Install-Web-VFG.cmd`。阅读包内的 NVIDIA 许可条款，同意后输入 `ACCEPT`。安装包自带运行库，可离线安装。
3. 打开 `chrome://extensions`，开启**开发者模式**，点击**加载已解压的扩展程序**，选择解压后的 `chrome-extension` 文件夹。

## 开始使用

1. 刷新视频页，以 **1×** 速度播放。
2. 打开 Web VFG 弹窗，开启**自动增强**。如果播放状态显示**在此站点启用**、**允许本机连接**或**授权检测嵌入视频**，按相应提示操作。
3. 关闭**自动增强**即可恢复原画面。

**源视频限制**默认为 **1440p** 和 **45 FPS**。要对 4K 视频插帧，请把**源分辨率上限**调到 **2160p**。Web VFG 会记住已启用的网站和设置。

在**视频统计**中，**简洁帧率**会显示源帧率和增强帧率，例如 `30 → 60 FPS`。增强帧率优先采用 Chrome 合成提交速率，呈现序号不可靠时采用有效回调速率。**详细调试**会标明采用的口径，并列出浏览器丢帧和回调漏采。屏幕实显帧率需要单独测量。

在 NVIDIA app 的**系统 → 视频**中可开启 RTX Video HDR 或 VSR。RTX Video HDR 用于增强 SDR 视频，需要支持 HDR10 的显示器，并在 Windows 中开启 HDR。[NVIDIA RTX Video 设置与要求](https://nvidia.custhelp.com/app/answers/detail/a_id/5448)

## 截图

4K（3840 × 2160）视频开启插帧后的实播截图。详细调试显示源视频为 30 FPS，增强画面每秒向 Chrome 合成器提交 60 帧。底部为原播放器控件。

![Web VFG 详细调试显示 4K30 源视频和 60 FPS 合成提交](docs/images/vfg-playback.png)

下图为英文弹窗。扩展跟随 Chrome 界面语言，未支持的语言会回退到英文。

![Web VFG 英文弹窗中的自动增强、源视频限制和视频统计](docs/images/extension-popup.png)

[升级与卸载](docs/windows-package/README.zh-CN.md) · [从源码构建](docs/development.md#从源码构建) · [技术文档](docs/web-vfg-design.md)
