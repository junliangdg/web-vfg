#pragma once

#include <bit>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <string>
#include <string_view>

namespace platform {
// Paths at the C++ boundary are Unicode even when the platform's narrow code page isn't UTF-8.
std::filesystem::path argumentPath(int argc, char** argv, int index);
std::filesystem::path environmentPath(const char* name);
std::filesystem::path executablePath();
void binaryStdio();
std::FILE* takeWorkerOutput();

class Library {
public:
    explicit Library(const std::filesystem::path& file);
    ~Library();
    Library(const Library&) = delete;
    Library& operator=(const Library&) = delete;

    template<class Function> Function symbol(const char* name) const {
        return std::bit_cast<Function>(address(name));
    }
private:
    using Procedure = void (*)();
    Procedure address(const char* name) const;
    void* handle_{};
};

enum class NvidiaLibrary { driver, runtime, images, effects, generation, encoder };
std::filesystem::path libraryName(NvidiaLibrary library);

class SharedFrameMemory {
public:
    SharedFrameMemory(std::string_view name, std::size_t size);
    ~SharedFrameMemory();
    SharedFrameMemory(const SharedFrameMemory&) = delete;
    SharedFrameMemory& operator=(const SharedFrameMemory&) = delete;
    std::byte* data() const { return data_; }
private:
    void* mapping_{};
    std::byte* data_{};
};
}
