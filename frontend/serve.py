"""Tiny dev server for CSUniMap that tells the browser never to cache files.
Run it from inside the frontend folder:   python serve.py
Then open http://localhost:8000
"""
import http.server
import socketserver


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(("", 8000), NoCacheHandler) as server:
    print("CSUniMap running at http://localhost:8000  (Ctrl+C to stop)")
    server.serve_forever()
