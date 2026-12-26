# Web VFG Windows x64 安装指南

[English](README.md) · **简体中文**

## 安装和使用

1. 将 ZIP 完整解压到固定目录，双击 `Install-Web-VFG.cmd`。按提示打开包内 `build/sdk-cache/nvvfx/licenses` 中的 NVIDIA 许可协议和 AI 产品专用条款，接受时输入 `ACCEPT`。插帧运行库随包提供，安装可离线完成。本机后台为当前 Windows 用户注册。
2. 在 Chrome 的 `chrome://extensions` 页面开启「开发者模式」，点击「加载已解压的扩展程序」，选择包内的 `chrome-extension` 文件夹。
3. 刷新视频页，以 1× 播放。打开 Web VFG 弹窗，开启「自动增强」。如果「播放状态」显示「在此站点启用」、「允许本机连接」或「授权检测嵌入视频」，按相应提示操作。
4. 关闭「自动增强」即可恢复原画面。

需要 Windows x64、支持 WebCodecs HEVC 解码与 MediaStreamTrackGenerator 的 Chrome 148 或更新版本，以及 Ada Lovelace 或 Blackwell 架构的 NVIDIA GPU，对应 GeForce RTX 40 系列和 RTX 50 系列。请使用支持 CUDA 12.8 PTX 即时编译、NVIDIA Maxine VFX 插帧（VFG）和 NVENC 无损 HEVC 的 NVIDIA 驱动。[NVIDIA VFG 硬件要求](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html#hardware-requirements)

安装和播放无需 Python。支持浏览器能读取的非 DRM SDR 视频。扩展弹窗可设置源分辨率和源帧率上限，默认 1440P、45 FPS，包含边界。符合条件时，扩展在原网页内插帧，保留原播放器音频和控件。Chrome 会按需启动本机后台。

Web VFG 根据 MIT 许可证按现状提供，完整条款见包内 `LICENSE`。随包附带的第三方组件适用各自的许可条款。

## 升级

升级前先关闭增强和 Chrome。将新包解压到原安装位置，再双击安装入口并重载扩展。使用同一个 Chrome 配置和扩展位置可保留设置。

## 卸载

卸载时先在 Chrome 扩展管理页移除扩展，再从安装目录注销本机后台。随后可删除解压目录。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\runtime\install-native-host.ps1 -Uninstall
```
