// Minimal JSON: a DOM parser for one-line requests and an append-only writer.
#pragma once
#include <cstdio>
#include <cstdlib>
#include <map>
#include <memory>
#include <string>
#include <vector>

namespace js {

struct Value {
    enum Kind { Null, Bool, Number, String, Array, Object } kind = Null;
    bool b = false;
    double n = 0;
    std::string s;
    std::vector<Value> a;
    std::vector<std::pair<std::string, Value>> o;

    const Value* get(const char* key) const {
        for (auto& p : o)
            if (p.first == key) return &p.second;
        return nullptr;
    }
    std::string str(const char* key, const char* fallback = "") const {
        auto* v = get(key);
        return v && v->kind == String ? v->s : fallback;
    }
    double num(const char* key, double fallback) const {
        auto* v = get(key);
        return v && v->kind == Number ? v->n : fallback;
    }
    bool flag(const char* key, bool fallback) const {
        auto* v = get(key);
        return v && v->kind == Bool ? v->b : fallback;
    }
};

class Parser {
public:
    explicit Parser(const std::string& text) : t(text) {}
    bool parse(Value& out) {
        if (!value(out, 0)) return false;
        ws();
        return i == t.size();
    }

private:
    const std::string& t;
    size_t i = 0;
    void ws() {
        while (i < t.size() && (t[i] == ' ' || t[i] == '\t' || t[i] == '\r' || t[i] == '\n')) ++i;
    }
    bool lit(const char* w) {
        const size_t n = std::char_traits<char>::length(w);
        if (t.compare(i, n, w) != 0) return false;
        i += n;
        return true;
    }
    static void utf8(std::string& s, unsigned c) {
        if (c < 0x80) s += static_cast<char>(c);
        else if (c < 0x800) { s += static_cast<char>(0xC0 | c >> 6); s += static_cast<char>(0x80 | (c & 63)); }
        else if (c < 0x10000) { s += static_cast<char>(0xE0 | c >> 12); s += static_cast<char>(0x80 | (c >> 6 & 63)); s += static_cast<char>(0x80 | (c & 63)); }
        else { s += static_cast<char>(0xF0 | c >> 18); s += static_cast<char>(0x80 | (c >> 12 & 63)); s += static_cast<char>(0x80 | (c >> 6 & 63)); s += static_cast<char>(0x80 | (c & 63)); }
    }
    bool hex4(unsigned& c) {
        if (i + 4 > t.size()) return false;
        c = static_cast<unsigned>(std::strtoul(t.substr(i, 4).c_str(), nullptr, 16));
        i += 4;
        return true;
    }
    bool string(std::string& s) {
        ++i;
        while (i < t.size()) {
            const char c = t[i++];
            if (c == '"') return true;
            if (c != '\\') { s += c; continue; }
            if (i >= t.size()) return false;
            const char e = t[i++];
            switch (e) {
                case 'n': s += '\n'; break;
                case 'r': s += '\r'; break;
                case 't': s += '\t'; break;
                case 'b': s += '\b'; break;
                case 'f': s += '\f'; break;
                case 'u': {
                    unsigned c1 = 0, c2 = 0;
                    if (!hex4(c1)) return false;
                    if (c1 >= 0xD800 && c1 < 0xDC00 && t.compare(i, 2, "\\u") == 0) {
                        i += 2;
                        if (!hex4(c2)) return false;
                        c1 = 0x10000 + ((c1 - 0xD800) << 10) + (c2 - 0xDC00);
                    }
                    utf8(s, c1);
                    break;
                }
                default: s += e;
            }
        }
        return false;
    }
    bool value(Value& v, int depth) {
        if (depth > 32) return false;
        ws();
        if (i >= t.size()) return false;
        const char c = t[i];
        if (c == '{') {
            v.kind = Value::Object;
            ++i; ws();
            if (i < t.size() && t[i] == '}') { ++i; return true; }
            for (;;) {
                ws();
                if (i >= t.size() || t[i] != '"') return false;
                std::string key;
                if (!string(key)) return false;
                ws();
                if (i >= t.size() || t[i++] != ':') return false;
                v.o.emplace_back(std::move(key), Value{});
                if (!value(v.o.back().second, depth + 1)) return false;
                ws();
                if (i >= t.size()) return false;
                if (t[i] == ',') { ++i; continue; }
                return t[i++] == '}';
            }
        }
        if (c == '[') {
            v.kind = Value::Array;
            ++i; ws();
            if (i < t.size() && t[i] == ']') { ++i; return true; }
            for (;;) {
                v.a.emplace_back();
                if (!value(v.a.back(), depth + 1)) return false;
                ws();
                if (i >= t.size()) return false;
                if (t[i] == ',') { ++i; continue; }
                return t[i++] == ']';
            }
        }
        if (c == '"') { v.kind = Value::String; return string(v.s); }
        if (c == 't') { v.kind = Value::Bool; v.b = true; return lit("true"); }
        if (c == 'f') { v.kind = Value::Bool; return lit("false"); }
        if (c == 'n') return lit("null");
        char* end = nullptr;
        v.n = std::strtod(t.c_str() + i, &end);
        if (end == t.c_str() + i) return false;
        i = static_cast<size_t>(end - t.c_str());
        v.kind = Value::Number;
        return true;
    }
};

inline void Quote(std::string& out, const std::string& s) {
    out += '"';
    for (unsigned char c : s) {
        if (c == '"') out += "\\\"";
        else if (c == '\\') out += "\\\\";
        else if (c == '\n') out += "\\n";
        else if (c == '\r') out += "\\r";
        else if (c == '\t') out += "\\t";
        else if (c < 0x20) { char b[8]; std::snprintf(b, sizeof b, "\\u%04x", c); out += b; }
        else out += static_cast<char>(c);
    }
    out += '"';
}

}  // namespace js
