import http from "node:http";
import { loadConfig } from "./config.mjs";

export function createServer(config = loadConfig()) {
  return http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, signup: config.allowSignup }));
      return;
    }
    res.writeHead(404).end();
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  createServer(config).listen(config.port, config.host, () => {
    console.log(`notes server on http://${config.host}:${config.port}`);
  });
}
