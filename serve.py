#!/usr/bin/env python3
"""静态服务器：附加 COOP/COEP 响应头，使页面进入跨域隔离状态，
从而可用 SharedArrayBuffer 在 4 个 Web Worker 间共享 1200 万条样本。
用法：python3 serve.py [端口]  →  http://localhost:8000/"""
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        super().end_headers()


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    print(f'http://localhost:{port}/')
    ThreadingHTTPServer(('0.0.0.0', port), Handler).serve_forever()
