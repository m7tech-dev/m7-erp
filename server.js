#!/usr/bin/env node
/* M7 print bridge — ponte local para impressoras térmicas de rede (TCP 9100 / RAW).
   Navegadores não abrem sockets TCP; esta ponte recebe os bytes ESC/POS do M7 ERP e os repassa à impressora.
   Sem dependências: apenas Node.js 16+.  Uso:  node server.js
   Variáveis opcionais:
     BRIDGE_PORT=9101              porta local da ponte
     ALLOWED_ORIGINS=https://erp.m7tech.app.br,https://outro.dominio   origens autorizadas a imprimir
     ALLOW_PUBLIC_IPS=1            (não recomendado) permite imprimir em IP fora da rede local
     ALLOWED_PRINTER_PORTS=9100,515  portas de impressora permitidas (padrão: 9100-9109, 515, 631)
     ALLOW_NO_ORIGIN=1             aceita chamadas sem Origin (apenas para testes com curl) */
"use strict";
const http = require("http");
const net = require("net");

const VERSION = "1";
const PORT = Number(process.env.BRIDGE_PORT) || 9101;
const ORIGINS = (process.env.ALLOWED_ORIGINS || "https://erp.m7tech.app.br")
  .split(",").map(s => s.trim()).filter(Boolean);
const MAX_BYTES = 1024 * 1024;
const PORTS = (process.env.ALLOWED_PRINTER_PORTS || "9100,9101,9102,9103,9104,9105,9106,9107,9108,9109,515,631")
  .split(",").map(x => Number(x.trim())).filter(Boolean);

function isPrivateHost(h) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 127 || (a === 169 && b === 254);
}

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Private-Network", "true"); // Chrome: site público -> localhost
    return true;
  }
  return !origin && !!process.env.ALLOW_NO_ORIGIN; // sem Origin só com ALLOW_NO_ORIGIN=1 (testes com curl)
}
const json = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };

function sendRaw(host, port, data) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = err => { if (done) return; done = true; sock.destroy(); err ? reject(err) : resolve(); };
    sock.setTimeout(8000, () => finish(new Error("Tempo esgotado ao conectar na impressora " + host + ":" + port + ".")));
    sock.on("error", e => finish(new Error("Impressora inacessível (" + e.code + "). Confira IP, porta e se está ligada.")));
    sock.on("connect", () => sock.end(data, () => setTimeout(() => finish(), 300)));
  });
}

http.createServer((req, res) => {
  if (!cors(req, res)) return json(res, 403, { ok: false, error: "Origem não autorizada. Ajuste ALLOWED_ORIGINS." });
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  if (req.method === "GET" && req.url === "/health") return json(res, 200, { ok: true, version: VERSION });
  if (req.method === "POST" && req.url === "/print") {
    const chunks = []; let size = 0;
    req.on("data", c => { size += c.length; if (size > MAX_BYTES * 2) { req.destroy(); } else chunks.push(c); });
    req.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const host = String(body.host || ""), port = Number(body.port) || 9100;
        if (!net.isIP(host)) return json(res, 400, { ok: false, error: "IP inválido." });
        if (!process.env.ALLOW_PUBLIC_IPS && !isPrivateHost(host)) return json(res, 400, { ok: false, error: "Só é permitido imprimir em IPs da rede local." });
        if (!(port >= 1 && port <= 65535) || !PORTS.includes(port)) return json(res, 400, { ok: false, error: "Porta não autorizada. Ajuste ALLOWED_PRINTER_PORTS." });
        const data = Buffer.from(String(body.data || ""), "base64");
        if (!data.length || data.length > MAX_BYTES) return json(res, 400, { ok: false, error: "Dados de impressão inválidos." });
        await sendRaw(host, port, data);
        json(res, 200, { ok: true });
      } catch (e) { json(res, 502, { ok: false, error: e.message || "Falha ao imprimir." }); }
    });
    return;
  }
  json(res, 404, { ok: false, error: "Rota não encontrada." });
}).listen(PORT, "127.0.0.1", () => {
  console.log("M7 print bridge v" + VERSION + " ativa em http://127.0.0.1:" + PORT);
  console.log("Origens autorizadas: " + ORIGINS.join(", "));
});
