#!/usr/bin/env node
/*
 * Newcine sync
 * 1) Canais:  baixa canais.txt  -> substitui  /channels
 * 2) Filmes:  baixa indice.txt + filmes-<L>.txt -> substitui /movies
 * 3) Series:  baixa series-<L>.txt + series-<L>-<p>.txt -> substitui /series (shows) e /series_eps (episodios)
 * Roda imediatamente e depois a cada SYNC_MS (padrao 15 min).
 * Catalogo incremental: cache local + PATCH so do que mudou (URL/novo/removido).
 *
 * Uso:
 *   node server.js                 -> sincroniza tudo e agenda a cada 15 min
 *   node server.js --once          -> sincroniza uma vez e sai
 *   node server.js --dry           -> baixa e mostra contagens, sem gravar
 *   node server.js --letters=A,B   -> limita letras (teste; nao apaga o resto)
 *   node server.js --movies-only   -> so filmes
 *   node server.js --series-only   -> so series
 *   node server.js --no-eps        -> series sem episodios
 *   node server.js --channels-only -> so canais (+ teste de status)
 *   node server.js --covers-only [--covers-limit=N] -> busca capas no TMDB (N=0 todas)
 *   node server.js --featured-only -> monta /featured (lancamentos/recomendados)
 *   --no-covers / --no-featured    -> desativa cada etapa no sync normal
 *
 * Capas e destaques:
 *   - Itens sem capa recebem image/tmdb/rating do TMDB; /featured guarda as
 *     listas "recent" e "recommended" usadas pelas fileiras do app.
 *   - No sync normal: ate COVERS_LIMIT capas por rodada e /featured a cada 24h.
 *
 * Status dos canais:
 *   - Cada canal e testado (playlist HLS/DASH acessivel).
 *   - Fora do ar fica em /channel_status (o canal continua em /channels, com online=false).
 *   - A fonte que realmente responde e gravada em channel_status.playUrl (e codec se o
 *     manifesto declarar). O app abre essa URL primeiro, como o Saimo faz com fontes[0].
 *   - A cada 5 min o canais.txt e baixado de novo; URLs alteradas e canais fora do ar
 *     sao testados. Quando voltam, /channel_status passa a online=true e o app notifica.
 *   - Pedidos do app ficam em /channel_requests/<id> (quando o usuario clica em um canal
 *     fora do ar ou a reproducao falha). O proximo ciclo inclui esses canais no teste e
 *     marca o pedido como atendido (doneAt).
 *   - Teste completo de todos os canais a cada 15 min (configuravel).
 *
 * Variaveis de ambiente (opcionais):
 *   FIREBASE_DB_URL       default https://testewebapp-br-default-rtdb.firebaseio.com
 *   CANAIS_URL            default https://canais-saimo.pages.dev/canais.txt
 *   FILMES_BASE           default https://filmes-saimo.pages.dev/
 *   SYNC_MS               default 900000 (15 min)
 *   BACKUP=1              ativa backup antes de cada sincronizacao completa
 *   BACKUP_DIR            default ./backups (arquivos fixos: movies.json, series.json)
 *   CHANNEL_CHECK_MS      default 300000 (5 min)
 *   CHANNEL_FULL_MS       default 900000 (15 min)
 *   CHANNEL_PROBE_TIMEOUT default 10000 (ms)
 *   CHANNEL_PROBE_CONC    default 8
 *   CHANNEL_REQ_MAX       pedidos do app por ciclo (default 40)
 *   CHANNEL_CHECK=0       desativa o monitoramento
 *   TMDB_API_KEY          chave TMDB (padrao embutida)
 *   COVERS_LIMIT          capas por sync normal (default 400; 0 = todas)
 *   COVERS_RECHECK_HOURS  recheca itens sem capa a cada N horas (default 12)
 *   COVERS=0 / FEATURED=0 desativa capas / destaques
 *   VALIDATE_MEDIA=0      desativa o teste de buffer antes de aplicar mudancas
 *   VALIDATE_MAX          maximo de URLs testadas por catalogo por ciclo (default 500; 0 = todas)
 *   VALIDATE_CONC         testes de buffer em paralelo (default 6)
 *
 * Diff incremental (Filmes / Series):
 *   - A cada ciclo a lista e baixada em backups/<filmes|series>/"Filmes Novos.json"
 *     (equivalente: "Série Novos.json");
 *   - O estado ja aplicado fica em "Filmes Backup.json"/"Série Backup.json";
 *   - So os itens alterados sao regravados (objeto completo), itens novos entram e
 *     itens que sairam so sao removidos se a URL antiga NAO gerar buffer;
 *     o mesmo teste de buffer e feito antes de adicionar/trocar uma URL (evita
 *     injetar midia quebrada). Series reconcilia os episodios em /series_eps.
 */
const fs = require("fs");
const path = require("path");

const DB = (process.env.FIREBASE_DB_URL || "https://testewebapp-br-default-rtdb.firebaseio.com").replace(/\/+$/, "");
const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyDtBLSFYeK6XjTi_RBbagmBP4kaNSghmMM";
const NC_ADMIN_EMAIL = process.env.NC_ADMIN_EMAIL || "";
const NC_ADMIN_PASSWORD = process.env.NC_ADMIN_PASSWORD || "";
const adminAuth = { idToken: "", refreshToken: "", expiresAt: 0, pending: null };
function adminTokenFresh() {
  return adminAuth.idToken && Date.now() < adminAuth.expiresAt - 60000;
}
async function adminRefresh() {
  if (adminTokenFresh()) return adminAuth.idToken;
  if (adminAuth.pending) return adminAuth.pending;
  adminAuth.pending = (async () => {
    try {
      if (adminAuth.refreshToken) {
        const r = await fetch("https://securetoken.googleapis.com/v1/token?key=" + encodeURIComponent(FIREBASE_API_KEY), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ grant_type: "refresh_token", refresh_token: adminAuth.refreshToken })
        });
        if (r.ok) {
          const j = await r.json();
          adminAuth.idToken = j.id_token || "";
          adminAuth.refreshToken = j.refresh_token || adminAuth.refreshToken;
          adminAuth.expiresAt = Date.now() + (Number(j.expires_in) || 3600) * 1000;
          return adminAuth.idToken;
        }
        adminAuth.refreshToken = "";
      }
      if (!NC_ADMIN_EMAIL || !NC_ADMIN_PASSWORD) return adminAuth.idToken || "";
      const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=" + encodeURIComponent(FIREBASE_API_KEY), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: NC_ADMIN_EMAIL, password: NC_ADMIN_PASSWORD, returnSecureToken: true })
      });
      if (!r.ok) {
        if (r.status === 400 || r.status === 401) {
          log("admin auth falhou: " + (await r.text()).slice(0, 120));
        }
        return adminAuth.idToken || "";
      }
      const j = await r.json();
      adminAuth.idToken = j.idToken || "";
      adminAuth.refreshToken = j.refreshToken || "";
      adminAuth.expiresAt = Date.now() + (Number(j.expiresIn) || 3600) * 1000;
      return adminAuth.idToken;
    } catch (e) {
      log("admin auth erro:", e && e.message || e);
      return adminAuth.idToken || "";
    } finally {
      adminAuth.pending = null;
    }
  })();
  return adminAuth.pending;
}
async function adminQuery(pathAndQuery) {
  const token = await adminRefresh();
  if (!token) return pathAndQuery;
  return pathAndQuery + (pathAndQuery.includes("?") ? "&" : "?") + "auth=" + encodeURIComponent(token);
}
const CANAIS_URL = process.env.CANAIS_URL || "https://canais-saimo.pages.dev/canais.txt";
const FILMES_BASE = (process.env.FILMES_BASE || "https://filmes-saimo.pages.dev/").replace(/\/?$/, "/");
const SYNC_MS = Math.max(60000, Number(process.env.SYNC_MS || 15 * 60 * 1000));
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(process.cwd(), "backups");
const CACHE_DIR = process.env.CACHE_DIR || path.join(process.cwd(), "cache");
const FILMES_DIR = path.join(BACKUP_DIR, "filmes");
const SERIES_DIR = path.join(BACKUP_DIR, "series");
const FILE_FILMES_BACKUP = "Filmes Backup.json";
const FILE_FILMES_NOVOS = "Filmes Novos.json";
const FILE_SERIE_BACKUP = "Série Backup.json";
const FILE_SERIE_NOVOS = "Série Novos.json";
const UA = "NewcineSync/2.0 (+https://testewebapp-br.firebaseapp.com)";
const crypto = require("crypto");

const CHANNEL_CHECK_MS = Math.max(60000, Number(process.env.CHANNEL_CHECK_MS || 5 * 60 * 1000));
const CHANNEL_FULL_MS = Math.max(CHANNEL_CHECK_MS, Number(process.env.CHANNEL_FULL_MS || 15 * 60 * 1000));
const PROBE_TIMEOUT = Math.max(3000, Number(process.env.CHANNEL_PROBE_TIMEOUT || 10000));
const PROBE_CONC = Math.max(1, Math.min(16, Number(process.env.CHANNEL_PROBE_CONC || 8)));
const CHANNEL_CHECK_OFF = String(process.env.CHANNEL_CHECK || "") === "0";
const CHANNEL_REQ_MAX = Math.max(1, Math.min(100, Number(process.env.CHANNEL_REQ_MAX || 40)));
const PROBE_UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

const ONCE = process.argv.includes("--once");
const DRY = process.argv.includes("--dry");
const MOVIES_ONLY = process.argv.includes("--movies-only");
const SERIES_ONLY = process.argv.includes("--series-only");
const CHANNELS_ONLY = process.argv.includes("--channels-only");
const COVERS_ONLY = process.argv.includes("--covers-only");
const FEATURED_ONLY = process.argv.includes("--featured-only");
const NO_COVERS = process.argv.includes("--no-covers") || String(process.env.COVERS || "") === "0";
const COVERS_RETRY = process.argv.includes("--covers-retry");
const NO_FEATURED = process.argv.includes("--no-featured") || String(process.env.FEATURED || "") === "0";
const coversLimitArg = (process.argv.find((a) => a.startsWith("--covers-limit=")) || "").split("=")[1] || "";
const COVERS_LIMIT = Math.max(0, Number(process.env.COVERS_LIMIT != null ? process.env.COVERS_LIMIT : (coversLimitArg || 400)));
const COVERS_RECHECK_H = Math.max(1, Number(process.env.COVERS_RECHECK_HOURS || 12));
const VALIDATE_MEDIA = String(process.env.VALIDATE_MEDIA || "1") !== "0";
const VALIDATE_MAX = Math.max(0, Number(process.env.VALIDATE_MAX != null ? process.env.VALIDATE_MAX : 500));
const VALIDATE_CONC = Math.max(1, Math.min(12, Number(process.env.VALIDATE_CONC || 6)));
const TMDB_KEY = process.env.TMDB_API_KEY || "15d2ea6d0dc1d476efbca3eba2b9bbfb";
const TMDB_BASE = "https://api.themoviedb.org/3";
const TMDB_IMG = "https://image.tmdb.org/t/p/w342";
const NO_EPS = process.argv.includes("--no-eps");
const lettersArg = (process.argv.find((a) => a.startsWith("--letters=")) || "").slice(10);
const ONLY_LETTERS = lettersArg ? lettersArg.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : null;
const FULL = !ONLY_LETTERS;

const BLOCKED_HOST = /(dbonline\.tech-cdn\.top|desativado\.invalid|bloqueado)/i;
let coverCache = { movie: {}, series: {} };

