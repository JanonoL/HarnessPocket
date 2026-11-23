// DeepSeek Harness 远程网关：安全的远程访问（控制）层。
// - 真认证：令牌登录 → 签名会话 Cookie（HttpOnly），登录失败限流。
// - 反向代理 HTTP + WebSocket 到本机 harness GUI（127.0.0.1:3080），重写 Host 通过 harness 的信任栅栏。
// - 自动代本机签出 harness（dsh web）自己的会话 Cookie 并注入，见下方「harness 会话 Cookie」小节。
// - 向 harness 的 HTML 注入移动端 CSS/JS，让手机浏览器可用。
// 用法：node gateway.js   （配合 cloudflared / tailscale / frp 等隧道暴露到公网）

import { createServer } from "node:http";
import { readFileSync, appendFileSync, writeFileSync, statSync, createReadStream } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash, createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import WebSocket, { WebSocketServer } from "ws";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dirname, "gateway.config.json");
const LOG_PATH = join(__dirname, "gateway.log");

// 请求日志（写到 gateway.log，便于排查手机端卡在哪一步）
function gwLog(msg) {
  try {
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${msg}\n`);
  } catch {}
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
function loadConfig() {
  let fileCfg = {};
  try { fileCfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8")); } catch {}
  const env = process.env;
  const cfg = {
    port: intOr(fileCfg.port, env.HARNESS_GW_PORT, 8443),
    host: env.HARNESS_GW_HOST || fileCfg.host || "127.0.0.1",
    target: env.HARNESS_GW_TARGET || fileCfg.target || "http://127.0.0.1:3080",
    token: env.HARNESS_GW_TOKEN || fileCfg.token || "",
    // harness（dsh web）自身的会话 Cookie 处理：auto = 用本机密钥自动签发并注入（默认）
    dshAuth: env.HARNESS_GW_DSH_AUTH ? env.HARNESS_GW_DSH_AUTH !== "0" : fileCfg.dshAuth !== false,
    // 本机 harness 凭据文件（内含会话签名密钥）；默认 %DSH_HOME%\.credentials.yaml
    dshCredentialsPath: env.HARNESS_GW_DSH_CREDENTIALS || fileCfg.dshCredentialsPath || "",
    // 兜底读文件时除「会话工作区及其父目录」外额外允许的根目录（可选，便于跨项目预览）
    extraRoots: Array.isArray(fileCfg.extraRoots) ? fileCfg.extraRoots.filter((p) => typeof p === "string" && p !== "") : [],
    sessionTtlMs: 30 * 24 * 3600 * 1000,
    loginRateLimit: 5,       // 每 IP 每窗口最多失败次数
    loginWindowMs: 15 * 60 * 1000
  };
  // 未配置令牌时自动生成一个持久化令牌（写回 config，保证重启后不变）
  if (!cfg.token) {
    cfg.token = randomBytes(16).toString("base64url");
    try {
      writeFileSync(CONFIG_PATH, JSON.stringify({ port: cfg.port, host: cfg.host, target: cfg.target, token: cfg.token }, null, 2) + "\n");
    } catch { /* 只读环境则忽略，令牌仅本次会话有效 */ }
  }
  return cfg;
}
function intOr(a, b, def) { const v = b ?? a; if (v === undefined || v === null || v === "") return def; const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : def; }

const config = loadConfig();
const TARGET = new URL(config.target);

// 移动端注入内容
const MOBILE_CSS = readFileSync(join(__dirname, "mobile.css"), "utf8");
const MOBILE_JS = readFileSync(join(__dirname, "mobile.js"), "utf8");

// ---------------------------------------------------------------------------
// 会话存储：登录成功后签发随机 session id，并落盘，重启网关不用重新输令牌
// ---------------------------------------------------------------------------
const SESSION_PATH = join(__dirname, "gateway.sessions.json");
const sessions = new Map(); // sessionId -> expiresAt
function loadSessions() {
  try {
    const raw = JSON.parse(readFileSync(SESSION_PATH, "utf8"));
    const now = Date.now();
    for (const [id, expiresAt] of Object.entries(raw.sessions ?? {})) {
      if (typeof expiresAt === "number" && expiresAt > now) sessions.set(id, expiresAt);
    }
  } catch { /* 首次运行没有该文件 */ }
}
function saveSessions() {
  try {
    const now = Date.now();
    const out = {};
    for (const [id, expiresAt] of sessions) if (expiresAt > now) out[id] = expiresAt;
    writeFileSync(SESSION_PATH, JSON.stringify({ sessions: out }, null, 2) + "\n");
  } catch { /* 只读环境忽略 */ }
}
function issueSession() {
  const id = randomBytes(24).toString("base64url");
  sessions.set(id, Date.now() + config.sessionTtlMs);
  saveSessions();
  return id;
}
function sessionValid(id) {
  const exp = sessions.get(id);
  if (!exp) return false;
  if (Date.now() > exp) { sessions.delete(id); saveSessions(); return false; }
  return true;
}
loadSessions();
const COOKIE_NAME = "harn_gw";

function cookieOf(req) {
  const h = req.headers.cookie || "";
  for (const part of h.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COOKIE_NAME) return rest.join("=");
  }
  return null;
}

function authorized(req, url) {
  // 1) Cookie 会话
  const sid = cookieOf(req);
  if (sid && sessionValid(sid)) return true;
  // 2) 令牌（Authorization Bearer 或 ?token=）
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ") && timingSafeEqual(auth.slice(7), config.token)) return true;
  if (url.searchParams.get("token") === config.token) return true;
  return false;
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return ha.equals(hb);
}

// ---------------------------------------------------------------------------
// harness（dsh web）会话 Cookie：为什么必须有这一段
// ---------------------------------------------------------------------------
// dsh web 除了网关这层令牌登录外，自己还有一层「按 Host 绑定」的浏览器会话：
//   Cookie 名 = dsh-auth-<base64url(sha256(权威, 即 Host 头))>
//   Cookie 值 = v1.<base64url(载荷)>.<base64url(HMAC-SHA256(密钥, 载荷))>
// 正常途径是打开 dsh web 启动时打印的 http://127.0.0.1:3080/?token=... 换一次 Cookie，
// 但那个地址是电脑本机回环地址，手机永远打不开。于是手机过得了网关这层，却在
// dsh web 这层被拒，页面只显示一行英文：
//   dsh web authentication required; reopen the URL printed by dsh web.
// 解决：网关用本机 harness 凭据文件里的持久密钥，自己签一个「目标权威」的会话 Cookie，
// 覆盖客户端可能带来的同名旧 Cookie 后注入到上游。密钥持久存在，重启网关/重启 dsh web 都不用重新配对。
const DSH_COOKIE_PREFIX = "dsh-auth-";
const DSH_COOKIE_TTL_MS = 25 * 24 * 3600 * 1000;      // dsh 上限 30 天，这里取 25 天留余量
const DSH_COOKIE_REFRESH_MS = 6 * 3600 * 1000;        // 剩余不足 6 小时就重签
const DSH_HOME = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || ".", ".dsh");
const DSH_CREDENTIALS_PATH = config.dshCredentialsPath || join(DSH_HOME, ".credentials.yaml");

function base64url(buf) {
  return Buffer.from(buf).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

// 读取 harness 持久会话密钥（client-connection/browser-session 记录）
function readDshSecret() {
  let yaml;
  try { yaml = readFileSync(DSH_CREDENTIALS_PATH, "utf8"); } catch { return null; }
  const m = /client-connection\/browser-session:[\s\S]*?secret:\s*([A-Za-z0-9_-]{20,})/u.exec(yaml);
  if (!m) return null;
  const text = m[1];
  const pad = "=".repeat((4 - (text.length % 4)) % 4);
  const secret = Buffer.from(text.replaceAll("-", "+").replaceAll("_", "/") + pad, "base64");
  return secret.byteLength === 32 ? secret : null;
}

let dshCookieCache = null;
let dshSecretWarned = false;

// 返回注入用的 Cookie 片段（形如 name=value），不可用时返回 null
function dshSessionCookie() {
  if (!config.dshAuth) return null;
  const now = Date.now();
  if (dshCookieCache && dshCookieCache.expiresAt - now > DSH_COOKIE_REFRESH_MS) return dshCookieCache;
  const secret = readDshSecret();
  if (secret === null) {
    if (!dshSecretWarned) {
      dshSecretWarned = true;
      gwLog(`DSH-AUTH 未读到会话密钥（${DSH_CREDENTIALS_PATH}），将只做普通转发；若手机端只看到 "dsh web authentication required" 就是这里没读到`);
    }
    return null;
  }
  const authority = TARGET.host;   // 网关改写后的 Host 头，dsh web 就是按它校验
  const name = DSH_COOKIE_PREFIX + base64url(createHash("sha256").update(authority).digest());
  const expiresAt = now + DSH_COOKIE_TTL_MS;
  const body = base64url(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt: now, expiresAt }), "utf8"));
  const value = `v1.${body}.${base64url(createHmac("sha256", secret).update(body).digest())}`;
  dshCookieCache = { name, expiresAt, header: `${name}=${value}` };
  dshSecretWarned = false;
  gwLog(`DSH-AUTH 已签发 harness 会话 Cookie（authority=${authority}，有效至 ${new Date(expiresAt).toISOString()}）`);
  return dshCookieCache;
}

// 换掉客户端带来的同名/同前缀旧 Cookie：dsh 只认 Cookie 头里第一个匹配的名字
function stripDshCookies(cookieHeader) {
  if (typeof cookieHeader !== "string" || cookieHeader === "") return "";
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "" && !part.startsWith(DSH_COOKIE_PREFIX))
    .join("; ");
}

// 就地改写转发用的请求头：注入 harness 会话 Cookie
function injectDshCookie(headers) {
  const cookie = dshSessionCookie();
  if (cookie === null) return;
  const rest = stripDshCookies(headers.cookie);
  headers.cookie = rest === "" ? cookie.header : `${rest}; ${cookie.header}`;
}

// 上游明确 401 说明签名/密钥对不上了，丢弃缓存下次请求重签
function onDshUnauthorized(statusCode) {
  if (statusCode === 401 && dshCookieCache !== null) {
    gwLog("DSH-AUTH 上游返回 401，丢弃缓存，下次请求重新签发");
    dshCookieCache = null;
  }
}

// ---------------------------------------------------------------------------
// 手机端诊断上报：页面里看不到的客户端报错，回传到 client.log
// ---------------------------------------------------------------------------
// 客户端脚本（mobile.js）会 POST 一个 JSON 到这里。放在鉴权之前：页面状态异常时
// 会话可能已经失效，但诊断信息仍然要能上传。
const CLIENT_LOG_PATH = join(__dirname, "client.log");
const clientReportWindows = new Map(); // ip -> { count, windowStart }
function clientReportLimited(ip) {
  const now = Date.now();
  let rec = clientReportWindows.get(ip);
  if (!rec || now - rec.windowStart > 60_000) {
    rec = { count: 0, windowStart: now };
    clientReportWindows.set(ip, rec);
  }
  rec.count += 1;
  return rec.count <= 30; // 每分钟每个 IP 最多 30 条，防止被刷爆
}

// ---------------------------------------------------------------------------
// 兜底文件服务：手机端客户端拿不到「文件资源」provider 时，由网关直接读文件返回
// ---------------------------------------------------------------------------
// 客户端预览依赖 harness 自己注册的 file provider；个别手机浏览器（如华为 ArkWeb）
// 上这个 provider 会静默缺失，刷新也修不好。网关自己就是本机进程，可以直接把文件读出来。
// 只允许读「某个已知会话工作区目录内」的文件，避免变成任意文件读取接口。
const FILE_MAX_BYTES = 2 * 1024 * 1024;
const RAW_MAX_BYTES = 20 * 1024 * 1024;
// 视频/音频：harness 客户端根本没有视频预览器（选中后只会说「该格式文件暂时无法预览」），
// 只能由网关把字节喂给浏览器的 <video>。体积上限放大，并且走流式 + Range。
const MEDIA_MAX_BYTES = 512 * 1024 * 1024;
// 可以直接以原始字节回给浏览器的类型（客户端预览器缺失时由浏览器自己渲染）
const RAW_MIME = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".bmp": "image/bmp", ".ico": "image/x-icon", ".avif": "image/avif",
  ".svg": "image/svg+xml", ".pdf": "application/pdf",
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".ogv": "video/ogg", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".oga": "audio/ogg", ".flac": "audio/flac", ".aac": "audio/aac"
};
let cwdCache = { at: 0, map: new Map() };

// 通过 harness 的 HTTP RPC 问出每个会话的工作区根目录（缓存 60 秒）
function dshRpc(endpoint, args) {
  return new Promise((resolve, reject) => {
    const cookie = dshSessionCookie();
    const body = JSON.stringify({
      type: "client-request",
      rpcId: randomBytes(16).toString("hex"),
      method: endpoint,
      payload: { args }
    });
    const req = httpRequest({
      host: TARGET.hostname,
      port: TARGET.port || 80,
      path: `/api/${endpoint}`,
      method: "POST",
      headers: {
        host: TARGET.host,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        ...(cookie === null ? {} : { cookie: cookie.header })
      }
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (parsed?.result?.ok === true) resolve(parsed.result.value);
          else reject(new Error(parsed?.result?.error?.message ?? "harness RPC 失败"));
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function sessionCwds() {
  if (Date.now() - cwdCache.at < 60_000) return cwdCache.map;
  const value = await dshRpc("session/list", { _request: {} });
  const map = new Map();
  for (const item of value?.items ?? []) if (typeof item?.sessionId === "string" && typeof item?.cwd === "string") map.set(item.sessionId, item.cwd);
  cwdCache = { at: Date.now(), map };
  return map;
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": body.length });
  res.end(body);
}

// 解析 Range 头：{ start, end } / null（没有范围，整文件）/ "unsatisfiable"（范围越界）。
function parseByteRange(header, size) {
  if (typeof header !== "string" || header.trim() === "") return null;
  const m = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (m === null) return null;   // 不认识的写法：按整文件回，浏览器自己会处理
  const [, rawStart, rawEnd] = m;
  let start;
  let end;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Number(rawEnd);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return "unsatisfiable";
  return { start, end: Math.min(end, size - 1) };
}

// 原始字节通道：流式发送（不整块读进内存），支持 Range/206 —— 视频拖动进度条、分段请求都靠它。
function serveRaw(req, res, filePath, mime, size) {
  const range = parseByteRange(req.headers.range, size);
  if (range === "unsatisfiable") {
    res.writeHead(416, {
      "content-type": "text/plain; charset=utf-8",
      "content-range": `bytes */${size}`,
      "accept-ranges": "bytes",
      "cache-control": "no-store"
    });
    res.end();
    return;
  }
  const headers = {
    "content-type": mime,
    "cache-control": "no-store",
    "accept-ranges": "bytes"
  };
  if (range === null) {
    headers["content-length"] = size;
    res.writeHead(200, headers);
    if (req.method === "HEAD") { res.end(); return; }
    streamRange(res, filePath, undefined, undefined);
    return;
  }
  headers["content-length"] = range.end - range.start + 1;
  headers["content-range"] = `bytes ${range.start}-${range.end}/${size}`;
  res.writeHead(206, headers);
  if (req.method === "HEAD") { res.end(); return; }
  streamRange(res, filePath, range.start, range.end);
}

function streamRange(res, filePath, start, end) {
  const stream = start === undefined ? createReadStream(filePath) : createReadStream(filePath, { start, end });
  stream.on("error", () => { try { res.destroy(); } catch {} });
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

// 允许读取的根目录：会话工作区 + 每个工作区的父目录（覆盖同级项目/多工作区场景）+ 配置 extraRoots
function allowedRoots(cwds) {
  const roots = new Set();
  for (const cwd of cwds.values()) {
    const base = resolve(cwd);
    roots.add(base);
    const parent = dirname(base);
    if (parent !== base) roots.add(parent);
  }
  for (const extra of config.extraRoots) {
    try { roots.add(resolve(extra)); } catch { /* 忽略无效配置 */ }
  }
  return [...roots];
}
function withinAny(filePath, roots) {
  const low = filePath.toLowerCase();
  return roots.some((root) => {
    const r = root.toLowerCase().replace(/[\\/]+$/u, "");
    return low === r || low.startsWith(r + "\\") || low.startsWith(r + "/");
  });
}
// 绝对路径判定（Windows 盘符路径 / POSIX 以 / 开头）
function looksAbsolute(p) {
  return /^([A-Za-z]:[\\/]|[\\/]{1,2})/u.test(p);
}

// /__gw_file?session=<会话id>&path=<工作区相对路径>  或  ?absolute=<绝对路径>
async function handleGwFile(req, res, url) {
  const sessionId = url.searchParams.get("session") ?? "";
  const relPath = url.searchParams.get("path") ?? "";
  const absolute = url.searchParams.get("absolute") ?? "";
  let filePath;
  try {
    const cwds = await sessionCwds();
    const roots = allowedRoots(cwds);
    let target;
    if (absolute !== "") {
      target = absolute;
    } else if (looksAbsolute(relPath)) {
      // 畸形地址：某些 DSH 版本会把绝对路径塞进 session 形式，直接按绝对路径处理
      target = relPath;
    } else {
      const cwd = cwds.get(sessionId);
      if (cwd === undefined) return sendJson(res, 404, { ok: false, reason: `未知会话 ${sessionId}（可能是新会话，稍后重试）` });
      target = resolve(cwd, relPath);
    }
    filePath = resolve(target);
    if (!withinAny(filePath, roots)) return sendJson(res, 403, { ok: false, reason: "只允许读取工作区（或其父目录）内的文件" });
  } catch (error) {
    return sendJson(res, 502, { ok: false, reason: `解析路径失败: ${error.message}` });
  }
  let stat;
  try { stat = statSync(filePath); } catch { return sendJson(res, 404, { ok: false, reason: "文件不存在或无法访问" }); }
  if (!stat.isFile()) return sendJson(res, 400, { ok: false, reason: "不是普通文件" });

  const ext = (filePath.match(/\.[A-Za-z0-9]+$/)?.[0] ?? "").toLowerCase();
  const mime = RAW_MIME[ext];
  const rawUrl = () => {
    const query = absolute !== ""
      ? `absolute=${encodeURIComponent(absolute)}`
      : `session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(relPath)}`;
    return `/__gw_file?${query}&raw=1`;
  };

  // raw=1：直接把字节回给浏览器（图片/PDF/视频由浏览器自己渲染）
  if (url.searchParams.get("raw") === "1") {
    if (mime === undefined) return sendJson(res, 415, { ok: false, reason: `不支持直接回传的文件类型 ${ext}` });
    const isMedia = mime.startsWith("video/") || mime.startsWith("audio/");
    const limit = isMedia ? MEDIA_MAX_BYTES : RAW_MAX_BYTES;
    if (stat.size > limit) return sendJson(res, 413, { ok: false, reason: `文件太大（${stat.size} 字节，上限 ${limit}）` });
    return serveRaw(req, res, filePath, mime, stat.size);
  }

  // 图片/PDF：不给文本，只告诉页面去哪儿取原始字节
  if (mime !== undefined) {
    return sendJson(res, 200, { ok: true, mode: "binary", mime, raw: rawUrl(), path: filePath, size: stat.size });
  }
  if (stat.size > FILE_MAX_BYTES) return sendJson(res, 413, { ok: false, reason: `文件太大（${stat.size} 字节，上限 ${FILE_MAX_BYTES}）` });
  let buffer;
  try { buffer = readFileSync(filePath); } catch (error) { return sendJson(res, 500, { ok: false, reason: `读取失败: ${error.message}` }); }
  if (buffer.includes(0)) return sendJson(res, 415, { ok: false, reason: "二进制文件，兜底预览只支持文本和图片" });
  sendJson(res, 200, { ok: true, mode: "text", path: filePath, size: buffer.length, truncated: false, text: buffer.toString("utf8") });
}

// ---------------------------------------------------------------------------
// 登录限流（按 IP）
// ---------------------------------------------------------------------------
const loginAttempts = new Map(); // ip -> { count, windowStart }
function rateLimited(ip) {
  const now = Date.now();
  let rec = loginAttempts.get(ip);
  if (!rec || now - rec.windowStart > config.loginWindowMs) {
    rec = { count: 0, windowStart: now };
    loginAttempts.set(ip, rec);
  }
  rec.count += 1;
  return rec.count > config.loginRateLimit;
}

// ---------------------------------------------------------------------------
// 登录页
// ---------------------------------------------------------------------------
function loginPageHtml(error) {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<title>Harness 远程登录</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: #0d0f17; color: #e6e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
  .card { background: #141724; border: 1px solid #262b3d; border-radius: 16px; padding: 28px 24px; width: min(92vw, 360px); }
  h1 { font-size: 20px; margin: 0 0 6px; }
  p { color: #9aa0b4; font-size: 13.5px; margin: 0 0 18px; }
  input { width: 100%; padding: 12px 14px; font-size: 16px; background: #1b1f30; border: 1px solid #262b3d; border-radius: 10px; color: #e6e8f0; outline: none; }
  input:focus { border-color: #5b8cff; }
  button { width: 100%; margin-top: 14px; padding: 12px; font-size: 16px; font-weight: 600; border: none; border-radius: 10px; background: #5b8cff; color: #fff; cursor: pointer; }
  button:active { opacity: .85; }
  .err { color: #ff6b6b; font-size: 13px; margin-bottom: 10px; }
</style></head>
<body>
  <div class="card">
    <h1>Harness 远程访问</h1>
    <p>请输入访问令牌（电脑端网关启动时打印的令牌）。</p>
    ${error ? `<div class="err">${error}</div>` : ""}
    <form method="post" action="/__gw_login">
      <input type="password" name="token" placeholder="访问令牌" autocomplete="off" autofocus>
      <button type="submit">进入</button>
    </form>
  </div>
</body></html>`;
}

