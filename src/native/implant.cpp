// The implant: a loopback JSON-lines server inside the game process.
//
// Requests run on the game thread, inside the window procedure, which Unreal pumps once per frame
// between world ticks. The listening port and an access token are written next to this DLL as
// bridge-<pid>.json, so a restarted World attaches to the same game.
//
//   {"id":1,"op":"get","path":"#Class.Prop"}                 {"id":1,"ok":true,"value":...}
//   {"id":2,"op":"call","on":"#Class","fn":"Name","args":{}} out parameters and ReturnValue
//   {"id":3,"op":"set","path":"#Class.Prop","value":1}       numbers and flags
//   {"id":4,"op":"watch","hz":20,"paths":{"a":"#Class.X"}}   pushes {"watch":{changed keys}}; the path "!ui" is op ui, "!minimized" the window state;
//                                                            "items" are paths naming what a button stands for
//   {"id":5,"op":"key","vk":13,"action":"tap","ms":60}       down | up | tap
//   {"id":6,"op":"mouse","x":0.5,"y":0.5,"action":"move"}    move | down | up | click, window fractions
//   {"id":7,"op":"shot","width":1280,"quality":80}           JPEG, base64
//   {"id":8,"op":"input","own":true}                         the game stops hearing the real devices
//   {"id":9,"op":"ui"}                                       texts and buttons on screen, with boxes
//   {"id":10,"op":"where","on":"@...","dz":0}                where an actor is on screen
//   {"id":11,"op":"restore"}                                 brings a minimized window back without the focus
//   {"id":12,"op":"info"}                                    pid, window, sizes

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <objidl.h>
#include <algorithm>
using std::max;
using std::min;
#include <gdiplus.h>
#include <shlobj.h>

#include <atomic>
#include <condition_variable>
#include <deque>
#include <functional>
#include <mutex>
#include <thread>

#include "ue.h"

namespace {

HMODULE g_module = nullptr;
HWND g_window = nullptr;
WNDPROC g_original = nullptr;
UINT g_message = 0;

std::mutex g_jobsLock;
std::deque<std::function<void()>> g_jobs;

// --- input ---------------------------------------------------------------------------------------
// While a World owns the input, the real mouse and keyboard do not reach the game and the game does
// not move or clip the real cursor. Everything the World sends goes straight into the game's window
// procedure; the few direct queries Unreal makes are answered from the state kept here.

std::atomic<bool> g_own{false};
std::atomic<long> g_mouseX{0}, g_mouseY{0};
std::atomic<bool> g_keys[256];

decltype(&GetCursorPos) o_GetCursorPos;
decltype(&SetCursorPos) o_SetCursorPos;
decltype(&ClipCursor) o_ClipCursor;
decltype(&GetForegroundWindow) o_GetForegroundWindow;
decltype(&GetKeyState) o_GetKeyState;
decltype(&GetAsyncKeyState) o_GetAsyncKeyState;
decltype(&SetCapture) o_SetCapture;

BOOL WINAPI H_GetCursorPos(LPPOINT p) {
    if (!g_own) return o_GetCursorPos(p);
    p->x = g_mouseX;
    p->y = g_mouseY;
    return TRUE;
}
BOOL WINAPI H_SetCursorPos(int x, int y) {
    if (!g_own) return o_SetCursorPos(x, y);
    g_mouseX = x;
    g_mouseY = y;
    return TRUE;
}
BOOL WINAPI H_ClipCursor(const RECT* r) { return g_own ? TRUE : o_ClipCursor(r); }
HWND WINAPI H_GetForegroundWindow() { return g_own ? g_window : o_GetForegroundWindow(); }
SHORT KeyState(int vk) { return g_keys[vk & 255] ? static_cast<SHORT>(0x8000) : 0; }
SHORT WINAPI H_GetKeyState(int vk) { return g_own ? KeyState(vk) : o_GetKeyState(vk); }
SHORT WINAPI H_GetAsyncKeyState(int vk) { return g_own ? KeyState(vk) : o_GetAsyncKeyState(vk); }
HWND WINAPI H_SetCapture(HWND w) { return g_own ? nullptr : o_SetCapture(w); }

template <class F>
void PatchImport(const char* dll, const char* name, F hook, F& original) {
    auto* base = reinterpret_cast<BYTE*>(GetModuleHandleW(nullptr));
    auto* nt = reinterpret_cast<IMAGE_NT_HEADERS*>(base + reinterpret_cast<IMAGE_DOS_HEADER*>(base)->e_lfanew);
    original = reinterpret_cast<F>(GetProcAddress(GetModuleHandleA(dll), name));
    auto* d = reinterpret_cast<IMAGE_IMPORT_DESCRIPTOR*>(base + nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT].VirtualAddress);
    for (; d->Name; ++d) {
        if (_stricmp(reinterpret_cast<char*>(base + d->Name), dll)) continue;
        auto* names = reinterpret_cast<IMAGE_THUNK_DATA*>(base + d->OriginalFirstThunk);
        auto* slots = reinterpret_cast<IMAGE_THUNK_DATA*>(base + d->FirstThunk);
        for (; names->u1.AddressOfData; ++names, ++slots) {
            if (IMAGE_SNAP_BY_ORDINAL(names->u1.Ordinal)) continue;
            auto* n = reinterpret_cast<IMAGE_IMPORT_BY_NAME*>(base + names->u1.AddressOfData);
            if (std::strcmp(reinterpret_cast<char*>(n->Name), name)) continue;
            DWORD old;
            VirtualProtect(&slots->u1.Function, 8, PAGE_READWRITE, &old);
            slots->u1.Function = reinterpret_cast<ULONGLONG>(hook);
            VirtualProtect(&slots->u1.Function, 8, old, &old);
        }
    }
}

