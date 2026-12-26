# Web VFG 构建与发布

## 从源码构建

CMake 配置自动准备编译所需的 Boost 1.89 和固定版本的 `nvEncodeAPI.h`，并将下载缓存于 `build/sdk-cache`。已有本地 SDK 时，可用 `BOOST_ROOT` 或 `NVENC_ROOT` 指定路径。NVENC 会在指定 SDK 的 `include` 和 `Interface` 中查找头文件，找不到时使用仓库的固定版本。发行构建共用同一份固定版本头文件。

构建 Worker 时，CMake 校验并解压 NVIDIA NVRTC 12.8.93。离线构建需提前将 `nvidia_cuda_nvrtc_cu12-12.8.93-py3-none-win_amd64.whl` 放到 `build/sdk-cache`。构建工具把 `src/cuda_color.cu` 编译成 `compute_89` PTX 并嵌入 Worker。源码变化会触发重新生成。编译时无需 GPU、CUDA Toolkit 或 Python。运行时由 NVIDIA 驱动即时编译 CUDA 12.8 PTX，ZIP 只携带运行所需的库和许可。[构建依赖](../cmake/PrepareNvrtc.cmake) · [转色编译工具](../tools/compile-color.cpp)

Host、Worker 和工具使用 C++20 标准入口 `main`。帧协议、CUDA 转色、VFG 和 NVENC 通过平台接口访问系统。Windows 的参数转码、动态库加载、二进制管道、命名映射和子进程生命周期由 `src/platform/` 实现。当前构建和安装面向 Windows x64 / MSVC。内部协议为 VFGB，升级和回滚时请整套替换 Host、Worker 和扩展。版本不匹配时初始化失败，页面恢复原视频。[平台接口](../src/platform.h) · [内部协议](../src/frame_ipc.h)

`vfg-frames` 目标同时编译 Worker 入口和 CUDA 流水线，负责生成并嵌入转色 PTX。分阶段计时与像素导出在这个目标配置，独立 NVENC 探针继续复用同一编码器实现。Native Host 通过共享槽和 IPC 与 Worker 协作。[CMake 目标](../CMakeLists.txt)

默认开发构建使用 CMake 下载并校验固定版本的 NVIDIA 官方 wheel，再提取 VFX 运行库和许可文件。已有完整运行库时直接复用。离线时可将原名 wheel 放入 `build/sdk-cache`，也可用 `cmake -D "VFX_WHEEL=<wheel路径>" -P cmake/PrepareVfx.cmake` 指定预先取得的副本。`cmake -D VFX_CACHE_ONLY=ON -P cmake/PrepareVfx.cmake` 只准备缓存。只编译时可在配置中指定 `-DWEBVFG_PREPARE_VFX_RUNTIME=OFF`，跳过运行库准备。

[开发预设](../CMakePresets.json)使用本机 Visual Studio 的 x64 工具链，Debug 和 Release 共用 `build/native-player`。注册脚本默认使用 Release 产物。个人 SDK 路径可通过继承 `windows-dev` 的 `CMakeUserPresets.json` 预设设置。

```powershell
cmake --preset windows-dev
cmake --build --preset windows-release
pwsh -NoProfile -File tools/install-native-host.ps1
```

从源码开发时，在 Chrome 加载 `build/native-player/chrome-extension`。之后修改扩展或调整版本号，运行 `cmake --build --preset windows-release`，再在 Chrome 重新加载扩展。已解压的发行包使用包内的 `chrome-extension`。

使用 clangd 时，在可识别 Ninja 的 Visual Studio x64 开发者 PowerShell 中运行 `cmake --preset windows-clangd`。它在 `build/clangd` 生成编译数据库，仓库的 [clangd 配置](../.clangd) 从这里读取实际编译参数。指定了自定义 SDK 路径时，生成编译数据库也使用相同路径。只运行配置命令时，CMake 只准备编译依赖。

## 安装包与发布

产品版本只在 [CMakeLists.txt](../CMakeLists.txt) 的 `project(web_vfg VERSION …)` 中定义。发布补丁版时将第三段加 1。CMake 生成扩展清单和两个原生可执行文件的 Windows 版本信息。打包脚本核对两者并用同一版本命名 ZIP，CI 要求发布标签为 `v` 加该版本。

