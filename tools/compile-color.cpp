#include "platform.h"

#include <fstream>
#include <iostream>
#include <stdexcept>
#include <vector>

namespace {
struct Program;
void check(int status) {
    if (status) throw std::runtime_error("NVRTC error " + std::to_string(status));
}
}

int main(int argc, char** argv) try {
    if (argc != 5) throw std::runtime_error("Expected NVRTC, builtins, CUDA source and output header.");
    const platform::Library builtins(platform::argumentPath(argc, argv, 2));
    const platform::Library compiler(platform::argumentPath(argc, argv, 1));
    const auto create = compiler.symbol<int (*)(Program**, const char*, const char*, int, const char* const*,
                                                const char* const*)>("nvrtcCreateProgram");
    const auto destroy = compiler.symbol<int (*)(Program**)>("nvrtcDestroyProgram");
    const auto compile = compiler.symbol<int (*)(Program*, int, const char* const*)>("nvrtcCompileProgram");
    const auto logSize = compiler.symbol<int (*)(Program*, size_t*)>("nvrtcGetProgramLogSize");
    const auto logText = compiler.symbol<int (*)(Program*, char*)>("nvrtcGetProgramLog");
    const auto ptxSize = compiler.symbol<int (*)(Program*, size_t*)>("nvrtcGetPTXSize");
    const auto getPtx = compiler.symbol<int (*)(Program*, char*)>("nvrtcGetPTX");
    std::ifstream source(platform::argumentPath(argc, argv, 3));
    if (!source) throw std::runtime_error("Cannot open CUDA color source.");
    const std::string code(std::istreambuf_iterator<char>{source}, {});
    Program* program{};
    check(create(&program, code.c_str(), "cuda_color.cu", 0, nullptr, nullptr));
    const char* options[]{"--gpu-architecture=compute_89"};
    const int status = compile(program, 1, options);
    size_t size{};
    check(logSize(program, &size));
    if (size > 1) {
        std::vector<char> log(size);
        check(logText(program, log.data()));
        std::cerr << log.data();
    }
    check(status);
    check(ptxSize(program, &size));
    std::vector<char> ptx(size);
    check(getPtx(program, ptx.data()));
    check(destroy(&program));
    std::ofstream header(platform::argumentPath(argc, argv, 4));
    header.exceptions(std::ios::badbit | std::ios::failbit);
    // Bound each literal for older MSVC versions, even when NVRTC emits long lines.
    header << "#pragma once\ninline constexpr char cudaColorPtx[] =\n";
    std::string_view remaining(ptx.data());
    while (!remaining.empty()) {
        const auto chunk = remaining.substr(0, 8192);
        header << "R\"PTX(" << chunk << ")PTX\"\n";
        remaining.remove_prefix(chunk.size());
    }
    header << ";\n";
    header.close();
    return 0;
} catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
}
