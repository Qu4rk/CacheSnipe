#!/usr/bin/env python3
"""Exercise the built plugin in a real V2 host against a loopback-only model."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class MockModel(BaseHTTPRequestHandler):
    requests = 0

    def log_message(self, *_args):
        pass

    def do_POST(self):
        type(self).requests += 1
        self.rfile.read(int(self.headers.get("Content-Length", "0")))
        if type(self).requests > 6:
            self.send_error(429)
            return
        common = {"id": "chatcmpl-local", "object": "chat.completion.chunk", "created": int(time.time()), "model": "test"}
        chunks = [
            {**common, "choices": [{"index": 0, "delta": {"role": "assistant", "content": "OK"}, "finish_reason": None}]},
            {**common, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
             "usage": {"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110,
                       "prompt_tokens_details": {"cached_tokens": 90}}},
        ]
        body = ("".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", default=os.environ.get("CACHESNIPE_V2_BIN", "opencode"))
    args = parser.parse_args()
    version = subprocess.run([args.binary, "--version"], check=True, capture_output=True, text=True, timeout=10).stdout.strip()
    if "v2." not in version:
        raise RuntimeError("Specify an OpenCode V2 executable with --binary or CACHESNIPE_V2_BIN")
    project = Path(__file__).resolve().parent.parent
    if not (project / "dist/src/plugin.js").is_file():
        raise RuntimeError("Build CacheSnipe before running this check")
    server = ThreadingHTTPServer(("127.0.0.1", 0), MockModel)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix="cachesnipe-v2-host-") as root:
            root = Path(root)
            for name in ("config", "data", "cache", "state", "project", "stats"):
                (root / name).mkdir()
            config = {
                "plugins": [{"package": project.as_uri(), "options": {"statsDir": str(root / "stats"), "mode": "safe"}}],
                "providers": {"local": {"name": "Local probe", "env": ["CACHESNIPE_FAKE_KEY"],
                    "package": "@opencode/ai/providers/openai-compatible",
                    "settings": {"baseURL": f"http://127.0.0.1:{server.server_port}/v1"},
                    "models": {"test": {"name": "Probe"}}}},
            }
            config_path = root / "config.json"
            config_path.write_text(json.dumps(config))
            env = os.environ.copy()
            env.update({"OPENCODE_CONFIG": str(config_path), "XDG_CONFIG_HOME": str(root / "config"),
                "XDG_DATA_HOME": str(root / "data"), "XDG_CACHE_HOME": str(root / "cache"), "XDG_STATE_HOME": str(root / "state"),
                "CACHESNIPE_FAKE_KEY": "local-test", "OPENCODE_DISABLE_AUTOUPDATE": "true", "OPENCODE_DISABLE_MODELS_FETCH": "true",
                "HTTP_PROXY": "http://127.0.0.1:9", "HTTPS_PROXY": "http://127.0.0.1:9", "NO_PROXY": "127.0.0.1,localhost"})
            result = subprocess.run([args.binary, "run", "--standalone", "--model", "local/test", "probe"],
                cwd=root / "project", env=env, capture_output=True, text=True, timeout=30)
            if result.returncode != 0:
                raise RuntimeError(f"OpenCode exited with status {result.returncode}; inspect host configuration")
            sessions = list((root / "stats" / "sessions").glob("*.json"))
            if len(sessions) != 1:
                raise RuntimeError(f"Expected one observed session; found {len(sessions)}")
            stats = json.loads(sessions[0].read_text())
            if (stats.get("providerID"), stats.get("modelID"), stats.get("turns"), stats.get("cacheRead"), stats.get("missInput")) != ("local", "test", 1, 90, 10):
                raise RuntimeError("Host-reported usage did not match the synthetic model response")
            if not 1 <= MockModel.requests <= 6:
                raise RuntimeError("Unexpected loopback request count")
            print(f"OpenCode V2 host check passed ({version}; {MockModel.requests} loopback request(s))")
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
