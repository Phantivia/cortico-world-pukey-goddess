// Reads and drives Unreal Engine 5.8 objects through the engine's own reflection data.
// Nothing here knows the game: classes, properties and functions are looked up by name, so a game
// update that moves an offset does not need a rebuild. The three engine globals are found by shape.
#pragma once
#include <windows.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <vector>

#include "json.h"

namespace ue {

using u8 = uint8_t;
using u16 = uint16_t;
using u32 = uint32_t;
using u64 = uint64_t;

struct Error : std::runtime_error {
    using std::runtime_error::runtime_error;
};

template <class T>
inline T At(const void* p, size_t off = 0) {
    T v;
    std::memcpy(&v, static_cast<const u8*>(p) + off, sizeof(T));
    return v;
}

// Layout of UObject, UStruct, UFunction, FField and FProperty in UE 5.8 (Win64 Shipping).
enum : size_t {
    kObjFlags = 0x08, kObjIndex = 0x0C, kObjClass = 0x10, kObjName = 0x18, kObjOuter = 0x20,
    kFieldNext = 0x28, kStructSuper = 0x40, kStructChildren = 0x48, kStructProps = 0x50, kStructSize = 0x58,
    kFuncFlags = 0xB0, kFuncParmsSize = 0xB6, kFuncReturn = 0xB8,
    kFFieldClass = 0x08, kFFieldNext = 0x18, kFFieldName = 0x20,
    kPropDim = 0x30, kPropElem = 0x34, kPropFlags = 0x38, kPropOffset = 0x44, kPropExtra = 0x70,
    kItemSize = 24, kItemObject = 8,
};
constexpr u64 kParm = 0x80, kOutParm = 0x100, kReturnParm = 0x400;
constexpr u32 kDefaultOrArchetype = 0x10 | 0x20;
constexpr u32 kDying = 0x8000 | 0x10000 | 0x40000000;

struct Globals {
    u8* base = nullptr;
    u8* rdata = nullptr;
    u8* rdataEnd = nullptr;
    void** nameBlocks = nullptr;
    u8* objects = nullptr;
    int processEvent = -1;
} g;

inline bool Readable(const void* p, size_t n) {
    MEMORY_BASIC_INFORMATION m;
    if (reinterpret_cast<u64>(p) < 0x10000 || !VirtualQuery(p, &m, sizeof m)) return false;
    if (m.State != MEM_COMMIT || (m.Protect & (PAGE_NOACCESS | PAGE_GUARD))) return false;
    return static_cast<const u8*>(p) + n <= static_cast<u8*>(m.BaseAddress) + m.RegionSize;
}
inline bool InRdata(const void* p) { return p >= g.rdata && p < g.rdataEnd; }

inline std::string Utf8(const wchar_t* w, int n) {
    if (n <= 0) return {};
    std::string s(WideCharToMultiByte(CP_UTF8, 0, w, n, nullptr, 0, nullptr, nullptr), 0);
    WideCharToMultiByte(CP_UTF8, 0, w, n, s.data(), static_cast<int>(s.size()), nullptr, nullptr);
    return s;
}
inline std::wstring Wide(const std::string& s) {
    std::wstring w(MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0), 0);
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), w.data(), static_cast<int>(w.size()));
    return w;
}

// Names never move or change once created, so the decoded strings are kept.
inline const std::string& NameAt(u32 index) {
    static std::unordered_map<u32, std::string> cache;
    auto it = cache.find(index);
    if (it != cache.end()) return it->second;
    std::string s;
    const u8* block = static_cast<const u8*>(g.nameBlocks[index >> 16]);
    if (block) {
        const u8* e = block + static_cast<size_t>(index & 0xFFFF) * 2;
        const u16 h = At<u16>(e);
        s = h & 1 ? Utf8(reinterpret_cast<const wchar_t*>(e + 2), h >> 6) : std::string(reinterpret_cast<const char*>(e + 2), h >> 6);
    }
    return cache.emplace(index, std::move(s)).first->second;
}
inline std::string FName(const void* p) {
    const u32 number = At<u32>(p, 4);
    return number ? NameAt(At<u32>(p)) + "_" + std::to_string(number - 1) : NameAt(At<u32>(p));
}

using Obj = u8*;
inline Obj ClassOf(Obj o) { return At<Obj>(o, kObjClass); }
inline std::string ObjName(Obj o) { return FName(o + kObjName); }
// Names compare without case, and show the spelling that was registered first.
inline bool Same(const std::string& a, const std::string& b) { return a.size() == b.size() && !_stricmp(a.c_str(), b.c_str()); }
inline const std::string& ClassName(Obj o) { return NameAt(At<u32>(ClassOf(o), kObjName)); }
inline int ObjCount() { return At<int>(g.objects, 8); }
inline Obj ObjAt(int i) {
    u8** chunks = At<u8**>(g.objects);
    return At<Obj>(chunks[i >> 16], static_cast<size_t>(i & 0xFFFF) * kItemSize + kItemObject);
}
inline bool Alive(Obj o) { return !(At<u32>(o, kObjFlags) & kDying); }
inline bool Listed(Obj o, int index) { return index >= 0 && index < ObjCount() && ObjAt(index) == o; }
inline bool IsA(Obj o, const std::string& cls) {
    int n = 0;
    for (Obj c = ClassOf(o); c && n < 64; c = At<Obj>(c, kStructSuper), ++n)
        if (NameAt(At<u32>(c, kObjName)) == cls) return true;
    return false;
}