function log(...a) { console.log("[" + new Date().toISOString() + "]", ...a); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function hashText(s) { return crypto.createHash("sha1").update(String(s || "")).digest("hex"); }
function cachePath(name) {
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (e) {}
  return path.join(CACHE_DIR, name);
}
function readCacheJson(name) {
  try { return JSON.parse(fs.readFileSync(cachePath(name), "utf8")); } catch (e) { return null; }
}
function writeCacheJson(name, obj) {
  try { fs.writeFileSync(cachePath(name), JSON.stringify(obj)); } catch (e) { log("aviso: cache", name, e.message); }
}

/*
 * Cache das listas baixadas (filmes/series/canais) em UM arquivo por catalogo,
 * em vez de centenas de <letra>.txt + <letra>.meta.json. Assim a pasta de
 * backups fica com: "Filmes Backup.json" + "Filmes Fontes.json" (e o
 * "Filmes Novos.json" so durante a sincronizacao, apagado no final).
 */
const SRC_FILE = { movies: "Filmes Fontes.json", series: "Série Fontes.json", canais: "Canais Fontes.json" };
const srcState = { movies: null, series: null, canais: null, dirty: { movies: false, series: false, canais: false } };
function srcBucketOf(name) {
  if (/^series[-.]/i.test(name) || name === "series") return "series";
  if (/^canais/i.test(name)) return "canais";
  return "movies";
}
function srcDir(bucket) {
  if (bucket === "movies") return FILMES_DIR;
  if (bucket === "series") return SERIES_DIR;
  return BACKUP_DIR;
}
function loadSrc(bucket) {
  if (srcState[bucket]) return srcState[bucket];
  let obj = null;
  try { obj = JSON.parse(fs.readFileSync(path.join(srcDir(bucket), SRC_FILE[bucket]), "utf8")); } catch (e) {}
  srcState[bucket] = obj && obj.entries && typeof obj.entries === "object" ? obj.entries : {};
  return srcState[bucket];
}
function srcGet(name) {
  const bucket = srcBucketOf(name);
  const map = loadSrc(bucket);
  if (map[name]) return map[name];
  // Migra o cache antigo (.txt + .meta.json) quando existir.
  const meta = readCacheJson(name + ".meta.json") || {};
  let text = "";
  try { text = fs.readFileSync(cachePath(name + ".txt"), "utf8"); } catch (e) {}
  if (!text) return null;
  const entry = { etag: meta.etag || "", hash: meta.hash || hashText(text), url: meta.url || "", at: meta.at || Date.now(), text };
  map[name] = entry;
  srcState.dirty[bucket] = true;
  return entry;
}
function srcPut(name, entry) {
  const bucket = srcBucketOf(name);
  loadSrc(bucket)[name] = entry;
  srcState.dirty[bucket] = true;
}
function srcSave(bucket) {
  if (!srcState[bucket]) return;
  const dir = srcDir(bucket);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  const dest = path.join(dir, SRC_FILE[bucket]);
  const tmp = dest + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, savedAt: Date.now(), entries: srcState[bucket] }));
    fs.renameSync(tmp, dest);
    srcState.dirty[bucket] = false;
    const mb = (fs.statSync(dest).size / 1048576).toFixed(1);
    log("fontes:", bucket, "->", path.basename(dest), "(" + mb + " MB)");
  } catch (e) { log("aviso: fontes", bucket, e.message); }
}
function loadSeriesHashes() {
  const map = loadSrc("series");
  if (map.__hashes && typeof map.__hashes === "object") return map.__hashes;
  const legacy = readCacheJson("series_eps.hashes.json");
  map.__hashes = legacy && typeof legacy === "object" ? legacy : {};
  if (legacy) srcState.dirty.series = true;
  return map.__hashes;
}
function saveSeriesHashes(h) {
  loadSrc("series").__hashes = h || {};
  srcState.dirty.series = true;
}
// Mapa identidade -> chave. Evita que a reindexacao da fonte crie chaves novas
// para o mesmo filme/serie (o que gerava duplicatas a cada sincronizacao).
function loadKeymap(kind) {
  const m = readCacheJson("keymap-" + kind + ".json");
  return m && typeof m === "object" ? m : {};
}
function saveKeymap(kind, m) {
  writeCacheJson("keymap-" + kind + ".json", m || {});
}
function cleanupLegacySources() {
  // Remove os .txt/.meta.json antigos ja migrados para os arquivos "Fontes".
  try {
    const names = new Set();
    ["movies", "series", "canais"].forEach((b) => {
      if (srcState[b]) Object.keys(srcState[b]).forEach((n) => { if (n.slice(0, 2) !== "__") names.add(n); });
    });
    if (!names.size) return;
    let removed = 0;
    for (const f of fs.readdirSync(CACHE_DIR)) {
      if (!/\.(txt|meta\.json)$/.test(f)) continue;
      const base = f.replace(/\.meta\.json$/, "").replace(/\.txt$/, "");
      if (!names.has(base)) continue;
      try { fs.unlinkSync(path.join(CACHE_DIR, f)); removed++; } catch (e) {}
    }
    for (const f of ["movies.json", "series.json", "series_eps.hashes.json"]) {
      try { fs.unlinkSync(path.join(CACHE_DIR, f)); removed++; } catch (e) {}
    }
    if (removed) log("cache: " + removed + " arquivo(s) antigo(s) removido(s)");
  } catch (e) {}
}
function srcFlushAll() {
  ["movies", "series", "canais"].forEach((b) => { if (srcState.dirty[b]) srcSave(b); });
  cleanupLegacySources();
}
async function onlineNow() {
  for (let a = 0; a < 3; a++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      const r = await fetch(DB + await adminQuery("/.json?shallow=true"), { headers: { "user-agent": UA, accept: "application/json" }, signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok || r.status === 401 || r.status === 403) return true;
    } catch (e) {}
    if (a < 2) await sleep(1500 * (a + 1));
  }
  return false;
}
function samePlayUrl(a, b) {
  return String((a && a.url) || "") === String((b && b.url) || "") &&
    JSON.stringify((a && a.fontes) || []) === JSON.stringify((b && b.fontes) || []);
}
function diffCatalog(prev, next) {
  const patch = {};
  let added = 0, changed = 0, removed = 0;
  const old = prev && typeof prev === "object" ? prev : {};
  const neu = next && typeof next === "object" ? next : {};
  for (const k of Object.keys(neu)) {
    if (!old[k]) { patch[k] = neu[k]; added++; }
    else if (!samePlayUrl(old[k], neu[k]) || JSON.stringify(old[k]) !== JSON.stringify(neu[k])) { patch[k] = neu[k]; changed++; }
  }
  for (const k of Object.keys(old)) {
    if (!neu[k]) { patch[k] = null; removed++; }
  }
  return { patch, added, changed, removed, total: Object.keys(neu).length };
}
async function fetchCatalogKeys(path) {
  const r = await fetch(DB + await adminQuery(path + "?shallow=true"), { headers: { "user-agent": UA, accept: "application/json" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  return new Set(j && typeof j === "object" ? Object.keys(j) : []);
}
async function patchChunks(pathAndQuery, patch, size = 400) {
  const keys = Object.keys(patch);
  for (let i = 0; i < keys.length; i += size) {
    const part = {};
    for (const k of keys.slice(i, i + size)) part[k] = patch[k];
    await patchJSON(pathAndQuery, part);
  }
}

async function fetchText(url, timeoutMs = 90000, retries = 2) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { headers: { "user-agent": UA, accept: "*/*" }, signal: ctrl.signal });
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.text();
    } catch (e) {
      lastErr = e;
      if (i < retries) await sleep(600 * (i + 1));
    } finally { clearTimeout(t); }
  }
  throw new Error("fetch falhou " + url + ": " + lastErr.message);
}

async function fetchCachedText(url, cacheName, timeoutMs = 90000) {
  const prev = srcGet(cacheName) || {};
  const hasText = typeof prev.text === "string" && prev.text.length > 0;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = { "user-agent": UA, accept: "*/*" };
    if (hasText && prev.etag) headers["if-none-match"] = prev.etag;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { headers, signal: ctrl.signal });
      if (r.status === 304 && hasText) return { text: prev.text, hash: prev.hash || hashText(prev.text), notModified: true };
      if (!r.ok) throw new Error("HTTP " + r.status);
      const ct = r.headers.get("content-type") || "";
      if (/text\/html/i.test(ct)) throw new Error("resposta HTML inesperada");
      const text = await r.text();
      const hash = hashText(text);
      srcPut(cacheName, { etag: r.headers.get("etag") || "", hash, url, at: Date.now(), text });
      return { text, hash, notModified: !!(hasText && prev.hash && prev.hash === hash) };
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await sleep(800);
    } finally { clearTimeout(t); }
  }
  if (hasText) {
    log("aviso: " + cacheName + ": " + (lastErr && lastErr.message) + " -> usando cache local (" + Math.round(prev.text.length / 1024) + " KB)");
    return { text: prev.text, hash: prev.hash || hashText(prev.text), notModified: true, fromCache: true };
  }
  throw new Error("fetch falhou " + url + ": " + (lastErr && lastErr.message));
}

async function getJSON(pathAndQuery, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(DB + await adminQuery(pathAndQuery), { headers: { "user-agent": UA, accept: "application/json" }, signal: ctrl.signal });
    if (!r.ok) return null;
    const txt = await r.text();
    return txt && txt !== "null" ? JSON.parse(txt) : null;
  } catch (e) { return null; }
  finally { clearTimeout(t); }
}

