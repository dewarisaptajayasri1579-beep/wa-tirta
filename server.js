import "dotenv/config";

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import qrcodeTerminal from "qrcode-terminal";
import QRCode from "qrcode";
import pino from "pino";
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  proto,
} from "baileys";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// ------------ Config ------------
const PORT = Number(process.env.PORT || 4001);
const API_KEY = process.env.API_KEY || "";
const SESSION_LABEL = process.env.WWS_SESSION_LABEL || "tirtabening";
// Folder sesi WhatsApp. Di Coolify/Docker arahkan WA_AUTH_DIR ke persistent
// volume (mis. /data) supaya sesi dan simpanan pesan tidak hilang tiap deploy.
const AUTH_DIR =
  process.env.WA_AUTH_DIR ||
  path.join(__dirname, `auth_info_${SESSION_LABEL}`);

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// ------------ Logs Ring Buffer ------------
const LOG_MAX = Number(process.env.LOG_MAX || 500);
const logs = []; // { ts: number, level: 'info'|'warn'|'error'|'debug', msg: string, meta?: any }

function addLog(level, msg, meta) {
  logs.push({ ts: Date.now(), level, msg, meta });
  if (logs.length > LOG_MAX) logs.splice(0, logs.length - LOG_MAX);
  // tetap kirim ke console untuk debugging server
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${msg}`;
  if (level === "error") console.error(line, meta || "");
  else if (level === "warn") console.warn(line, meta || "");
  else console.log(line, meta || "");
}

// ------------ Middleware ------------
// Gambar tagihan/kwitansi dikirim sebagai base64 di body → butuh limit besar
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || "25mb" }));
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.length === 0) return cb(null, true);
      return allowedOrigins.includes(origin)
        ? cb(null, true)
        : cb(new Error("Not allowed by CORS"));
    },
  }),
);

// Health check tanpa API key, untuk probe Coolify/Docker. Sengaja tidak
// memuat nomor WhatsApp — endpoint ini terbuka untuk publik.
app.get("/healthz", (req, res) => {
  res.json({ ok: true, state, ready });
});

// Simple API key auth
app.use((req, res, next) => {
  if (!API_KEY) return next(); // kalau tidak di-set, nonaktif (dev only)
  const key = req.header("x-api-key");
  if (key && key === API_KEY) return next();
  return res.status(401).json({ ok: false, message: "Unauthorized" });
});

// Tambahkan limiter spesifik utk endpoint "write"
const writeLimiter = rateLimit({ windowMs: 60_000, max: 120 }); // 120/mnt

// ------------ WA Socket ------------
let sock = null;
let lastQRData = null; // simpan QR terakhir (data url)
let ready = false;
let state = "INIT";
let me = null;

const logger = pino({ level: process.env.WA_LOG_LEVEL || "silent" });

async function isSocketHealthy() {
  try {
    if (!sock) return false;
    if (!ready) return false;
    if (!sock.user) return false;
    // Baileys v7 WebSocketClient expose `isOpen` & `socket.readyState` (1 === OPEN)
    if (sock.ws) {
      if (typeof sock.ws.isOpen === "boolean" && !sock.ws.isOpen) {
        return false;
      }
      if (typeof sock.ws.readyState === "number" && sock.ws.readyState !== 1) {
        return false;
      }
      if (
        sock.ws.socket &&
        typeof sock.ws.socket.readyState === "number" &&
        sock.ws.socket.readyState !== 1
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

let reinitLock = false;
let shuttingDown = false;
const V7_CLEAN_MARKER = path.join(AUTH_DIR, ".baileys-v7-clean");

function tulisMarkerV7Clean() {
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    fs.writeFileSync(
      V7_CLEAN_MARKER,
      JSON.stringify({
        migratedAt: new Date().toISOString(),
        engine: "baileys-v7",
      }),
    );
  } catch (e) {
    addLog("warn", "Gagal menulis marker migrasi v7", { error: e?.message });
  }
}

function wipeAuthDir() {
  try {
    // Kosongkan ISI folder, jangan hapus foldernya: kalau WA_AUTH_DIR menunjuk
    // ke persistent volume, menghapus titik mount-nya akan gagal atau merusak.
    let removed = 0;
    for (const nama of fs.readdirSync(AUTH_DIR)) {
      if (nama === "lost+found") continue;
      try {
        fs.rmSync(path.join(AUTH_DIR, nama), { recursive: true, force: true });
        removed++;
      } catch (itemErr) {
        addLog("warn", "Gagal hapus item di AUTH_DIR", {
          nama,
          error: itemErr?.message,
        });
      }
    }
    sentMessages.clear();
    tulisMarkerV7Clean();
    addLog("info", "Auth dir wiped", { dir: AUTH_DIR, removed });
    return removed;
  } catch (e) {
    if (e?.code !== "ENOENT") {
      addLog("error", "Gagal wipe auth dir", { error: e?.message });
    }
    return 0;
  }
}

function ensureV7CleanSession() {
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    if (fs.existsSync(V7_CLEAN_MARKER)) {
      addLog("info", "Sesi Baileys v7 persisten siap digunakan", {
        dir: AUTH_DIR,
      });
      return;
    }
    const existing = fs
      .readdirSync(AUTH_DIR)
      .filter((nama) => nama !== "lost+found");
    if (existing.length > 0) {
      const removed = wipeAuthDir();
      addLog(
        "warn",
        "Migrasi Baileys v7: sesi lama dibersihkan otomatis, silakan scan QR baru",
        { dir: AUTH_DIR, removed },
      );
    } else {
      tulisMarkerV7Clean();
      addLog("info", "Direktori sesi Baileys v7 bersih diinisialisasi", {
        dir: AUTH_DIR,
      });
    }
  } catch (e) {
    addLog("error", "Gagal memeriksa migrasi sesi v7", {
      dir: AUTH_DIR,
      error: e?.message,
    });
  }
}

async function safeReinitialize(reason = "unknown", { wipeSession = false } = {}) {
  if (shuttingDown || reinitLock) return;
  reinitLock = true;

  addLog("warn", "Reinitializing WA socket", { reason, wipeSession });

  ready = false;
  state = "REINITIALIZING";
  me = null;
  lastQRData = null;

  const prevSock = sock;
  sock = null;
  try {
    prevSock?.end?.(undefined);
  } catch {}

  if (wipeSession) wipeAuthDir();

  setTimeout(async () => {
    try {
      if (shuttingDown) return;
      await startSocket();
      addLog("info", "startSocket() called");
    } catch (e) {
      addLog("error", "Reinitialize failed", { error: e?.message });
    } finally {
      reinitLock = false;
    }
  }, 1500);
}

function buildMe(sockRef) {
  const u = sockRef?.user;
  if (!u) return null;
  const [numberPart] = String(u.id || "").split(":");
  return {
    wid: u.id || null,
    user: numberPart || null,
    pushname: u.name || u.notify || null,
    platform: "baileys",
  };
}

/* ------------ Simpanan pesan terkirim ------------
 * Kalau HP penerima gagal mendekripsi sebuah pesan (sering terjadi setelah
 * sesi sempat putus-sambung), WhatsApp mengirim "retry receipt" ke pengirim
 * dan minta pesan itu dikirim ulang. Baileys hanya bisa melayaninya kalau
 * kita menyediakan callback getMessage yang mengembalikan isi pesan aslinya.
 * Tanpa ini, penerima berhenti di "Waiting for this message" selamanya.
 *
 * PENTING: kuncinya ID pesan saja, JANGAN digabung dengan nomor tujuan.
 * Saat retry datang, key.remoteJid sering kosong (undefined) atau berbentuk
 * alamat @lid, bukan @s.whatsapp.net seperti waktu dikirim — kunci gabungan
 * dijamin tidak pernah ketemu. Ini terbukti di produksi: 93 permintaan retry
 * berturut-turut gagal dilayani karena kuncinya "undefined|<id>".
 *
 * Disimpan juga ke berkas di dalam AUTH_DIR supaya tetap ada setelah proses
 * restart — retry bisa datang puluhan menit setelah pesan dikirim. */
const SENT_MAX = Number(process.env.SENT_STORE_MAX || 5000);
const SENT_TTL_MS = Number(process.env.SENT_STORE_TTL_MS || 7 * 24 * 3600 * 1000);
const SENT_FILE = path.join(AUTH_DIR, "sent-messages.json");

const sentMessages = new Map(); // id -> { m: proto.IMessage, t: epoch ms }

function muatSimpananPesan() {
  try {
    const raw = JSON.parse(fs.readFileSync(SENT_FILE, "utf8"));
    const batas = Date.now() - SENT_TTL_MS;
    let n = 0;
    for (const [id, v] of Object.entries(raw)) {
      if (!v?.b || !(v.t > batas)) continue;
      try {
        // Isi pesan memuat Buffer (kunci media), jadi harus lewat encoder proto
        // Baileys — JSON biasa akan merusaknya saat dibaca kembali.
        sentMessages.set(id, {
          m: proto.Message.decode(Buffer.from(v.b, "base64")),
          t: v.t,
        });
        n++;
      } catch {}
    }
    addLog("info", "Simpanan pesan dimuat", { jumlah: n, dir: AUTH_DIR });
  } catch (e) {
    if (e?.code !== "ENOENT") {
      addLog("warn", "Gagal memuat simpanan pesan", {
        file: SENT_FILE,
        error: e?.message,
      });
    }
  }
}

let simpanTertunda = null;
function simpanSimpananPesanSync() {
  if (simpanTertunda) {
    clearTimeout(simpanTertunda);
    simpanTertunda = null;
  }
  try {
    const keluar = {};
    for (const [id, v] of sentMessages) {
      try {
        keluar[id] = {
          b: Buffer.from(proto.Message.encode(v.m).finish()).toString("base64"),
          t: v.t,
        };
      } catch {}
    }
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    const tmpFile = `${SENT_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(keluar));
    fs.renameSync(tmpFile, SENT_FILE);
  } catch (e) {
    addLog("warn", "Gagal menyimpan simpanan pesan", { error: e?.message });
  }
}