// ---------------------------------------------------------------------------
// HTML 注入：JS 必须尽早（见下），CSS 放在 </head> 前
// ---------------------------------------------------------------------------
function injectMobile(html) {
  if (process.env.HARNESS_GW_NO_INJECT === "1") return html;
  const cssTag = `<style data-harn-gw>${MOBILE_CSS}</style>`;
  const jsTag = `<script data-harn-gw>${MOBILE_JS}</script>`;
  let out = html;
  // JS 注入点必须在 harness 自己的脚本之前：它的引导脚本（window.__ModuleLoader__）就在 <head> 开头，
  // 客户端的插件模块包装、几处新 API、以及 dsh-resource:// 地址的 URL 解析都在那之后立刻发生。
  // 注入到 </head> 前会太晚——API 补齐赶不上、插件加载探针一个 load() 都抓不到。
  // 页面用的是 HTTP 头的 charset（head 里没有 <meta charset>），所以前置注入不会有编码问题。
  const headOpen = /<head[^>]*>/iu.exec(out);
  if (headOpen !== null) {
    let at = headOpen.index + headOpen[0].length;
    // 若 head 里紧跟 <meta charset>，插到它后面：别把 charset 声明挤出前 1024 字节（HTTP 头已带 charset，这里是双保险）
    const metaCharset = /<meta[^>]*charset[^>]*>/iu.exec(out.slice(at, at + 1024));
    if (metaCharset !== null) at += metaCharset.index + metaCharset[0].length;
    out = out.slice(0, at) + jsTag + out.slice(at);
  } else {
    out = jsTag + out;
  }
  if (out.includes("</head>")) return out.replace("</head>", cssTag + "</head>");
  if (out.includes("</HEAD>")) return out.replace("</HEAD>", cssTag + "</HEAD>");
  return out + cssTag;
}