inline void Locate() {
    g.base = reinterpret_cast<u8*>(GetModuleHandleW(nullptr));
    auto* nt = reinterpret_cast<IMAGE_NT_HEADERS*>(g.base + reinterpret_cast<IMAGE_DOS_HEADER*>(g.base)->e_lfanew);
    auto* sec = IMAGE_FIRST_SECTION(nt);
    u8 *data = nullptr, *dataEnd = nullptr, *text = nullptr, *textEnd = nullptr;
    for (int i = 0; i < nt->FileHeader.NumberOfSections; ++i) {
        u8* at = g.base + sec[i].VirtualAddress;
        const std::string name(reinterpret_cast<char*>(sec[i].Name), strnlen(reinterpret_cast<char*>(sec[i].Name), 8));
        if (name == ".rdata") g.rdata = at, g.rdataEnd = at + sec[i].Misc.VirtualSize;
        if (name == ".data") data = at, dataEnd = at + sec[i].Misc.VirtualSize;
        if (name == ".text") text = at, textEnd = at + sec[i].Misc.VirtualSize;
    }
    if (!data || !g.rdata || !text) throw Error("game sections not found");
    for (u8* p = data; p + 32 < dataEnd; p += 8) {
        u8* v = At<u8*>(p);
        if (!v || (reinterpret_cast<u64>(v) & 7) || (v >= g.base && v < dataEnd)) continue;
        if (!g.nameBlocks && !(reinterpret_cast<u64>(v) & 0xFFFF) && Readable(v, 32) && !std::memcmp(v + 2, "None", 4) &&
            !std::memcmp(v + 8, "ByteProperty", 12))
            g.nameBlocks = reinterpret_cast<void**>(p);
        if (!g.objects) {
            const int num = At<int>(p, 8), max = At<int>(p, 12), chunks = At<int>(p, 16), maxChunks = At<int>(p, 20);
            if (num > 1000 && max >= num && max % 65536 == 0 && maxChunks == max / 65536 && chunks == (num + 65535) / 65536 && Readable(v, 8)) {
                u8* c0 = At<u8*>(v);
                int good = 0;
                if (Readable(c0, 64 * kItemSize))
                    for (int i = 1; i < 60; ++i) {
                        u8* o = At<u8*>(c0, i * kItemSize + kItemObject);
                        if (Readable(o, 0x28) && At<int>(o, kObjIndex) == i && InRdata(At<u8*>(o))) ++good;
                    }
                if (good > 40) g.objects = p;
            }
        }
    }
    if (!g.nameBlocks) throw Error("name table not found");
    if (!g.objects) throw Error("object table not found");
    // UObject::ProcessEvent is the virtual that tests FunctionFlags & FUNC_Native.
    void** vt = nullptr;
    for (int i = 0; i < ObjCount() && !vt; ++i) {
        Obj o = ObjAt(i);
        if (o && ObjName(o) == "Default__Object") vt = At<void**>(o);
    }
    for (int i = 60; vt && i < 100 && g.processEvent < 0; ++i) {
        const u8* f = static_cast<u8*>(vt[i]);
        if (f < text || f >= textEnd) break;
        for (int k = 0; k < 0x200; ++k)
            if (f[k] == 0xF7 && At<u32>(f, k + 2) == kFuncFlags && At<u32>(f, k + 6) == 0x400) {
                g.processEvent = i;
                break;
            }
    }
    if (g.processEvent < 0) throw Error("ProcessEvent not found");
}

// --- properties --------------------------------------------------------------------------------

inline const std::string& Kind(const u8* prop) {
    static std::unordered_map<const u8*, std::string> kinds;
    const u8* cls = At<u8*>(prop, kFFieldClass);
    auto it = kinds.find(cls);
    if (it != kinds.end()) return it->second;
    std::string k;
    for (size_t off : {0, 8, 16}) {
        const u32 index = At<u32>(cls, off);
        if (!index || index > 0x1000000 || !g.nameBlocks[index >> 16]) continue;
        const std::string& s = NameAt(index);
        if (s.size() > 8 && !s.compare(s.size() - 8, 8, "Property")) { k = s.substr(0, s.size() - 8); break; }
    }
    return kinds.emplace(cls, k).first->second;
}
inline u32 PropOffset(const u8* p) { return At<u32>(p, kPropOffset); }
inline u8* FindProp(Obj st, const std::string& name) {
    for (int n = 0; st && n < 64; st = At<Obj>(st, kStructSuper), ++n)
        for (u8* f = At<u8*>(st, kStructProps); f; f = At<u8*>(f, kFFieldNext)) {
            if (Same(NameAt(At<u32>(f, kFFieldName)), name)) return f;
            // Blueprint structs decorate member names: "Name_12_0123ABCD…".
            const std::string& s = NameAt(At<u32>(f, kFFieldName));
            if (s.size() > name.size() + 33 && !s.compare(0, name.size(), name) && s[name.size()] == '_' && s[s.size() - 33] == '_') return f;
        }
    return nullptr;
}
inline Obj FindFunctionSlow(Obj cls, const std::string& name) {
    for (int n = 0; cls && n < 64; cls = At<Obj>(cls, kStructSuper), ++n)
        for (Obj c = At<Obj>(cls, kStructChildren); c; c = At<Obj>(c, kFieldNext))
            if (Same(NameAt(At<u32>(c, kObjName)), name) && ClassName(c).find("Function") != std::string::npos) return c;
    return nullptr;
}

