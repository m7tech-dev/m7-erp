#!/usr/bin/env node
/* M7 — verificação de release. Roda no build da Vercel (e pode rodar no PC: node check-release.js).
   Se algo estiver quebrado/incompleto, o build FALHA e a Vercel mantém no ar a versão anterior boa.
   Sem dependências. */
"use strict";
const fs = require("fs"), path = require("path"), cp = require("child_process");
const root = __dirname, errors = [], warns = [];
const read = f => fs.readFileSync(path.join(root, f), "utf8");
const has = f => fs.existsSync(path.join(root, f));

if (!has("index.html") || !has("sw.js")) { console.error("ERRO: index.html ou sw.js ausente."); process.exit(1); }
const html = read("index.html"), sw = read("sw.js");

// 1) index.html completo (upload cortado)
if (html.length < 100000) errors.push("index.html muito pequeno (" + html.length + " bytes) — upload incompleto?");
if (!/<\/(html|script|style|body)>\s*$/i.test(html.trim())) errors.push("index.html termina no meio de um bloco — arquivo cortado no upload?");
if (!/<\/html>/i.test(html)) errors.push("index.html sem </html>.");

// 2) scripts locais citados no HTML existem e passam na checagem de sintaxe
const scripts = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]).filter(s => !/^(https?:)?\/\//.test(s));
for (const s of scripts) {
  const f = s.split("?")[0].replace(/^\.\//, "");
  if (!has(f)) { errors.push("index.html usa " + f + " mas o arquivo NÃO está na pasta."); continue; }
  const r = cp.spawnSync(process.execPath, ["--check", path.join(root, f)], { encoding: "utf8" });
  if (r.status !== 0) errors.push("Erro de sintaxe em " + f + ": " + (r.stderr || "").split("\n").slice(0, 3).join(" "));
}

// 3) sw.js: lista de arquivos do cache
const m = sw.match(/APP_ASSETS\s*=\s*\[([\s\S]*?)\]/);
const assets = m ? [...m[1].matchAll(/["']([^"']+)["']/g)].map(x => x[1]) : [];
if (!assets.length) errors.push("sw.js: APP_ASSETS não encontrado.");
for (const a of assets) { if (a !== "./" && !has(a.replace(/^\.\//, ""))) errors.push("sw.js lista " + a + " mas o arquivo não existe."); }
for (const s of scripts) { const f = "./" + s.split("?")[0].replace(/^\.\//, ""); if (!assets.includes(f)) warns.push(f + " é usado no index.html mas não está no APP_ASSETS do sw.js (não funcionará offline)."); }
const sv = (sw.match(/CACHE_NAME\s*=\s*["']m7-controle-(v\d+)["']/) || [])[1];
if (!sv) errors.push("sw.js: CACHE_NAME fora do padrão m7-controle-vNN.");

// 4) manifest
try { const mf = JSON.parse(read("manifest.json")); for (const i of mf.icons || []) if (!has(i.src)) errors.push("manifest.json cita " + i.src + " que não existe."); }
catch (e) { errors.push("manifest.json inválido: " + e.message); }

// 5) avisos (não bloqueiam)
const av = (html.match(/APP_VERSION\s*=\s*["'](v\d+)["']/) || [])[1];
if (av && sv && av !== sv) warns.push("APP_VERSION do index.html (" + av + ") difere do cache do sw.js (" + sv + ").");
for (const f of fs.readdirSync(root).filter(f => f.endsWith(".js") && !["sw.js", "server.js", "check-release.js"].includes(f)))
  if (!scripts.includes(f)) warns.push(f + " está na pasta mas não é carregado pelo index.html.");

warns.forEach(w => console.warn("AVISO:", w));
if (errors.length) { errors.forEach(e => console.error("ERRO:", e)); console.error("\nRelease BLOQUEADA — a versão anterior continua no ar."); process.exit(1); }
console.log("Release OK · cache " + sv + " · " + scripts.length + " scripts verificados.");
