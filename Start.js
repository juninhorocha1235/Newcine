#!/usr/bin/env node
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const dir = __dirname;
const env = {
  ...process.env,
  CHANNEL_PROBE_CONC: process.env.CHANNEL_PROBE_CONC || "2",
  CHANNEL_CHECK_MS: process.env.CHANNEL_CHECK_MS || String(10 * 60 * 1000),
  CHANNEL_FULL_MS: process.env.CHANNEL_FULL_MS || String(30 * 60 * 1000),
  SYNC_MS: process.env.SYNC_MS || String(15 * 60 * 1000),
  NC_ADMIN_EMAIL: process.env.NC_ADMIN_EMAIL || "painel@newcine.app",
  NC_ADMIN_PASSWORD: process.env.NC_ADMIN_PASSWORD || "NcPainel#2026!7qZ9mKx",
};

function findScript(names) {
  const files = fs.readdirSync(dir);
  const lower = new Map(files.map((f) => [f.toLowerCase(), f]));
  for (const n of names) {
    if (lower.has(n.toLowerCase())) return lower.get(n.toLowerCase());
  }
  return null;
}

function run(file) {
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) {
    console.log("[" + new Date().toISOString() + "]", "arquivo nao encontrado:", full);
    return null;
  }
  const child = spawn(process.execPath, [full], { env, stdio: "inherit", cwd: dir });
  child.on("exit", (code, sig) => {
    console.log("[" + new Date().toISOString() + "]", file, "encerrou", sig || code);
  });
  return child;
}

const serverFile = findScript(["server.js"]) || "server.js";
const epgFile = findScript(["AtualizarEPG.js", "atualizarEPG.js", "AtualizarEPG-2.js"]);

console.log("pasta:", dir);
console.log("server:", serverFile);
console.log("epg:", epgFile || "(nao encontrado — copie AtualizarEPG.js para esta pasta)");

let stopped = false;
const kids = [];
const server = run(serverFile);
if (server) kids.push(server);
if (epgFile) {
  setTimeout(() => {
    if (stopped) return;
    const epg = run(epgFile);
    if (epg) kids.push(epg);
  }, 3000);
} else {
  console.log("AtualizarEPG.js nao esta em", dir);
  console.log("O server.js continua. Para o EPG, copie o arquivo para esta pasta e rode de novo.");
}

function stop() {
  stopped = true;
  kids.forEach((c) => { try { c.kill("SIGTERM"); } catch (e) {} });
  setTimeout(() => process.exit(0), 800);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
console.log("Ctrl+C para parar.");