// What a path has reached: an object, a property's memory, or one pair of a map.
struct Ref {
    enum K { None, Object, Memory, Pair } k = None;
    Obj o = nullptr;
    u8* prop = nullptr;
    u8* addr = nullptr;
};

inline Obj ObjectOf(const Ref& r) {
    if (r.k == Ref::Object) return r.o;
    if (r.k != Ref::Memory) return nullptr;
    const std::string& k = Kind(r.prop);
    if (k == "Object" || k == "Class" || k == "ObjectPtr" || k == "Interface") return At<Obj>(r.addr);
    if (k == "WeakObject") {
        const int i = At<int>(r.addr);
        return i > 0 && i < ObjCount() ? ObjAt(i) : nullptr;
    }
    return nullptr;
}

inline void Invoke(Obj o, Obj fn, void* params) {
    using ProcessEvent = void (*)(Obj, Obj, void*);
    reinterpret_cast<ProcessEvent>(At<void**>(o)[g.processEvent])(o, fn, params);
}

// Parameter memory of a native function is kept between calls: the function assigns its result over
// the previous one, which releases it. A fresh buffer each time would leak every returned string.
inline u8* ParamBuffer(Obj fn) {
    static std::unordered_map<Obj, std::vector<u8>> kept;
    const size_t size = std::max<size_t>(At<u32>(fn, kStructSize), At<u16>(fn, kFuncParmsSize)) + 64;
    auto& b = kept[fn];
    if (b.size() != size || !(At<u32>(fn, kFuncFlags) & 0x400)) b.assign(size, 0);
    return b.data();
}
inline u8* ReturnProp(Obj fn) {
    for (u8* f = At<u8*>(fn, kStructProps); f; f = At<u8*>(f, kFFieldNext))
        if (At<u64>(f, kPropFlags) & kReturnParm) return f;
    return nullptr;
}

struct Found { Obj o = nullptr; int index = -1; ULONGLONG at = 0; };
inline Obj FindFirst(const std::string& cls);
inline Obj FindNamed(const std::string& name);

// Native functions stay where they are; the ones of blueprints can be unloaded and are looked up again.
inline Obj FindFunction(Obj cls, const std::string& name) {
    static std::unordered_map<Obj, std::unordered_map<std::string, Obj>> cache;
    auto& known = cache[cls];
    auto it = known.find(name);
    if (it != known.end()) return it->second;
    Obj fn = FindFunctionSlow(cls, name);
    // the tags of an actor are asked through an interface, which the class chain does not list
    static const Obj tags = FindNamed("GameplayTagAssetInterface");
    if (!fn && tags && name.find("GameplayTag") != std::string::npos) fn = FindFunctionSlow(tags, name);
    if (fn && (At<u32>(fn, kFuncFlags) & 0x400) && ClassName(cls) == "Class") known.emplace(name, fn);
    return fn;
}


inline std::string TextOf(const u8* text) {
    if (!At<void*>(text)) return {};
    static Obj lib = nullptr, fn = nullptr;
    if (!lib) {
        for (int i = 0; i < ObjCount(); ++i) {
            Obj o = ObjAt(i);
            if (o && ObjName(o) == "Default__KismetTextLibrary") { lib = o; break; }
        }
        fn = lib ? FindFunction(ClassOf(lib), "Conv_TextToString") : nullptr;
        if (!fn) throw Error("text conversion not found");
    }
    u8* b = ParamBuffer(fn);
    u8* ret = ReturnProp(fn);
    std::memcpy(b, text, 16);
    Invoke(lib, fn, b);
    const u8* s = b + PropOffset(ret);
    const int n = At<int>(s, 8);
    return n > 1 ? Utf8(At<wchar_t*>(s), n - 1) : std::string();
}

inline void WriteObject(std::string& out, Obj o) {
    if (!o) { out += "null"; return; }
    char b[40];
    std::snprintf(b, sizeof b, "{\"ref\":\"@%llx:%d\"", reinterpret_cast<u64>(o), At<int>(o, kObjIndex));
    out += b;
    out += ",\"class\":";
    js::Quote(out, ClassName(o));
    out += ",\"name\":";
    js::Quote(out, ObjName(o));
    out += '}';
}
inline void WriteNumber(std::string& out, double v) {
    if (!std::isfinite(v)) { out += "null"; return; }
    char b[40];
    std::snprintf(b, sizeof b, "%.9g", v);
    out += b;
}

inline int64_t ReadInt(const u8* p, u32 size, bool isSigned) {
    switch (size) {
        case 1: return isSigned ? At<int8_t>(p) : At<u8>(p);
        case 2: return isSigned ? At<int16_t>(p) : At<u16>(p);
        case 4: return isSigned ? At<int32_t>(p) : static_cast<int64_t>(At<u32>(p));
        default: return At<int64_t>(p);
    }
}

