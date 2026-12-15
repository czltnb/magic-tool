"""macOS 检测器：通过 CGWindowList 找出 sharingState = none 的屏上窗口并按特征打分。

依赖: pip install pyobjc-framework-Quartz
用法: python3 detect_macos.py [--all] [--json]

注意：不同 macOS 版本对 kCGWindowSharingState 的上报和对 ScreenCaptureKit 的影响有过变化，
请在你要覆盖的每个系统版本上用 sample/ 实测确认。
"""
import json
import subprocess
import sys

if sys.platform != "darwin":
    sys.exit("仅支持 macOS")

try:
    import Quartz
except ImportError:
    sys.exit("请先安装: pip install pyobjc-framework-Quartz")

SHARING = {0: "none", 1: "readOnly", 2: "readWrite"}
NORMAL_LEVEL = Quartz.CGWindowLevelForKey(Quartz.kCGNormalWindowLevelKey)


def proc_path(pid):
    try:
        return subprocess.run(["ps", "-o", "comm=", "-p", str(pid)],
                              capture_output=True, text=True).stdout.strip()
    except Exception:
        return None


def main():
    show_all = "--all" in sys.argv
    wins = Quartz.CGWindowListCopyWindowInfo(
        Quartz.kCGWindowListOptionOnScreenOnly, Quartz.kCGNullWindowID) or []
    results = []
    for w in wins:
        sharing = int(w.get("kCGWindowSharingState", 1))
        if not show_all and sharing != 0:
            continue
        pid = int(w.get("kCGWindowOwnerPID", 0))
        layer = int(w.get("kCGWindowLayer", 0))
        alpha = float(w.get("kCGWindowAlpha", 1.0))
        b = w.get("kCGWindowBounds", {})
        path = proc_path(pid)
        flags = {
            "above_normal_level": layer > NORMAL_LEVEL,
            "translucent": alpha < 1.0,
            "electron": bool(path and ("Electron" in path or "Helper" in path or ".app/Contents/MacOS" in path)),
        }
        score = (50 if sharing == 0 else 0) + 15 * flags["above_normal_level"] \
            + 5 * flags["translucent"] + 10 * flags["electron"]
        results.append({
            "window_id": w.get("kCGWindowNumber"), "pid": pid,
            "owner": w.get("kCGWindowOwnerName"), "exe": path,
            "name": w.get("kCGWindowName"), "sharing": SHARING.get(sharing, sharing),
            "layer": layer, "alpha": alpha,
            "bounds": [b.get("X"), b.get("Y"), b.get("Width"), b.get("Height")],
            "flags": flags, "score": score,
        })
    results.sort(key=lambda r: -r["score"])

    if "--json" in sys.argv:
        print(json.dumps(results, ensure_ascii=False, indent=2, default=str))
        return
    if not results:
        print("未发现 sharingState=none 的屏上窗口。")
    for r in results:
        on = [k for k, v in r["flags"].items() if v]
        print(f"[score {r['score']:3d}] sharing={r['sharing']:<9} layer={r['layer']:<5} "
              f"pid={r['pid']:<6} {r['owner']}  ({r['exe']})")
        print(f"            bounds={r['bounds']} alpha={r['alpha']} flags={on}")


if __name__ == "__main__":
    main()