Windows CI 仅由 `v*` 标签推送触发。推送新标签时，CI 构建并检查两个本机可执行文件和 Chrome 扩展，校验通过后上传 ZIP 与 SHA-256 并发布 GitHub Release。打包与开发构建使用同一个 CMake 脚本准备固定版本的 NVIDIA 官方 wheel。发行 ZIP 包含 VFG 原生接口、VFG 功能、CUDA 运行时、图像库、`nvngxruntime.dll`、许可文件和两套扩展语言资源。安装入口离线注册本机后台。[打包回归](verification.md#验收与回归)

本地和 CI 都由 [打包脚本](../tools/package-windows.ps1) 在写入发行目录前检查 ZIP。两个程序与三个 VC++ DLL 位于 `build/native-player/Release`，五个 NVIDIA DLL 位于 `build/sdk-cache/nvvfx/libs`。任何一项缺失或为空时打包失败，补齐依赖后重新打包。目标机的 NVIDIA 显卡驱动提供 `nvcuda.dll`、PTX 即时编译器和 `nvEncodeAPI64.dll`。用户无需安装 CUDA Toolkit。

Windows 发行 ZIP 根目录包含与仓库相同的 Web VFG MIT [许可证](../LICENSE)。随附的第三方组件适用各自的许可条款。打包脚本发现项目许可证缺失或为空时会停止生成发行包，补齐许可证后重新运行打包。

NVRTC 使用构建机本地缓存。标签构建在打包前查找 Boost 源码归档、NVENC 头文件和获准再分发的 NVIDIA VFX wheel 缓存。GitHub Actions 的标签缓存可以在同一标签重跑时复用，各标签分别保存缓存。遇到缓存缺失或文件校验失败时，CMake 从官方来源下载并校验 SHA-256。[GitHub Actions 缓存范围](https://docs.github.com/en/actions/writing-workflows/choosing-what-your-workflow-does/caching-dependencies-to-speed-up-workflows#restrictions-for-accessing-a-cache)

当前 ZIP 通过开发者模式加载扩展，安装入口为当前用户注册本机后台。商店分发仍需为扩展 ID 注册本机组件。[安装指南](windows-package/README.zh-CN.md) · [Chrome 扩展分发](https://developer.chrome.com/docs/extensions/how-to/distribute) · [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)

确认发行方对具体版本的 NVIDIA VFG 运行库具备再分发权限后，在推送标签前将 GitHub Actions 仓库变量 `WEBVFG_VFX_REDISTRIBUTION` 设为 `true`。该变量启用 NVIDIA wheel 的 Actions 缓存，并允许 Windows CI 上传 ZIP 和 SHA-256。缺少该设置时，标签构建仍可执行，发布任务会报错并提示所需设置。设置变量后重新运行该标签的所有任务，让构建任务上传产物。固定版本 wheel 内附的协议可参阅下列条款。[Windows CI](../.github/workflows/windows.yml) · [NVIDIA 软件许可协议](https://www.nvidia.com/content/dam/en-zz/Solutions/license-agreements/enterprise-software/NVIDIA-Software-License-Agreement-2025.05.05.pdf) · [NVIDIA AI 产品专用条款](https://www.nvidia.com/content/dam/en-zz/Solutions/license-agreements/enterprise-software/product-specific-terms-for-nvidia-ai-products-5may2025.pdf)

用 x64 MSVC、CMake 和 PowerShell 可在本地执行 `pwsh -NoProfile -File tools/package-windows.ps1`，输出到 `build/releases`。

## 历史构建与发布验证

### 实验工具清理复核

扩展和现存工具的 JavaScript 语法检查、两项 CI Node 回归、生成轨调度、30 分钟虚拟时钟、4K 读回、显示映射及原生分片检查通过。独立 Release Host 通过 1440p 和 4K 会话的前后 seek、排队重配、暂停下行和单路断开后重启。4K 短缺口两组各 9 张生成帧，编码前后及从每个 IDR 重启解码均逐字节一致。

`windows-dev` 配置和 `windows-release` 构建通过。从空目录构建的 0.7.2 离线 ZIP 通过版本、运行时、内容和 SHA-256 校验。未运行远程标签流水线或重新采集 Chrome 实播。

### CI 标签发布验证记录

- 2026-12-08，本地解析工作流并核对仅匹配 `v*` 标签推送、Windows 打包与校验、产物交接、Release 发布权限及缺少再分发设置时的报错。对现有 0.6.13 验证包运行 CI 校验步骤，`v0.6.13` 通过，`v0.6.12` 因标签与包版本不符而失败。两项 Node.js 回归和 `git diff --check` 通过。GitHub Actions 触发和在线发布未实跑。

### CI 依赖缓存验证记录

- 2026-12-08，在本地 Windows 以 MSVC 19.52 和 CMake 4.3.1 模拟标签构建，只恢复 Boost 源码归档、NVENC 头文件和 NVIDIA VFX wheel，并使用不可用的 HTTPS 代理阻断上游下载。0.6.13 Windows ZIP 生成成功，原生可执行文件、VFX 运行库、Boost 许可、扩展清单和配套 SHA-256 均通过检查。三项缓存准备命令及 `windows-dev` 配置和 Release 构建通过。
- 工作流 YAML、预热触发条件、恢复与保存路径、标签构建条件及 wheel 再分发开关通过静态检查。空 NVENC 缓存按预期尝试下载，并在网络失败后清理临时文件。两项 Node.js 回归均通过。GitHub Actions 实际缓存恢复和发布未运行。

### 发行包许可证验证记录

- 2026-12-08，本地使用 `tools/package-windows.ps1` 在独立目录构建并生成 0.6.12 验证包。ZIP 根目录的 `LICENSE` 与仓库文件逐字节一致，Boost 和 NVIDIA 许可文件及两份安装指南均在包内，ZIP 完整性和配套 SHA-256 校验通过。

### 开发依赖验证记录

- 在独立构建目录中实测 CMake 首次自动下载并校验 NVENC 头文件及 NVIDIA wheel，随后成功提取运行库。已有缓存时，验证无网络配置、缺失 DLL 的离线补齐和自定义 `NVENC_ROOT`。
- 本地 `windows-dev` 配置、Release 构建、`windows-clangd`、纯编译模式及发行打包均通过。迁移到纯 CMake 后，在 `PATH` 无 Python 的环境重新验证了离线 Release 构建、单文件补齐和发行打包。发行 ZIP 含完整的 5 个 DLL、5 份许可相关文件及两套扩展语言资源。RTX 实播未测。