// Visits the live elements of a TSet or TMap: a sparse array with an allocation bit per slot.
template <class F>
inline void EachSparse(const u8* set, u32 stride, F visit) {
    u8* data = At<u8*>(set);
    const int num = At<int>(set, 8);
    const u8* bits = At<u8*>(set, 0x20) ? At<u8*>(set, 0x20) : set + 0x10;
    for (int i = 0; data && i < num && i < 4096; ++i)
        if (At<u32>(bits, static_cast<size_t>(i / 32) * 4) >> (i % 32) & 1)
            if (!visit(data + static_cast<size_t>(i) * stride)) return;
}

inline void Write(std::string& out, const u8* prop, const u8* addr, int depth) {
    const std::string& k = Kind(prop);
    const u32 size = At<u32>(prop, kPropElem);
    if (k == "Bool") out += (addr[At<u8>(prop, kPropExtra + 1)] & At<u8>(prop, kPropExtra + 3)) ? "true" : "false";
    else if (k == "Float") WriteNumber(out, At<float>(addr));
    else if (k == "Double") WriteNumber(out, At<double>(addr));
    else if (k == "Int" || k == "Int64" || k == "Int16" || k == "Int8") out += std::to_string(ReadInt(addr, size, true));
    else if (k == "Byte" || k == "Enum" || k == "UInt32" || k == "UInt16" || k == "UInt64") out += std::to_string(ReadInt(addr, size, false));
    else if (k == "Name") js::Quote(out, FName(addr));
    else if (k == "Str") js::Quote(out, At<int>(addr, 8) > 1 ? Utf8(At<wchar_t*>(addr), At<int>(addr, 8) - 1) : "");
    else if (k == "Text") js::Quote(out, TextOf(addr));
    else if (k == "Object" || k == "Class" || k == "ObjectPtr" || k == "Interface" || k == "WeakObject")
        WriteObject(out, ObjectOf({Ref::Memory, nullptr, const_cast<u8*>(prop), const_cast<u8*>(addr)}));
    else if (depth <= 0) out += "null";
    else if (k == "Struct") {
        out += '{';
        bool first = true;
        for (Obj st = At<Obj>(prop, kPropExtra); st; st = At<Obj>(st, kStructSuper))
            for (u8* f = At<u8*>(st, kStructProps); f; f = At<u8*>(f, kFFieldNext)) {
                if (!first) out += ',';
                first = false;
                js::Quote(out, FName(f + kFFieldName));
                out += ':';
                Write(out, f, addr + PropOffset(f), depth - 1);
            }
        out += '}';
    } else if (k == "Array") {
        u8* inner = At<u8*>(prop, kPropExtra + 8);
        if (!Readable(inner, 0x78) || Kind(inner).empty()) inner = At<u8*>(prop, kPropExtra);
        const u8* data = At<u8*>(addr);
        const int n = At<int>(addr, 8);
        out += '[';
        for (int i = 0; data && i < n && i < 256; ++i) {
            if (i) out += ',';
            Write(out, inner, data + static_cast<size_t>(i) * At<u32>(inner, kPropElem), depth - 1);
        }
        out += ']';
    } else if (k == "Map") {
        u8 *key = At<u8*>(prop, kPropExtra), *val = At<u8*>(prop, kPropExtra + 8);
        out += '[';
        bool first = true;
        EachSparse(addr, At<u32>(prop, kPropExtra + 0x1C), [&](u8* e) {
            if (!first) out += ',';
            first = false;
            out += "{\"k\":";
            Write(out, key, e, depth - 1);
            out += ",\"v\":";
            Write(out, val, e + At<u32>(prop, kPropExtra + 0x10), depth - 1);
            out += '}';
            return true;
        });
        out += ']';
    } else out += "null";
}

// --- object lookup -----------------------------------------------------------------------------

inline Obj FindFirst(const std::string& cls) {
    static std::unordered_map<std::string, Found> cache;
    Found& f = cache[cls];
    const ULONGLONG now = GetTickCount64();
    if (f.o && Listed(f.o, f.index) && Alive(f.o) && IsA(f.o, cls)) return f.o;
    if (!f.o && f.at && now - f.at < 250) return nullptr;
    f = {nullptr, -1, now};
    // Newest first: after a level change the previous instance may linger until it is collected.
    for (int i = ObjCount() - 1; i >= 0; --i) {
        Obj o = ObjAt(i);
        if (!o || (At<u32>(o, kObjFlags) & (kDefaultOrArchetype | kDying)) || !IsA(o, cls)) continue;
        f.o = o;
        f.index = i;
        break;
    }
    return f.o;
}
inline std::vector<Obj> FindAll(const std::string& cls, size_t limit) {
    std::vector<Obj> r;
    std::unordered_map<Obj, bool> match;
    for (int i = 0; i < ObjCount() && r.size() < limit; ++i) {
        Obj o = ObjAt(i);
        if (!o || (At<u32>(o, kObjFlags) & (kDefaultOrArchetype | kDying))) continue;
        auto it = match.find(ClassOf(o));
        if (it == match.end()) it = match.emplace(ClassOf(o), IsA(o, cls)).first;
        if (it->second) r.push_back(o);
    }
    return r;
}
inline Obj FindNamed(const std::string& name) {
    static std::unordered_map<std::string, Found> cache;
    Found& f = cache[name];
    if (f.o && Listed(f.o, f.index) && ObjName(f.o) == name) return f.o;
    f = {};
    for (int i = 0; i < ObjCount() && !f.o; ++i) {
        Obj o = ObjAt(i);
        if (o && ObjName(o) == name) f = {o, i, 0};
    }
    return f.o;
}

