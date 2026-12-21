cmake_minimum_required(VERSION 3.24)

get_filename_component(cache_dir "${CMAKE_CURRENT_LIST_DIR}/../build/sdk-cache" ABSOLUTE)
set(wheel_name nvidia_cuda_nvrtc_cu12-12.8.93-py3-none-win_amd64.whl)
set(wheel "${cache_dir}/${wheel_name}")
set(expected 7a4b6b2904850fe78e0bd179c4b655c404d4bb799ef03ddc60804247099ae909)
file(MAKE_DIRECTORY "${cache_dir}")
file(LOCK "${cache_dir}/nvrtc.lock" TIMEOUT 600)
if(EXISTS "${wheel}")
    file(SHA256 "${wheel}" actual)
endif()
if(NOT actual STREQUAL expected)
    message(STATUS "Downloading the NVIDIA NVRTC build tool")
    file(DOWNLOAD "https://files.pythonhosted.org/packages/45/51/52a3d84baa2136cc8df15500ad731d74d3a1114d4c123e043cb608d4a32b/${wheel_name}"
        "${wheel}.part" EXPECTED_HASH "SHA256=${expected}" TLS_VERIFY ON TIMEOUT 600 INACTIVITY_TIMEOUT 90)
    file(RENAME "${wheel}.part" "${wheel}")
endif()
file(ARCHIVE_EXTRACT INPUT "${wheel}" DESTINATION "${NVRTC_DIR}" PATTERNS
    nvidia/cuda_nvrtc/bin/nvrtc64_120_0.dll nvidia/cuda_nvrtc/bin/nvrtc-builtins64_128.dll)
# Wheel entries carry upstream timestamps. Mark both outputs current for incremental builds.
file(TOUCH_NOCREATE "${NVRTC_DIR}/nvidia/cuda_nvrtc/bin/nvrtc64_120_0.dll"
                    "${NVRTC_DIR}/nvidia/cuda_nvrtc/bin/nvrtc-builtins64_128.dll")
