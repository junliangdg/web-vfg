#include <windows.h>

#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

int wmain(int argc, wchar_t** argv) {
    if (argc < 2) return 1;
    std::vector<wchar_t> executable(32768);
    const auto length = GetModuleFileNameW(nullptr, executable.data(), static_cast<DWORD>(executable.size()));
    if (!length || length >= executable.size()) return 1;
    auto config = std::filesystem::path(executable.data());
    config.replace_extension(L".txt");
    std::ifstream input(config);
    std::string pythonPath, backendPath;
    if (!std::getline(input, pythonPath) || !std::getline(input, backendPath)) return 1;
    const std::filesystem::path python(std::u8string(pythonPath.begin(), pythonPath.end()));
    const std::filesystem::path backend(std::u8string(backendPath.begin(), backendPath.end()));
    const std::wstring origin = argv[1];
    if (!origin.starts_with(L"chrome-extension://") || !origin.ends_with(L"/") ||
        origin.find_first_of(L"\" \t\r\n") != std::wstring::npos) return 1;
    auto command = L"\"" + python.wstring() + L"\" \"" + backend.wstring() + L"\" --native \"" + origin + L"\"";

    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(python.c_str(), command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW,
                        nullptr, nullptr, &startup, &process)) return 1;
    CloseHandle(process.hThread);
    WaitForSingleObject(process.hProcess, INFINITE);
    DWORD exitCode = 1;
    GetExitCodeProcess(process.hProcess, &exitCode);
    CloseHandle(process.hProcess);
    return static_cast<int>(exitCode);
}