// --- paths -------------------------------------------------------------------------------------
//
//   #Class            newest live object of the class (or a subclass)    ##Class   all of them
//   @address:index    an object given out earlier                        =Name     object by exact name
//   .Prop  .Fn()      property, or a function without inputs, called
//   [2]  [*]          one element, or the rest of the path for every element (.k and .v on a map)
//   {A,b=B.C}         an object with the rest of the path split per key
//   ~Class            nothing unless the object is of the class

class Path {
public:
    Path(const std::string& text, std::string& out) : t(text), out(out) {}

    void Eval() {
        size_t i = 0;
        if (t.compare(0, 2, "##") == 0) {
            const std::string cls = Word(i = 2);
            i += cls.size();
            out += '[';
            bool first = true;
            for (Obj o : FindAll(cls, 512)) {
                const size_t mark = out.size();
                if (!first) out += ',';
                const size_t start = out.size();
                Walk({Ref::Object, o}, i);
                if (!out.compare(start, std::string::npos, "null")) out.resize(mark);
                else first = false;
            }
            out += ']';
            return;
        }
        Obj o = Root(t, i);
        if (!o) { out += "null"; return; }
        Walk({Ref::Object, o}, i);
    }

    static void From(Obj o, const std::string& t, std::string& out) { Path(t, out).Walk({Ref::Object, o}, 0); }

    static Obj Root(const std::string& t, size_t& i) {
        if (t.empty()) throw Error("empty path");
        const std::string w = WordAt(t, i = 1);
        i += w.size();
        if (t[0] == '#') return FindFirst(w);
        if (t[0] == '=') return FindNamed(w);
        if (t[0] == '@') {
            Obj o = reinterpret_cast<Obj>(std::strtoull(w.c_str(), nullptr, 16));
            if (i >= t.size() || t[i] != ':') throw Error("malformed object reference");
            const std::string n = WordAt(t, ++i);
            i += n.size();
            if (!Listed(o, std::atoi(n.c_str()))) throw Error("object is gone");
            return o;
        }
        throw Error("path must start with # @ or =");
    }

    // The object a path without lists or selections ends at.
    static Obj Resolve(const std::string& t) {
        std::string ignored;
        Path p(t, ignored);
        size_t i = 0;
        Obj o = Root(t, i);
        if (!o) return nullptr;
        p.keep = true;
        p.Walk({Ref::Object, o}, i);
        return ObjectOf(p.last);
    }
    static Ref Locate(const std::string& t) {
        std::string ignored;
        Path p(t, ignored);
        size_t i = 0;
        Obj o = Root(t, i);
        p.keep = true;
        if (o) p.Walk({Ref::Object, o}, i);
        return p.last;
    }

private:
    const std::string& t;
    std::string& out;
    bool keep = false;
    Ref last;

    static std::string WordAt(const std::string& t, size_t i) {
        size_t e = i;
        while (e < t.size() && (isalnum(static_cast<u8>(t[e])) || t[e] == '_')) ++e;
        return t.substr(i, e - i);
    }
    std::string Word(size_t i) const { return WordAt(t, i); }
    bool Ends(size_t i) const { return i >= t.size() || t[i] == ',' || t[i] == '}'; }
    size_t Skip(size_t i) const {
        for (int d = 0; i < t.size(); ++i) {
            if (t[i] == '{') ++d;
            else if (t[i] == '}' && --d < 0) return i;
            else if (t[i] == ',' && d == 0) return i;
        }
        return i;
    }

    void Walk(Ref r, size_t i) {
        if (Ends(i)) {
            last = r;
            if (keep) return;
            if (r.k == Ref::Object) WriteObject(out, r.o);
            else if (r.k == Ref::Memory) Write(out, r.prop, r.addr, 5);
            else out += "null";
            return;
        }
        if (t[i] == '~') {
            const std::string cls = Word(i + 1);
            Obj o = ObjectOf(r);
            if (!o || !IsA(o, cls)) { out += "null"; return; }
            return Walk(r, i + 1 + cls.size());
        }
        if (t[i] == '{') {
            if (r.k == Ref::Memory && Kind(r.prop) != "Struct" && !ObjectOf(r)) { out += "null"; return; }
            out += '{';
            size_t at = i + 1;
            bool first = true;
            while (at < t.size()) {
                size_t e = Skip(at);
                size_t eq = t.find('=', at);
                std::string key;
                size_t start = at;
                if (eq != std::string::npos && eq < e && t.find_first_of("{.[", at) > eq) key = t.substr(at, eq - at), start = eq + 1;
                else key = Word(at);
                if (!first) out += ',';
                first = false;
                js::Quote(out, key);
                out += ':';
                if (t[start] == '.' || t[start] == '[' || t[start] == '~') Walk(r, start);
                else Member(r, start);
                at = e + 1;
                if (e >= t.size() || t[e] == '}') break;
            }
            out += '}';
            return;
        }
        if (t[i] == '.') return Member(r, i + 1);
        if (t[i] == '[') return Index(r, i);
        throw Error("cannot read path at: " + t.substr(i, 40));
    }