// --- separate save -------------------------------------------------------------------------------
// The game keeps its save in LocalLow, reached from the user's local application data folder, and
// has no option to move it. With CORTICO_PG_PROFILE set, that folder is <profile>\Local for the
// game. The injector starts the game suspended so that this is in place before the first query.

std::wstring g_profile;
decltype(&SHGetKnownFolderPath) o_SHGetKnownFolderPath;
decltype(&SHGetFolderPathW) o_SHGetFolderPathW;

HRESULT WINAPI H_SHGetKnownFolderPath(REFKNOWNFOLDERID id, DWORD flags, HANDLE user, PWSTR* path) {
    if (!IsEqualGUID(id, FOLDERID_LocalAppData)) return o_SHGetKnownFolderPath(id, flags, user, path);
    const size_t bytes = (g_profile.size() + 1) * sizeof(wchar_t);
    *path = static_cast<PWSTR>(CoTaskMemAlloc(bytes));
    if (!*path) return E_OUTOFMEMORY;
    std::memcpy(*path, g_profile.c_str(), bytes);
    return S_OK;
}
HRESULT WINAPI H_SHGetFolderPathW(HWND w, int folder, HANDLE user, DWORD flags, LPWSTR path) {
    if ((folder & 0xFF) != CSIDL_LOCAL_APPDATA) return o_SHGetFolderPathW(w, folder, user, flags, path);
    return wcscpy_s(path, MAX_PATH, g_profile.c_str()) ? E_FAIL : S_OK;
}

void RedirectProfile() {
    wchar_t dir[MAX_PATH];
    const DWORD n = GetEnvironmentVariableW(L"CORTICO_PG_PROFILE", dir, MAX_PATH);
    if (!n || n >= MAX_PATH - 8) return;
    g_profile = std::wstring(dir) + L"\\Local";
    PatchImport("SHELL32.dll", "SHGetKnownFolderPath", &H_SHGetKnownFolderPath, o_SHGetKnownFolderPath);
    PatchImport("SHELL32.dll", "SHGetFolderPathW", &H_SHGetFolderPathW, o_SHGetFolderPathW);
}