// ---------------------------------------------------------------------------
// HTTP 反向代理
// ---------------------------------------------------------------------------
function proxyHttp(req, res, bodyBuffer) {
  const headers = { ...req.headers };
  headers.host = TARGET.host; // 重写 Host 以通过 harness 信任栅栏
  // 重写 Origin / Referer，使其与重写后的 Host 同源，否则 harness 信任栅栏会 403
  const targetOrigin = TARGET.protocol + "//" + TARGET.host;
  if (headers.origin !== undefined) headers.origin = targetOrigin;
  if (headers.referer !== undefined && /^https?:\/\//i.test(headers.referer)) headers.referer = targetOrigin + "/";
  delete headers["content-length"]; // 由 Node 重新计算
  // 注入 harness（dsh web）自己的会话 Cookie，否则上游只回一行 "dsh web authentication required"
  injectDshCookie(headers);
  // 仅对 HTML 请求禁用压缩（便于注入移动端 CSS/JS）；JS/CSS/图片/API 保留压缩，远端加载更快。
  const pathname = req.url.split("?")[0].split("#")[0];
  const isHtmlPath = pathname === "/" || pathname.endsWith("/") || /\.html?$/i.test(pathname);
  if (isHtmlPath) {
    headers["accept-encoding"] = "identity";
  }

  const proxyReq = httpRequest({
    host: TARGET.hostname,
    port: TARGET.port || 80,
    path: req.url,
    method: req.method,
    headers
  }, (proxyRes) => {
    onDshUnauthorized(proxyRes.statusCode);
    const contentType = proxyRes.headers["content-type"] || "";
    const isHtml = /text\/html/.test(contentType);
    const isEventStream = /text\/event-stream/.test(contentType);

    // SSE（text/event-stream）：必须流式转发，不能缓冲（长连接）。
    if (isEventStream) {
      const outHeaders = { ...proxyRes.headers };
      delete outHeaders["content-length"];
      res.writeHead(proxyRes.statusCode || 200, outHeaders);
      proxyRes.pipe(res);
      res.on("close", () => { if (!res.writableEnded) proxyReq.destroy(); });
      return;
    }

    // 其余（HTML/JS/CSS/JSON/图片等）：缓冲后一次性返回（带 content-length，兼容性最好）。
    const chunks = [];
    proxyRes.on("data", (c) => chunks.push(c));
    proxyRes.on("end", () => {
      let body = Buffer.concat(chunks);
      if (isHtml && body.length > 0) body = Buffer.from(injectMobile(body.toString("utf8")));
      const outHeaders = { ...proxyRes.headers };
      delete outHeaders["content-length"];
      delete outHeaders["transfer-encoding"];
      outHeaders["content-length"] = body.length;
      // 注入过脚本的 HTML 不许缓存：否则改了 mobile.js，手机刷新还是旧脚本（页面本身是动态生成的，没有缓存价值）
      if (isHtml) outHeaders["cache-control"] = "no-store";
      res.writeHead(proxyRes.statusCode || 200, outHeaders);
      res.end(body);
    });
    proxyRes.on("error", () => { try { res.destroy(); } catch {} });
  });
  proxyReq.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("网关转发失败: " + err.message);
    } else {
      try { res.destroy(); } catch {}
    }
  });
  if (bodyBuffer) proxyReq.end(bodyBuffer);
  else proxyReq.end();
}