    void Member(Ref r, size_t i) {
        const std::string w = Word(i);
        i += w.size();
        if (r.k == Ref::Pair) {
            u8* val = At<u8*>(r.prop, kPropExtra + 8);
            if (w == "k") return Walk({Ref::Memory, nullptr, At<u8*>(r.prop, kPropExtra), r.addr}, i);
            return Walk({Ref::Memory, nullptr, val, r.addr + At<u32>(r.prop, kPropExtra + 0x10)}, i);
        }
        Obj o = ObjectOf(r);
        if (t.compare(i, 2, "()") == 0) {
            if (!o) { out += "null"; return; }
            Obj fn = FindFunction(ClassOf(o), w);
            if (!fn) throw Error("no function " + w + " on " + ClassName(o));
            u8* b = ParamBuffer(fn);
            Invoke(o, fn, b);
            u8* ret = ReturnProp(fn);
            if (!ret) { out += "null"; return; }
            return Walk({Ref::Memory, nullptr, ret, b + PropOffset(ret)}, i + 2);
        }
        if (o) {
            u8* p = FindProp(ClassOf(o), w);
            if (!p) throw Error("no property " + w + " on " + ClassName(o));
            return Walk({Ref::Memory, nullptr, p, o + PropOffset(p)}, i);
        }
        if (r.k == Ref::Memory && Kind(r.prop) == "Struct") {
            u8* p = FindProp(At<Obj>(r.prop, kPropExtra), w);
            if (!p) throw Error("no member " + w);
            return Walk({Ref::Memory, nullptr, p, r.addr + PropOffset(p)}, i);
        }
        out += "null";
    }

    void Index(Ref r, size_t i) {
        const size_t close = t.find(']', i);
        if (close == std::string::npos) throw Error("unclosed index");
        const std::string w = t.substr(i + 1, close - i - 1);
        const bool all = w == "*";
        const int want = all ? -1 : std::atoi(w.c_str());
        if (r.k != Ref::Memory) { out += "null"; return; }
        const std::string& k = Kind(r.prop);
        std::vector<Ref> items;
        if (k == "Array") {
            u8* inner = At<u8*>(r.prop, kPropExtra + 8);
            if (!Readable(inner, 0x78) || Kind(inner).empty()) inner = At<u8*>(r.prop, kPropExtra);
            u8* data = At<u8*>(r.addr);
            const int n = At<int>(r.addr, 8);
            for (int j = 0; data && j < n && j < 1024; ++j)
                if (all || j == want) items.push_back({Ref::Memory, nullptr, inner, data + static_cast<size_t>(j) * At<u32>(inner, kPropElem)});
        } else if (k == "Map") {
            int j = 0;
            EachSparse(r.addr, At<u32>(r.prop, kPropExtra + 0x1C), [&](u8* e) {
                if (all || j == want) items.push_back({Ref::Pair, nullptr, r.prop, e});
                ++j;
                return true;
            });
        } else throw Error("not a list: " + k);
        if (!all) {
            if (items.empty()) { out += "null"; return; }
            return Walk(items[0], close + 1);
        }
        out += '[';
        for (size_t j = 0; j < items.size(); ++j) {
            if (j) out += ',';
            Walk(items[j], close + 1);
        }
        out += ']';
    }
};

// --- calls -------------------------------------------------------------------------------------

inline void Store(const u8* prop, u8* addr, const js::Value& v, std::vector<std::wstring>& strings) {
    const std::string& k = Kind(prop);
    const u32 size = At<u32>(prop, kPropElem);
    if (k == "Bool") {
        u8& b = addr[At<u8>(prop, kPropExtra + 1)];
        const u8 mask = At<u8>(prop, kPropExtra + 3), set = At<u8>(prop, kPropExtra + 2);
        b = static_cast<u8>(v.b ? (b & ~mask) | (mask == 0xFF ? 1 : set & mask) : b & ~mask);
    } else if (k == "Float") { const float f = static_cast<float>(v.n); std::memcpy(addr, &f, 4); }
    else if (k == "Double") std::memcpy(addr, &v.n, 8);
    else if (k.find("Int") != std::string::npos || k == "Byte" || k == "Enum") {
        const int64_t n = static_cast<int64_t>(v.n);
        std::memcpy(addr, &n, size);
    } else if (k == "Object" || k == "Class" || k == "ObjectPtr") {
        Obj o = v.kind == js::Value::String ? Path::Resolve(v.s) : nullptr;
        std::memcpy(addr, &o, 8);
    } else if (k == "Str") {
        strings.push_back(Wide(v.s));
        const wchar_t* p = strings.back().c_str();
        const int n = static_cast<int>(strings.back().size()) + 1;
        std::memcpy(addr, &p, 8);
        std::memcpy(addr + 8, &n, 4);
        std::memcpy(addr + 12, &n, 4);
    } else if (k == "Struct" && v.kind == js::Value::Object) {
        for (auto& m : v.o) {
            u8* p = FindProp(At<Obj>(prop, kPropExtra), m.first);
            if (!p) throw Error("no member " + m.first);
            Store(p, addr + PropOffset(p), m.second, strings);
        }
    } else throw Error("cannot pass a value of kind " + k);
}

