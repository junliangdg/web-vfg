# Web VFG · 网页视频插帧

[English](README.md) · **简体中文**

Web VFG 为 Windows 上的 Chrome 网页视频提供实时插帧。它用 NVIDIA RTX 显卡在本机生成中间帧，以源帧率的两倍为目标，例如 30 → 60 FPS。增强画面在原播放器中播放，保留音频、控件和进度条。

## 使用条件

- Windows x64 和 Chrome 148 或更新版本。
- Ada Lovelace 或 Blackwell 架构的 NVIDIA 显卡，例如 GeForce RTX 40 或 50 系列，以及兼容驱动。[NVIDIA 硬件要求](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html#hardware-requirements)
- Chrome 可读取、以 1× 播放的非 DRM SDR 视频。兼容性取决于网站和视频。

## 安装

1. 下载 `web-vfg-*-windows-x64.zip`，完整解压到准备长期保留的目录。[GitHub 发行页](https://github.com/junliangdg/web-vfg/releases)
2. 双击 `Install-Web-VFG.cmd`。阅读包内的 NVIDIA 许可条款，同意后输入 `ACCEPT`。安装包自带运行库，可离线安装。
3. 打开 `chrome://extensions`，开启**开发者模式**，点击**加载已解压的扩展程序**，选择解压后的 `chrome-extension` 文件夹。

## 开始使用

1. 刷新视频页，以 **1×** 速度播放。
2. 打开 Web VFG 弹窗，点击**增强当前视频**或**自动检测并增强**。如果 Chrome 询问是否允许网站访问此设备，请选择允许。如果弹窗显示**授权检测嵌入视频**，点击并授权访问嵌入播放器所在的网站。
3. 点击**关闭并恢复原视频**，可恢复原画面并关闭自动增强。

在**开启阈值**中可以设置源分辨率和源帧率的上限，默认为 **1440p** 和 **45 FPS**。Web VFG 会记住已启用的网站和设置。无法增强时，原视频继续播放。

在**视频统计**中选择**简洁帧率**。`60 → 120 FPS · 合成` 表示源视频约 60 FPS，增强视频每秒向 Chrome 合成器提交约 120 帧。序号不可靠时右侧改为有效回调速率，标注「回调」。两种读数都不能确认屏幕实显帧率。**详细调试**可同时查看这两项速率、浏览器丢帧和回调漏采。

## 截图

本地 1080p30 样片开启插帧后，画面显示详细调试统计，原播放器的控件仍然可用。

![Web VFG 在 1080p 视频上显示详细调试统计](docs/images/vfg-playback.png)

下图是简体中文弹窗。扩展跟随 Chrome 界面语言，其他未支持的语言使用英文。

![Web VFG 弹窗中的开启阈值、视频统计选择器及增强控件](docs/images/extension-popup.png)

[升级与卸载](docs/windows-package/README.zh-CN.md) · [从源码构建](docs/development.md#从源码构建) · [技术文档](docs/web-vfg-design.md)
