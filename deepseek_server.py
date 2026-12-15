"""本地 DeepSeek 代理：把 OpenAI 兼容的 /v1/chat/completions 请求转发到 DeepSeek 官方 API。

样本 (sample/main.js) 只连接本机；DEEPSEEK_API_KEY 只保存在本进程，
不会写入日志或暴露给渲染进程。请求和响应（SSE 流式）原样透传。
默认模型 deepseek-flash 支持 OpenAI 格式的图片输入，可以直接读取整屏截图。

用法:
    export DEEPSEEK_API_KEY=sk-...
    python3 deepseek_server.py [端口，默认 8765]

可选环境变量:
    DEEPSEEK_MODEL      deepseek-flash（默认，支持图片）/ deepseek-v4-pro 等
    DEEPSEEK_THINKING   disabled（默认，直接回答）/ enabled / keep（沿用请求里的设置）
    DEEPSEEK_BASE_URL   默认 https://api.deepseek.com
    DEEPSEEK_TIMEOUT    上游超时秒数，默认 120

也可以把 DEEPSEEK_API_KEY=sk-... 写进项目根目录的 .env（已在 .gitignore 中忽略）。
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

ROOT = Path(__file__).resolve().parent
ALLOWED_PATHS = {"/v1/chat/completions", "/chat/completions"}
MAX_REQUEST_BYTES = 64 * 1024 * 1024  # DeepSeek 请求体上限为 48 MiB，这里留出余量
MAX_ERROR_BYTES = 64 * 1024


def load_dotenv(path: Path) -> None:
    """读取简单的 KEY=VALUE 形式的 .env；已存在的环境变量优先。"""
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line.startswith("export "):
            line = line[len("export "):].strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


load_dotenv(ROOT / ".env")

API_KEY = os.environ.get("DEEPSEEK_API_KEY", "").strip()
MODEL = os.environ.get("DEEPSEEK_MODEL", "deepseek-flash").strip() or "deepseek-flash"
THINKING = os.environ.get("DEEPSEEK_THINKING", "disabled").strip().lower()
BASE_URL = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com").rstrip("/")
UPSTREAM_URL = BASE_URL + "/chat/completions"
try:
    TIMEOUT = float(os.environ.get("DEEPSEEK_TIMEOUT", "120"))
except ValueError:
    TIMEOUT = 120.0


def log_event(event: str, **fields: Any) -> None:
    record: Dict[str, Any] = {"ts": datetime.now().isoformat(timespec="milliseconds"), "event": event}
    record.update(fields)
    print(json.dumps(record, ensure_ascii=False), flush=True)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    # ---------- 响应工具 ----------

    def _send_full(self, status: int, content_type: str, data: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        try:
            self.wfile.write(data)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def send_json(self, status: int, payload: Dict[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_full(status, "application/json; charset=utf-8", data)

    def stream_sse(self, resp: Any, started: float) -> Tuple[Optional[float], int, int]:
        """把上游 SSE 逐行转发给客户端，返回 (ttfb_ms, chunks, bytes)。"""
        self.send_response(resp.status)
        self.send_header("Content-Type", resp.headers.get("Content-Type", "text/event-stream"))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        ttfb_ms: Optional[float] = None
        chunks = 0
        total = 0
        try:
            for line in resp:
                if not line:
                    continue
                if ttfb_ms is None:
                    ttfb_ms = round((time.monotonic() - started) * 1000, 1)
                frame = f"{len(line):x}\r\n".encode("ascii") + line + b"\r\n"
                self.wfile.write(frame)
                self.wfile.flush()
                chunks += 1
                total += len(line)
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            log_event("client_disconnected")
        except Exception as e:  # 已经把 200 响应头发给客户端，只能记录并断开
            log_event("stream_error", error=str(e))
        return ttfb_ms, chunks, total

    # ---------- 请求处理 ----------

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path == "/healthz":
            self.send_json(200, {
                "ok": True,
                "model": MODEL,
                "thinking": THINKING or "passthrough",
                "upstream": UPSTREAM_URL,
                "key_configured": bool(API_KEY),
            })
        else:
            self.send_json(404, {"error": {"message": f"unknown path: {self.path}"}})

    def do_POST(self) -> None:
        path = self.path.split("?", 1)[0].rstrip("/") or "/"
        if path not in ALLOWED_PATHS:
            self.send_json(404, {"error": {"message": f"unknown path: {self.path}"}})
            return
        # 只给本机非浏览器客户端使用，避免网页跨站消耗本地配置的 key
        if self.headers.get("Origin"):
            self.send_json(403, {"error": {"message": "this proxy only accepts local non-browser clients"}})
            return
        content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if content_type != "application/json":
            self.send_json(415, {"error": {"message": "Content-Type must be application/json"}})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0:
            self.send_json(400, {"error": {"message": "missing or invalid Content-Length"}})
            return
        if length > MAX_REQUEST_BYTES:
            self.send_json(413, {"error": {"message": f"request body exceeds {MAX_REQUEST_BYTES} bytes"}})
            return

        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError as e:
            self.send_json(400, {"error": {"message": f"request body is not valid JSON: {e}"}})
            return
        if not isinstance(payload, dict):
            self.send_json(400, {"error": {"message": "request body must be a JSON object"}})
            return

        # 由代理决定真实模型；默认关闭思考模式，尽快返回最终答案
        payload["model"] = MODEL
        if THINKING in ("enabled", "disabled"):
            payload["thinking"] = {"type": THINKING}
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")

        # 日志只记录元数据，不记录 key 与图片内容
        log_event(
            "request",
            path=self.path,
            bytes=length,
            model=MODEL,
            stream=bool(payload.get("stream")),
            user_agent=self.headers.get("User-Agent"),
            x_sample=self.headers.get("X-Sample"),
        )

        if not API_KEY:
            self.send_json(500, {"error": {"message": "DEEPSEEK_API_KEY is not configured on the proxy server"}})
            return

        req = urllib.request.Request(
            UPSTREAM_URL,
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {API_KEY}",
                "Accept": "text/event-stream, application/json",
                "User-Agent": "overlay-detection-lab/deepseek-proxy",
            },
        )
        started = time.monotonic()
        try:
            resp = urllib.request.urlopen(req, timeout=TIMEOUT)
        except urllib.error.HTTPError as e:
            data = e.read(MAX_ERROR_BYTES)
            self._send_full(e.code, e.headers.get("Content-Type", "application/json"), data)
            log_event(
                "response",
                status=e.code,
                ms=round((time.monotonic() - started) * 1000, 1),
                error=data.decode("utf-8", "replace")[:500],
            )
            return
        except Exception as e:  # URLError / 超时 / DNS 失败等
            message = getattr(e, "reason", e)
            log_event("upstream_error", error=str(message))
            self.send_json(502, {"error": {"message": f"failed to reach DeepSeek API: {message}"}})
            return

        ttfb_ms: Optional[float] = None
        chunks = 0
        total = 0
        upstream_status = resp.status
        with resp:
            upstream_type = resp.headers.get("Content-Type", "application/json")
            try:
                if "text/event-stream" in upstream_type.lower():
                    ttfb_ms, chunks, total = self.stream_sse(resp, started)
                else:
                    data = resp.read()
                    self._send_full(upstream_status, upstream_type, data)
                    chunks = 1
                    total = len(data)
                    ttfb_ms = round((time.monotonic() - started) * 1000, 1)
            except Exception as e:
                log_event("upstream_read_error", error=str(e))

        log_event(
            "response",
            status=upstream_status,
            ttfb_ms=ttfb_ms,
            ms=round((time.monotonic() - started) * 1000, 1),
            chunks=chunks,
            bytes=total,
        )

    def log_message(self, *args: Any) -> None:
        pass


def main() -> None:
    try:
        port = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("PORT", "8765"))
    except ValueError:
        print("端口必须是数字", file=sys.stderr)
        raise SystemExit(2)
    if not API_KEY:
        print("错误: 未检测到 DEEPSEEK_API_KEY。", file=sys.stderr)
        print("请先执行: export DEEPSEEK_API_KEY=sk-...", file=sys.stderr)
        print(f"或写入 {ROOT / '.env'}（DEEPSEEK_API_KEY=sk-...，已在 .gitignore 中忽略）", file=sys.stderr)
        raise SystemExit(1)

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"DeepSeek proxy listening on http://127.0.0.1:{port}/v1/chat/completions", flush=True)
    print(f"  upstream: {UPSTREAM_URL}", flush=True)
    print(f"  model: {MODEL} (thinking: {THINKING or 'passthrough'})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