inline void Call(std::string& out, Obj o, const std::string& name, const js::Value* args) {
    Obj fn = FindFunction(ClassOf(o), name);
    if (!fn) throw Error("no function " + name + " on " + ClassName(o));
    u8* b = ParamBuffer(fn);
    std::vector<std::wstring> strings;
    strings.reserve(16);
    std::vector<u8*> outs;
    for (u8* f = At<u8*>(fn, kStructProps); f; f = At<u8*>(f, kFFieldNext)) {
        const u64 flags = At<u64>(f, kPropFlags);
        if (!(flags & kParm)) continue;
        const js::Value* v = nullptr;
        if (args)
            for (auto& m : args->o)
                if (Same(m.first, NameAt(At<u32>(f, kFFieldName)))) v = &m.second;
        if (flags & (kReturnParm | kOutParm)) outs.push_back(f);
        if (flags & kReturnParm) continue;
        if (!(flags & kOutParm) || v) std::memset(b + PropOffset(f), 0, static_cast<size_t>(At<u32>(f, kPropElem)) * At<u32>(f, kPropDim));
        if (v) Store(f, b + PropOffset(f), *v, strings);
    }
    Invoke(o, fn, b);
    out += '{';
    for (size_t i = 0; i < outs.size(); ++i) {
        if (i) out += ',';
        js::Quote(out, FName(outs[i] + kFFieldName));
        out += ':';
        Write(out, outs[i], b + PropOffset(outs[i]), 4);
    }
    out += '}';
}

// --- user interface ----------------------------------------------------------------------------

// Default objects of the engine's static function libraries.
inline Obj Library(const std::string& cls) {
    static std::unordered_map<std::string, Obj> known;
    auto it = known.find(cls);
    if (it != known.end()) return it->second;
    Obj o = FindNamed("Default__" + cls);
    if (!o) throw Error(cls + " not found");
    return known[cls] = o;
}

template <class T>
inline T CallFor(Obj o, const char* name, const std::vector<std::pair<const char*, std::pair<const void*, size_t>>>& args = {}) {
    Obj fn = FindFunction(ClassOf(o), name);
    if (!fn) throw Error(std::string("no function ") + name);
    u8* b = ParamBuffer(fn);
    for (auto& a : args) {
        u8* p = nullptr;
        for (u8* f = At<u8*>(fn, kStructProps); f && !p; f = At<u8*>(f, kFFieldNext))
            if (Same(NameAt(At<u32>(f, kFFieldName)), a.first)) p = f;
        if (!p) throw Error(std::string("no parameter ") + a.first);
        std::memcpy(b + PropOffset(p), a.second.first, std::min<size_t>(a.second.second, At<u32>(p, kPropElem)));
    }
    Invoke(o, fn, b);
    T r{};
    if (u8* ret = ReturnProp(fn)) std::memcpy(&r, b + PropOffset(ret), std::min<size_t>(sizeof(T), At<u32>(ret, kPropElem)));
    return r;
}
struct Vec2 { double x, y; };
struct Vec3 { double x, y, z; };
struct Geometry { u8 raw[128]; };

inline Obj ObjProp(Obj o, const char* name) {
    u8* p = FindProp(ClassOf(o), name);
    return p ? At<Obj>(o, PropOffset(p)) : nullptr;
}

// Walks the widgets on screen: every text and every button that is not hidden by itself or a parent.
class Interface {
public:
    // Paths read from the widget a button belongs to; the first with a text names what the button stands for.
    static inline std::vector<std::string> itemPaths;

    Interface(std::string& out, HWND window) : out(out) {
        ClientToScreen(window, &origin);
        GetClientRect(window, &client);
    }
    void Write() {
        out += '[';
        for (Obj w : FindAll("UserWidget", 1024))
            if (CallFor<bool>(w, "IsInViewport")) User(w, ObjName(w), 1);
        out += ']';
    }

private:
    std::string& out;
    POINT origin{0, 0};
    RECT client{};
    bool first = true;

