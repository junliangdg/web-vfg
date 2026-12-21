#include "platform.h"

#include <boost/nowide/args.hpp>
#include <windows.h>
#include <fcntl.h>
#include <io.h>

#include <stdexcept>
#include <system_error>

namespace platform {
std::filesystem::path argumentPath(int argc, char** argv, int index) {
    boost::nowide::args unicode(argc, argv);
    if (index >= argc) throw std::runtime_error("Missing path argument.");
    const std::string_view text(argv[index]);
    return std::u8string(text.begin(), text.end());
}

std::filesystem::path environmentPath(const char* name) {
    const std::string_view key(name);
    const std::wstring wide(key.begin(), key.end());
    std::wstring value(32768, L'\0');
    const auto length = GetEnvironmentVariableW(wide.c_str(), value.data(), static_cast<DWORD>(value.size()));
    if (length >= value.size()) throw std::runtime_error("Environment path is too long.");
    value.resize(length);
    return value;
}

std::filesystem::path executablePath() {
    std::wstring path(32768, L'\0');
    const auto length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
    if (!length || length >= path.size()) throw std::runtime_error("Cannot locate native executable.");
    path.resize(length);
    return path;
}

void binaryStdio() {
    if (_setmode(_fileno(stdin), _O_BINARY) == -1 || _setmode(_fileno(stdout), _O_BINARY) == -1)
        throw std::runtime_error("Cannot switch native pipes to binary mode.");
}

std::FILE* takeWorkerOutput() {
    // Keep SDK messages off the IPC pipe, including writes through the CRT's stdout.
    binaryStdio();
    const int pipe = _dup(_fileno(stdout));
    if (pipe < 0) throw std::runtime_error("Cannot duplicate worker pipe.");
    if (_dup2(_fileno(stderr), _fileno(stdout)) == 0 && SetStdHandle(STD_OUTPUT_HANDLE, GetStdHandle(STD_ERROR_HANDLE))) {
        if (auto* output = _fdopen(pipe, "wb")) return output;
    }
    _close(pipe);
    throw std::runtime_error("Cannot redirect worker output.");
}

Library::Library(const std::filesystem::path& file) {
    const auto flags = file.is_absolute() ? LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS
                                          : LOAD_LIBRARY_SEARCH_SYSTEM32;
    handle_ = LoadLibraryExW(file.c_str(), nullptr, flags);
    if (!handle_) throw std::system_error(GetLastError(), std::system_category(), "Cannot load " + file.filename().string());
}
Library::~Library() { FreeLibrary(static_cast<HMODULE>(handle_)); }
Library::Procedure Library::address(const char* name) const {
    const auto result = GetProcAddress(static_cast<HMODULE>(handle_), name);
    if (!result) throw std::runtime_error(std::string("Missing NVIDIA export: ") + name);
    return std::bit_cast<Procedure>(result);
}

std::filesystem::path libraryName(NvidiaLibrary library) {
    switch (library) {
    case NvidiaLibrary::driver: return "nvcuda.dll";
    case NvidiaLibrary::runtime: return "cudart64_12.dll";
    case NvidiaLibrary::images: return "NVCVImage.dll";
    case NvidiaLibrary::effects: return "NVVideoEffects.dll";
    case NvidiaLibrary::generation: return "nvVFXVideoFrameGeneration.dll";
    case NvidiaLibrary::encoder: return "nvEncodeAPI64.dll";
    }
    throw std::runtime_error("Unknown NVIDIA library.");
}

SharedFrameMemory::SharedFrameMemory(std::string_view name, std::size_t size) {
    const std::wstring key(name.begin(), name.end());
    mapping_ = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, static_cast<DWORD>(size), key.c_str());
    if (!mapping_) throw std::runtime_error("Unable to create the local frame mapping.");
    if (GetLastError() != ERROR_ALREADY_EXISTS)
        data_ = static_cast<std::byte*>(MapViewOfFile(mapping_, FILE_MAP_WRITE, 0, 0, size));
    if (!data_) {
        CloseHandle(mapping_);
        throw std::runtime_error("Unable to open a private local frame mapping.");
    }
}
SharedFrameMemory::~SharedFrameMemory() {
    UnmapViewOfFile(data_);
    CloseHandle(mapping_);
}
}