async function putJSON(pathAndQuery, body) {
  const r = await fetch(DB + await adminQuery(pathAndQuery), { method: "PUT", headers: { "content-type": "application/json", "user-agent": UA }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error("PUT " + pathAndQuery + " -> HTTP " + r.status + " " + (await r.text()).slice(0, 160));
}
async function patchJSON(pathAndQuery, body) {
  const r = await fetch(DB + await adminQuery(pathAndQuery), { method: "PATCH", headers: { "content-type": "application/json", "user-agent": UA }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error("PATCH " + pathAndQuery + " -> HTTP " + r.status + " " + (await r.text()).slice(0, 160));
}
async function deleteNode(p) {
  const r = await fetch(DB + await adminQuery(p), { method: "DELETE", headers: { "user-agent": UA } });
  if (!r.ok) throw new Error("DELETE " + p + " -> HTTP " + r.status);
}

/* ---------------- helpers ---------------- */
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
const slug = (s) => String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "i";
const letterFile = (l) => (l === "#" ? "%23" : l);
const keyLetter = (l) => (l === "#" ? "num" : String(l).toLowerCase());

function resolveSrc(src, bases) {
  const s = String(src || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  const m = /^(\d+):(.+)$/.exec(s);
  if (!m) return "";
  const base = bases[Number(m[1])];
  if (!base || /desativado\.invalid/i.test(base)) return "";
  const rest = m[2];
  return rest.includes(".") ? base + rest : base + rest + ".mp4";
}
// ordena fontes: nao-bloqueadas primeiro, mantendo a ordem original dentro de cada grupo
function orderFontes(fontes) {
  // Prefere fontes HTTPS: funcionam tanto no site HTTPS quanto no espelho HTTP.
  // Fontes HTTP ficam no meio e as bloqueadas por ultimo.
  const score = (f) => (BLOCKED_HOST.test(f.url) ? 2 : (/^https:\/\//i.test(f.url) ? 0 : 1));
  return fontes.map((f, i) => ({ f, i })).sort((a, b) => score(a.f) - score(b.f) || a.i - b.i).map((x) => x.f);
}

/* ---------------- fichas / generos ---------------- */
async function loadFichas() {
  // formato: tipo\ttitulo\tid\tposter\tgeneros  (capa base definida na linha "capa: ...")
  const map = new Map();
  try {
    const got = await fetchCachedText(FILMES_BASE + "fichas.txt", "fichas", 30000);
    const text = got.text;
    let capaBase = "";
    for (const raw of text.split(/\r?\n/)) {
      const line = raw;
      if (!line.trim() || line.startsWith("#")) continue;
      if (line.startsWith("capa:")) { capaBase = line.slice(5).trim(); continue; }
      if (line.startsWith("fila\t")) continue;
      const p = line.split("\t");
      if (p.length < 4) continue;
      const tipo = (p[0] || "").charAt(0);
      const titulo = p[1] || "";
      if (!titulo) continue;
      let capa = (p[3] || "").trim();
      if (capa && !/^https?:\/\//i.test(capa)) capa = capaBase + capa;
      const ym = /\((\d{4})\)/.exec(titulo);
      const ano = ym ? ym[1] : "";
      const gen = (p[4] || "").trim();
      const tmdb = (p[2] || "").trim();
      if (/^https?:\/\//i.test(capa)) map.set(norm(titulo), { capa, tipo, ano, generos: gen, tmdb });
      else map.set(norm(titulo), { capa: "", tipo, ano, generos: gen, tmdb });
    }
  } catch (e) { log("aviso: fichas indisponiveis:", e.message); }
  return map;
}
async function loadGeneros() {
  const map = new Map();
  try {
    const got = await fetchCachedText(FILMES_BASE + "generos.txt", "generos", 30000);
    const text = got.text;
    for (const raw of text.split(/\r?\n/)) {
      if (!raw.trim() || raw.startsWith("#")) continue;
      const p = raw.split("\t");
      if (p.length < 3) continue;
      map.set(norm(p[1]), p[2].trim());
    }
  } catch (e) { log("aviso: generos indisponiveis:", e.message); }
  return map;
}

/* ---------------- canais ---------------- */
function parseCanais(text) {
  const blocks = []; let cur = null, last = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("canal:")) { cur = { name: line.slice(6).trim(), category: "", logo: "", fontes: [] }; blocks.push(cur); last = null; }
    else if (cur && line.startsWith("categoria:")) cur.category = line.slice(10).trim();
    else if (cur && line.startsWith("logo:")) cur.logo = line.slice(5).trim();
    else if (cur && line.startsWith("fonte:")) { last = { url: line.slice(6).trim(), quality: "", referer: "", agente: "" }; if (last.url) cur.fontes.push(last); }
    else if (cur && last && line.startsWith("qualidade:")) last.quality = line.slice(10).trim();
    else if (cur && last && line.startsWith("referer:")) last.referer = line.slice(8).trim();
    else if (cur && last && line.startsWith("agente:")) last.agente = line.slice(7).trim();
  }
  return blocks.filter((b) => b.name && b.fontes.length);
}
function buildChannels(blocks) {
  const out = {};
  const used = new Set();
  blocks.forEach((b, i) => {
    const base = "ch_" + slug(b.name);
    let key = base, n = 2;
    while (used.has(key)) key = base + "_" + n++;
    used.add(key);
    const fontes = b.fontes.map((f) => {
      const o = { url: f.url, qualidade: f.quality || "" };
      if (f.referer) o.referer = f.referer;
      if (f.agente) o.agente = f.agente;
      return o;
    });
    out[key] = { active: true, classificacao: "", disabled: false, episode: "", group: b.category || "", icon: b.logo || "", image: b.logo || "", name: b.name, order: i, season: "", url: fontes[0].url, fontes };
  });
  return out;
}

/* ---------------- status / monitor de canais ---------------- */
const PROBE_DEADLINE = Math.max(PROBE_TIMEOUT, Number(process.env.CHANNEL_PROBE_DEADLINE || 22000));
let channelsObj = null;
const channelRuntime = new Map();
let channelMeta = { lastCheck: 0, lastFull: 0 };
let channelsSig = "";
let channelBusy = false;

const probeHeaders = new Map();
function rememberHeaders(url, h) {
  if (!url || !h) return;
  const referer = String(h.referer || h.referrer || "");
  const agente = String(h.agente || h.userAgent || "");
  if (!referer && !agente) return;
  probeHeaders.set(url, { referer, agente });
  try { probeHeaders.set(new URL(url).origin, { referer, agente }); } catch (e) {}
}
function sourceHeaders(url, h) {
  let info = h || null;
  if (!info) {
    info = probeHeaders.get(url) || null;
    if (!info) { try { info = probeHeaders.get(new URL(url).origin) || null; } catch (e) {} }
  }
  const referer = String(info && (info.referer || info.referrer) || "");
  const agente = String(info && (info.agente || info.userAgent) || "");
  const out = { "user-agent": agente || PROBE_UA, accept: "*/*" };
  if (referer) out.referer = referer;
  return out;
}
function rememberSource(c) {
  if (!c) return;
  const all = [{ url: c.url }, ...((c.fontes || []))];
  for (const f of all) {
    if (f && f.url && (f.referer || f.agente)) rememberHeaders(f.url, f);
  }
}

async function fetchLimited(url, timeoutMs, cap = 400000, hdr) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: sourceHeaders(url, hdr), signal: ctrl.signal, redirect: "follow" });
    const ct = r.headers.get("content-type") || "";
    const finalUrl = r.url || url;
    if (!r.body) return { ok: r.ok, status: r.status, text: await r.text(), ct, finalUrl };
    const rd = r.body.getReader();
    const parts = []; let size = 0;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      parts.push(Buffer.from(value)); size += value.length;
      if (size >= cap) { try { rd.cancel(); } catch (e) {} break; }
    }
    return { ok: r.ok, status: r.status, text: Buffer.concat(parts).toString("utf8"), ct, finalUrl };
  } catch (e) {
    return { ok: false, status: 0, text: "", err: e.message || String(e) };
  } finally { clearTimeout(t); }
}

function playlistKind(text, ct) {
  const head = String(text || "").slice(0, 4096);
  if (/#EXTM3U/i.test(head)) return "hls";
  if (/<MPD[\s>]/i.test(head) || /dash\+xml/i.test(ct || "")) return "dash";
  return "";
}

function playlistCodec(text) {
  const head = String(text || "").slice(0, 24000);
  const hevc = /(hvc1|hev1)/i.test(head);
  const h264 = /avc[13]/i.test(head);
  if (h264 && !hevc) return "h264";
  if (hevc && !h264) return "hevc";
  if (h264 && hevc) return "mixed";
  return "";
}

// MPEG-TS: descobre o codec de video pela tabela PMT (stream_type 0x24 = HEVC,
// 0x1b/0x02 = H.264). Playlists sem CODECS deixam o hls.js tentar HEVC e falhar
// no meio do primeiro fragmento; detectar aqui evita gravar uma fonte HEVC como
// preferida quando existe uma H.264.
function tsVideoCodec(buf) {
  if (!buf || buf.length < 188 * 4) return "";
  let off = 0;
  if (buf[0] !== 0x47) {
    const lim = Math.min(buf.length - 188, 188 * 8);
    for (let i = 1; i < lim; i++) {
      if (buf[i] === 0x47 && buf[i + 188] === 0x47) { off = i; break; }
    }
  }
  if (buf[off] !== 0x47) return "";
  const pmtPids = new Set();
  let video = "";
  for (let p = off; p + 188 <= buf.length; p += 188) {
    if (buf[p] !== 0x47) break;
    const pid = ((buf[p + 1] & 0x1f) << 8) | buf[p + 2];
    const pusi = (buf[p + 1] & 0x40) !== 0;
    const afc = (buf[p + 3] >> 4) & 3;
    if (afc === 2) continue;
    let pos = p + 4;
    if (afc === 3) pos += 1 + buf[p + 4];
    if (pos >= p + 188 || !pusi) continue;
    const sec = pos + 1 + buf[pos];
    if (sec + 8 > p + 188) continue;
    if (pid === 0) {
      if (buf[sec] !== 0) continue;
      const sl = ((buf[sec + 1] & 0x0f) << 8) | buf[sec + 2];
      const end = Math.min(p + 188, sec + 3 + sl - 4);
      for (let i = sec + 8; i + 4 <= end; i += 4) {
        const prog = (buf[i] << 8) | buf[i + 1];
        const ppid = ((buf[i + 2] & 0x1f) << 8) | buf[i + 3];
        if (prog) pmtPids.add(ppid);
      }
    } else if (pmtPids.has(pid)) {
      if (buf[sec] !== 2) continue;
      const sl = ((buf[sec + 1] & 0x0f) << 8) | buf[sec + 2];
      const end = Math.min(p + 188, sec + 3 + sl - 4);
      if (sec + 12 > end) continue;
      const il = ((buf[sec + 10] & 0x0f) << 8) | buf[sec + 11];
      let i = sec + 12 + il;
      while (i + 5 <= end) {
        const st = buf[i];
        const el = ((buf[i + 3] & 0x0f) << 8) | buf[i + 4];
        if (st === 0x24) video = "hevc";
        else if ((st === 0x1b || st === 0x02) && video !== "hevc") video = "h264";
        i += 5 + el;
      }
      if (video) return video;
    }
  }
  return video;
}

function codecRank(codec) {
  if (codec === "h264" || codec === "mixed") return 0;
  if (!codec) return 1;
  if (codec === "hevc") return 2;
  return 3;
}

const HOST_CONC = Math.max(1, Number(process.env.CHANNEL_PROBE_HOST_CONC || 2));
const HOST_GAP = Math.max(0, Number(process.env.CHANNEL_PROBE_HOST_GAP || 200));
const hostRuntime = new Map();
function hostOf(u) { try { return new URL(u).host; } catch (e) { return "?"; } }
async function withHost(url, fn) {
  const k = hostOf(url);
  let st = hostRuntime.get(k);
  if (!st) { st = { active: 0, last: 0 }; hostRuntime.set(k, st); }
  for (;;) {
    const wait = Math.max(0, HOST_GAP - (Date.now() - st.last));
    if (st.active < HOST_CONC && wait === 0) break;
    await sleep(wait > 0 ? Math.min(wait, 50) : 25);
  }
  st.active++; st.last = Date.now();
  try { return await fn(); } finally { st.active--; }
}

async function probeSegment(mediaUrl, playlistText) {
  const lines = String(playlistText || "").split(/\r?\n/).map((s) => s.trim());
  const segs = lines.filter((s) => s && !s.startsWith("#"));
  if (!segs.length) return { ok: false, reason: "sem segmentos" };
  let segDur = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^#EXTINF:([0-9.]+)/i.exec(lines[i]);
    if (m) { segDur = Number(m[1]) || 0; break; }
  }
  let su = "";
  try { su = new URL(segs[segs.length - 1], mediaUrl).toString(); } catch (e) { return { ok: false, reason: "segmento invalido" }; }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), Math.min(PROBE_TIMEOUT, 12000));
  const started = Date.now();
  try {
    const r = await withHost(su, () => fetch(su, { headers: sourceHeaders(su), signal: ctrl.signal, redirect: "follow" }));
    if (!r.ok) return { ok: false, unknown: !r.status || r.status >= 500 || r.status === 408 || [401, 403, 429, 451].includes(r.status), reason: "segmento HTTP " + r.status };
    if (/text\/html/i.test(r.headers.get("content-type") || "")) return { ok: false, reason: "segmento invalido" };
    const ct = String(r.headers.get("content-type") || "").toLowerCase();
    let codec = "", size = 0;
    if (r.body) {
      // CDNs como a cloudfront servem TS com content-type image/png e extensao .png;
      // nao confiar so em content-type/extensao: guardar sempre o inicio e detectar TS
      // pelo sync 0x47 no proprio conteudo.
      const mayTs = /mp2t|mpegts/i.test(ct) || /\.ts(\?|#|$)/i.test(su) || !/^(video|audio)\//i.test(ct);
      try {
        const reader = r.body.getReader();
        const head = [];
        let headLen = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (mayTs && headLen < 131072) {
            const part = Buffer.from(value);
            head.push(part);
            headLen += part.length;
          }
          if (size >= 8 * 1024 * 1024) { try { reader.cancel(); } catch (e) {} break; }
        }
        if (mayTs && headLen) codec = tsVideoCodec(Buffer.concat(head));
      } catch (e) {}
    }
    const durMs = Math.max(1, Date.now() - started);
    // Taxa em MB/s (não Mbps). "slow" = o segmento demora mais que a própria duração
    // para baixar (não sustenta o tempo real); assim CDNs com segmentos de 10s/1-2MB
    // não são penalizadas só por terem taxa menor que a de segmentos curtos de 3s.
    const mbs = size > 0 ? size / 1048576 / (durMs / 1000) : 0;
    const slow = mbs > 0 && (segDur > 0 ? durMs / 1000 > segDur * 0.85 : mbs < 0.5);
    return { ok: true, codec, size, durMs, mbs, segDur, slow };
  } catch (e) {
    return { ok: false, unknown: true, reason: "segmento " + (e.message || "falhou") };
  } finally { clearTimeout(t); }
}