    static float Number(Obj w, const char* prop) {
        u8* p = FindProp(ClassOf(w), prop);
        return p ? At<float>(w, PropOffset(p)) : 1.f;
    }
    // Slate visibility: 0 visible, 1 collapsed, 2 hidden, 3 and 4 not hit-testable.
    static bool Shown(Obj w) {
        const u8 v = CallFor<u8>(w, "GetVisibility");
        return v != 1 && v != 2 && Number(w, "RenderOpacity") > 0.02f;
    }
    void User(Obj w, const std::string& owner, int depth) {
        if (!Shown(w)) return;
        Obj tree = ObjProp(w, "WidgetTree");
        Obj root = tree ? ObjProp(tree, "RootWidget") : nullptr;
        if (root) Node(root, owner, w, depth);
    }
    void Emit(Obj w, const char* kind, const std::string& owner, Obj user, const std::string& text) {
        const Geometry geo = CallFor<Geometry>(w, "GetCachedGeometry");
        Obj lib = Library("SlateBlueprintLibrary");
        const Vec2 size = CallFor<Vec2>(lib, "GetLocalSize", {{"Geometry", {&geo, sizeof geo}}});
        // a widget that was never laid out has no box, or an endless one
        if (!(size.x >= 1 && size.y >= 1 && size.x < 1e5 && size.y < 1e5)) return;
        const Vec2 zero{0, 0};
        const Vec2 a = CallFor<Vec2>(lib, "LocalToAbsolute", {{"Geometry", {&geo, sizeof geo}}, {"LocalCoordinate", {&zero, sizeof zero}}});
        const Vec2 b = CallFor<Vec2>(lib, "LocalToAbsolute", {{"Geometry", {&geo, sizeof geo}}, {"LocalCoordinate", {&size, sizeof size}}});
        if (!std::isfinite(a.x + a.y + b.x + b.y) || client.right <= 0) return;
        char box[160];
        std::snprintf(box, sizeof box, ",\"x\":%.4f,\"y\":%.4f,\"w\":%.4f,\"h\":%.4f", ((a.x + b.x) / 2 - origin.x) / client.right,
                      ((a.y + b.y) / 2 - origin.y) / client.bottom, (b.x - a.x) / client.right, (b.y - a.y) / client.bottom);
        if (!first) out += ',';
        first = false;
        out += std::string("{\"kind\":\"") + kind + "\",\"in\":";
        js::Quote(out, owner);
        out += ",\"class\":";
        js::Quote(out, ClassName(user));
        out += ",\"name\":";
        js::Quote(out, ObjName(w));
        if (!text.empty()) {
            out += ",\"text\":";
            js::Quote(out, text);
        }
        if (*kind == 'b') out += CallFor<bool>(w, "GetIsEnabled") && CallFor<u8>(w, "GetVisibility") == 0 ? ",\"on\":true" : ",\"on\":false";
        out += box;
        if (*kind == 'b') {
            char ref[48];
            std::snprintf(ref, sizeof ref, ",\"ref\":\"@%llx:%d\"", reinterpret_cast<u64>(user), At<int>(user, kObjIndex));
            out += ref;
            Item(user);
        }
        out += '}';
    }
    void Item(Obj user) {
        for (const std::string& path : itemPaths) {
            if (!FindProp(ClassOf(user), path.substr(0, path.find('.')))) continue;
            std::string value;
            Path::From(user, "." + path, value);
            if (value.size() < 3 || value[0] != '"') continue;
            out += ",\"item\":" + value;
            return;
        }
    }
    void Node(Obj w, const std::string& owner, Obj user, int depth) {
        if (depth > 60 || !Shown(w)) return;
        if (IsA(w, "UserWidget")) return User(w, owner + "/" + ObjName(w), depth + 1);
        if (IsA(w, "TextBlock") || IsA(w, "RichTextBlock") || IsA(w, "EditableText") || IsA(w, "EditableTextBox")) {
            u8* p = FindProp(ClassOf(w), "Text");
            const std::string text = p && Kind(p) == "Text" ? TextOf(w + PropOffset(p)) : "";
            if (!text.empty()) Emit(w, "text", owner, user, text);
            return;
        }
        if (IsA(w, "Button")) Emit(w, "button", owner, user, "");
        u8* slots = FindProp(ClassOf(w), "Slots");
        if (!slots) return;
        const Obj* data = At<Obj*>(w, PropOffset(slots));
        const int n = At<int>(w, PropOffset(slots) + 8);
        int only = -1;
        if (IsA(w, "WidgetSwitcher")) only = CallFor<int>(w, "GetActiveWidgetIndex");
        for (int i = 0; data && i < n && i < 512; ++i) {
            if (only >= 0 && i != only) continue;
            Obj content = data[i] ? ObjProp(data[i], "Content") : nullptr;
            if (content) Node(content, owner, user, depth + 1);
        }
    }
};

// Where an actor is on screen, as fractions of the window.
inline void OnScreen(std::string& out, Obj actor, double dz) {
    Obj pc = FindFirst("PlayerController");
    if (!pc) throw Error("no player controller");
    Vec3 at = CallFor<Vec3>(actor, "K2_GetActorLocation");
    at.z += dz;
    const bool relative = false;
    Obj fn = FindFunction(ClassOf(pc), "ProjectWorldLocationToScreen");
    if (!fn) throw Error("no projection");
    const bool ok = CallFor<bool>(pc, "ProjectWorldLocationToScreen", {{"WorldLocation", {&at, sizeof at}}, {"bPlayerViewportRelative", {&relative, 1}}});
    u8* b = ParamBuffer(fn);
    u8* screen = nullptr;
    for (u8* f = At<u8*>(fn, kStructProps); f && !screen; f = At<u8*>(f, kFFieldNext))
        if (NameAt(At<u32>(f, kFFieldName)) == "ScreenLocation") screen = f;
    int w = 0, h = 0;
    Obj size = FindFunction(ClassOf(pc), "GetViewportSize");
    if (size && screen) {
        const Vec2 p = At<Vec2>(b, PropOffset(screen));
        u8* sb = ParamBuffer(size);
        Invoke(pc, size, sb);
        w = At<int>(sb, 0);
        h = At<int>(sb, 4);
        char s[96];
        std::snprintf(s, sizeof s, "{\"ok\":%s,\"x\":%.4f,\"y\":%.4f}", ok ? "true" : "false", w ? p.x / w : 0, h ? p.y / h : 0);
        out += s;
    } else out += "null";
}

}  // namespace ue
