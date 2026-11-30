// Tiny static server for the e2e suites: serves web/ (plus /fixtures/ and
// /e2e-page.html from tests/) with correct MIME types and WITHOUT COOP/COEP
// headers, like GitHub Pages. Node-only, test code.
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const WEB = path.join(ROOT, "web");
const FIXTURES = path.join(ROOT, "tests", "fixtures");
const PAGE = path.join(ROOT, "tests", "e2e-page.html");
const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".onnx": "application/octet-stream", ".bin": "application/octet-stream",
};

/**
 * @param {{prefix?: string}} [opts] prefix, e.g. "/grain-preview": serve web/ ONLY
 *   under that path (like GitHub project pages, https://<user>.github.io/<repo>/);
 *   everything outside it is 404, so a root-absolute URL in the app breaks, and
 *   "/grain-preview" redirects to "/grain-preview/". Without a prefix: web/ at the
 *   root plus /fixtures/ and /e2e-page.html (the worker suite's harness).
 */
export function startServer({ prefix = "" } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      let pathname = decodeURIComponent(new URL(req.url, "http://x").pathname);
      if (prefix) {
        if (pathname === prefix) { res.writeHead(301, { location: `${prefix}/` }).end(); return; }
        if (!pathname.startsWith(`${prefix}/`)) { res.writeHead(404).end("not found"); return; }
        pathname = pathname.slice(prefix.length); // "/..." relative to web/
      }
      let file;
      if (!prefix && pathname === "/e2e-page.html") file = PAGE;
      else if (!prefix && pathname.startsWith("/fixtures/")) file = path.join(FIXTURES, pathname.slice("/fixtures/".length));
      else file = path.join(WEB, pathname === "/" ? "index.html" : pathname);
      const root = file.startsWith(FIXTURES) ? FIXTURES : file === PAGE ? PAGE : WEB;
      if (!path.resolve(file).startsWith(root)) { res.writeHead(403).end(); return; }
      if (!(await stat(file)).isFile()) throw new Error("not a file");
      const body = await readFile(file);
      res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "content-length": body.length });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}