// ---------------------------------------------------------------------------
// 服务器
// ---------------------------------------------------------------------------
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").toString().split(",")[0].trim();

  // 客户端诊断上报（见 mobile.js）：不要求鉴权，限大小 + 限频
  if (url.pathname === "/__gw_clientlog" && req.method === "POST") {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => { size += c.length; if (size <= 16 * 1024) chunks.push(c); });
    req.on("end", () => {
      if (clientReportLimited(ip) && chunks.length > 0) {
        const text = Buffer.concat(chunks).toString("utf8").replace(/[\r\n]+/g, " ").slice(0, 8000);
        try { appendFileSync(CLIENT_LOG_PATH, `${new Date().toISOString()} ${ip} ${text}\n`); } catch {}
      }
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
    });
    return;
  }

  // 带 ?token=<网关令牌> 访问：直接发会话 Cookie 并跳到干净 URL，手机可以一键登录
  const queryToken = url.searchParams.get("token");
  if (req.method === "GET" && queryToken !== null && timingSafeEqual(queryToken, config.token)) {
    const sid = issueSession();
    gwLog(`TOKEN-LOGIN ${ip} -> 已发会话并跳转到 ${url.pathname}`);
    res.writeHead(302, {
      "Location": url.pathname === "/" || url.pathname === "" ? "/" : url.pathname,
      "Set-Cookie": `${COOKIE_NAME}=${sid}; HttpOnly; Path=/; Max-Age=${Math.floor(config.sessionTtlMs / 1000)}; SameSite=Lax`
    });
    res.end();
    return;
  }

  const authed = authorized(req, url);

  // 兜底文件服务（客户端 provider 缺失时给页面用，需要网关会话）
  if (url.pathname === "/__gw_file" && (req.method === "GET" || req.method === "HEAD")) {
    if (!authed) return sendJson(res, 401, { ok: false, reason: "未登录网关" });
    handleGwFile(req, res, url).catch((error) => sendJson(res, 500, { ok: false, reason: error.message }));
    return;
  }

  // 登录
  if (url.pathname === "/__gw_login" && req.method === "POST") {
    if (rateLimited(ip)) {
      gwLog(`LOGIN ${ip} -> 429 限流`);
      res.writeHead(429, { "Content-Type": "text/html; charset=utf-8" });
      res.end(loginPageHtml("尝试次数过多，请稍后再试。"));
      return;
    }
    let body = "";
    req.on("data", (c) => { if (body.length < 4096) body += c; });
    req.on("end", () => {
      const params = new URLSearchParams(body);
      const token = params.get("token") || "";
      if (timingSafeEqual(token, config.token)) {
        loginAttempts.delete(ip);
        const sid = issueSession();
        gwLog(`LOGIN ${ip} -> 成功, token正确, 发会话`);
        res.writeHead(302, {
          "Location": "/",
          "Set-Cookie": `${COOKIE_NAME}=${sid}; HttpOnly; Path=/; Max-Age=${Math.floor(config.sessionTtlMs / 1000)}; SameSite=Lax`
        });
        res.end();
      } else {
        gwLog(`LOGIN ${ip} -> 401 令牌错误 (收到 "${token.slice(0, 4)}...")`);
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
        res.end(loginPageHtml("令牌错误，请重试。"));
      }
    });
    return;
  }

  // 登出
  if (url.pathname === "/__gw_logout" && req.method === "POST") {
    const sid = cookieOf(req);
    if (sid) { sessions.delete(sid); saveSessions(); }
    res.writeHead(302, { "Location": "/", "Set-Cookie": `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0` });
    res.end();
    return;
  }

  // 无需登录即可访问的静态元数据（浏览器/PWA 会自动请求，401 会产生无害报错）
  const PUBLIC_GET_PATHS = new Set([
    "/manifest.webmanifest",
    "/favicon.svg",
    "/favicon.ico",
    "/robots.txt"
  ]);
  if (!authed && req.method === "GET" && PUBLIC_GET_PATHS.has(url.pathname)) {
    gwLog(`PUBLIC ${ip} ${req.method} ${url.pathname}`);
    proxyHttp(req, res, null);
    return;
  }

  // 未认证：仅展示登录页（或对 API 返回 401）
  if (!authed) {
    gwLog(`UNAUTH ${ip} ${req.method} ${url.pathname} -> ${req.method === "GET" && (url.pathname === "/" || url.pathname === "") ? "登录页" : "401"}`);
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(loginPageHtml(""));
    } else {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    }
    return;
  }

  // 已认证：缓冲请求体后代理
  gwLog(`AUTH ${ip} ${req.method} ${url.pathname}`);
  const chunks = [];
  let bodySize = 0;
  req.on("data", (c) => { bodySize += c.length; if (bodySize <= 160 * 1024 * 1024) chunks.push(c); });
  req.on("end", () => proxyHttp(req, res, chunks.length ? Buffer.concat(chunks) : null));
  req.on("error", () => { try { res.destroy(); } catch {} });
});