function jadwalkanSimpan() {
  if (simpanTertunda) return;
  simpanTertunda = setTimeout(() => {
    simpanTertunda = null;
    simpanSimpananPesanSync();
  }, 3000);
}

function rememberSent(sent) {
  if (!sent?.key?.id || !sent?.message) return;
  sentMessages.set(sent.key.id, { m: sent.message, t: Date.now() });
  while (sentMessages.size > SENT_MAX) {
    sentMessages.delete(sentMessages.keys().next().value);
  }
  jadwalkanSimpan();
}

ensureV7CleanSession();
muatSimpananPesan();

async function startSocket() {
  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest?.version;
  } catch (e) {
    addLog("warn", "Gagal ambil versi terbaru Baileys, pakai bawaan", {
      error: e?.message,
    });
  }

  addLog("info", "Memulai socket Baileys v7", {
    waVersion: version ? version.join(".") : "default",
  });

  const currentSock = makeWASocket({
    auth: {
      creds: authState.creds,
      keys: makeCacheableSignalKeyStore(authState.keys, logger),
    },
    ...(version ? { version } : {}),
    logger,
    browser: ["TirtaBening", "Chrome", "1.0.0"],
    defaultQueryTimeoutMs: 60_000,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    enableAutoSessionRecreation: true,
    enableRecentMessageCache: true,
    getMessage: async (key) => {
      const found = sentMessages.get(key?.id);
      addLog(found ? "info" : "warn", "Retry receipt diminta penerima", {
        to: key?.remoteJid || "(tanpa jid)",
        id: key?.id,
        dilayani: !!found,
        simpanan: sentMessages.size,
      });
      return found?.m || undefined;
    },
  });

  sock = currentSock;

  currentSock.ev.on("creds.update", saveCreds);

  currentSock.ev.on("connection.update", async (update) => {
    if (sock !== currentSock) return;

    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      state = "QR";
      ready = false;
      me = null;
      lastQRData = await QRCode.toDataURL(qr, { margin: 1 });
      qrcodeTerminal.generate(qr, { small: true });
      console.log("[WA] QR siap discan.");
      addLog("info", "QR siap discan");
    }

    if (connection === "open") {
      state = "READY";
      ready = true;
      me = buildMe(currentSock);
      lastQRData = null;
      addLog("info", "WhatsApp Ready", { me });
      console.log("[WA] Ready.");
    }

    if (connection === "close") {
      ready = false;
      me = null;

      if (shuttingDown) {
        state = "SHUTTING_DOWN";
        return;
      }

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;

      state = loggedOut ? "LOGOUT" : "DISCONNECTED";
      addLog("warn", "Connection closed", {
        statusCode,
        loggedOut,
      });

      await safeReinitialize(
        loggedOut ? "logged_out" : "disconnected",
        { wipeSession: loggedOut },
      );
    }
  });
}