async function probeSource(url, hdr) {
  if (!/^https?:\/\//i.test(url || "")) return { ok: false, reason: "URL invalida" };
  if (hdr) rememberHeaders(url, hdr);
  const r = await withHost(url, () => fetchLimited(url, PROBE_TIMEOUT, 400000, hdr));
  if (!r.ok) {
    const unknown = !r.status || r.status >= 500 || r.status === 408 || [401, 403, 429, 451].includes(r.status);
    return { ok: false, unknown, reason: "HTTP " + r.status + (r.err ? " " + r.err : "") };
  }
  const kind = playlistKind(r.text, r.ct);
  if (!kind) return { ok: false, reason: "conteudo invalido" + (r.ct ? " (" + r.ct + ")" : "") };
  let codec = kind === "hls" ? playlistCodec(r.text) : "";
  if (kind === "hls") {
    let mediaUrl = r.finalUrl || url, mediaText = r.text;
    let lines = r.text.split(/\r?\n/);
    let i = lines.findIndex((l) => /#EXT-X-STREAM-INF/i.test(l));
    if (i >= 0) {
      const v = lines.slice(i + 1).map((x) => x.trim()).find((x) => x && !x.startsWith("#"));
      if (v) {
        let vu = "";
        try { vu = new URL(v, mediaUrl).toString(); } catch (e) { return { ok: false, reason: "variante invalida" }; }
        const vr = await withHost(vu, () => fetchLimited(vu, PROBE_TIMEOUT));
        if (!vr.ok) return { ok: false, unknown: !vr.status || vr.status >= 500 || vr.status === 408 || [401, 403, 429, 451].includes(vr.status), reason: "variante HTTP " + vr.status };
        if (!playlistKind(vr.text, vr.ct)) return { ok: false, reason: "variante invalida" };
        mediaUrl = vr.finalUrl || vu;
        mediaText = vr.text;
        // A variante escolhida define o codec; não herdar o do manifesto pai
        // (poderia ser "hevc" de outra variante e vencer a checagem do PMT).
        if (!codec) codec = playlistCodec(vr.text);
      }
    }
    const seg = await probeSegment(mediaUrl, mediaText);
    if (!seg.ok) return { ok: false, unknown: !!seg.unknown, reason: seg.reason };
    if (seg.codec === "h264" || !codec) codec = seg.codec || codec;
    return { ok: true, kind, url, codec, mbs: seg.mbs || 0, segDur: seg.segDur || 0, slow: !!seg.slow };
  }
  return { ok: true, kind, url, codec };
}

function channelSources(c) {
  const all = [c && c.url].concat(((c && c.fontes) || []).map((f) => f.url)).filter(Boolean);
  const uniq = Array.from(new Set(all));
  // Cloudfront (CDN estavel, sem token) primeiro; depois m3u8 sem token; depois com token;
  // por ultimo .mpd/outros. Antes a cloudfront era cortada pelo slice(0,8) em canais com
  // muitas fontes m3u8 e o deadline expirava antes de testa-la.
  const score = (u) => (/cloudfront/i.test(u) ? 0 : /\.mpd(\?|#|$)/i.test(u) ? 3 : /\.m3u8/i.test(u) ? 1 : 2);
  const token = (u) => (/[?&]token=/i.test(u) ? 1 : 0);
  return uniq.sort((a, b) => score(a) - score(b) || token(a) - token(b)).slice(0, 8);
}

function sourcePref(u) {
  if (/cloudfront/i.test(u)) return 0;
  if (/[?&]token=/i.test(u)) return 2;
  return 1;
}

async function probeChannel(c) {
  rememberSource(c);
  const urls = channelSources(c);
  if (!urls.length) return { ok: false, reason: "sem fontes" };
  const deadline = Date.now() + PROBE_DEADLINE;
  let last = "", unknown = false, best = null;
  const tested = new Set();
  const bestRank = (r, u) => {
    if (!r) return null;
    return { codec: codecRank(r.codec), slow: r.slow ? 1 : 0, pref: sourcePref(u), mbs: Number(r.mbs) || 0 };
  };
  const betterThan = (a, b) => {
    if (!b) return true;
    if (a.codec !== b.codec) return a.codec < b.codec;
    if (a.slow !== b.slow) return a.slow < b.slow;
    if (a.pref !== b.pref) return a.pref < b.pref;
    return a.mbs > b.mbs;
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const u of urls) {
      if (Date.now() > deadline) break;
      tested.add(u);
      const r = await probeSource(u);
      if (r.ok) {
        r.url = u;
        const cur = bestRank(r, u);
        if (betterThan(cur, bestRank(best, best && best.url))) best = r;
        // Encerra cedo no H.264 rapido apenas se nenhuma fonte nao testada tiver preferencia maior (ex.: CDN sem token).
        if (cur.codec === 0 && cur.slow === 0) {
          const pendingBetter = urls.some((v) => !tested.has(v) && sourcePref(v) < cur.pref);
          if (!pendingBetter) return best;
        }
      } else {
        if (r.unknown) unknown = true;
        last = r.reason || last;
      }
    }
    if (best) return best;
    if (Date.now() > deadline) break;
    if (attempt === 0) await sleep(700);
  }
  if (best) return best;
  return { ok: false, unknown, reason: last || "sem resposta" };
}

function reconcileChannels(chans) {
  const now = Math.floor(Date.now() / 1000);
  for (const k of Array.from(channelRuntime.keys())) if (!chans[k]) channelRuntime.delete(k);
  for (const [k, c] of Object.entries(chans)) {
    const r = channelRuntime.get(k);
    if (!r) channelRuntime.set(k, { online: true, since: now, checkedAt: 0, fails: 0, reason: "", url: c.url, playUrl: c.url, codec: "", name: c.name, kind: "" });
    else { r.url = c.url; r.name = c.name; }
  }
}

async function ensureChannelCtx() {
  if (channelsObj) return;
  const [ch, st] = await Promise.all([getJSON("/channels.json"), getJSON("/channel_status.json")]);
  channelsObj = ch || {};
  channelsSig = JSON.stringify(channelsObj);
  const now = Math.floor(Date.now() / 1000);
  for (const [k, c] of Object.entries(channelsObj)) {
    const s = (st && st[k]) || null;
    channelRuntime.set(k, {
      online: s ? s.online !== false : true,
      since: Number(s && s.since) || now,
      checkedAt: Number(s && s.checkedAt) || 0,
      fails: Number(s && s.fails) || 0,
      reason: (s && s.reason) || "",
      kind: (s && s.kind) || "",
      codec: (s && s.codec) || "",
      playUrl: (s && s.playUrl) || c.url || "",
      url: c.url,
      name: c.name,
    });
  }
  Object.values(channelsObj).forEach(rememberSource);
  const meta = await getJSON("/channel_meta.json");
  if (meta) channelMeta = { lastCheck: Number(meta.lastCheck) || 0, lastFull: Number(meta.lastFull) || 0 };
}

function channelCounts() {
  let online = 0;
  for (const r of channelRuntime.values()) if (r.online !== false) online++;
  return { total: channelRuntime.size, online, offline: channelRuntime.size - online };
}

function applyProbeResults(results) {
  const now = Math.floor(Date.now() / 1000);
  const updates = {};
  const changed = [];
  for (const [key, r] of results) {
    const c = channelsObj && channelsObj[key];
    if (!c) continue;
    const prev = channelRuntime.get(key) || { online: true, since: now, fails: 0 };
    const wasOnline = prev.online !== false;
    let online = wasOnline, since = Number(prev.since) || now, reason = prev.reason || "";
    let fails = Number(prev.fails) || 0, kind = prev.kind || "";
    let codec = prev.codec || "";
    let playUrl = prev.playUrl || c.url || "";
    if (r.ok) {
      if (!wasOnline) { since = now; log("canal DE VOLTA:", c.name); }
      online = true; fails = 0; reason = ""; kind = r.kind || kind;
      const sameUrl = !!r.url && r.url === prev.playUrl;
      const listedForUrl = !!r.url && (r.url === c.url || (c.fontes || []).some((f) => f.url === r.url));
      // Nunca gravar uma fonte HEVC como preferida: WebView/TV costuma decodificar
      // so H.264; se so houver HEVC, mantem a fonte mas sinaliza em codec. Se a
      // preferida anterior ainda for valida na lista, preserva para nao regredir.
      const prevStillListed = !!playUrl && (playUrl === c.url || (c.fontes || []).some((f) => f.url === playUrl));
      if (r.codec === "hevc") {
        if (!prevStillListed || playUrl === r.url) {
          log("canal so HEVC:", c.name, "-", r.url);
          codec = "hevc";
          if (!sameUrl) { /* mantem playUrl atual se existir; senao aponta para r.url */ }
          if (!playUrl) playUrl = r.url;
        }
      } else {
        if (r.url && listedForUrl) playUrl = r.url;
        // O codec e da URL preferida. Se a fonte mudou, nao herda o codec antigo.
        if (r.codec) codec = r.codec;
        else if (!sameUrl) codec = "";
      }
      if (r.url && !sameUrl) log("canal FONTE OK:", c.name, "-", r.url, codec || kind || "");
    } else if (r.unknown) {
      if (!wasOnline) { since = now; log("canal DE VOLTA (restrito):", c.name); }
      online = true; fails = 0; reason = "verificacao restrita (HTTP 403)";
      kind = r.kind || kind;
    } else {
      fails += 1;
      if (wasOnline) { since = now; log("canal FORA DO AR:", c.name, "-", r.reason || "sem resposta"); }
      online = false; reason = r.reason || "sem resposta";
      // Se a fonte preferida morreu de vez (404/410/403) e existe outra na lista,
      // limpa playUrl/codec antigos para o app nao insistir na URL morta.
      const dead = /HTTP (404|410|403)/i.test(reason);
      if (dead && playUrl && !(r.url && r.url === playUrl)) {
        const listed = [c.url].concat((c.fontes || []).map((f) => f.url)).filter(Boolean);
        if (listed.length && !listed.includes(playUrl)) { playUrl = ""; codec = ""; }
      }
    }
    const st = { online, since, checkedAt: now, fails, reason, url: c.url, playUrl, codec, name: c.name, kind };
    channelRuntime.set(key, st);
    updates[key] = st;
    if (wasOnline !== online) changed.push(key);
  }
  return { updates, changed };
}

async function writeChannelStatus(updates) {
  const keys = Object.keys(updates);
  for (let i = 0; i < keys.length; i += 80) {
    const part = {};
    for (const k of keys.slice(i, i + 80)) part[k] = updates[k];
    await patchJSON("/channel_status.json", part);
  }
}

async function writeChannelMeta() {
  const c = channelCounts();
  const now = Math.floor(Date.now() / 1000);
  const meta = { lastCheck: now, lastFull: Number(channelMeta.lastFull) || 0, total: c.total, online: c.online, offline: c.offline, source: "server.js" };
  channelMeta = { lastCheck: meta.lastCheck, lastFull: meta.lastFull };
  await patchJSON("/channel_meta.json", meta);
}

async function readChannelRequests() {
  const raw = await getJSON("/channel_requests.json");
  if (!raw || !channelsObj) return [];
  const now = Math.floor(Date.now() / 1000);
  return Object.entries(raw)
    .filter(([k, v]) => channelsObj[k] && v && !v.doneAt && now - (Number(v.at) || 0) < 86400)
    .map(([k, v]) => ({ key: k, at: Number(v.at) || 0 }))
    .sort((a, b) => b.at - a.at);
}

async function finishChannelRequests(reqs) {
  if (!reqs.length) return;
  const now = Math.floor(Date.now() / 1000);
  const body = {};
  for (const r of reqs) body[r.key] = { doneAt: now, checkedAt: now };
  await patchJSON("/channel_requests.json", body);
}

async function checkChannels(opts) {
  opts = opts || {};
  if (CHANNEL_CHECK_OFF) return null;
  await ensureChannelCtx();
  const full = !!opts.full;
  const keys = full ? Object.keys(channelsObj) : (opts.keys || []).filter((k) => channelsObj[k]);
  if (!keys.length) return null;
  const started = Date.now();
  let i = 0, done = 0;
  const results = new Map();
  async function worker() {
    while (i < keys.length) {
      const key = keys[i++];
      const r = await probeChannel(channelsObj[key]);
      results.set(key, r);
      if (++done % 50 === 0) log("  status:", done + "/" + keys.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(PROBE_CONC, keys.length) }, worker));
  const now = Math.floor(Date.now() / 1000);
  const { updates, changed } = applyProbeResults(results);
  channelMeta.lastCheck = now;
  if (full) channelMeta.lastFull = now;
  await writeChannelStatus(updates);
  await writeChannelMeta();
  const c = channelCounts();
  return { checked: keys.length, changed: changed.length, online: c.online, offline: c.offline, secs: ((Date.now() - started) / 1000).toFixed(0) };
}

async function refreshChannelsFromSource() {
  const text = await fetchText(CANAIS_URL, 60000, 1);
  const blocks = parseCanais(text);
  if (!blocks.length) throw new Error("lista de canais vazia");
  const chans = buildChannels(blocks);
  const sig = JSON.stringify(chans);
  if (!channelsObj) await ensureChannelCtx();
  if (sig === channelsSig) return { changed: [], removed: [] };
  const changed = [], removed = [];
  for (const [k, c] of Object.entries(chans)) {
    const old = channelsObj[k];
    if (!old || old.url !== c.url) { changed.push(k); continue; }
    // Mudancas na lista de fontes (inclusive referer/agente) tambem exigem
    // novo teste: a fonte preferida antiga pode ter saido da lista.
    const fa = (old.fontes || []).map((f) => [f.url, f.referer || "", f.agente || ""].join("|")).join("\n");
    const fb = (c.fontes || []).map((f) => [f.url, f.referer || "", f.agente || ""].join("|")).join("\n");
    if (fa !== fb) changed.push(k);
  }
  for (const k of Object.keys(channelsObj)) if (!chans[k]) removed.push(k);
  const d = diffCatalog(channelsObj, chans);
  if (Object.keys(d.patch).length) await patchChunks("/channels.json", d.patch, 80);
  else { log("canais: lista identica"); return { changed: [], removed: [] }; }
  channelsObj = chans;
  channelsSig = sig;
  writeCacheJson("channels.json", chans);
  Object.values(chans).forEach(rememberSource);
  reconcileChannels(chans);
  if (removed.length) {
    const del = {};
    removed.forEach((k) => { del[k] = null; });
    await patchJSON("/channel_status.json", del);
  }
  log("canais: lista atualizada | novos/URL alterada:", changed.length, "| removidos:", removed.length);
  return { changed, removed };
}

async function channelTick() {
  if (CHANNEL_CHECK_OFF || channelBusy || running) return;
  channelBusy = true;
  try {
    if (!(await onlineNow())) { log("sem internet, pulando ping de canais"); return; }
    await ensureChannelCtx();
    let changed = [];
    try {
      const r = await refreshChannelsFromSource();
      changed = r.changed;
    } catch (e) { log("aviso: canais.txt indisponivel:", e.message); }
    const now = Math.floor(Date.now() / 1000);
    const offline = Object.keys(channelsObj).filter((k) => {
      const r = channelRuntime.get(k);
      return r && r.online === false;
    });
    const reqs = await readChannelRequests();
    const reqKeys = reqs.slice(0, CHANNEL_REQ_MAX).map((r) => r.key);
    const keys = Array.from(new Set(changed.concat(offline).concat(reqKeys)));
    const doFull = !channelMeta.lastFull || (now - channelMeta.lastFull) >= CHANNEL_FULL_MS / 1000;
    let handledReqs = [];
    if (doFull) {
      const s = await checkChannels({ full: true });
      if (s) {
        handledReqs = reqs;
        log(`canais: ${s.online} no ar / ${s.offline} fora do ar (teste completo ${s.checked} em ${s.secs}s, ${s.changed} mudancas)`);
      }
    } else if (keys.length) {
      const s = await checkChannels({ keys });
      if (s) {
        handledReqs = reqs.slice(0, CHANNEL_REQ_MAX);
        log(`canais: reteste ${s.checked} (fora do ar/URL nova/pedido do app) -> ${s.online} no ar / ${s.offline} fora (${s.secs}s, ${s.changed} mudancas)`);
      }
    } else {
      await writeChannelMeta();
    }
    if (handledReqs.length) await finishChannelRequests(handledReqs);
  } catch (e) {
    log("ERRO canais:", e.message);
  } finally {
    channelBusy = false;
  }
}

/* ---------------- indice / filmes ---------------- */
function parseIndice(text) {
  const bases = {}; const letters = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("base:")) {
      const p = line.slice(5).trim().split(/\s+/);
      if (p.length >= 2) bases[Number(p[0])] = p.slice(1).join(" ");
    } else if (/^[A-Z#]\t/.test(raw)) {
      const p = raw.split("\t");
      letters.push({ letra: p[0].trim(), filmes: Number(p[1]) || 0, series: Number(p[2]) || 0 });
    }
  }
  return { bases, letters };
}
function parseFilmes(text, bases, fichas, generos) {
  const out = [];
  let i = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const p = raw.split("\t");
    const title = (p[0] || "").trim();
    if (!title) continue;
    const fontes = [];
    for (let k = 1; k < p.length; k++) {
      const f = p[k];
      const eq = f.indexOf("=");
      if (eq < 0) continue;
      const versao = f.slice(0, eq).trim() || "dub";
      for (const src of f.slice(eq + 1).split(",")) {
        const url = resolveSrc(src, bases);
        if (url) fontes.push({ url, versao });
      }
    }
    if (!fontes.length) continue;
    const sorted = orderFontes(fontes);
    const first = sorted.find((f) => !BLOCKED_HOST.test(f.url)) || sorted[0];
    const ficha = fichas.get(norm(title));
    out.push({
      id: i,
      name: title,
      url: first.url,
      fontes: sorted,
      playable: !BLOCKED_HOST.test(first.url),
      tmdb: ficha ? ficha.tmdb || "" : "",
      image: ficha ? ficha.capa : "",
      group: generos.get(norm(title)) || (ficha ? ficha.generos : "") || "",
      order: i,
    });
    i++;
  }
  return out;
}
function mergeCover(type, key, item) {
  const c = coverCache[type] && coverCache[type][key];
  if (!c) return item;
  if (c.image) item.image = c.image;
  if (!item.tmdb && c.tmdb) item.tmdb = c.tmdb;
  if (!item.year && c.year) item.year = c.year;
  if (c.rating) item.rating = c.rating;
  if (c.coverAt) item.coverAt = c.coverAt;
  return item;
}
function buildMovies(movies, letra, keymap) {
  const out = {};
  const seen = new Set();
  const used = new Set();
  movies.forEach((m, i) => {
    // Identidade estavel: TMDB quando existir (a URL pode mudar sem criar
    // outro card); senao nome + URL. Mesmo nome com TMDB diferente fica separado.
    const sig = norm(m.name) + "\u0000" + (m.tmdb ? "tmdb:" + m.tmdb : String(m.url || "").trim());
    if (seen.has(sig)) return;
    seen.add(sig);
    const prefix = "mv_" + keyLetter(letra) + "_";
    const base = prefix + String(i).padStart(5, "0") + "_" + slug(m.name);
    let key = keymap && keymap[sig] && String(keymap[sig]).startsWith(prefix) ? String(keymap[sig]) : base;
    if (used.has(key)) key = base;
    let n = 2;
    while (used.has(key)) key = base + "-" + (n++);
    used.add(key);
    if (keymap) keymap[sig] = key;
    out[key] = mergeCover("movie", key, { name: m.name, url: m.url, image: m.image || "", group: m.group || "", order: m.order, playable: !!m.playable, tmdb: m.tmdb || "", fontes: m.fontes });
  });
  return out;
}

/* ---------------- series ---------------- */
function parseSeriesList(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const p = raw.split("\t");
    if (p.length < 4) continue;
    const title = (p[0] || "").trim();
    if (!title) continue;
    out.push({ title, year: (p[1] || "").trim(), chunk: Number(p[2]) || 0, episodes: Number(p[3]) || 0 });
  }
  return out;
}
// Identidade de uma serie na fonte: mesmo titulo pode ter anos/edicoes diferentes
// (ex.: "A Atriz" e "A Atriz 2023") e chunks diferentes. Sem o ano/chunk os
// blocos de episodios se sobrescrevem e uma serie recebe os episodios da outra.
function episodeBaseKey(title, chunk) {
  return norm(title) + "\u001f" + (Number(chunk) || 0);
}
function episodeKey(title, chunk, year) {
  return episodeBaseKey(title, chunk) + "\u001f" + String(year || "").trim();
}
function parseEpisodeChunk(text, chunk) {
  const chunkNo = Number(chunk) || 0;
  const byKey = new Map();
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("@")) {
      const p = raw.slice(1).split("\t");
      const title = (p[0] || "").trim();
      const year = (p[1] || "").trim();
      cur = { title, year, chunk: chunkNo, eps: [] };
      if (title) byKey.set(episodeKey(title, chunkNo, year), cur);
      continue;
    }
    if (!cur) continue;
    const p = raw.split("\t");
    if (p.length < 4) continue;
    const season = Number(p[0]) || 0;
    const episode = Number(p[1]) || 0;
    const versao = (p[2] || "").trim() || "dub";
    const urls = p[3].split(",").map((s) => s.trim()).filter(Boolean);
    if (urls.length) cur.eps.push({ s: season, e: episode, versao, urls });
  }
  return byKey;
}
function buildSeriesShows(shows, letra, fichas, generos, keymap) {
  const out = {};
  const keys = new Map();
  const seen = new Set();
  const used = new Set();
  shows.forEach((s, i) => {
    const sig = episodeKey(s.title, s.chunk, s.year);
    if (seen.has(sig)) return;
    seen.add(sig);
    const prefix = "sr_" + keyLetter(letra) + "_";
    const base = prefix + String(i).padStart(5, "0") + "_" + slug(s.title);
    let key = keymap && keymap[sig] && String(keymap[sig]).startsWith(prefix) ? String(keymap[sig]) : base;
    if (used.has(key)) key = base;
    let n = 2;
    while (used.has(key)) key = base + "-" + (n++);
    used.add(key);
    if (keymap) keymap[sig] = key;
    const ficha = fichas.get(norm(s.title));
    const g = generos.get(norm(s.title)) || (ficha ? ficha.generos : "") || "";
    out[key] = mergeCover("series", key, {
      name: s.title,
      year: s.year || (ficha ? ficha.ano : "") || "",
      group: g,
      tmdb: ficha ? ficha.tmdb || "" : "",
      image: ficha ? ficha.capa : "",
      episodes: s.episodes || 0,
      order: i,
    });
    keys.set(sig, key);
  });
  return { nodes: out, keys };
}
function pickEpisodeBlock(byKey, byBase, s) {
  const sig = episodeKey(s.title, s.chunk, s.year);
  const exact = byKey.get(sig);
  if (exact) return exact;
  // A lista e o bloco podem divergir no ano (ex.: ano vazio na lista). Só usa
  // como fallback quando existe um único bloco para aquele titulo+chunk.
  const candidates = byBase && byBase.get(episodeBaseKey(s.title, s.chunk));
  if (!candidates || !candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  // Lista sem ano x blocos com anos diferentes: usa o ano quando bater...
  const sameYear = candidates.find((b) => String(b.year || "").trim() === String(s.year || "").trim());
  if (sameYear) return sameYear;
  // ...ou o unico bloco que realmente tem episodios (evita serie vazia).
  const withEps = candidates.filter((b) => b.eps && b.eps.length);
  if (withEps.length === 1) return withEps[0];
  return null;
}
function buildEpisodes(shows, keys, byKey, bases, byBase) {
  const result = []; // [{key, eps:[...]}]
  const emitted = new Set();
  for (const s of shows) {
    const sig = episodeKey(s.title, s.chunk, s.year);
    const key = keys.get(sig);
    if (!key || emitted.has(key)) continue;
    const block = pickEpisodeBlock(byKey, byBase, s);
    if (!block) continue;
    emitted.add(key);
    const eps = [];
    for (const ep of block.eps) {
      const fontes = [];
      for (const src of ep.urls) {
        const url = resolveSrc(src, bases);
        if (url) fontes.push({ url, versao: ep.versao });
      }
      if (!fontes.length) continue;
      const sorted = orderFontes(fontes);
      const first = sorted.find((f) => !BLOCKED_HOST.test(f.url)) || sorted[0];
      eps.push({ s: ep.s, e: ep.e, versao: ep.versao, url: first.url, playable: !BLOCKED_HOST.test(first.url), fontes: sorted });
    }
    if (eps.length) result.push({ key, eps });
  }
  return result;
}

/* ---------------- backup ---------------- */
async function backupNodes(nodes) {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    for (const n of nodes) {
      const r = await fetch(DB + await adminQuery("/" + n + ".json"), { headers: { "user-agent": UA } });
      if (!r.ok) { log("aviso: backup", n, "HTTP", r.status); continue; }
      const txt = await r.text();
      if (!txt || txt === "null") { log("aviso: backup", n, "vazio; mantendo o anterior"); continue; }
      let data;
      try { data = JSON.parse(txt); } catch (e) { log("aviso: backup", n, "JSON invalido; mantendo o anterior"); continue; }
      const count = data && typeof data === "object" ? Object.keys(data).length : 0;
      if (!count) { log("aviso: backup", n, "sem registros; mantendo o anterior"); continue; }
      const dest = path.join(BACKUP_DIR, n + ".json");
      const tmp = dest + ".tmp";
      fs.writeFileSync(tmp, txt);
      fs.renameSync(tmp, dest);
      log("backup:", n, count, "registros ->", path.basename(dest), "(" + (Buffer.byteLength(txt) / 1048576).toFixed(1) + " MB)");
    }
  } catch (e) { log("aviso: backup falhou:", e.message); }
}

