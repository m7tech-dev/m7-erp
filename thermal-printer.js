/* M7 ERP — Integração de impressão térmica (cupom não fiscal, ESC/POS).
   Conexões: navegador/driver do sistema, USB (WebUSB), Bluetooth BLE (Web Bluetooth),
   Serial / Bluetooth clássico (Web Serial) e Rede/IP (via ponte local m7-print-bridge).
   Depende do núcleo carregado antes: S, $, R, D, esc, save, toast. */
(() => {
  if (typeof S === "undefined" || typeof $ === "undefined") return;

  /* ---------- Configuração do aparelho (não é por empresa: USB/Bluetooth são locais) ---------- */
  const CFG_KEY = "m7:thermal:v1";
  const DEFAULTS = {
    mode: "browser", width: 58, codepage: "cp850", copies: 1, cut: true, drawer: false, auto: false,
    baud: 9600, host: "", port: 9100, bridge: "http://127.0.0.1:9101", usbId: null
  };
  const loadCfg = () => {
    try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(CFG_KEY) || "{}")) }; }
    catch (_) { return { ...DEFAULTS }; }
  };
  let cfg = loadCfg();
  const saveCfg = () => { try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (_) { toast("Não foi possível salvar a configuração neste aparelho."); } };

  /* Larguras suportadas: mm do papel -> colunas de texto (fonte A, 12 dots).
     48 mm: área útil ~40 mm (320 dots) => 26 colunas. Ajuste aqui se a sua impressora imprimir mais/menos. */
  const PAPER_COLS = { 48: 26, 58: 32, 80: 48 };
  const paperMm = () => (PAPER_COLS[Number(cfg.width)] ? Number(cfg.width) : 58);
  const COLS = () => PAPER_COLS[paperMm()];
  const info = () => (S.shop_info && typeof S.shop_info === "object" ? S.shop_info : {});

  /* ---------- Codificação de caracteres (acentos do português) ---------- */
  const CP_SELECT = { cp850: 2, cp860: 3, cp1252: 16 };
  const HIGH = {
    cp850: { "Ç":0x80,"ü":0x81,"é":0x82,"â":0x83,"ä":0x84,"à":0x85,"å":0x86,"ç":0x87,"ê":0x88,"ë":0x89,"è":0x8A,"ï":0x8B,"î":0x8C,"ì":0x8D,"Ä":0x8E,"Å":0x8F,"É":0x90,"ô":0x93,"ö":0x94,"ò":0x95,"û":0x96,"ù":0x97,"Ö":0x99,"Ü":0x9A,"á":0xA0,"í":0xA1,"ó":0xA2,"ú":0xA3,"ñ":0xA4,"Ñ":0xA5,"ª":0xA6,"º":0xA7,"Á":0xB5,"Â":0xB6,"À":0xB7,"ã":0xC6,"Ã":0xC7,"Ê":0xD2,"Ë":0xD3,"È":0xD4,"Í":0xD6,"Î":0xD7,"Ì":0xDE,"Ó":0xE0,"Ô":0xE2,"Ò":0xE3,"õ":0xE4,"Õ":0xE5,"Ú":0xE9,"Û":0xEA,"Ù":0xEB,"°":0xF8 },
    cp860: { "Ç":0x80,"ü":0x81,"é":0x82,"â":0x83,"ã":0x84,"à":0x85,"Á":0x86,"ç":0x87,"ê":0x88,"Ê":0x89,"è":0x8A,"Í":0x8B,"Ô":0x8C,"ì":0x8D,"Ã":0x8E,"Â":0x8F,"É":0x90,"À":0x91,"È":0x92,"ô":0x93,"õ":0x94,"ò":0x95,"Ú":0x96,"ù":0x97,"Ì":0x98,"Õ":0x99,"Ü":0x9A,"Ù":0x9D,"Ó":0x9F,"á":0xA0,"í":0xA1,"ó":0xA2,"ú":0xA3,"ñ":0xA4,"Ñ":0xA5,"ª":0xA6,"º":0xA7,"°":0xF8 }
  };
  function encode(text, codepage) {
    const out = [];
    const table = HIGH[codepage];
    for (const ch of String(text ?? "")) {
      const c = ch.codePointAt(0);
      if (c === 10) { out.push(10); continue; }
      if (c >= 32 && c < 127) { out.push(c); continue; }
      if (codepage === "cp1252" && c >= 160 && c <= 255) { out.push(c); continue; }
      if (table && table[ch] != null) { out.push(table[ch]); continue; }
      const base = ch.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      out.push(base.length === 1 && base.charCodeAt(0) < 127 && base.charCodeAt(0) >= 32 ? base.charCodeAt(0) : 63);
    }
    return out;
  }

  /* ---------- Layout padronizado do cupom ---------- */
  const money = n => Number(n || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const qtyFmt = n => Number(n).toLocaleString("pt-BR", { maximumFractionDigits: 3 });
  const clean = s => String(s ?? "").replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\uFE0F]/gu, "").replace(/\s+/g, " ").trim();

  function wrap(text, width) {
    const words = clean(text).split(" ").filter(Boolean), lines = [];
    let cur = "";
    for (let w of words) {
      while (w.length > width) { if (cur) { lines.push(cur); cur = ""; } lines.push(w.slice(0, width)); w = w.slice(width); }
      if (!cur) cur = w; else if ((cur + " " + w).length <= width) cur += " " + w; else { lines.push(cur); cur = w; }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  /* Documento = lista de linhas {text, bold, dbl}. O alinhamento é feito por espaços, então
     o texto do cupom, a pré-visualização e a impressão do navegador ficam idênticos. */
  class Doc {
    constructor(cols) { this.cols = cols; this.lines = []; }
    line(text = "", o = {}) {
      const w = o.dbl ? Math.floor(this.cols / 2) : this.cols;
      for (const part of (text === "" ? [""] : wrap(text, w))) {
        let t = part;
        if (o.align === "center") t = " ".repeat(Math.max(0, Math.floor((w - t.length) / 2))) + t;
        else if (o.align === "right") t = " ".repeat(Math.max(0, w - t.length)) + t;
        this.lines.push({ text: t, bold: !!o.bold, dbl: !!o.dbl });
      }
      return this;
    }
    center(t, o = {}) { return this.line(t, { ...o, align: "center" }); }
    sep(ch = "-") { this.lines.push({ text: ch.repeat(this.cols), bold: false, dbl: false }); return this; }
    lr(l, r, o = {}) {
      const w = o.dbl ? Math.floor(this.cols / 2) : this.cols;
      const lead = (String(l ?? "").match(/^ +/) || [""])[0];
      l = lead + clean(l); r = clean(r);
      if (l.length + r.length + 1 > w) {
        const first = wrap(l, w);
        first.forEach((x, i) => { if (i < first.length - 1) this.lines.push({ text: x, bold: !!o.bold, dbl: !!o.dbl }); });
        const last = first[first.length - 1] || "";
        if (last.length + r.length + 1 <= w) this.lines.push({ text: last + " ".repeat(w - last.length - r.length) + r, bold: !!o.bold, dbl: !!o.dbl });
        else { this.lines.push({ text: last, bold: !!o.bold, dbl: !!o.dbl }); this.lines.push({ text: " ".repeat(Math.max(0, w - r.length)) + r, bold: !!o.bold, dbl: !!o.dbl }); }
        return this;
      }
      this.lines.push({ text: l + " ".repeat(w - l.length - r.length) + r, bold: !!o.bold, dbl: !!o.dbl });
      return this;
    }
    blank(n = 1) { for (let i = 0; i < n; i++) this.lines.push({ text: "", bold: false, dbl: false }); return this; }
    text() { return this.lines.map(l => l.text).join("\n"); }
  }

  function companyHeader(doc) {
    const i = info();
    doc.center(S.shop || "M7 ERP", { bold: true, dbl: true });
    if (i.doc) doc.center("CNPJ/CPF: " + i.doc);
    if (i.addr) doc.center(i.addr);
    if (i.phone) doc.center("Tel: " + i.phone);
  }

  /* Itens: usa tx.items; se a venda antiga não tiver itens, tenta ler "2x Produto, 1x Outro". */
  function itemsOf(tx) {
    if (Array.isArray(tx.items) && tx.items.length) {
      return tx.items.map(i => {
        const qty = Number(i.qty) || 1, unit = i.unit_price != null ? Number(i.unit_price) : Number(i.price) || 0;
        const total = i.line_total != null ? Number(i.line_total) : unit * qty;
        return { name: i.name || "Item", qty, unit, total };
      });
    }
    const parts = String(tx.desc || "").split(/,\s*(?=\d+(?:[.,]\d+)?x\s)/);
    const parsed = parts.map(p => p.match(/^(\d+(?:[.,]\d+)?)x\s+(.+)$/)).filter(Boolean);
    if (parsed.length === parts.length && parsed.length) {
      return parsed.map(m => ({ name: m[2], qty: Number(m[1].replace(",", ".")), unit: null, total: null }));
    }
    return null;
  }

  function buildSale(tx, cols) {
    const doc = new Doc(cols);
    companyHeader(doc);
    doc.sep("=");
    doc.center("COMPROVANTE NÃO FISCAL", { bold: true });
    doc.sep("=");
    doc.line("Nº: " + String(tx.id || "").slice(-5).toUpperCase());
    doc.line("Data: " + (tx.date ? D(tx.date) : new Date().toLocaleDateString("pt-BR")));
    doc.line("Impresso: " + new Date().toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }));
    doc.line("Cliente: " + (tx.client || "Consumidor"));
    doc.sep();
    const items = itemsOf(tx);
    if (items) {
      doc.lr("ITEM", "TOTAL", { bold: true });
      items.forEach(it => {
        doc.line(it.name);
        if (it.total != null) doc.lr("  " + qtyFmt(it.qty) + " x " + money(it.unit), money(it.total));
        else doc.line("  Qtd: " + qtyFmt(it.qty));
      });
    } else {
      doc.line("Ref.: " + (tx.desc || "Venda"));
    }
    doc.sep();
    const total = Number(tx.amount) || 0, disc = Number(tx.disc) || 0;
    const sub = tx.subtotal != null ? Number(tx.subtotal) : total + disc;
    if (disc > 0) { doc.lr("Subtotal", "R$ " + money(sub)); doc.lr("Desconto", "- R$ " + money(disc)); }
    doc.lr("TOTAL", "R$ " + money(total), { bold: true, dbl: true });
    doc.sep();
    doc.lr("Forma de pagamento:", tx.method || "—");
    doc.sep();
    doc.center(info().foot || "Obrigado pela preferência!");
    doc.blank();
    doc.center("Este documento não tem valor fiscal.");
    doc.center("M7 ERP - M7 TECH");
    return doc;
  }

  function buildTest(cols) {
    const doc = new Doc(cols);
    companyHeader(doc);
    doc.sep("=");
    doc.center("TESTE DE IMPRESSÃO", { bold: true });
    doc.sep("=");
    doc.line("Largura: " + paperMm() + " mm (" + cols + " colunas)");
    doc.line("Conexão: " + MODE_LABEL[cfg.mode]);
    doc.line("1234567890".repeat(5).slice(0, cols));
    doc.line("Acentos: ação, coração, você, çÇ, éÉ, íÍ, óÓ, úÚ, ãÃ, õÕ");
    doc.line("Texto em negrito", { bold: true });
    doc.sep();
    doc.line("Arroz tipo 1 5kg");
    doc.lr("  2 x " + money(24.9), money(49.8));
    doc.line("Feijão carioca 1kg");
    doc.lr("  1 x " + money(8.5), money(8.5));
    doc.sep();
    doc.lr("TOTAL", "R$ " + money(58.3), { bold: true, dbl: true });
    doc.lr("Forma de pagamento:", "Pix");
    doc.sep();
    doc.center("Se os acentos saíram errados,");
    doc.center("troque a opção Acentuação.");
    doc.blank();
    doc.center("Este documento não tem valor fiscal.");
    return doc;
  }

  /* ---------- ESC/POS ---------- */
  function toBytes(doc, c) {
    const b = [];
    const push = (...a) => { for (const x of a) b.push(x); };
    for (let copy = 0; copy < Math.max(1, Number(c.copies) || 1); copy++) {
      push(0x1B, 0x40);                                   // ESC @  inicializa
      if (CP_SELECT[c.codepage] != null) push(0x1B, 0x74, CP_SELECT[c.codepage]); // ESC t n  página de código
      if (c.drawer && copy === 0) push(0x1B, 0x70, 0x00, 0x19, 0xFA);              // ESC p  abre gaveta
      for (const l of doc.lines) {
        if (l.bold) push(0x1B, 0x45, 1);
        if (l.dbl) push(0x1D, 0x21, 0x11);                // GS !  dobro largura e altura
        for (const x of encode(l.text, c.codepage)) push(x);
        push(0x0A);
        if (l.dbl) push(0x1D, 0x21, 0x00);
        if (l.bold) push(0x1B, 0x45, 0);
      }
      if (c.cut) push(0x1B, 0x64, 3, 0x1D, 0x56, 0x42, 0x00); // avança e corta (parcial)
      else push(0x1B, 0x64, 5);
    }
    return new Uint8Array(b);
  }

  /* ---------- Transportes ---------- */
  const T = { usb: null, usbEp: null, bt: null, btChar: null, port: null };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const friendly = (e, what) => {
    const n = e && e.name;
    if (n === "NotFoundError" || n === "AbortError") return "Seleção cancelada ou nenhuma impressora encontrada.";
    if (n === "SecurityError") return "O navegador bloqueou o acesso. Toque em \"Selecionar impressora\" para autorizar.";
    if (n === "NetworkError") return "Conexão perdida com a impressora (" + what + "). Verifique o cabo/energia e tente de novo.";
    if (n === "InvalidStateError") return "A porta já está em uso por outro programa. Feche-o e tente de novo.";
    return (e && e.message) || "Falha ao imprimir.";
  };

  async function usbConnect(interactive) {
    if (!navigator.usb) throw Error("Este navegador não suporta USB. Use Chrome ou Edge (computador ou Android).");
    if (T.usb && T.usb.opened && T.usbEp != null) return;
    const list = await navigator.usb.getDevices();
    const id = cfg.usbId;
    let d = list.find(x => id && x.vendorId === id.v && x.productId === id.p) || (list.length === 1 && !interactive ? list[0] : null);
    if (!d) {
      if (!interactive) throw Error("Selecione a impressora USB em Cadastros > Impressora.");
      d = await navigator.usb.requestDevice({ filters: [] });
    }
    if (!d.opened) await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    let found = null;
    for (const itf of d.configuration.interfaces) {
      for (const alt of itf.alternates) {
        const ep = alt.endpoints.find(e => e.direction === "out" && e.type === "bulk");
        if (ep && (!found || alt.interfaceClass === 7)) found = { itf, alt, ep };
      }
    }
    if (!found) throw Error("Este dispositivo USB não tem saída de impressão. Escolha a impressora correta.");
    if (!found.itf.claimed) await d.claimInterface(found.itf.interfaceNumber);
    if (found.alt.alternateSetting) await d.selectAlternateInterface(found.itf.interfaceNumber, found.alt.alternateSetting);
    T.usb = d; T.usbEp = found.ep.endpointNumber;
    cfg.usbId = { v: d.vendorId, p: d.productId, n: d.productName || "" }; saveCfg();
  }
  async function usbWrite(bytes, interactive) {
    await usbConnect(interactive);
    for (let i = 0; i < bytes.length; i += 4096) {
      const r = await T.usb.transferOut(T.usbEp, bytes.slice(i, i + 4096));
      if (r.status !== "ok") throw Error("A impressora USB recusou os dados (" + r.status + ").");
    }
  }

  const BT_SERVICES = [
    "000018f0-0000-1000-8000-00805f9b34fb", "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
    "49535343-fe7d-4ae5-8fa9-9fafd205e455", "0000ff00-0000-1000-8000-00805f9b34fb",
    "0000ffe0-0000-1000-8000-00805f9b34fb", "0000fee7-0000-1000-8000-00805f9b34fb"
  ];
  async function btConnect(interactive) {
    if (!navigator.bluetooth) throw Error("Este navegador não suporta Bluetooth BLE. Use Chrome ou Edge; para impressora Bluetooth clássica use a conexão Serial.");
    if (T.btChar && T.bt && T.bt.gatt.connected) return;
    if (!T.bt) {
      if (!interactive) throw Error("Selecione a impressora Bluetooth em Cadastros > Impressora.");
      T.bt = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BT_SERVICES });
      T.bt.addEventListener("gattserverdisconnected", () => { T.btChar = null; });
    }
    const server = await T.bt.gatt.connect();
    let pick = null;
    for (const s of await server.getPrimaryServices()) {
      for (const ch of await s.getCharacteristics()) {
        if (ch.properties.write || ch.properties.writeWithoutResponse) { pick = pick || ch; if (ch.properties.writeWithoutResponse) { pick = ch; break; } }
      }
      if (pick) break;
    }
    if (!pick) throw Error("Não encontrei um canal de impressão neste dispositivo Bluetooth. Se ela for Bluetooth clássico (SPP), use a conexão Serial.");
    T.btChar = pick;
  }
  async function btWrite(bytes, interactive) {
    await btConnect(interactive);
    const ch = T.btChar, noResp = ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse;
    for (let i = 0; i < bytes.length; i += 100) {
      const part = bytes.slice(i, i + 100);
      if (noResp) await ch.writeValueWithoutResponse(part); else await ch.writeValue(part);
      await sleep(25);
    }
  }

  async function serialConnect(interactive) {
    if (!navigator.serial) throw Error("Este navegador não suporta conexão Serial. Use Chrome ou Edge.");
    if (T.port && T.port.writable) return;
    let port = (await navigator.serial.getPorts())[0];
    if (!port) {
      if (!interactive) throw Error("Selecione a impressora em Cadastros > Impressora.");
      port = await navigator.serial.requestPort();
    }
    try { await port.open({ baudRate: Number(cfg.baud) || 9600 }); }
    catch (e) { if (e.name !== "InvalidStateError") throw e; }
    T.port = port;
  }
  async function serialWrite(bytes, interactive) {
    await serialConnect(interactive);
    const w = T.port.writable.getWriter();
    try { for (let i = 0; i < bytes.length; i += 512) await w.write(bytes.slice(i, i + 512)); }
    finally { w.releaseLock(); }
  }

  const b64 = bytes => { let s = ""; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)); return btoa(s); };
  function bridgeUrl(path) {
    const base = String(cfg.bridge || "").trim().replace(/\/+$/, "");
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(base)) throw Error("Endereço da ponte inválido. Use http://127.0.0.1:9101 (ponte instalada neste computador).");
    return base + path;
  }
  async function networkWrite(bytes) {
    const host = String(cfg.host || "").trim(), port = Number(cfg.port) || 9100;
    if (!host) throw Error("Informe o IP da impressora.");
    let res;
    try {
      res = await fetch(bridgeUrl("/print"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ host, port, data: b64(bytes) }) });
    } catch (_) { throw Error("Não consegui falar com a ponte de impressão. Confirme que o m7-print-bridge está em execução."); }
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) throw Error(j.error || "A ponte não conseguiu imprimir (HTTP " + res.status + ").");
  }

  /* Impressão pelo navegador / driver do sistema (qualquer impressora instalada, inclusive via RawBT no Android) */
  function browserPrint(doc, c) {
    const cols = doc.cols, mm = PAPER_COLS[Number(c.width)] ? Number(c.width) : 58;
    /* 48 mm: calcula a fonte para as colunas caberem no papel (Courier ~0,6 em por caractere). 58/80 mantêm 12px. */
    const fs = mm === 48 ? ((mm - 2) / cols / 0.6).toFixed(3) + "mm" : "12px";
    const body = doc.lines.map(l => {
      let t = esc(l.text) || "&nbsp;";
      if (l.bold) t = "<b>" + t + "</b>";
      return l.dbl ? '<div style="font-size:200%;line-height:1.1;white-space:pre">' + t + "</div>" : '<div style="white-space:pre">' + t + "</div>";
    }).join("");
    const html = '<!doctype html><html><head><meta charset="utf-8"><title>Cupom</title><style>@page{size:' + mm + 'mm auto;margin:0}html,body{margin:0;background:#fff;color:#000}body{width:' + mm + 'mm;padding:2mm 1mm;box-sizing:border-box;font:' + fs + '/1.25 "Courier New",ui-monospace,monospace}.c{width:' + cols + 'ch;margin:0 auto}</style></head><body><div class="c">' + body + "</div></body></html>";
    const fr = document.createElement("iframe");
    fr.setAttribute("aria-hidden", "true");
    fr.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
    document.body.appendChild(fr);
    fr.onload = () => {
      try { fr.contentWindow.focus(); fr.contentWindow.print(); }
      catch (_) { toast("Não foi possível abrir a impressão do navegador."); }
      setTimeout(() => fr.remove(), 60000);
    };
    fr.srcdoc = html;
  }

  const MODE_LABEL = { browser: "Navegador / driver", usb: "USB", bluetooth: "Bluetooth BLE", serial: "Serial / Bluetooth clássico", network: "Rede / IP" };
  let BUSY = false;
  async function send(doc, interactive) {
    if (BUSY) throw Error("Já existe uma impressão em andamento.");
    BUSY = true;
    try {
      if (cfg.mode === "browser") return browserPrint(doc, cfg);
      const bytes = toBytes(doc, cfg);
      if (cfg.mode === "usb") await usbWrite(bytes, interactive);
      else if (cfg.mode === "bluetooth") await btWrite(bytes, interactive);
      else if (cfg.mode === "serial") await serialWrite(bytes, interactive);
      else if (cfg.mode === "network") await networkWrite(bytes);
    } catch (e) { throw Error(friendly(e, MODE_LABEL[cfg.mode])); }
    finally { BUSY = false; }
  }

  /* ---------- API usada pelo app ---------- */
  let LAST = null;
  window.thermalSetReceipt = tx => { LAST = tx; };
  window.thermalPrintReceipt = async (tx, interactive = true) => {
    const t = tx || LAST;
    if (!t) return toast("Nenhum recibo para imprimir.");
    try { await send(buildSale(t, COLS()), interactive); if (cfg.mode !== "browser") toast("Cupom enviado para a impressora."); }
    catch (e) { toast(e.message); status(e.message, true); }
  };
  window.thermalOnReceipt = tx => {            // chamado ao abrir o recibo logo após a venda
    LAST = tx;
    if (cfg.auto && S.tx && S.tx.some(x => x.id === tx.id)) window.thermalPrintReceipt(tx, false);
  };

  /* ---------- Tela de configuração ---------- */
  function status(msg, bad) { const el = $("th-status"); if (!el) return; el.textContent = msg || ""; el.style.color = bad ? "var(--red,#dc2626)" : ""; }
  function refreshUI() {
    if (!$("th-mode")) return;
    $("th-mode").value = cfg.mode; $("th-width").value = String(cfg.width); $("th-cp").value = cfg.codepage;
    $("th-copies").value = String(cfg.copies); $("th-baud").value = String(cfg.baud);
    $("th-cut").checked = !!cfg.cut; $("th-drawer").checked = !!cfg.drawer; $("th-auto").checked = !!cfg.auto;
    $("th-host").value = cfg.host || ""; $("th-port").value = cfg.port || 9100; $("th-bridge").value = cfg.bridge || "";
    $("th-serial-box").style.display = cfg.mode === "serial" ? "" : "none";
    $("th-net-box").style.display = cfg.mode === "network" ? "" : "none";
    $("th-pair").style.display = ["usb", "bluetooth", "serial"].includes(cfg.mode) ? "" : "none";
    $("th-cp-box").style.display = cfg.mode === "browser" ? "none" : "";
    const sup = { usb: !!navigator.usb, bluetooth: !!navigator.bluetooth, serial: !!navigator.serial };
    let msg = "";
    if (cfg.mode in sup && !sup[cfg.mode]) msg = "Este navegador não suporta esta conexão. Use Chrome ou Edge.";
    else if (cfg.mode === "usb" && cfg.usbId) msg = "Impressora USB salva: " + (cfg.usbId.n || "ID " + cfg.usbId.v + ":" + cfg.usbId.p) + ".";
    status(msg, !!msg && msg.startsWith("Este"));
  }
  window.thermalLoadFields = () => {
    const i = info();
    if ($("s-doc")) { $("s-doc").value = i.doc || ""; $("s-phone").value = i.phone || ""; $("s-addr").value = i.addr || ""; $("s-foot").value = i.foot || ""; }
    refreshUI();
  };
  function bind() {
    if (!$("th-mode")) return;
    const map = { "th-mode": ["mode", v => v], "th-width": ["width", Number], "th-cp": ["codepage", v => v], "th-copies": ["copies", Number], "th-baud": ["baud", Number],
      "th-host": ["host", v => v.trim()], "th-port": ["port", v => Number(v) || 9100], "th-bridge": ["bridge", v => v.trim()] };
    Object.entries(map).forEach(([id, [k, f]]) => { $(id).onchange = () => { cfg[k] = f($(id).value); if (k === "baud" || k === "mode") { T.port = null; } saveCfg(); refreshUI(); }; });
    [["th-cut", "cut"], ["th-drawer", "drawer"], ["th-auto", "auto"]].forEach(([id, k]) => { $(id).onchange = () => { cfg[k] = $(id).checked; saveCfg(); }; });
    const si = () => { S.shop_info = { doc: $("s-doc").value.trim(), phone: $("s-phone").value.trim(), addr: $("s-addr").value.trim(), foot: $("s-foot").value.trim() }; save(); };
    ["s-doc", "s-phone", "s-addr", "s-foot"].forEach(id => { if ($(id)) $(id).oninput = si; });
    $("th-pair").onclick = async () => {
      try {
        status("Abrindo seleção de dispositivo…");
        if (cfg.mode === "usb") { T.usb = null; cfg.usbId = null; await usbConnect(true); }
        else if (cfg.mode === "bluetooth") { T.bt = null; T.btChar = null; await btConnect(true); status("Bluetooth conectado: " + (T.bt.name || "dispositivo") + "."); return; }
        else if (cfg.mode === "serial") { T.port = null; const p = await navigator.serial.requestPort(); T.port = null; try { await p.open({ baudRate: Number(cfg.baud) || 9600 }); } catch (e) { if (e.name !== "InvalidStateError") throw e; } T.port = p; }
        status("Impressora conectada. Use \"Imprimir teste\" para confirmar."); refreshUI();
      } catch (e) { status(friendly(e, MODE_LABEL[cfg.mode]), true); }
    };
    $("th-test").onclick = async () => {
      try { status("Enviando teste…"); await send(buildTest(COLS()), true); status(cfg.mode === "browser" ? "Janela de impressão aberta." : "Teste enviado. Confira o papel."); }
      catch (e) { status(e.message, true); }
    };
    $("th-bridge-test").onclick = async () => {
      try { const r = await fetch(bridgeUrl("/health")); const j = await r.json(); status(j.ok ? "Ponte de impressão ativa (v" + (j.version || "1") + ")." : "A ponte respondeu com erro.", !j.ok); }
      catch (e) { status(e.message.startsWith("Endereço") ? e.message : "Ponte não encontrada. Inicie o m7-print-bridge neste computador.", true); }
    };
    const rb = $("rc-thermal");
    if (rb) rb.onclick = () => window.thermalPrintReceipt(null, true);
  }
  bind();
  window.thermalLoadFields();
})();
