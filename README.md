# Web VFG

**English** · [简体中文](README.zh-CN.md)

Web VFG adds real-time frame interpolation to web videos in Chrome on Windows.

## Highlights

- **Local RTX frame interpolation.** An NVIDIA RTX GPU generates intermediate frames on your PC, targeting twice the source frame rate, such as 30 → 60 FPS.
- **Lossless HEVC encoding.** NVENC encodes only the generated frames. Chrome combines them with the original frames on a local video track. The HEVC encode and decode preserve the NV12 pixel values supplied to the encoder.
- **NVIDIA RTX Video.** RTX Video HDR and Super Resolution (VSR) have not been verified on the generated track. [NVIDIA RTX Video features](https://www.nvidia.com/en-us/geforce/news/nvidia-app-beta-update-rtx-vsr-hdr-controls-and-more/)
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

Use **Source limits** to set the maximum source resolution and frame rate. The defaults are **1440p** and **45 FPS**. Web VFG remembers enabled sites and your settings.

Under **Video stats**, select **Compact FPS**. A reading of `60 → 120 FPS · Compositor` means the source runs at about 60 FPS and the enhanced video submits about 120 frames per second to Chrome’s compositor. When frame numbers are unreliable, the right side shows the valid callback rate and says `Callbacks`. Neither rate confirms what reached the screen. **Detailed diagnostics** shows both rates, browser drops and missed callbacks separately.

## Screenshots

Frame interpolation on a 1080p30 sample with detailed diagnostics and the original player controls visible.

![Web VFG showing detailed diagnostics over a 1080p video](docs/images/vfg-playback.png)

The extension popup in Simplified Chinese. The interface follows Chrome's display language, with English as the fallback.

![Web VFG popup with source limits, the video stats selector, and enhancement controls](docs/images/extension-popup.png)

[Upgrade and uninstall](docs/windows-package/README.md) · [Build from source (Chinese)](docs/development.md#从源码构建) · [Technical documentation (Chinese)](docs/web-vfg-design.md)