/* ---------------- snapshots: Filmes/Serie Backup e Novos ---------------- */
function snapshotPath(dir, name) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  return path.join(dir, name);
}
function readSnapshot(dir, name) {
  try {
    const obj = JSON.parse(fs.readFileSync(snapshotPath(dir, name), "utf8"));
    return obj && typeof obj === "object" ? obj : null;
  } catch (e) { return null; }
}
function writeSnapshot(dir, name, obj) {
  const dest = snapshotPath(dir, name);
  const tmp = dest + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, dest);
    return true;
  } catch (e) { log("aviso: snapshot", name, e.message); return false; }
}
function removeSnapshot(dir, name) {
  try { fs.unlinkSync(snapshotPath(dir, name)); return true; } catch (e) { return false; }
}
const SNAPSHOT_SCHEMA = "2";
function readSchema(dir) {
  try { return fs.readFileSync(path.join(dir, ".schema"), "utf8").trim(); } catch (e) { return ""; }
}
function writeSchema(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, ".schema"), SNAPSHOT_SCHEMA); } catch (e) {}
}
/* testa se a URL realmente gera buffer (HLS/DASH ou arquivo direto) */
async function probeMediaUrl(url) {
  if (!/^https?:\/\//i.test(url || "")) return { ok: false, reason: "URL invalida" };
  if (/\.(m3u8|mpd)(\?|#|$)/i.test(url) || /m3u8/i.test(url)) {
    try { return await probeSource(url); } catch (e) { return { ok: false, unknown: true, reason: e.message }; }
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT);
  try {
    const r = await fetch(url, {
      headers: { "user-agent": PROBE_UA, accept: "*/*", range: "bytes=0-131071" },
      signal: ctrl.signal, redirect: "follow",
    });
    if (!r.ok) {
      const transient = !r.status || r.status >= 500 || r.status === 408;
      const unknown = transient || [401, 403, 429, 451].includes(r.status);
      return { ok: false, unknown, reason: "HTTP " + r.status };
    }
    const ct = String(r.headers.get("content-type") || "").toLowerCase();
    if (/text\/html|application\/json/.test(ct)) return { ok: false, reason: "conteudo " + ct };
    let got = 0;
    if (r.body) {
      try { const rd = r.body.getReader(); const { value } = await rd.read(); got = value ? value.length : 0; try { rd.cancel(); } catch (e) {} } catch (e) {}
    }
    if (!got) return { ok: false, unknown: true, reason: "sem bytes" };
    return { ok: true, kind: "file" };
  } catch (e) {
    return { ok: false, unknown: true, reason: e.message || "falhou" };
  } finally { clearTimeout(t); }
}
async function validatePairs(pairs) {
  const out = new Map();
  if (!VALIDATE_MEDIA || !pairs.length) return out;
  const list = VALIDATE_MAX ? pairs.slice(0, VALIDATE_MAX) : pairs;
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const p = list[i++];
      let r = null;
      for (let a = 0; a < 2; a++) {
        r = await p.probe();
        if (r && r.ok) break;
        if (r && r.unknown) { await sleep(500 * (a + 1)); continue; }
        break;
      }
      out.set(p.key, r || { ok: false });
    }
  }
  await Promise.all(Array.from({ length: Math.min(VALIDATE_CONC, list.length) }, worker));
  return out;
}
async function probeSeriesShow(key) {
  try {
    const node = await getJSON("/series_eps/" + encodeURIComponent(key) + ".json", 20000);
    const arr = Array.isArray(node) ? node : (node ? Object.values(node) : []);
    const urls = arr
      .filter((e) => e && /^https?:\/\//i.test(String(e.url || "")))
      .slice(0, 3)
      .map((e) => e.url);
    if (!urls.length) return { ok: false, reason: "sem episodio" };
    let last = { ok: false, reason: "sem episodio valido" };
    for (const u of urls) {
      last = await probeMediaUrl(u);
      if (last && last.ok) return last;
    }
    return last;
  } catch (e) { return { ok: false, unknown: true, reason: e.message }; }
}

/*
 * Compara "Backup" (estado aplicado) com "Novos" (lista baixada) e grava no
 * Firebase apenas os itens que mudaram (sempre o objeto completo, pois PATCH em
 * /movies.json substitui o filho inteiro). Itens novos/removidos/alterados passam
 * pelo teste de buffer antes de aplicar.
 */
async function reconcileCatalog(opts) {
  const { kind, label, prev, next, dir, backupName, novosName, dbPath, probe } = opts;
  if (!Object.keys(next).length) {
    log(label + ": lista vazia; nada foi gravado");
    return prev;
  }
  const schema = readSchema(dir);
  if (schema !== SNAPSHOT_SCHEMA) {
    // Migracao: reparar SOMENTE nodes que ficaram incompletos por patches
    // antigos (sem nome/url). Nao regrava o catalogo inteiro, para nao
    // sobrescrever URLs boas por URLs novas ainda nao validadas.
    const db = (await getJSON(dbPath, 180000)) || {};
    if (!db || !Object.keys(db).length) {
      log(label + ": reparo adiado (catalogo do Firebase indisponivel)");
      return prev;
    }
    const broken = (cur) => {
      if (!cur || typeof cur !== "object") return true;
      if (kind === "movies") return !cur.name || !cur.url;
      return !cur.name;
    };
    const patch = {}, applied = {};
    const all = new Set([...Object.keys(db), ...Object.keys(next)]);
    for (const k of all) {
      const cur = db[k], b = next[k];
      if (b) {
        if (!cur || broken(cur)) {
          const base = cur || prev[k] || {};
          const m = Object.assign({}, base, b);
          if (!b.image && base.image) m.image = base.image;
          if (!b.coverAt && base.coverAt) m.coverAt = base.coverAt;
          patch[k] = m; applied[k] = m;
        } else {
          applied[k] = cur;
        }
      } else if (cur) {
        applied[k] = cur;
      }
    }
    for (const k of Object.keys(db)) if (!applied[k]) patch[k] = null;
    if (kind === "series") {
      for (const k of Object.keys(patch)) if (patch[k] === null) { try { await deleteNode("/series_eps/" + encodeURIComponent(k) + ".json"); } catch (e) {} }
    }
    if (Object.keys(patch).length) await patchChunks(dbPath, patch, 200);
    writeSnapshot(dir, novosName, next);
    writeSnapshot(dir, backupName, applied);
    removeSnapshot(dir, novosName);
    writeSchema(dir);
    log(label + ": reparo " + (schema || "-") + " -> " + SNAPSHOT_SCHEMA + ", " + Object.keys(patch).length + " node(s) incompletos corrigidos de " + Object.keys(applied).length);
    return applied;
  }
  writeSnapshot(dir, novosName, next);
  const backupFile = snapshotPath(dir, backupName);
  const firstRun = !fs.existsSync(backupFile);
  const counts = { firstRun, added: 0, changed: 0, urlChanged: 0, removed: 0, kept: 0, invalid: 0, pending: 0, patched: 0 };
  const applied = Object.assign({}, next);

  if (!firstRun && VALIDATE_MEDIA && probe) {
    const added = [], moved = [], removed = [];
    for (const k of Object.keys(next)) {
      if (!prev[k]) added.push(k);
      else if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) moved.push(k);
    }
    for (const k of Object.keys(prev)) if (!next[k]) removed.push(k);
    const pairs = [];
    for (const k of added) pairs.push({ key: "a:" + k, probe: () => probe(k, next[k], null) });
    for (const k of moved) {
      const a = prev[k], b = next[k];
      const urlDiff = String(a.url || "") !== String(b.url || "") || JSON.stringify(a.fontes || []) !== JSON.stringify(b.fontes || []);
      if (urlDiff) pairs.push({ key: "m:" + k, probe: () => probe(k, b, a) });
    }
    for (const k of removed) pairs.push({ key: "r:" + k, probe: () => probe(k, prev[k], prev[k]) });
    const res = await validatePairs(pairs);
    const ok = (id) => { const r = res.get(id); return !!(r && r.ok); };
    const pending = (id) => !res.has(id);

    for (const k of added) {
      if (ok("a:" + k)) counts.added++;
      else { delete applied[k]; if (pending("a:" + k)) counts.pending++; else counts.invalid++; }
    }
    for (const k of moved) {
      const a = prev[k], b = next[k];
      const urlDiff = String(a.url || "") !== String(b.url || "") || JSON.stringify(a.fontes || []) !== JSON.stringify(b.fontes || []);
      if (!urlDiff) continue; // mudanca so de metadados: aplica direto
      counts.changed++;
      if (ok("m:" + k)) counts.urlChanged++;
      else { applied[k] = a; if (pending("m:" + k)) counts.pending++; else counts.invalid++; }
    }
    for (const k of removed) {
      if (ok("r:" + k)) { applied[k] = prev[k]; counts.kept++; }
      else if (pending("r:" + k)) { applied[k] = prev[k]; counts.pending++; } // nao testado: mantem
      else { delete applied[k]; counts.removed++; }
    }
  }

  // Mantem no estado aplicado os campos que so existem no Firebase (capa, rating,
  // coverAt) para que o snapshot continue batendo com o banco.
  for (const k of Object.keys(applied)) {
    const a = prev[k];
    if (!a) continue;
    const b = applied[k];
    const m = Object.assign({}, a, b);
    if (!b.image && a.image) m.image = a.image;
    applied[k] = m;
  }
  const patch = {};
  for (const k of Object.keys(applied)) {
    const a = prev[k], b = applied[k];
    if (!a) { patch[k] = b; continue; }
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    // Sempre envia o item COMPLETO: um PATCH em /movies.json substitui o filho
    // inteiro (nao faz merge), entao mandar so {url} apagaria nome/capa/etc.
    patch[k] = b;
  }
  for (const k of Object.keys(prev)) if (!applied[k]) patch[k] = null;
  // Remove tambem chaves orfas no Firebase que nao estao no estado aplicado
  // (duplicatas de sincronizacoes antigas com outro indice).
  try {
    const dbKeys = await fetchCatalogKeys(dbPath);
    for (const k of dbKeys) if (!applied[k]) patch[k] = null;
  } catch (e) { log(label + ": aviso chaves orfas", e.message); }
  const n = Object.keys(patch).length;
  if (n) {
    await patchChunks(dbPath, patch, 250);
    counts.patched = n;
  }
  if (kind === "series") {
    const gone = Object.keys(patch).filter((k) => patch[k] === null);
    for (const k of gone) {
      try { await deleteNode("/series_eps/" + encodeURIComponent(k) + ".json"); } catch (e) {}
    }
    if (gone.length) log(label + ": episodios removidos de", gone.length, "serie(s)");
  }
  writeSnapshot(dir, backupName, applied);
  // O "Novos" ja foi copiado/validado para o Backup; apaga para o proximo ciclo.
  removeSnapshot(dir, novosName);
  log(label + ": novos " + counts.added + " | url alterada " + counts.urlChanged + "/" + counts.changed +
    " | removidos " + counts.removed + " (mantidos " + counts.kept + ")" +
    " | invalidos " + counts.invalid + " | pendentes " + counts.pending +
    " | campos gravados " + counts.patched + (counts.firstRun ? " [primeira execucao]" : ""));
  return applied;
}