// --- staying behind --------------------------------------------------------------------------------
// Input is delivered inside the process, so the game never needs the foreground, and whoever sits at
// the computer keeps typing where they were. Its own calls to come forward are answered without
// effect; a click on the window or its taskbar button still activates it.

decltype(&ShowWindow) o_ShowWindow;
decltype(&SetWindowPos) o_SetWindowPos;
decltype(&SetWindowPlacement) o_SetWindowPlacement;
decltype(&SetForegroundWindow) o_SetForegroundWindow;
decltype(&SetActiveWindow) o_SetActiveWindow;
decltype(&SetFocus) o_SetFocus;

int Quietly(int show) {
    if (show == SW_SHOW) return SW_SHOWNA;
    return show == SW_SHOWNORMAL || show == SW_RESTORE || show == SW_SHOWDEFAULT ? SW_SHOWNOACTIVATE : show;
}
BOOL WINAPI H_ShowWindow(HWND w, int show) { return o_ShowWindow(w, Quietly(show)); }
BOOL WINAPI H_SetWindowPos(HWND w, HWND after, int x, int y, int cx, int cy, UINT flags) {
    return o_SetWindowPos(w, after, x, y, cx, cy, flags | SWP_NOACTIVATE);
}
BOOL WINAPI H_SetWindowPlacement(HWND w, const WINDOWPLACEMENT* p) {
    WINDOWPLACEMENT q = *p;
    q.showCmd = Quietly(static_cast<int>(q.showCmd));
    return o_SetWindowPlacement(w, &q);
}
BOOL WINAPI H_SetForegroundWindow(HWND) { return TRUE; }
HWND WINAPI H_SetActiveWindow(HWND w) { return w; }
HWND WINAPI H_SetFocus(HWND w) { return w; }

decltype(&DefWindowProcW) o_DefWindowProcW;
// Its answer to an activation is SetFocus from inside user32: the activation sent here on taking the
// input would become a real one.
LRESULT WINAPI H_DefWindowProcW(HWND w, UINT m, WPARAM wp, LPARAM lp) {
    if (m == WM_ACTIVATE && GetForegroundWindow() != w) return 0;
    return o_DefWindowProcW(w, m, wp, lp);
}

void StayBehind() {
    PatchImport("USER32.dll", "DefWindowProcW", &H_DefWindowProcW, o_DefWindowProcW);
    PatchImport("USER32.dll", "ShowWindow", &H_ShowWindow, o_ShowWindow);
    PatchImport("USER32.dll", "SetWindowPos", &H_SetWindowPos, o_SetWindowPos);
    PatchImport("USER32.dll", "SetWindowPlacement", &H_SetWindowPlacement, o_SetWindowPlacement);
    PatchImport("USER32.dll", "SetForegroundWindow", &H_SetForegroundWindow, o_SetForegroundWindow);
    PatchImport("USER32.dll", "SetActiveWindow", &H_SetActiveWindow, o_SetActiveWindow);
    PatchImport("USER32.dll", "SetFocus", &H_SetFocus, o_SetFocus);
}

bool RealInput(UINT m) {
    return m == WM_INPUT || (m >= WM_MOUSEFIRST && m <= WM_MOUSELAST) || (m >= WM_KEYFIRST && m <= WM_KEYLAST) || m == WM_MOUSELEAVE ||
           m == WM_TOUCH || (m >= WM_POINTERUPDATE && m <= WM_POINTERWHEEL);
}

LRESULT Send(UINT m, WPARAM w, LPARAM l) { return CallWindowProcW(g_original, g_window, m, w, l); }

void Key(int vk, bool down) {
    const bool was = g_keys[vk & 255].exchange(down);
    const LPARAM scan = static_cast<LPARAM>(MapVirtualKeyW(vk, MAPVK_VK_TO_VSC)) << 16;
    const bool ext = (vk >= VK_PRIOR && vk <= VK_DOWN) || vk == VK_INSERT || vk == VK_DELETE;
    const LPARAM l = 1 | scan | (ext ? 1 << 24 : 0) | (was ? 1 << 30 : 0) | (down ? 0 : 1LL << 31);
    Send(down ? WM_KEYDOWN : WM_KEYUP, vk, l);
}