// ---------------------------------------------------------------------------
// WebSocket 反向代理（/api/events.mux 与 /api/events.host 等）
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  if (!authorized(req, url)) {
    gwLog(`WS UNAUTH ${req.url}`);
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const wsIp = (req.headers["x-forwarded-for"] || socket.remoteAddress || "").toString().split(",")[0].trim();
  gwLog(`WS UPGRADE ${wsIp} ${req.url}`);
  wss.handleUpgrade(req, socket, head, (clientWs) => {
    const targetUrl = `${TARGET.protocol === "https:" ? "wss" : "ws"}://${TARGET.host}${req.url}`;
    // WebSocket 同样要带 harness 会话 Cookie（客户端带来的 Cookie 一并转发，便于未来上游扩展）
    const upHeaders = { host: TARGET.host, cookie: req.headers.cookie || "" };
    injectDshCookie(upHeaders);
    const upWs = new WebSocket(targetUrl, {
      headers: upHeaders,
      origin: TARGET.protocol + "//" + TARGET.host
    });
    let closed = false;
    let upCount = 0;
    let downCount = 0;
    const pending = [];   // 上游握手完成前收到的客户端帧
    const startedAt = Date.now();
    // DSH 的流式通道只接受 text 帧（上游收到二进制帧会以 1003 关闭），两个方向都要转成 UTF-8 字符串。
    const asText = (data) => {
      if (typeof data === "string") return data;
      if (Buffer.isBuffer(data)) return data.toString("utf8");
      if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
      if (Array.isArray(data)) return Buffer.concat(data.map((part) => Buffer.isBuffer(part) ? part : Buffer.from(part))).toString("utf8");
      return String(data);
    };
    const close = (side, code, reason) => {
      if (closed) return;
      closed = true;
      const text = reason === undefined || reason === null || reason.length === 0 ? "" : ` reason=${reason.toString()}`;
      gwLog(`WS CLOSE(${side}) ${wsIp} ${req.url} code=${code}${text} after ${Date.now() - startedAt}ms down=${downCount} up=${upCount}`);
      try { clientWs.close(); } catch {}
      try { upWs.close(); } catch {}
    };
    const fail = (side, err) => {
      gwLog(`WS ERROR(${side}) ${wsIp} ${req.url} ${err.message}`);
      close(`${side}-error`, 1006, err.message);
    };
    upWs.on("open", () => {
      gwLog(`WS OPEN ${wsIp} ${req.url}`);
      const queued = pending.length;
      for (const frame of pending) if (upWs.readyState === WebSocket.OPEN) upWs.send(frame);
      pending.length = 0;
      if (queued > 0) gwLog(`WS FLUSH ${wsIp} ${req.url} 补发握手期间缓存的 ${queued} 帧`);
      upWs.on("message", (data, isBinary) => {
        upCount += 1;
        if (upCount === 1) gwLog(`WS FIRST_UP ${wsIp} ${req.url} isBinary=${isBinary} isBuffer=${Buffer.isBuffer(data)}`);
        if (clientWs.readyState === WebSocket.OPEN) clientWs.send(asText(data));
      });
      upWs.on("close", (code, reason) => close("upstream", code, reason));
      upWs.on("error", (err) => fail("upstream", err));
    });
    // 客户端消息监听必须立刻挂上：上游握手是异步的，早到的帧先缓存，否则会被静默丢掉
    // （DSH 客户端握手后马上发第一条 open 帧，丢了就一直等不到 ready，表现为反复重连）。
    clientWs.on("message", (data, isBinary) => {
      downCount += 1;
      if (downCount === 1) gwLog(`WS FIRST_DOWN ${wsIp} ${req.url} isBinary=${isBinary}`);
      const frame = asText(data);
      if (upWs.readyState === WebSocket.OPEN) upWs.send(frame);
      else if (upWs.readyState === WebSocket.CONNECTING) pending.push(frame);
    });
    clientWs.on("close", (code, reason) => close("client", code, reason));
    clientWs.on("error", (err) => fail("client", err));
    upWs.on("close", (code, reason) => close("upstream", code, reason));
    upWs.on("error", (err) => fail("upstream", err));
  });
});

server.on("error", (err) => {
  console.error("网关启动失败：", err.message);
  process.exitCode = 1;
});

server.listen(config.port, config.host, () => {
  const lines = [];
  lines.push("");
  lines.push("  ┌──────────────────────────────────────────────────────────────┐");
  lines.push("  │  DeepSeek Harness 远程网关（远程控制 + 令牌认证）            │");
  lines.push("  └──────────────────────────────────────────────────────────────┘");
  lines.push(`  监听地址:   http://${config.host}:${server.address().port}`);
  lines.push(`  转发目标:   ${config.target}`);
  lines.push(`  访问令牌:   ${config.token}`);
  lines.push(`  harness 会话: ${config.dshAuth ? (dshSessionCookie() === null ? "未读到密钥（将只做普通转发）" : "已自动签发并注入") : "已关闭自动注入"}`);
  lines.push("");
  lines.push("  本机验证: 打开 http://127.0.0.1:" + server.address().port + " 并用令牌登录。");
  lines.push("  国内优化首选: FRP 内网穿透（start-frp.bat）");
  lines.push("  次选: Cloudflare 隧道（start-remote.bat）");
  lines.push("  备用: Tailscale（tailscale-serve.bat）");
  lines.push("");
  console.log(lines.join("\n"));
});