/* ---------------- sync: canais ---------------- */
async function syncCanais() {
  log("canais: baixando", CANAIS_URL);
  const got = await fetchCachedText(CANAIS_URL, "canais");
  if (got.fromCache) log("canais: fonte fora do ar, validando com lista em cache");
  const blocks = parseCanais(got.text);
  if (!blocks.length) throw new Error("lista de canais vazia");
  if (DRY) { log("[dry] canais parseados:", blocks.length); return { added: 0, changed: 0, removed: 0 }; }
  await ensureChannelCtx();
  const chans = buildChannels(blocks);
  const prev = channelsObj || readCacheJson("channels.json") || {};
  const d = diffCatalog(prev, chans);
  const n = Object.keys(d.patch).length;
  if (!n) {
    channelsObj = chans;
    channelsSig = JSON.stringify(chans);
    log("canais: sem mudanca (", d.total, ")");
    return d;
  }
  await patchChunks("/channels.json", d.patch, 80);
  channelsObj = chans;
  channelsSig = JSON.stringify(chans);
  writeCacheJson("channels.json", chans);
  reconcileChannels(chans);
  if (d.removed) {
    const del = {};
    Object.keys(d.patch).forEach((k) => { if (d.patch[k] == null) del[k] = null; });
    if (Object.keys(del).length) await patchJSON("/channel_status.json", del);
  }
  log("canais: +" + d.added, "url/campo", d.changed, "removidos", d.removed, "total", d.total);
  return d;
}

/* ---------------- sync: filmes + series ---------------- */
async function selectLetters(indice, isMovies) {
  let letters = indice.letters;
  if (ONLY_LETTERS) letters = letters.filter((l) => ONLY_LETTERS.includes(l.letra));
  return letters.filter((l) => (isMovies ? l.filmes : l.series) > 0);
}

async function loadLocalCatalog(kind) {
  const dir = kind === "movies" ? FILMES_DIR : SERIES_DIR;
  const name = kind === "movies" ? FILE_FILMES_BACKUP : FILE_SERIE_BACKUP;
  const snap = readSnapshot(dir, name);
  if (snap && Object.keys(snap).length) return snap;
  const legacy = readCacheJson(kind + ".json");
  if (legacy && typeof legacy === "object" && Object.keys(legacy).length) {
    writeSnapshot(dir, name, legacy);
    return legacy;
  }
  log(kind + ": carregando snapshot do Firebase para comparar");
  const fromDb = await getJSON("/" + kind + ".json", 180000);
  if (fromDb && typeof fromDb === "object") writeSnapshot(dir, name, fromDb);
  return fromDb || {};
}

async function loadPrevCatalog(kind, dir, backupName) {
  const snap = readSnapshot(dir, backupName);
  if (snap && Object.keys(snap).length) return snap;
  return await loadLocalCatalog(kind);
}

async function syncMovies(indice, fichas, generos) {
  const targets = await selectLetters(indice, true);
  log("filmes: letras", targets.map((l) => l.letra).join(","), "| total esperado", targets.reduce((a, b) => a + b.filmes, 0));
  if (DRY) {
    for (const l of targets.slice(0, 3)) {
      const txt = await fetchText(FILMES_BASE + "filmes-" + letterFile(l.letra) + ".txt");
      const mv = parseFilmes(txt, indice.bases, fichas, generos);
      const withImg = mv.filter((m) => m.image).length;
      log("[dry] letra", l.letra, "filmes", mv.length, "com imagem", withImg, "ex:", mv[0] && mv[0].name, "->", mv[0] && mv[0].url);
    }
    return 0;
  }
  const prevAll = FULL ? await loadPrevCatalog("movies", FILMES_DIR, FILE_FILMES_BACKUP) : {};
  const nextAll = {};
  const keymap = loadKeymap("movies");
  let total = 0, patched = 0, existingKeys = null;
  for (const l of targets) {
    const file = "filmes-" + letterFile(l.letra);
    let got;
    try { got = await fetchCachedText(FILMES_BASE + file + ".txt", file); }
    catch (e) { log("aviso: filmes", l.letra, e.message); continue; }
    const prefix = "mv_" + keyLetter(l.letra) + "_";
    // Sempre reconstruir a partir da lista baixada (o texto vem do cache em 304),
    // para que uma URL nova que foi rejeitada possa ser revalidada no proximo ciclo.
    const mv = parseFilmes(got.text, indice.bases, fichas, generos);
    const built = buildMovies(mv, l.letra, keymap);
    Object.assign(nextAll, built);
    total += mv.length;
    if (!FULL) {
      if (!existingKeys) {
        try { existingKeys = await fetchCatalogKeys("/movies.json"); }
        catch (e) { log("aviso: chaves filmes", e.message); existingKeys = new Set(); }
      }
      const prevLetter = {};
      const d = diffCatalog(prevLetter, built);
      const builtN = Object.keys(built).length;
      const oldLetter = [];
      for (const k of existingKeys) if (k.startsWith(prefix)) oldLetter.push(k);
      let stale = 0;
      if (builtN && builtN >= Math.max(20, oldLetter.length * 0.25)) {
        for (const k of oldLetter) if (!built[k]) { d.patch[k] = null; stale++; }
      } else if (oldLetter.length) {
        log("aviso: filmes", l.letra, "lista pequena; remocoes ignoradas");
      }
      const n = Object.keys(d.patch).length;
      if (n) { await patchChunks("/movies.json", d.patch, 250); patched += n; }
      log("filmes letra", l.letra, "patch", n, "removidos", stale, "=> total", total);
    } else {
      log("filmes letra", l.letra, mv.length, "itens", got.notModified ? "(lista inalterada)" : "");
    }
  }
  saveKeymap("movies", keymap);
  if (FULL) {
    await reconcileCatalog({
      kind: "movies", label: "filmes",
      prev: prevAll, next: nextAll,
      dir: FILMES_DIR, backupName: FILE_FILMES_BACKUP, novosName: FILE_FILMES_NOVOS,
      dbPath: "/movies.json",
      probe: (key, item) => probeMediaUrl(item && item.url),
    });
  }
  log("filmes: campos gravados", patched, "| total", total);
  return total;
}

function epIdentity(e) { return (Number(e.s) || 0) + "|" + (Number(e.e) || 0) + "|" + String(e.versao || ""); }