LPARAM MouseAt(double x, double y) {
    RECT r;
    GetClientRect(g_window, &r);
    POINT p{static_cast<LONG>(x * r.right), static_cast<LONG>(y * r.bottom)};
    const LPARAM l = MAKELPARAM(p.x, p.y);
    ClientToScreen(g_window, &p);
    g_mouseX = p.x;
    g_mouseY = p.y;
    return l;
}
void Button(bool down, LPARAM at) {
    g_keys[VK_LBUTTON] = down;
    Send(down ? WM_LBUTTONDOWN : WM_LBUTTONUP, down ? MK_LBUTTON : 0, at);
}

LRESULT CALLBACK Hook(HWND w, UINT m, WPARAM wp, LPARAM lp) {
    if (m == g_message) {
        for (int n = 0; n < 64; ++n) {
            std::function<void()> job;
            {
                std::lock_guard<std::mutex> lock(g_jobsLock);
                if (g_jobs.empty()) break;
                job = std::move(g_jobs.front());
                g_jobs.pop_front();
            }
            job();
        }
        return 0;
    }
    if (g_own) {
        if (RealInput(m)) return m == WM_INPUT ? DefWindowProcW(w, m, wp, lp) : 0;
        // The game keeps behaving as the active window: sound, cut-ins and menus depend on it.
        if (m == WM_KILLFOCUS || (m == WM_ACTIVATEAPP && !wp) || (m == WM_ACTIVATE && LOWORD(wp) == WA_INACTIVE)) return 0;
    }
    return CallWindowProcW(g_original, w, m, wp, lp);
}

void Post(std::function<void()> job) {
    {
        std::lock_guard<std::mutex> lock(g_jobsLock);
        g_jobs.push_back(std::move(job));
    }
    PostMessageW(g_window, g_message, 0, 0);
}

// Runs on the game thread; an access violation while reading a dying object becomes an error reply.
std::string Guarded(const std::function<void(std::string&)>& body) {
    std::string out;
    try {
        body(out);
        return "\"ok\":true,\"value\":" + (out.empty() ? "null" : out);
    } catch (const std::exception& e) {
        std::string s = "\"ok\":false,\"error\":";
        js::Quote(s, e.what());
        return s;
    } catch (...) {
        return "\"ok\":false,\"error\":\"access violation\"";
    }
}

// --- screenshot ----------------------------------------------------------------------------------

std::string Base64(const BYTE* p, size_t n) {
    static const char* abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string s;
    s.reserve((n + 2) / 3 * 4);
    for (size_t i = 0; i < n; i += 3) {
        const unsigned v = p[i] << 16 | (i + 1 < n ? p[i + 1] << 8 : 0) | (i + 2 < n ? p[i + 2] : 0);
        s += abc[v >> 18];
        s += abc[v >> 12 & 63];
        s += i + 1 < n ? abc[v >> 6 & 63] : '=';
        s += i + 2 < n ? abc[v & 63] : '=';
    }
    return s;
}