startSocket().catch((e) => {
  addLog("error", "Initial startSocket failed", { error: e?.message });
});

// Health monitor tiap 30 detik
setInterval(async () => {
  if (shuttingDown || !ready) return;

  const healthy = await isSocketHealthy();
  if (!healthy) {
    addLog("warn", "Health check failed");
    await safeReinitialize("health monitor");
  }
}, 30000);

// ------------ Helpers ------------
function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, "");
  if (!digits) return null;

  // Normalisasi ke format Indonesia: 62xxxxxxxx
  if (digits.startsWith("62")) return digits;
  if (digits.startsWith("0")) return "62" + digits.slice(1);
  if (digits.startsWith("8")) return "62" + digits;
  // jika sudah +62 (dihilangkan plus), atau negara lain, gunakan apa adanya
  return digits;
}

function toJid(msisdn) {
  return `${msisdn}@s.whatsapp.net`;
}

async function ensureReady(res) {
  if (!ready) {
    res.status(503).json({
      ok: false,
      message: "WhatsApp belum siap. Scan QR / tunggu READY.",
    });
    return true;
  }
  return false;
}

// ------------ Routes ------------
app.get("/health", (req, res) => {
  res.json({ ok: true, state, ready, me });
});

app.get("/status", (req, res) => {
  res.json({ ok: true, state, ready, me: ready ? me : null });
});