/* Reaplica apenas o que mudou nos episodios de uma serie, validando buffer. */
async function reconcileEpisodes(key, oldEps, newEps) {
  const oldArr = Array.isArray(oldEps) ? oldEps : (oldEps ? Object.values(oldEps) : []);
  const oldMap = new Map();
  for (const e of oldArr) if (e) oldMap.set(epIdentity(e), e);
  const newIds = new Set();
  const pairs = [];
  for (const e of newEps) {
    const id = epIdentity(e);
    newIds.add(id);
    const o = oldMap.get(id);
    const urlDiff = !o || String(o.url || "") !== String(e.url || "") || JSON.stringify(o.fontes || []) !== JSON.stringify(e.fontes || []);
    if (urlDiff) pairs.push({ key: "n:" + id, probe: () => probeMediaUrl(e.url) });
  }
  for (const [id, e] of oldMap) {
    if (!newIds.has(id)) pairs.push({ key: "r:" + id, probe: () => probeMediaUrl(e.url) });
  }
  const res = await validatePairs(pairs);
  const ok = (id) => { const r = res.get(id); return !!(r && r.ok); };
  const pending = (id) => !res.has(id);

  const out = [];
  let newCount = 0, changed = 0, kept = 0, invalid = 0;
  for (const e of newEps) {
    const id = epIdentity(e);
    const o = oldMap.get(id);
    if (!o) {
      if (ok("n:" + id)) { out.push(e); newCount++; } else invalid++;
    } else if (String(o.url || "") !== String(e.url || "") || JSON.stringify(o.fontes || []) !== JSON.stringify(e.fontes || [])) {
      if (ok("n:" + id)) { out.push(e); changed++; } else { out.push(o); invalid++; }
    } else out.push(e);
  }
  for (const [id, e] of oldMap) {
    if (newIds.has(id)) continue;
    if (ok("r:" + id) || pending("r:" + id)) { out.push(e); kept++; } else invalid++;
  }
  return { eps: out, newCount, changed, kept, invalid };
}

async function writeChangedEpisodes(items, hashes, conc = 4) {
  let i = 0, written = 0, skipped = 0, done = 0, updated = 0;
  async function worker() {
    while (i < items.length) {
      const it = items[i++];
      const rawHash = hashText(JSON.stringify(it.eps));
      if (hashes[it.key] === rawHash) { skipped++; done++; continue; }
      const firstTime = !hashes[it.key];
      let finalEps = it.eps, note = "", forceWrite = false;
      if (!firstTime && VALIDATE_MEDIA) {
        let old = null;
        try { old = await getJSON("/series_eps/" + it.key + ".json", 20000); } catch (e) {}
        if (old) {
          const r = await reconcileEpisodes(it.key, old, it.eps);
          finalEps = r.eps;
          note = " novo " + r.newCount + " url " + r.changed + " mantido " + r.kept + " invalido " + r.invalid;
        } else {
          // No ausente no Firebase (novo ou apagado): regrava mesmo com hash antigo.
          forceWrite = true;
        }
      }
      const finalHash = hashText(JSON.stringify(finalEps));
      try {
        if (firstTime || forceWrite || finalHash !== hashes[it.key]) {
          await putJSON("/series_eps/" + it.key + ".json", finalEps);
          written += finalEps.length;
          updated++;
          if (note) log("  serie", it.key + note);
        }
        hashes[it.key] = finalHash;
      } catch (e) { log("aviso: falha episodios", it.key, e.message); }
      if (++done % 500 === 0) log("  eps:", done, "shows / gravados", written, "/ iguais", skipped);
    }
  }
  await Promise.all(Array.from({ length: conc }, worker));
  return { written, skipped, updated };
}

async function syncSeries(indice, fichas, generos) {
  const targets = await selectLetters(indice, false);
  log("series: letras", targets.map((l) => l.letra).join(","), "| total esperado", targets.reduce((a, b) => a + b.series, 0));
  if (DRY) {
    for (const l of targets.slice(0, 3)) {
      const txt = await fetchText(FILMES_BASE + "series-" + letterFile(l.letra) + ".txt");
      const shows = parseSeriesList(txt);
      log("[dry] letra", l.letra, "series", shows.length, "ex:", shows[0] && shows[0].title, "eps:", shows[0] && shows[0].episodes);
    }
    return { shows: 0, eps: 0 };
  }
  const prevAll = FULL ? await loadPrevCatalog("series", SERIES_DIR, FILE_SERIE_BACKUP) : {};
  const nextAll = {};
  const hashes = loadSeriesHashes();
  const keymap = loadKeymap("series");
  let totalShows = 0, totalEps = 0, patched = 0, existingKeys = null;
  const staleSeries = [];
  for (const l of targets) {
    const file = "series-" + letterFile(l.letra);
    let got;
    try { got = await fetchCachedText(FILMES_BASE + file + ".txt", file); }
    catch (e) { log("aviso: series", l.letra, e.message); continue; }
    const prefix = "sr_" + keyLetter(l.letra) + "_";
    const shows = parseSeriesList(got.text);
    // Baixa os blocos de episodios primeiro: series sem nenhum episodio nao
    // entram no catalogo (antes ficavam como card vazio na TV).
    let byTitle = new Map(), byTitleChunk = new Map(), chunkFails = 0;
    if (!NO_EPS) {
      const chunks = Array.from(new Set(shows.map((s) => s.chunk)));
      for (const c of chunks) {
        try {
          const cf = await fetchCachedText(FILMES_BASE + file + "-" + c + ".txt", file + "-" + c, 90000);
          for (const [t, v] of parseEpisodeChunk(cf.text, c)) if (!byTitle.has(t)) byTitle.set(t, v);
        } catch (e) { chunkFails++; log("aviso: chunk", l.letra, c, "indisponivel:", e.message); }
      }
      for (const b of byTitle.values()) {
        const tc = episodeBaseKey(b.title, b.chunk);
        const arr = byTitleChunk.get(tc);
        if (arr) arr.push(b); else byTitleChunk.set(tc, [b]);
      }
    }
    const { nodes, keys } = buildSeriesShows(shows, l.letra, fichas, generos, keymap);
    let epsItems = [];
    let liveNodes = nodes;
    if (!NO_EPS) {
      epsItems = buildEpisodes(shows, keys, byTitle, indice.bases, byTitleChunk);
      // Se algum chunk falhou, nao remove series desta letra (evita falso vazio).
      if (!chunkFails) {
        const epsKeys = new Set(epsItems.map((it) => it.key));
        liveNodes = {};
        for (const k of Object.keys(nodes)) if (epsKeys.has(k)) liveNodes[k] = nodes[k];
      }
    }
    Object.assign(nextAll, liveNodes);
    totalShows += shows.length;
    let n = 0;
    if (FULL) {
      n = 0; // reconciliacao global no final
    } else {
      if (!existingKeys) {
        try { existingKeys = await fetchCatalogKeys("/series.json"); }
        catch (e) { log("aviso: chaves series", e.message); existingKeys = new Set(); }
      }
      const d = diffCatalog({}, liveNodes);
      const builtN = Object.keys(liveNodes).length;
      const oldLetter = [];
      for (const k of existingKeys) if (k.startsWith(prefix)) oldLetter.push(k);
      let stale = 0;
      if (builtN && builtN >= Math.max(20, oldLetter.length * 0.25)) {
        for (const k of oldLetter) if (!liveNodes[k]) { d.patch[k] = null; staleSeries.push(k); stale++; }
      } else if (oldLetter.length) {
        log("aviso: series", l.letra, "lista pequena; remocoes ignoradas");
      }
      n = Object.keys(d.patch).length;
      if (n) { await patchChunks("/series.json", d.patch, 250); patched += n; }
      if (stale) log("series letra", l.letra, "removidos", stale);
    }
    if (!NO_EPS) {
      // Sempre passa pelo diff de episodios: URLs rejeitadas sao revalidadas no
      // proximo ciclo e alteracoes de URL gravam somente a serie afetada.
      const w = await writeChangedEpisodes(epsItems, hashes, VALIDATE_MEDIA ? 2 : 4);
      totalEps += w.written;
      log("series letra", l.letra, "shows", shows.length, "com eps", Object.keys(liveNodes).length, "patch", n, "| eps gravados", w.written, "iguais", w.skipped, chunkFails ? "| chunks com falha: " + chunkFails : "");
    } else {
      log("series letra", l.letra, "shows", shows.length, "patch", n);
    }
  }
  saveKeymap("series", keymap);
  if (FULL) {
    const applied = await reconcileCatalog({
      kind: "series", label: "series",
      prev: prevAll, next: nextAll,
      dir: SERIES_DIR, backupName: FILE_SERIE_BACKUP, novosName: FILE_SERIE_NOVOS,
      dbPath: "/series.json",
      probe: (key) => probeSeriesShow(key),
    });
    // Series removidas tem os episodios apagados; limpa o hash para regravar
    // episodios caso a serie volte ao catalogo.
    for (const k of Object.keys(prevAll)) if (!applied[k] && hashes[k]) delete hashes[k];
    saveSeriesHashes(hashes);
  }
  if (staleSeries.length) {
    const del = {};
    for (const k of staleSeries) del[k] = null;
    try { await patchChunks("/series_eps.json", del, 250); } catch (e) { log("aviso: eps removidos", e.message); }
  }
  log("series: patch", patched, "| shows", totalShows, "| eps gravados", totalEps);
  return { shows: totalShows, eps: totalEps };
}

