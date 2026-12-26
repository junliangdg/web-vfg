# Web VFG Windows x64 Installation Guide

**English** · [简体中文](README.zh-CN.md)

## Install and use Web VFG

1. Extract the entire ZIP to a folder you plan to keep, then run `Install-Web-VFG.cmd`. Review the NVIDIA Software License Agreement and the Product-Specific Terms for NVIDIA AI Products in `build/sdk-cache/nvvfx/licenses`. If you agree, enter `ACCEPT`. The package includes the VFG runtime for offline installation and registers the native host for the current Windows user.
2. Open `chrome://extensions`, turn on **Developer mode**, and select **Load unpacked**. Choose the `chrome-extension` folder from the extracted package.
3. Refresh the video page and play at 1× speed. Open the Web VFG popup and turn on **Automatic enhancement**. If **Playback** shows **Enable on this site**, **Allow local connection**, or **Allow embedded video detection**, follow the prompt.
4. Turn off **Automatic enhancement** to restore the original picture.

Web VFG requires Windows x64, Chrome 148 or later with HEVC decoding via WebCodecs and MediaStreamTrackGenerator support, and an NVIDIA Ada Lovelace or Blackwell GPU, such as a GeForce RTX 40 or 50 series. Use an NVIDIA driver that supports CUDA 12.8 PTX JIT compilation, Maxine VFX frame generation and lossless HEVC encoding with NVENC. [NVIDIA hardware requirements](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html#hardware-requirements)

Installation and playback require no Python. Web VFG works with SDR videos that Chrome can read and that play without DRM. The default source limits are 1440p and 45 FPS, including those values. Adjust them in the popup. Enhancement plays in the original webpage with its audio and player controls. Chrome starts the native host when needed.

Web VFG is provided as is under the MIT License. See `LICENSE` in the extracted package. Bundled third-party components are governed by their own license terms.

## Upgrade

Turn off enhancement and close Chrome. Extract the new package to the same installation folder, run `Install-Web-VFG.cmd` again, and reload the extension. Keeping the same Chrome profile and extension folder preserves your settings.

## Uninstall

Remove Web VFG from `chrome://extensions`, then run this command from the installation folder to unregister the native host. You can then delete the extracted folder.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\runtime\install-native-host.ps1 -Uninstall
```
