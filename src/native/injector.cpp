// Starts the game without giving it the keyboard focus, and loads the implant into it.
//
//   pg-injector.exe --start <game exe> --args "<command line>" --env NAME=VALUE ... --dll <implant>
//   pg-injector.exe --pid <pid> --dll <implant>
//
// Prints one JSON line: {"ok":true,"pid":1234,"already":false} or {"ok":false,"error":"...","code":5}.

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>

#include <cstdio>
#include <cwchar>
#include <string>

namespace {

int Fail(const char* message, DWORD code) {
    std::printf("{\"ok\":false,\"error\":\"%s\",\"code\":%lu}\n", message, code);
    return 1;
}

bool Loaded(DWORD pid) {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE, pid);
    if (snapshot == INVALID_HANDLE_VALUE) return false;
    MODULEENTRY32W e{sizeof(e)};
    bool found = false;
    for (BOOL more = Module32FirstW(snapshot, &e); more && !found; more = Module32NextW(snapshot, &e))
        found = _wcsicmp(e.szModule, L"pg-implant.dll") == 0;
    CloseHandle(snapshot);
    return found;
}

int Inject(DWORD pid, const std::wstring& dll) {
    HANDLE process = OpenProcess(PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | PROCESS_VM_OPERATION | PROCESS_VM_WRITE | PROCESS_VM_READ, FALSE, pid);
    if (!process) return Fail("the game process could not be opened", GetLastError());
    const size_t bytes = (dll.size() + 1) * sizeof(wchar_t);
    void* remote = VirtualAllocEx(process, nullptr, bytes, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
    if (!remote || !WriteProcessMemory(process, remote, dll.c_str(), bytes, nullptr)) return Fail("writing to the game process failed", GetLastError());
    auto* load = reinterpret_cast<LPTHREAD_START_ROUTINE>(GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "LoadLibraryW"));
    HANDLE thread = CreateRemoteThread(process, nullptr, 0, load, remote, 0, nullptr);
    if (!thread) return Fail("the implant could not be started", GetLastError());
    WaitForSingleObject(thread, 20000);
    CloseHandle(thread);
    VirtualFreeEx(process, remote, 0, MEM_RELEASE);
    CloseHandle(process);
    if (!Loaded(pid)) return Fail("the game did not load the implant", 0);
    return 0;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    DWORD pid = 0;
    std::wstring dll, exe, args;
    for (int i = 1; i + 1 < argc; i += 2) {
        const std::wstring k = argv[i], v = argv[i + 1];
        if (k == L"--pid") pid = static_cast<DWORD>(_wtoi(v.c_str()));
        else if (k == L"--dll") dll = v;
        else if (k == L"--start") exe = v;
        else if (k == L"--args") args = v;
        else if (k == L"--env" && v.find(L'=') != std::wstring::npos)
            SetEnvironmentVariableW(v.substr(0, v.find(L'=')).c_str(), v.substr(v.find(L'=') + 1).c_str());
    }
    if (dll.empty() || (!pid && exe.empty())) return Fail("usage", 0);
    if (GetFileAttributesW(dll.c_str()) == INVALID_FILE_ATTRIBUTES) return Fail("implant dll not found", GetLastError());

    if (!pid) {
        STARTUPINFOW si{sizeof(si)};
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_SHOWNOACTIVATE;
        PROCESS_INFORMATION pi{};
        std::wstring command = L"\"" + exe + L"\" " + args;
        const std::wstring dir = exe.substr(0, exe.find_last_of(L"\\/"));
        if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS, nullptr, dir.c_str(),
                            &si, &pi))
            return Fail("the game could not be started", GetLastError());
        pid = pi.dwProcessId;
        // The implant goes in before the game's first instruction: it decides where the save lives.
        const int failed = Inject(pid, dll);
        if (failed) TerminateProcess(pi.hProcess, 1);
        else ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        if (!failed) std::printf("{\"ok\":true,\"pid\":%lu,\"already\":false}\n", pid);
        return failed;
    }
    if (Loaded(pid)) {
        std::printf("{\"ok\":true,\"pid\":%lu,\"already\":true}\n", pid);
        return 0;
    }
    if (Inject(pid, dll)) return 1;
    std::printf("{\"ok\":true,\"pid\":%lu,\"already\":false}\n", pid);
    return 0;
}