/* ---------------- capas (TMDB) + destaques ---------------- */
function cleanSearchTitle(name) {
  return String(name || "")
    .replace(/\s*\((?:19|20)\d{2}\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s*[-–]\s*(dublado|legendado|nacional|4k|fhd|hd|sd|hdr)\b.*$/i, " ")
    .replace(/\b(4K|UHD|FHD|HDR|HD|SD|DUBLADO|LEGENDADO|NACIONAL)\b/gi, " ")
    .replace(/[._]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function yearOfItem(item) {
  if (!item) return 0;
  if (item.year) { const y = Number(item.year); if (y > 1900) return y; }
  const m = /(19|20)\d{2}/.exec(String(item.name || ""));
  return m ? Number(m[0]) : 0;
}
function hashId(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
async function tmdbGet(path, timeoutMs = 15000) {
  const sep = path.includes("?") ? "&" : "?";
  const url = TMDB_BASE + path + sep + "api_key=" + TMDB_KEY + "&language=pt-BR";
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { headers: { accept: "application/json" }, signal: ctrl.signal });
    if (r.status === 429) return { rate: true };
    if (r.status === 404) return { error: "HTTP 404" };
    if (!r.ok) return { error: "HTTP " + r.status };
    return { data: await r.json() };
  } catch (e) { return { error: e.message }; }
  finally { clearTimeout(t); }
}
async function findCover(type, item) {
  const kind = type === "series" ? "tv" : "movie";
  if (item.tmdb && /^\d+$/.test(String(item.tmdb))) {
    const d = await tmdbGet("/" + kind + "/" + encodeURIComponent(String(item.tmdb)));
    if (d.rate) return d;
    if (d.data && d.data.poster_path) {
      const det = d.data;
      return {
        image: TMDB_IMG + det.poster_path,
        tmdb: String(det.id || item.tmdb),
        rating: Number(det.vote_average) || 0,
        year: String(det.release_date || det.first_air_date || "").slice(0, 4),
      };
    }
    if (d.error && d.error !== "HTTP 404") return d;
  }
  const base = cleanSearchTitle(item.name);
  if (!base) return {};
  const year = yearOfItem(item);
  const parts = base.split(/\s+-\s+/).map((x) => x.trim()).filter(Boolean);
  const titles = Array.from(new Set([base, parts[parts.length - 1], parts[0]].filter((x) => x && x.length >= 2)));
  let fallback = null;
  for (const title of titles) {
    const q = new URLSearchParams({ query: title });
    const r = await tmdbGet("/search/" + kind + "?" + q.toString());
    if (r.rate || r.error) return r;
    const list = ((r.data && r.data.results) || []).filter((x) => x && x.poster_path);
    if (!list.length) continue;
    const want = norm(title);
    let best = null, bestScore = -1;
    for (const x of list) {
      const xt = norm(x.title || x.name || x.original_title || x.original_name || "");
      const xy = Number(String(x.release_date || x.first_air_date || "").slice(0, 4)) || 0;
      let score = 0;
      if (xt === want) score += 10;
      else if (xt.startsWith(want) || want.startsWith(xt)) score += 5;
      if (year && xy && Math.abs(xy - year) <= 1) score += 4;
      score += Math.min(3, (Number(x.popularity) || 0) / 100);
      if (score > bestScore) { bestScore = score; best = x; }
    }
    if (best) {
      const res = {
        image: TMDB_IMG + best.poster_path,
        tmdb: String(best.id),
        rating: Number(best.vote_average) || 0,
        year: String(best.release_date || best.first_air_date || "").slice(0, 4),
      };
      if (bestScore >= 5) return res;
      if (!fallback) fallback = res;
    }
  }
  return fallback || {};
}
async function loadCoverCache() {
  try {
    const c = await getJSON("/cover_cache.json");
    coverCache = { movie: (c && c.movie) || {}, series: (c && c.series) || {} };
  } catch (e) { coverCache = { movie: {}, series: {} }; }
  log("capas: cache " + Object.keys(coverCache.movie).length + " filmes / " + Object.keys(coverCache.series).length + " series");
}
async function saveCoverCache(type, key, fields) {
  if (!coverCache[type]) coverCache[type] = {};
  coverCache[type][key] = Object.assign({}, coverCache[type][key] || {}, fields);
  try { await patchJSON("/cover_cache/" + type + "/" + encodeURIComponent(key) + ".json", fields); }
  catch (e) { log("aviso: cover_cache " + key + ": " + e.message); }
}
async function syncCovers(opts) {
  if (NO_COVERS) return null;
  opts = opts || {};
  const types = opts.types || ["movie", "series"];
  await loadCoverCache();
  const [movies, series] = await Promise.all([
    types.includes("movie") ? getJSON("/movies.json") : null,
    types.includes("series") ? getJSON("/series.json") : null,
  ]);
  const seed = async (type, obj) => {
    const part = {};
    for (const [key, it] of Object.entries(obj || {})) {
      if (!it || (!it.image && !it.coverAt)) continue;
      if (coverCache[type][key]) continue;
      const f = { coverAt: it.coverAt || new Date().toISOString() };
      if (it.image) f.image = it.image;
      if (it.tmdb) f.tmdb = it.tmdb;
      if (it.rating) f.rating = it.rating;
      if (it.year) f.year = it.year;
      part[key] = f;
      coverCache[type][key] = f;
    }
    const ks = Object.keys(part);
    for (let i = 0; i < ks.length; i += 80) {
      const chunk = {};
      for (const k of ks.slice(i, i + 80)) chunk[k] = part[k];
      try { await patchJSON("/cover_cache/" + type + ".json", chunk); } catch (e) { log("aviso: seed cover_cache: " + e.message); }
    }
    if (ks.length) log("capas: cache inicial " + type + " +" + ks.length);
  };
  if (movies) await seed("movie", movies);
  if (series) await seed("series", series);
  const tasks = [];
  const collect = (type, obj) => {
    for (const [key, it] of Object.entries(obj || {})) {
      if (!it || !it.name) continue;
      if (/^https?:\/\//i.test(String(it.image || ""))) continue;
      const cached = coverCache[type] && coverCache[type][key];
      const stamp = it.coverAt || (cached && cached.coverAt);
      const tried = stamp ? Date.parse(stamp) : 0;
      if (!opts.retry && tried && Date.now() - tried < COVERS_RECHECK_H * 3600e3) continue;
      tasks.push({ type, key, item: it });
    }
  };
  if (movies) collect("movie", movies);
  if (series) collect("series", series);
  const prio = (t) => (t.item.tmdb ? 4 : 0) + (yearOfItem(t.item) ? 2 : 0) + (String(t.item.name).length < 48 ? 1 : 0);
  tasks.sort((a, b) => prio(b) - prio(a));
  const limit = opts.limit != null ? opts.limit : COVERS_LIMIT;
  const batch = limit ? tasks.slice(0, limit) : tasks;
  log("capas: " + tasks.length + " sem capa | processando " + batch.length + (limit ? " (limite " + limit + ")" : ""));
  if (!batch.length) return { total: tasks.length, done: 0, miss: 0, failed: 0 };
  const out = { movie: {}, series: {} };
  let idx = 0, done = 0, miss = 0, failed = 0;
  const nowIso = () => new Date().toISOString();
  async function worker() {
    while (idx < batch.length) {
      const t = batch[idx++];
      let r = null;
      for (let a = 0; a < 3; a++) {
        r = await findCover(t.type, t.item);
        if (r && r.rate) { await sleep(1200 * (a + 1)); continue; }
        break;
      }
      if (r && r.image) {
        const upd = { image: r.image, coverAt: nowIso() };
        if (r.tmdb && !t.item.tmdb) upd.tmdb = r.tmdb;
        if (r.rating) upd.rating = Math.round(r.rating * 10) / 10;
        if (!t.item.year && r.year) upd.year = r.year;
        out[t.type][t.key] = upd;
        done++;
      } else if (r && (r.error || r.rate)) {
        failed++;
      } else {
        out[t.type][t.key] = { coverAt: nowIso() };
        miss++;
      }
      if ((done + miss + failed) % 100 === 0) log("  capas: " + done + " ok / " + miss + " sem resultado / " + failed + " falhas");
      await sleep(120 + (done % 7) * 15);
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));
  for (const type of ["movie", "series"]) {
    const keys = Object.keys(out[type]);
    const base = type === "movie" ? "/movies/" : "/series/";
    for (let i = 0; i < keys.length; i += 20) {
      const slice = keys.slice(i, i + 20);
      await Promise.all(slice.map((k) =>
        patchJSON(base + encodeURIComponent(k) + ".json", out[type][k])
          .catch((e) => log("aviso: gravar capa " + k + ": " + e.message))
      ));
    }
    for (let i = 0; i < keys.length; i += 80) {
      const chunk = {};
      for (const k of keys.slice(i, i + 80)) { chunk[k] = out[type][k]; coverCache[type][k] = Object.assign({}, coverCache[type][k] || {}, out[type][k]); }
      try { await patchJSON("/cover_cache/" + type + ".json", chunk); } catch (e) { log("aviso: cover_cache " + type + ": " + e.message); }
    }
  }
  log("capas: gravadas " + done + " | sem resultado " + miss + " | falhas " + failed + " | pendentes ~" + Math.max(0, tasks.length - batch.length));
  return { total: tasks.length, done, miss, failed };
}
function pickRecent(items, n, isMovie) {
  return items
    .filter((it) => it && it.name && /^https?:\/\//i.test(String(it.image || "")) && yearOfItem(it) > 0 && (!isMovie || it.playable !== false))
    .sort((a, b) => yearOfItem(b) - yearOfItem(a) || String(a.name).localeCompare(String(b.name), "pt-BR"))
    .slice(0, n);
}
async function pickRecommended(items, type, recent, sample) {
  const exclude = new Set(recent.map((x) => x.id));
  let pool = items.filter((it) => it && it.name && /^https?:\/\//i.test(String(it.image || "")) && /^\d+$/.test(String(it.tmdb || "")));
  const fresh = pool.filter((x) => !exclude.has(x.id));
  if (fresh.length >= sample) pool = fresh;
  pool = pool.slice().sort((a, b) => hashId(a.id) - hashId(b.id)).slice(0, sample);
  const scored = [];
  let idx = 0;
  async function worker() {
    while (idx < pool.length) {
      const it = pool[idx++];
      let info = null;
      try { info = await getJSON("/" + (type === "movie" ? "movie_info" : "series_info") + "/" + encodeURIComponent(String(it.tmdb)) + ".json"); } catch (e) {}
      if (info && Number(info.rating) > 0) scored.push({ it, rating: Number(info.rating), votes: Number(info.votes) || 0 });
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker));
  scored.sort((a, b) => (b.rating + Math.log10(1 + b.votes) * 0.25) - (a.rating + Math.log10(1 + a.votes) * 0.25));
  const out = scored.slice(0, 24).map((x) => ({ ...x.it, rating: Math.round(x.rating * 10) / 10, votes: x.votes }));
  if (out.length < 12) {
    for (const r of recent) {
      if (out.length >= 24) break;
      if (!out.some((x) => x.id === r.id)) out.push({ ...r, rating: Number(r.rating) || 0 });
    }
  }
  return out;
}
async function syncFeatured(opts) {
  if (NO_FEATURED) return null;
  opts = opts || {};
  if (!opts.force) {
    try {
      const meta = await getJSON("/featured_meta.json");
      if (meta && meta.builtAt && Date.now() - Date.parse(meta.builtAt) < 24 * 3600 * 1000) {
        log("destaques: cache de " + meta.builtAt + " (use --featured-only para forcar)");
        return meta;
      }
    } catch (e) {}
  }
  const [movies, series] = await Promise.all([getJSON("/movies.json"), getJSON("/series.json")]);
  const movieItems = Object.entries(movies || {}).map(([id, x]) => ({ id, ...x })).filter((x) => x && x.name);
  const seriesItems = Object.entries(series || {}).map(([id, x]) => ({ id, ...x })).filter((x) => x && x.name);
  const recentM = pickRecent(movieItems, 24, true);
  const recentS = pickRecent(seriesItems, 24, false);
  log("destaques: montando recomendados (amostra)...");
  const [recM, recS] = await Promise.all([
    pickRecommended(movieItems, "movie", recentM, 220),
    pickRecommended(seriesItems, "series", recentS, 220),
  ]);
  const builtAt = new Date().toISOString();
  const payload = { movies: { recent: recentM, recommended: recM }, series: { recent: recentS, recommended: recS }, builtAt };
  await putJSON("/featured.json", payload);
  await patchJSON("/featured_meta.json", { builtAt, movies: { recent: recentM.length, recommended: recM.length }, series: { recent: recentS.length, recommended: recS.length }, source: "server.js" });
  log("destaques: filmes " + recentM.length + " lancamentos / " + recM.length + " recomendados | series " + recentS.length + " / " + recS.length);
  return payload;
}

/* ---------------- orquestracao ---------------- */
async function runAll() {
  const started = Date.now();
  if (CHANNELS_ONLY) {
    try {
      await syncCanais();
      if (!DRY && !CHANNEL_CHECK_OFF) {
        const st = await checkChannels({ full: true });
        if (st) log("canais: status", st.online, "no ar /", st.offline, "fora do ar");
      }
    } catch (e) { log("ERRO canais:", e.message); }
    log("concluido em", ((Date.now() - started) / 1000).toFixed(1) + "s");
    return;
  }
  if (COVERS_ONLY || FEATURED_ONLY) {
    try {
      if (COVERS_ONLY) await syncCovers({ limit: COVERS_LIMIT, retry: COVERS_RETRY });
      if (FEATURED_ONLY) await syncFeatured({ force: true });
    } catch (e) { log("ERRO capas/destaques:", e.message); }
    log("concluido em", ((Date.now() - started) / 1000).toFixed(1) + "s");
    return;
  }
  let indice = null;
  let wantMovies = !SERIES_ONLY;
  let wantSeries = !MOVIES_ONLY;
  try {
    indice = parseIndice(await fetchText(FILMES_BASE + "indice.txt", 30000, 0));
    log("indice: bases", Object.keys(indice.bases).length, "| letras", indice.letters.length);
  } catch (e) {
    if (MOVIES_ONLY || SERIES_ONLY) throw e;
    log("aviso: indice de filmes/series indisponivel (" + e.message + ") -> pulando filmes/series neste ciclo");
    wantMovies = false;
    wantSeries = false;
  }

  const fichas = (wantMovies || wantSeries) ? await loadFichas() : new Map();
  const generos = (wantMovies || wantSeries) ? await loadGeneros() : new Map();
  log("fichas:", fichas.size, "| generos:", generos.size);
  if (!DRY && (wantMovies || wantSeries)) await loadCoverCache();

  if (!DRY && FULL && (wantMovies || wantSeries) && String(process.env.BACKUP || "") === "1") {
    const toBackup = [];
    if (wantMovies) toBackup.push("movies");
    if (wantSeries) toBackup.push("series");
    await backupNodes(toBackup);
  }

  if (!MOVIES_ONLY && !SERIES_ONLY) {
    try {
      await syncCanais();
      if (!DRY && !CHANNEL_CHECK_OFF) {
        const st = await checkChannels({ full: true });
        if (st) log("canais: status", st.online, "no ar /", st.offline, "fora do ar");
      }
    } catch (e) { log("ERRO canais:", e.message); }
  }

  if (wantMovies) {
    const n = await syncMovies(indice, fichas, generos);
    log("FILMES:", DRY ? "dry" : n);
  }
  if (wantSeries) {
    const r = await syncSeries(indice, fichas, generos);
    log("SERIES:", DRY ? "dry" : r.shows + " shows / " + r.eps + " eps");
  }
  if (!DRY) {
    const types = [];
    if (wantMovies) types.push("movie");
    if (wantSeries) types.push("series");
    try { await syncCovers({ types }); } catch (e) { log("ERRO capas:", e.message); }
    try { await syncFeatured({}); } catch (e) { log("ERRO destaques:", e.message); }
  }
  log("concluido em", ((Date.now() - started) / 1000).toFixed(1) + "s");
}

let running = false;
async function tick() {
  if (running) { log("sync anterior em andamento, pulando ciclo"); return; }
  running = true;
  try {
    if (!(await onlineNow())) {
      log("sem internet, nova tentativa em 60s");
      setTimeout(() => { tick().catch(() => {}); }, 60000);
      return;
    }
    await runAll();
  }
  catch (e) { log("ERRO no sync:", e.message); }
  finally { running = false; try { srcFlushAll(); } catch (e) {} }
}

(async () => {
  await tick();
  if (ONCE || COVERS_ONLY || FEATURED_ONLY) return;
  if (!CHANNEL_CHECK_OFF) {
    log("monitor de canais: reteste a cada", Math.round(CHANNEL_CHECK_MS / 60000) + " min | teste completo a cada", Math.round(CHANNEL_FULL_MS / 60000) + " min");
    setInterval(() => { channelTick().catch(() => {}); }, CHANNEL_CHECK_MS);
  }
  log("proxima sincronizacao em", (SYNC_MS / 60000).toFixed(0) + " min");
  setInterval(tick, SYNC_MS);
  const shutdown = (sig) => { log("encerrando", sig); try { srcFlushAll(); } catch (e) {} process.exit(0); };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("exit", () => { try { srcFlushAll(); } catch (e) {} });
})();