// Ambil QR terakhir (untuk dashboard)
app.get("/qr", (req, res) => {
  if (ready || !lastQRData) return res.status(204).end(); // tidak ada QR bila sudah ready
  res.json({ ok: true, dataUrl: lastQRData });
});

// Kirim pesan tunggal
// body: { to: string, text: string }
app.post("/send", writeLimiter, async (req, res) => {
  try {
    if (await ensureReady(res)) return;

    const healthy = await isSocketHealthy();
    if (!healthy) {
      await safeReinitialize("unhealthy before send");
      return res.status(503).json({
        ok: false,
        message: "WA session tidak sehat. Coba lagi beberapa detik.",
      });
    }

    const { to, text } = req.body || {};
    if (!to || !text) {
      return res
        .status(400)
        .json({ ok: false, message: "`to` dan `text` wajib" });
    }

    const msisdn = normalizePhone(to);
    if (!msisdn)
      return res.status(400).json({ ok: false, message: "Nomor tidak valid" });

    const jid = toJid(msisdn);
    const sent = await sock.sendMessage(jid, { text });
    rememberSent(sent);

    addLog("info", "Send text OK", { to: msisdn, id: sent?.key?.id || null });

    return res.json({
      ok: true,
      id: sent?.key?.id || null,
      to: msisdn,
    });
  } catch (e) {
    addLog("error", "Send text FAIL", { to: req.body?.to, error: e?.message });
    console.error("[/send] error:", e);
    return res.status(500).json({
      ok: false,
      message: e?.message || "Gagal kirim WA",
    });
  }
});

// Kirim dokumen (PDF)
app.post("/send-document", writeLimiter, async (req, res) => {
  try {
    const { to, url, base64, filename, caption, mimeType } = req.body || {};
    if (!to) return res.status(400).json({ ok: false, message: "to wajib" });
    if (!url && !base64) {
      return res
        .status(400)
        .json({ ok: false, message: "url atau base64 wajib" });
    }

    const msisdn = normalizePhone(to);
    if (!msisdn) {
      return res.status(400).json({ ok: false, message: "Nomor tidak valid" });
    }
    if (!sock) {
      return res
        .status(500)
        .json({ ok: false, message: "Socket WA belum siap" });
    }

    const jid = toJid(msisdn);

    let buffer,
      mime = mimeType || "application/pdf",
      name = filename || "invoice.pdf";
    if (url) {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Gagal fetch PDF: ${r.status}`);
      buffer = Buffer.from(await r.arrayBuffer());
    } else {
      buffer = Buffer.from(base64, "base64");
    }

    const sent = await sock.sendMessage(jid, {
      document: buffer,
      mimetype: mime,
      fileName: name,
      caption: caption || "",
    });
    rememberSent(sent);

    addLog("info", "Send document OK", { to: msisdn, filename: name });
    return res.json({ ok: true });
  } catch (e) {
    addLog("error", "Send document FAIL", {
      to: req.body?.to,
      error: e?.message,
    });
    console.error("[send-document] error:", e);
    return res.status(500).json({ ok: false, message: String(e.message || e) });
  }
});

// Kirim gambar (JPG/PNG)
// body: { to: string, url?: string, base64?: string, caption?: string, mimeType?: string, filename?: string }
app.post("/send-image", writeLimiter, async (req, res) => {
  try {
    if (await ensureReady(res)) return;

    const healthy = await isSocketHealthy();
    if (!healthy) {
      await safeReinitialize("unhealthy before send-image");
      return res.status(503).json({
        ok: false,
        message: "WA session tidak sehat. Coba lagi beberapa detik.",
      });
    }

    const { to, url, base64, caption, mimeType, filename } = req.body || {};
    if (!to) return res.status(400).json({ ok: false, message: "`to` wajib" });
    if (!url && !base64)
      return res
        .status(400)
        .json({ ok: false, message: "`url` atau `base64` wajib" });

    const msisdn = normalizePhone(to);
    if (!msisdn) {
      return res.status(400).json({ ok: false, message: "Nomor tidak valid" });
    }

    const jid = toJid(msisdn);

    // deteksi mime default
    const mime = mimeType || "image/jpeg";
    const name = filename || (mime.includes("png") ? "image.png" : "image.jpg");

    let buffer;
    if (url) {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Gagal fetch image: ${r.status}`);
      buffer = Buffer.from(await r.arrayBuffer());
    } else {
      buffer = Buffer.from(base64, "base64");
    }

    const sent = await sock.sendMessage(jid, {
      image: buffer,
      mimetype: mime,
      caption: caption || "",
    });
    rememberSent(sent);
    void name;

    addLog("info", "Send image OK", {
      to: msisdn,
      id: sent?.key?.id || null,
      filename: name,
    });
    return res.json({
      ok: true,
      id: sent?.key?.id || null,
    });
  } catch (e) {
    addLog("error", "Send image FAIL", { to: req.body?.to, error: e?.message });
    console.error("[/send-image] error:", e);
    return res
      .status(500)
      .json({ ok: false, message: String(e?.message || e) });
  }
});