std::string Shot(int width, int quality) {
    RECT c, w;
    GetClientRect(g_window, &c);
    GetWindowRect(g_window, &w);
    if (c.right <= 0 || c.bottom <= 0) throw ue::Error("the window is minimized");
    POINT o{0, 0};
    ClientToScreen(g_window, &o);
    HDC screen = GetDC(nullptr);
    HDC mem = CreateCompatibleDC(screen);
    HBITMAP bmp = CreateCompatibleBitmap(screen, w.right - w.left, w.bottom - w.top);
    HGDIOBJ old = SelectObject(mem, bmp);
    // 2 = PW_RENDERFULLCONTENT: the composed picture, also while other windows cover the game.
    const BOOL ok = PrintWindow(g_window, mem, 2);
    SelectObject(mem, old);
    std::string result;
    if (ok) {
        Gdiplus::Bitmap full(bmp, nullptr);
        const int outW = std::min<int>(width, c.right), outH = static_cast<int>(static_cast<long long>(c.bottom) * outW / c.right);
        Gdiplus::Bitmap img(outW, outH, PixelFormat24bppRGB);
        Gdiplus::Graphics gfx(&img);
        gfx.SetInterpolationMode(Gdiplus::InterpolationModeHighQualityBilinear);
        gfx.DrawImage(&full, Gdiplus::Rect(0, 0, outW, outH), o.x - w.left, o.y - w.top, c.right, c.bottom, Gdiplus::UnitPixel);
        const CLSID jpeg = {0x557cf401, 0x1a04, 0x11d3, {0x9a, 0x73, 0x00, 0x00, 0xf8, 0x1e, 0xf3, 0x2e}};
        Gdiplus::EncoderParameters ep;
        ULONG q = quality;
        ep.Count = 1;
        ep.Parameter[0].Guid = Gdiplus::EncoderQuality;
        ep.Parameter[0].Type = Gdiplus::EncoderParameterValueTypeLong;
        ep.Parameter[0].NumberOfValues = 1;
        ep.Parameter[0].Value = &q;
        IStream* stream = nullptr;
        CreateStreamOnHGlobal(nullptr, TRUE, &stream);
        if (img.Save(stream, &jpeg, &ep) == Gdiplus::Ok) {
            HGLOBAL h;
            GetHGlobalFromStream(stream, &h);
            STATSTG st;
            stream->Stat(&st, STATFLAG_NONAME);
            result = Base64(static_cast<BYTE*>(GlobalLock(h)), static_cast<size_t>(st.cbSize.QuadPart));
            GlobalUnlock(h);
        }
        stream->Release();
    }
    DeleteObject(bmp);
    DeleteDC(mem);
    ReleaseDC(nullptr, screen);
    if (result.empty()) throw ue::Error("the window could not be captured");
    return result;
}

// --- connections ---------------------------------------------------------------------------------

struct Client : std::enable_shared_from_this<Client> {
    SOCKET s;
    std::mutex sendLock;
    std::atomic<bool> open{true};
    std::atomic<bool> polling{false};
    std::atomic<int> hz{0};
    std::vector<std::pair<std::string, std::string>> paths;  // game thread only
    std::unordered_map<std::string, std::string> seen;       // game thread only
    bool owns = false;

    explicit Client(SOCKET socket) : s(socket) {}
    ~Client() { closesocket(s); }

    void Line(std::string text) {
        text += '\n';
        std::lock_guard<std::mutex> lock(sendLock);
        for (size_t at = 0; open && at < text.size();) {
            const int n = send(s, text.data() + at, static_cast<int>(text.size() - at), 0);
            if (n <= 0) { open = false; return; }
            at += static_cast<size_t>(n);
        }
    }

    // Reads every watched path and sends the ones whose text changed since the last time.
    void Poll() {
        std::string body;
        for (auto& p : paths) {
            const std::string v = Guarded([&](std::string& out) { if (p.second == "!ui") ue::Interface(out, g_window).Write();
                                              else if (p.second == "!minimized") out = IsIconic(g_window) ? "true" : "false";
                                              else ue::Path(p.second, out).Eval(); });
            const std::string text = v.compare(0, 9, "\"ok\":true") == 0 ? v.substr(18) : "{\"error\":" + v.substr(19) + "}";
            auto& last = seen[p.first];
            if (last == text) continue;
            last = text;
            if (!body.empty()) body += ',';
            js::Quote(body, p.first);
            body += ':' + text;
        }
        if (body.empty()) return;
        auto self = shared_from_this();
        std::string line = "{\"t\":" + std::to_string(GetTickCount64()) + ",\"watch\":{" + body + "}}";
        std::thread([self, line = std::move(line)]() mutable { self->Line(std::move(line)); }).detach();
    }
};

