"""Windows 检测器：枚举所有可见顶层窗口，找出"从屏幕采集中排除"的窗口并按特征打分。

纯标准库 (ctypes)，Windows 10 2004+。建议用与目标进程同级或更高权限运行。
用法: python detect_windows.py [--all] [--json]
"""
import ctypes
import ctypes.wintypes as wt
import json
import os
import sys

if sys.platform != "win32":
    sys.exit("仅支持 Windows")

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

WDA = {0x00: "WDA_NONE", 0x01: "WDA_MONITOR", 0x11: "WDA_EXCLUDEFROMCAPTURE"}

GWL_EXSTYLE = -20
WS_EX_TOPMOST = 0x00000008
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_LAYERED = 0x00080000
WS_EX_NOACTIVATE = 0x08000000
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

GetWindowLong = getattr(user32, "GetWindowLongPtrW", None) or user32.GetWindowLongW
GetWindowLong.restype = ctypes.c_ssize_t
GetWindowLong.argtypes = [wt.HWND, ctypes.c_int]

EnumWindowsProc = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)


def proc_path(pid):
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return None
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wt.DWORD(len(buf))
        if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return buf.value
    finally:
        kernel32.CloseHandle(h)
    return None


def looks_like_electron(path):
    if not path:
        return False
    d = os.path.dirname(path)
    return (os.path.exists(os.path.join(d, "resources", "app.asar"))
            or os.path.exists(os.path.join(d, "resources", "app"))
            or os.path.basename(path).lower() == "electron.exe")


def analyze(hwnd):
    aff = wt.DWORD(0)
    user32.GetWindowDisplayAffinity(hwnd, ctypes.byref(aff))
    ex = GetWindowLong(hwnd, GWL_EXSTYLE) & 0xFFFFFFFF
    pid = wt.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    title = ctypes.create_unicode_buffer(256)
    user32.GetWindowTextW(hwnd, title, 256)
    rect = wt.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    path = proc_path(pid.value)

    flags = {
        "topmost": bool(ex & WS_EX_TOPMOST),
        "click_through": bool(ex & WS_EX_TRANSPARENT),
        "toolwindow": bool(ex & WS_EX_TOOLWINDOW),
        "layered": bool(ex & WS_EX_LAYERED),
        "noactivate": bool(ex & WS_EX_NOACTIVATE),
        "electron": looks_like_electron(path),
    }
    # 打分权重可按实测调整；采集排除是主信号，其余为辅助
    score = 0
    if aff.value == 0x11:
        score += 50
    elif aff.value == 0x01:
        score += 30
    score += 10 * flags["topmost"] + 10 * flags["click_through"] + 8 * flags["toolwindow"]
    score += 5 * flags["layered"] + 7 * flags["noactivate"] + 10 * flags["electron"]

    return {
        "hwnd": hex(hwnd), "pid": pid.value, "exe": path, "title": title.value,
        "rect": [rect.left, rect.top, rect.right, rect.bottom],
        "affinity": WDA.get(aff.value, hex(aff.value)), "exstyle": hex(ex),
        "flags": flags, "score": score,
    }


def main():
    show_all = "--all" in sys.argv
    results = []

    @EnumWindowsProc
    def cb(hwnd, _):
        if user32.IsWindowVisible(hwnd):
            r = analyze(hwnd)
            if show_all or r["affinity"] != "WDA_NONE":
                results.append(r)
        return True

    user32.EnumWindows(cb, 0)
    results.sort(key=lambda r: -r["score"])

    if "--json" in sys.argv:
        print(json.dumps(results, ensure_ascii=False, indent=2))
        return
    if not results:
        print("未发现采集排除的可见窗口。")
    for r in results:
        on = [k for k, v in r["flags"].items() if v]
        print(f"[score {r['score']:3d}] {r['affinity']:<24} pid={r['pid']:<6} {r['exe']}")
        print(f"            title={r['title']!r} rect={r['rect']} flags={on}")


if __name__ == "__main__":
    main()