// Bulk kirim (opsional)
// body: { items: [{to, text}, ...], delayMs?: number }
app.post("/bulk", writeLimiter, async (req, res) => {
  try {
    if (await ensureReady(res)) return;
    const { items, delayMs = 800 } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res
        .status(400)
        .json({ ok: false, message: "`items` wajib array" });
    }

    const results = [];
    for (const it of items) {
      try {
        const msisdn = normalizePhone(it.to);
        if (!msisdn) throw new Error("Nomor tidak valid");
        const jid = toJid(msisdn);
        const sent = await sock.sendMessage(jid, { text: it.text });
        rememberSent(sent);
        results.push({
          to: msisdn,
          ok: true,
          id: sent?.key?.id || null,
        });
        addLog("info", "Bulk send OK", { to: msisdn });
      } catch (err) {
        results.push({
          to: it.to,
          ok: false,
          message: err?.message || "error",
        });
        addLog("warn", "Bulk send FAIL", { to: it.to, error: err?.message });
      }
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    }

    res.json({ ok: true, results });
  } catch (e) {
    addLog("error", "Bulk endpoint FAIL", { error: e?.message });
    console.error("[/bulk] error:", e);
    res.status(500).json({ ok: false, message: e?.message || "Bulk gagal" });
  }
});

// Logout & hapus session (perlu scan ulang)
app.post("/logout", writeLimiter, async (req, res) => {
  try {
    ready = false;
    state = "LOGOUT";
    me = null;
    try {
      await sock?.logout?.();
    } catch (logoutErr) {
      addLog("warn", "Logout WA gagal di socket, lanjut wipe & reinit", {
        error: logoutErr?.message,
      });
      await safeReinitialize("logout_fallback", { wipeSession: true });
    }
    addLog("info", "Logout session OK");
    res.json({ ok: true });
  } catch (e) {
    addLog("error", "Logout FAIL", { error: e?.message });
    res.status(500).json({ ok: false, message: e?.message || "Gagal logout" });
  }
});

// Re-init: paksa inisialisasi ulang supaya QR baru muncul
app.post("/reinit", async (req, res) => {
  try {
    if (reinitLock) {
      return res.json({ ok: true, message: "Already reinitializing" });
    }

    addLog("info", "Manual re-init requested");
    await safeReinitialize("manual reinit", { wipeSession: true });

    res.json({ ok: true });
  } catch (e) {
    addLog("error", "Manual re-init FAIL", { error: e?.message });
    res.status(500).json({ ok: false, message: String(e?.message || e) });
  }
});

// get logs
app.get("/logs", (req, res) => {
  const limit = Math.min(Number(req.query.limit || 200), LOG_MAX);
  const slice = logs.slice(-limit).reverse();
  res.json({ ok: true, items: slice });
});

const server = app.listen(PORT, () => {
  console.log(`[WA-SENDER] listening on :${PORT} (AUTH_DIR=${AUTH_DIR})`);
});

function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  ready = false;
  state = "SHUTTING_DOWN";
  addLog("warn", "Graceful shutdown dimulai", {
    signal,
    simpanan: sentMessages.size,
  });

  // Pastikan seluruh simpanan retry pesan langsung ter-flush ke disk sebelum mati
  simpanSimpananPesanSync();

  const currentSock = sock;
  sock = null;
  try {
    currentSock?.end?.(undefined);
  } catch {}

  const forceTimer = setTimeout(() => {
    process.exit(0);
  }, 3000);
  forceTimer.unref?.();

  server.close(() => {
    clearTimeout(forceTimer);
    process.exit(0);
  });
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