std::mutex g_clientsLock;
std::vector<std::shared_ptr<Client>> g_clients;

void Handle(const std::shared_ptr<Client>& c, js::Value rq) {
    const std::string op = rq.str("op");
    const std::string head = "{\"id\":" + std::to_string(static_cast<long long>(rq.num("id", 0))) + ",";
    auto reply = [c, head](const std::string& body) { c->Line(head + body + "}"); };
    if (op == "shot") {
        reply(Guarded([&](std::string& out) { out = "\"" + Shot(static_cast<int>(rq.num("width", 1280)), static_cast<int>(rq.num("quality", 80))) + "\""; }));
        return;
    }
    if (op == "key" && rq.str("action", "tap") == "tap") {
        const int vk = static_cast<int>(rq.num("vk", 0));
        const int ms = static_cast<int>(rq.num("ms", 60));
        Post([vk] { Key(vk, true); });
        Sleep(ms);
        Post([vk, reply] { Key(vk, false); reply("\"ok\":true"); });
        return;
    }
    if (op == "mouse" && rq.str("action") == "click") {
        const double x = rq.num("x", 0), y = rq.num("y", 0);
        Post([=] { Send(WM_MOUSEMOVE, 0, MouseAt(x, y)); });
        Sleep(60);
        Post([=] { Button(true, MouseAt(x, y)); });
        Sleep(60);
        Post([=] { Button(false, MouseAt(x, y)); reply("\"ok\":true"); });
        return;
    }
    Post([c, rq = std::move(rq), op, reply] {
        reply(Guarded([&](std::string& out) {
            if (op == "get") ue::Path(rq.str("path"), out).Eval();
            else if (op == "call") {
                ue::Obj o = ue::Path::Resolve(rq.str("on"));
                if (!o) throw ue::Error("no such object");
                ue::Call(out, o, rq.str("fn"), rq.get("args"));
            } else if (op == "set") {
                ue::Ref r = ue::Path::Locate(rq.str("path"));
                const js::Value* v = rq.get("value");
                if (r.k != ue::Ref::Memory || !v || (v->kind != js::Value::Number && v->kind != js::Value::Bool)) throw ue::Error("cannot set this");
                std::vector<std::wstring> none;
                ue::Store(r.prop, r.addr, *v, none);
            } else if (op == "watch") {
                c->paths.clear();
                c->seen.clear();
                if (auto* p = rq.get("paths"))
                    for (auto& m : p->o) c->paths.emplace_back(m.first, m.second.s);
                if (auto* items = rq.get("items")) {
                    ue::Interface::itemPaths.clear();
                    for (auto& v : items->a) ue::Interface::itemPaths.push_back(v.s);
                }
                c->hz = static_cast<int>(rq.num("hz", 10));
            } else if (op == "key") Key(static_cast<int>(rq.num("vk", 0)), rq.str("action") == "down");
            else if (op == "mouse") {
                const std::string a = rq.str("action", "move");
                const LPARAM at = MouseAt(rq.num("x", 0), rq.num("y", 0));
                if (a == "move") Send(WM_MOUSEMOVE, g_keys[VK_LBUTTON] ? MK_LBUTTON : 0, at);
                else Button(a == "down", at);
            } else if (op == "input") {
                c->owns = rq.flag("own", true);
                g_own = c->owns;
                for (auto& k : g_keys) k = false;
                if (c->owns) {
                    o_ClipCursor(nullptr);
                    Send(WM_ACTIVATEAPP, TRUE, 0);
                    Send(WM_ACTIVATE, WA_ACTIVE, 0);
                    Send(WM_SETFOCUS, 0, 0);
                }
            } else if (op == "restore") {
                if (IsIconic(g_window)) ShowWindow(g_window, SW_SHOWNOACTIVATE);
            } else if (op == "ui") ue::Interface(out, g_window).Write();
            else if (op == "where") {
                ue::Obj o = ue::Path::Resolve(rq.str("on"));
                if (!o) throw ue::Error("no such object");
                ue::OnScreen(out, o, rq.num("dz", 0));
            } else if (op == "info") {
                RECT r;
                GetClientRect(g_window, &r);
                out = "{\"pid\":" + std::to_string(GetCurrentProcessId()) + ",\"hwnd\":" + std::to_string(reinterpret_cast<ULONGLONG>(g_window)) +
                      ",\"width\":" + std::to_string(r.right) + ",\"height\":" + std::to_string(r.bottom) +
                      ",\"minimized\":" + (IsIconic(g_window) ? "true" : "false") + ",\"objects\":" + std::to_string(ue::ObjCount()) + "}";
            } else throw ue::Error("unknown op");
        }));
    });
}

