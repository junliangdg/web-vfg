# Web VFG

**English** · [简体中文](README.zh-CN.md)

Web VFG adds real-time frame interpolation to web videos in Chrome on Windows.

## Highlights

- **Local RTX frame interpolation.** An NVIDIA RTX GPU generates intermediate frames on your PC, targeting twice the source frame rate, such as 30 → 60 FPS.
- **Lossless HEVC encoding.** NVENC encodes only the generated frames. Chrome combines them with the original frames on a local video track. The HEVC encode and decode preserve the NV12 pixel values supplied to the encoder.
- **NVIDIA RTX Video compatibility.** Web VFG frame interpolation can be used alongside RTX Video HDR and RTX Video Super Resolution (VSR).
- **Original player and controls.** Audio, controls, and the playback timeline stay with the original player. The original picture keeps playing whenever enhancement is unavailable.

## Requirements

- Windows x64 and Chrome 148 or later with HEVC decoding via WebCodecs and MediaStreamTrackGenerator support.
- An NVIDIA Ada Lovelace or Blackwell GPU, such as a GeForce RTX 40 or 50 series, with a compatible driver. [NVIDIA hardware requirements](https://docs.nvidia.com/maxine/vfx/latest/Filters/VideoFrameGeneration.html#hardware-requirements)
- SDR video that Chrome can read, played at 1× speed and without DRM. Compatibility depends on the site and video.

## Install

1. Download `web-vfg-*-windows-x64.zip` and extract the entire archive to a folder you plan to keep. [GitHub Releases](https://github.com/junliangdg/web-vfg/releases)
2. Run `Install-Web-VFG.cmd`. Review the bundled NVIDIA license terms and enter `ACCEPT` if you agree. The package includes the runtime for offline installation.
3. Open `chrome://extensions`, turn on **Developer mode**, and click **Load unpacked**. Select the extracted `chrome-extension` folder.

## Use Web VFG

1. Refresh the video page and start playback at **1×** speed.
2. Open the Web VFG popup and turn on **Automatic enhancement**. If playback status shows **Enable on this site**, **Allow local connection**, or **Allow embedded video detection**, follow that prompt.
3. Turn off **Automatic enhancement** to restore the original picture.

Under **Source limits**, the defaults are **1440p** and **45 FPS**. To interpolate 4K video, set **Max source resolution** to **2160p**. Web VFG remembers enabled sites and your settings.

Under **Video stats**, **Compact FPS** shows the source and enhanced rates, for example `30 → 60 FPS`. The enhanced rate uses Chrome compositor submissions when frame numbers are reliable and valid callbacks otherwise. **Detailed diagnostics** identifies the rate used and reports browser drops and missed callbacks. Actual display FPS requires a separate measurement.

To enable RTX Video HDR or VSR, open **System → Video** in the NVIDIA app. RTX Video HDR enhances SDR video and requires an HDR10-compatible display with Windows HDR enabled. [NVIDIA RTX Video setup and requirements](https://nvidia.custhelp.com/app/answers/detail/a_id/5448)

## Screenshots

4K (3840 × 2160) playback with frame interpolation enabled. Detailed diagnostics show a 30 FPS source and 60 FPS submitted to Chrome’s compositor. The original player controls are visible at the bottom.

![Web VFG detailed diagnostics showing a 4K30 source and 60 FPS compositor submissions](docs/images/vfg-playback.png)

The extension popup in English. The interface follows Chrome's display language, with English as the fallback.

![Web VFG popup with source limits, the video stats selector, and enhancement controls](docs/images/extension-popup.png)

[Upgrade and uninstall](docs/windows-package/README.md) · [Build from source (Chinese)](docs/development.md#从源码构建) · [Technical documentation (Chinese)](docs/web-vfg-design.md)
