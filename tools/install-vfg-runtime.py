import argparse
import hashlib
from pathlib import Path
import shutil
import tempfile
from urllib.request import urlopen
from zipfile import ZipFile


WHEEL = "nvidia_vfx-0.2.0.0-cp312-abi3-win_amd64.whl"
SHA256 = "cebaa12411f7e22b39293205c5c4d07b8073d14ca1e0e7727ee4375207a36445"
SDK_CACHE = Path(__file__).resolve().parents[1] / "build/sdk-cache"
DLLS = (
    "cudart64_12.dll", "NVCVImage.dll", "NVVideoEffects.dll", "nvVFXVideoFrameGeneration.dll",
    "nvngxruntime.dll",
)
LICENSES = (
    "NVIDIA-Software-License-Agreement-2025.05.05.pdf",
    "product-specific-terms-for-nvidia-ai-products-2025.05.05.pdf",
    "NVIDIA-Open-Model-License-Agreements-24-10-2025.pdf",
    "THIRD_PARTY.md",
    "ThirdPartyLicenses_VFX_SDK.txt",
)
LICENSE_PREFIX = "nvidia_vfx-0.2.0.0.dist-info/licenses/packaging"


def verified(wheel):
    with wheel.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest() == SHA256


def cached_wheel():
    wheel = SDK_CACHE / WHEEL
    if wheel.is_file() and verified(wheel):
        return wheel
    SDK_CACHE.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="webvfg-vfx-", dir=SDK_CACHE) as temp:
        download = Path(temp) / WHEEL
        print(f"Downloading {WHEEL} from NVIDIA...", flush=True)
        with urlopen(f"https://pypi.nvidia.com/nvidia-vfx/{WHEEL}", timeout=60) as source, download.open("wb") as target:
            shutil.copyfileobj(source, target)
        if not verified(download):
            raise ValueError(f"SHA-256 mismatch for {WHEEL}")
        download.replace(wheel)
    return wheel


def install(destination, wheel):
    if wheel is None:
        wheel = cached_wheel()
    elif not verified(wheel):
        raise ValueError(f"SHA-256 mismatch for {wheel}")

    root = destination.parent
    root.mkdir(parents=True, exist_ok=True)
    files = {f"nvvfx/libs/{name}": destination / name for name in DLLS}
    files.update({f"{LICENSE_PREFIX}/{name}": root / "licenses" / name for name in LICENSES})
    with tempfile.TemporaryDirectory(prefix="webvfg-vfx-", dir=root) as temp, ZipFile(wheel) as archive:
        archive.extractall(temp, files)
        for member, target in files.items():
            target.parent.mkdir(exist_ok=True)
            (Path(temp) / member).replace(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Prepare the verified NVIDIA VFG runtime for development or packaging.")
    parser.add_argument("destination", type=Path, nargs="?", default=SDK_CACHE / "nvvfx/libs")
    parser.add_argument("--wheel", type=Path)
    parser.add_argument("--cache-only", action="store_true", help="Cache the verified NVIDIA wheel without extracting it.")
    args = parser.parse_args()
    if args.cache_only:
        cached_wheel()
    else:
        install(args.destination, args.wheel)