void Serve(std::shared_ptr<Client> c, std::string token) {
    std::string buffer;
    char chunk[16384];
    bool trusted = false;
    while (c->open) {
        const int n = recv(c->s, chunk, sizeof chunk, 0);
        if (n <= 0) break;
        buffer.append(chunk, static_cast<size_t>(n));
        if (buffer.size() > 4 << 20) break;
        size_t e, at = 0;
        while ((e = buffer.find('\n', at)) != std::string::npos) {
            const std::string line = buffer.substr(at, e - at);
            at = e + 1;
            js::Value v;
            if (!js::Parser(line).parse(v)) continue;
            if (!trusted) {
                if (v.str("token") != token) { c->open = false; break; }
                trusted = true;
                c->Line("{\"hello\":true}");
                std::lock_guard<std::mutex> lock(g_clientsLock);
                g_clients.push_back(c);
                continue;
            }
            Handle(c, std::move(v));
        }
        buffer.erase(0, at);
    }
    c->open = false;
    {
        std::lock_guard<std::mutex> lock(g_clientsLock);
        g_clients.erase(std::remove(g_clients.begin(), g_clients.end(), c), g_clients.end());
    }
    // The World is gone: hand the devices back, with nothing left pressed.
    Post([c] {
        if (!c->owns) return;
        for (int vk = 1; vk < 256; ++vk)
            if (g_keys[vk] && vk != VK_LBUTTON) Key(vk, false);
        g_own = false;
    });
}

void Ticker() {
    for (ULONGLONG n = 0;; ++n) {
        Sleep(10);
        std::vector<std::shared_ptr<Client>> list;
        {
            std::lock_guard<std::mutex> lock(g_clientsLock);
            list = g_clients;
        }
        for (auto& c : list) {
            const int hz = c->hz;
            if (hz <= 0 || n % std::max(1, 100 / hz) || c->polling.exchange(true)) continue;
            Post([c] {
                c->Poll();
                c->polling = false;
            });
        }
    }
}

HWND GameWindow() {
    struct S { DWORD pid; HWND w; } s{GetCurrentProcessId(), nullptr};
    EnumWindows([](HWND w, LPARAM p) -> BOOL {
        auto* f = reinterpret_cast<S*>(p);
        DWORD pid = 0;
        wchar_t cls[64]{};
        GetWindowThreadProcessId(w, &pid);
        GetClassNameW(w, cls, 64);
        if (pid != f->pid || std::wcscmp(cls, L"UnrealWindow") || !IsWindowVisible(w) || GetWindow(w, GW_OWNER)) return TRUE;
        f->w = w;
        return FALSE;
    }, reinterpret_cast<LPARAM>(&s));
    return s.w;
}

