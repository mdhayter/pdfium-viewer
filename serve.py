#!/usr/bin/env python3
"""Minimal local HTTP server for the PDFium PWA with proper MIME types."""

import http.server
import os
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
ROOT = os.path.dirname(os.path.abspath(__file__))


class PwaHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript; charset=utf-8',
        '.mjs': 'text/javascript; charset=utf-8',
        '.wasm': 'application/wasm',
        '.webmanifest': 'application/manifest+json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.pdf': 'application/pdf',
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()


if __name__ == '__main__':
    with http.server.ThreadingHTTPServer(('0.0.0.0', PORT), PwaHandler) as httpd:
        print(f'PDFium Viewer PWA running at http://localhost:{PORT}')
        print(f'Sample PDF test URL:        http://localhost:{PORT}/?file=sample.pdf')
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