void WriteBridgeFile(int port, const std::string& token, const std::string& error) {
    wchar_t path[MAX_PATH];
    GetModuleFileNameW(g_module, path, MAX_PATH);
    std::wstring file(path);
    file = file.substr(0, file.find_last_of(L'\\') + 1) + L"bridge-" + std::to_wstring(GetCurrentProcessId()) + L".json";
    std::string text = "{\"port\":" + std::to_string(port) + ",\"token\":\"" + token + "\",\"error\":";
    js::Quote(text, error);
    text += "}\n";
    HANDLE h = CreateFileW((file + L".tmp").c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
    DWORD n;
    WriteFile(h, text.data(), static_cast<DWORD>(text.size()), &n, nullptr);
    CloseHandle(h);
    MoveFileExW((file + L".tmp").c_str(), file.c_str(), MOVEFILE_REPLACE_EXISTING);
}

DWORD WINAPI Main(void*) {
    for (int i = 0; i < 1200 && !(g_window = GameWindow()); ++i) Sleep(100);
    try {
        if (!g_window) throw ue::Error("the game window did not appear");
        for (int i = 0;; ++i) {
            try {
                ue::Locate();
                break;
            } catch (const std::exception&) {
                if (i >= 30) throw;
            } catch (...) {
                if (i >= 30) throw ue::Error("access violation while locating the engine");
            }
            Sleep(500);
        }
        ULONG_PTR gdi;
        Gdiplus::GdiplusStartupInput in;
        Gdiplus::GdiplusStartup(&gdi, &in, nullptr);
        PatchImport("USER32.dll", "GetCursorPos", &H_GetCursorPos, o_GetCursorPos);
        PatchImport("USER32.dll", "SetCursorPos", &H_SetCursorPos, o_SetCursorPos);
        PatchImport("USER32.dll", "ClipCursor", &H_ClipCursor, o_ClipCursor);
        PatchImport("USER32.dll", "GetForegroundWindow", &H_GetForegroundWindow, o_GetForegroundWindow);
        PatchImport("USER32.dll", "GetKeyState", &H_GetKeyState, o_GetKeyState);
        PatchImport("USER32.dll", "GetAsyncKeyState", &H_GetAsyncKeyState, o_GetAsyncKeyState);
        PatchImport("USER32.dll", "SetCapture", &H_SetCapture, o_SetCapture);
        g_message = RegisterWindowMessageW(L"CorticoPukeyGoddessJobs");
        g_original = reinterpret_cast<WNDPROC>(SetWindowLongPtrW(g_window, GWLP_WNDPROC, reinterpret_cast<LONG_PTR>(&Hook)));

        WSADATA wsa;
        WSAStartup(MAKEWORD(2, 2), &wsa);
        SOCKET l = socket(AF_INET, SOCK_STREAM, 0);
        sockaddr_in a{};
        a.sin_family = AF_INET;
        a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
        if (bind(l, reinterpret_cast<sockaddr*>(&a), sizeof a) || listen(l, 4)) throw ue::Error("cannot listen on loopback");
        int len = sizeof a;
        getsockname(l, reinterpret_cast<sockaddr*>(&a), &len);
        GUID guid;
        (void)CoCreateGuid(&guid);
        char token[40];
        std::snprintf(token, sizeof token, "%08lx%04x%04x%02x%02x%02x%02x%02x%02x%02x%02x", guid.Data1, guid.Data2, guid.Data3, guid.Data4[0], guid.Data4[1],
                      guid.Data4[2], guid.Data4[3], guid.Data4[4], guid.Data4[5], guid.Data4[6], guid.Data4[7]);
        std::thread(Ticker).detach();
        WriteBridgeFile(ntohs(a.sin_port), token, "");
        for (;;) {
            SOCKET s = accept(l, nullptr, nullptr);
            if (s == INVALID_SOCKET) { Sleep(100); continue; }
            BOOL on = TRUE;
            setsockopt(s, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<char*>(&on), sizeof on);
            std::thread(Serve, std::make_shared<Client>(s), std::string(token)).detach();
        }
    } catch (const std::exception& e) {
        WriteBridgeFile(0, "", e.what());
    }
    return 0;
}

}  // namespace

BOOL APIENTRY DllMain(HMODULE module, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        g_module = module;
        DisableThreadLibraryCalls(module);
        RedirectProfile();
        StayBehind();
        CloseHandle(CreateThread(nullptr, 0, Main, nullptr, 0, nullptr));
    }
    return TRUE;
}
