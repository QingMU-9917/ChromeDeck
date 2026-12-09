"use strict";

/**
 * 本地环回代理桥（支持带账密认证的 HTTP / SOCKS5 上游代理）+ 本机代理自动探测。
 *
 * Chrome 的 `--proxy-server` 无法直接接受 `user:pass@host:port` 认证，
 * 因此主进程为每个独立代理在 `127.0.0.1:<随机端口>` 建立轻量转发桥：
 * - 上游 HTTP 代理：自动注入 Proxy-Authorization Basic 头并透传 CONNECT/HTTP。
 * - 上游 SOCKS5 代理：执行 RFC 1928 + RFC 1929 握手并使用远程域名解析（ATYP=0x03）。
 * 账号密码绝不会出现在 Chrome 命令行参数或进程列表中。
 */

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { maskProxyUrl, normalizeProxyUrl } = require("./secrets.cjs");

const CONNECT_TIMEOUT_MS = 15000;

function parseUpstream(proxyUrl) {
  const normalized = normalizeProxyUrl(proxyUrl);
  const parsed = new URL(normalized);
  return {
    normalized,
    protocol: parsed.protocol.toLowerCase(),
    host: parsed.hostname,
    port: Number(parsed.port),
    username: decodeURIComponent(parsed.username || ""),
    password: decodeURIComponent(parsed.password || ""),
  };
}

function readUntil(socket, predicate, timeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("上游代理握手超时"));
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    }
    function onError(err) {
      cleanup();
      reject(err);
    }
    function onClose() {
      cleanup();
      reject(new Error("上游代理在握手完成前断开连接"));
    }
    function onData(chunk) {
      chunks.push(chunk);
      total += chunk.length;
      if (total > 65536) {
        cleanup();
        reject(new Error("上游代理响应头过大"));
        return;
      }
      const buf = Buffer.concat(chunks, total);
      const result = predicate(buf);
      if (result !== null) {
        cleanup();
        resolve(result);
      }
    }
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

async function openSocks5Tunnel(upstream, targetHost, targetPort) {
  const socket = net.connect({ host: upstream.host, port: upstream.port });
  socket.setNoDelay(true);

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("连接 SOCKS5 代理超时")), CONNECT_TIMEOUT_MS);
    socket.once("connect", () => { clearTimeout(timer); resolve(); });
    socket.once("error", (err) => { clearTimeout(timer); reject(err); });
  });

  const hasAuth = Boolean(upstream.username || upstream.password);
  socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));

  const greet = await readUntil(socket, (buf) => (buf.length >= 2 ? buf : null));
  if (greet[0] !== 0x05) throw new Error("非 SOCKS5 响应");
  const method = greet[1];
  if (method === 0xff) throw new Error("SOCKS5 代理拒绝认证方式");

  if (method === 0x02) {
    const uBuf = Buffer.from(upstream.username, "utf8");
    const pBuf = Buffer.from(upstream.password, "utf8");
    if (uBuf.length > 255 || pBuf.length > 255) throw new Error("SOCKS5 账号或密码过长");
    socket.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
    const authRes = await readUntil(socket, (buf) => (buf.length >= 2 ? buf : null));
    if (authRes[1] !== 0x00) throw new Error("SOCKS5 代理用户名或密码错误");
  }

  const hostBuf = Buffer.from(targetHost, "utf8");
  if (hostBuf.length > 255) throw new Error("目标域名过长");
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPort, 0);
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));

  const reply = await readUntil(socket, (buf) => {
    if (buf.length < 4) return null;
    const atyp = buf[3];
    let needed = 0;
    if (atyp === 0x01) needed = 4 + 4 + 2;
    else if (atyp === 0x04) needed = 4 + 16 + 2;
    else if (atyp === 0x03) {
      if (buf.length < 5) return null;
      needed = 4 + 1 + buf[4] + 2;
    } else {
      return buf;
    }
    if (buf.length < needed) return null;
    return { header: buf.subarray(0, needed), rest: buf.subarray(needed) };
  });

  if (!reply.header || reply.header[1] !== 0x00) {
    throw new Error("SOCKS5 代理连接目标失败（code=" + (reply.header ? reply.header[1] : "?") + "）");
  }
  return { socket, rest: reply.rest };
}

async function openHttpConnectTunnel(upstream, targetHost, targetPort) {
  const socket = net.connect({ host: upstream.host, port: upstream.port });
  socket.setNoDelay(true);

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("连接 HTTP 代理超时")), CONNECT_TIMEOUT_MS);
    socket.once("connect", () => { clearTimeout(timer); resolve(); });
    socket.once("error", (err) => { clearTimeout(timer); reject(err); });
  });

  const authority = `${targetHost}:${targetPort}`;
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    "Proxy-Connection: keep-alive",
  ];
  if (upstream.username || upstream.password) {
    const token = Buffer.from(`${upstream.username}:${upstream.password}`).toString("base64");
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  socket.write(lines.join("\r\n") + "\r\n\r\n");

  const parsed = await readUntil(socket, (buf) => {
    const idx = buf.indexOf("\r\n\r\n");
    if (idx === -1) return null;
    return {
      head: buf.subarray(0, idx).toString("latin1"),
      rest: buf.subarray(idx + 4),
    };
  });

  const firstLine = parsed.head.split("\r\n")[0] || "";
  if (!/^HTTP\/1\.[01]\s+200\b/i.test(firstLine)) {
    socket.destroy();
    throw new Error("上游 HTTP 代理拒绝连接：" + firstLine);
  }
  return { socket, rest: parsed.rest };
}

function createProxyBridgeManager() {
  /** @type {Map<string, {server: http.Server, port: number, localUrl: string}>} */
  const bridges = new Map();

  async function ensureBridge(rawProxyUrl) {
    const upstream = parseUpstream(rawProxyUrl);
    const cached = bridges.get(upstream.normalized);
    if (cached && cached.server.listening) return cached;

    const isSocks = upstream.protocol === "socks5:" || upstream.protocol === "socks5h:";
    const authHeader = (upstream.username || upstream.password)
      ? "Basic " + Buffer.from(`${upstream.username}:${upstream.password}`).toString("base64")
      : "";

    const server = http.createServer((req, res) => {
      // Plain HTTP proxy requests
      if (!isSocks) {
        const headers = { ...req.headers };
        delete headers["proxy-connection"];
        if (authHeader) headers["proxy-authorization"] = authHeader;
        const upstreamReq = http.request({
          host: upstream.host,
          port: upstream.port,
          method: req.method,
          path: req.url,
          headers,
        }, (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        });
        upstreamReq.on("error", (err) => {
          if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
          res.end("Proxy upstream error: " + err.message);
        });
        req.pipe(upstreamReq);
        return;
      }

      // Plain HTTP over SOCKS5 upstream
      let parsedTarget;
      try {
        parsedTarget = new URL(req.url);
      } catch {
        res.writeHead(400);
        res.end("Bad proxy request URL");
        return;
      }
      const targetHost = parsedTarget.hostname;
      const targetPort = Number(parsedTarget.port) || 80;
      const targetPath = (parsedTarget.pathname || "/") + (parsedTarget.search || "");

      openSocks5Tunnel(upstream, targetHost, targetPort)
        .then(({ socket }) => {
          const headers = { ...req.headers };
          delete headers["proxy-connection"];
          delete headers["proxy-authorization"];
          const reqLines = [`${req.method} ${targetPath} HTTP/1.1`];
          for (const [k, v] of Object.entries(headers)) {
            if (Array.isArray(v)) v.forEach((item) => reqLines.push(`${k}: ${item}`));
            else if (v != null) reqLines.push(`${k}: ${v}`);
          }
          socket.write(reqLines.join("\r\n") + "\r\n\r\n");
          req.pipe(socket);
          socket.pipe(req.socket);
          socket.on("error", () => req.socket.destroy());
          req.socket.on("error", () => socket.destroy());
        })
        .catch((err) => {
          if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
          res.end("SOCKS5 upstream error: " + err.message);
        });
    });

    server.on("connect", (req, clientSocket, head) => {
      const authority = String(req.url || "");
      const sep = authority.lastIndexOf(":");
      const targetHost = sep > 0 ? authority.slice(0, sep).replace(/^\[|\]$/g, "") : authority;
      const targetPort = sep > 0 ? Number(authority.slice(sep + 1)) || 443 : 443;

      const openFn = isSocks ? openSocks5Tunnel : openHttpConnectTunnel;
      openFn(upstream, targetHost, targetPort)
        .then(({ socket: upstreamSocket, rest }) => {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (rest && rest.length > 0) clientSocket.write(rest);
          if (head && head.length > 0) upstreamSocket.write(head);
          upstreamSocket.pipe(clientSocket);
          clientSocket.pipe(upstreamSocket);
          upstreamSocket.on("error", () => clientSocket.destroy());
          clientSocket.on("error", () => upstreamSocket.destroy());
        })
        .catch((err) => {
          try {
            clientSocket.write(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\n\r\n${err.message}`);
          } catch { /* ignore */ }
          clientSocket.destroy();
        });
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const address = server.address();
    const entry = {
      server,
      port: address.port,
      localUrl: `http://127.0.0.1:${address.port}`,
    };
    bridges.set(upstream.normalized, entry);
    return entry;
  }

  function closeAll() {
    for (const entry of bridges.values()) {
      try { entry.server.close(); } catch { /* ignore */ }
    }
    bridges.clear();
  }

  return { ensureBridge, closeAll };
}

// ---------------------------------------------------------------- Local Proxy Auto-Discovery

function probeLocalPort(port, timeoutMs = 220) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function readWindowsSystemProxy() {
  return new Promise((resolve) => {
    const reg = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
    execFile(
      reg,
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(stdout);
        const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
        const pacMatch = /AutoConfigURL\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
        resolve({
          enabled,
          server: serverMatch ? serverMatch[1].trim() : "",
          pac: pacMatch ? pacMatch[1].trim() : "",
        });
      },
    );
  });
}

/**
 * Parses direct HTTP / SOCKS5 proxy blocks from local Clash Verge / Clash Mi YAML files
 * (without needing a YAML library) so users can one-click pick their residential ISP proxies.
 */
function scanClashDirectProxies() {
  const appData = process.env.APPDATA || "";
  if (!appData) return [];
  const candidates = [
    path.join(appData, "io.github.clash-verge-rev.clash-verge-rev", "clash-verge.yaml"),
    path.join(appData, "clashmi", "clashmi", "service_core_runtime_profile.yaml"),
  ];
  const found = [];
  const seen = new Set();

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const sourceTag = file.includes("clash-verge") ? "Clash Verge" : "Clash Mi";

    // Block-style proxy items: "- name: ...\n  type: http|socks5\n  server: ...\n  port: ..."
    const lines = text.split(/\r?\n/);
    let current = null;
    const flush = () => {
      if (!current) return;
      if ((current.type === "http" || current.type === "socks5") && current.server && current.port) {
        const auth = current.username
          ? `${encodeURIComponent(current.username)}:${encodeURIComponent(current.password || "")}@`
          : "";
        const url = `${current.type}://${auth}${current.server}:${current.port}`;
        if (!seen.has(url)) {
          seen.add(url);
          found.push({
            label: `${current.name || current.server} (${sourceTag})`,
            proxyUrl: url,
            maskedUrl: maskProxyUrl(url),
            source: sourceTag,
          });
        }
      }
      current = null;
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      // Inline YAML object: - { name: '...', type: http, server: ..., port: ... }
      if (/^-\s*\{/.test(trimmed)) {
        flush();
        const getInline = (key) => {
          const m = new RegExp(`\\b${key}\\s*:\\s*['"]?([^,'"}]+)['"]?`).exec(trimmed);
          return m ? m[1].trim() : "";
        };
        const type = getInline("type").toLowerCase();
        if (type === "http" || type === "socks5") {
          current = {
            name: getInline("name"),
            type,
            server: getInline("server"),
            port: getInline("port"),
            username: getInline("username"),
            password: getInline("password"),
          };
          flush();
        }
        continue;
      }

      if (/^-\s+name\s*:/i.test(trimmed)) {
        flush();
        current = { name: trimmed.replace(/^-\s+name\s*:\s*/i, "").replace(/^['"]|['"]$/g, "").trim() };
      } else if (current && /^\s{2,}(type|server|port|username|password)\s*:/i.test(rawLine)) {
        const idx = trimmed.indexOf(":");
        const key = trimmed.slice(0, idx).trim().toLowerCase();
        const val = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, "");
        current[key] = key === "type" ? val.toLowerCase() : val;
      } else if (!/^\s+/.test(rawLine)) {
        flush();
      }
    }
    flush();
  }
  return found;
}

async function detectLocalProxies() {
  const presets = [];
  const seen = new Set();
  const add = (item) => {
    if (!item.proxyUrl || seen.has(item.proxyUrl)) return;
    seen.add(item.proxyUrl);
    presets.push(item);
  };

  // 1. Windows system proxy
  const sys = await readWindowsSystemProxy();
  if (sys?.enabled && sys.server) {
    let raw = sys.server;
    // Handle `http=127.0.0.1:7897;https=127.0.0.1:7897` format
    if (raw.includes("=")) {
      const part = raw.split(";").find((p) => /^https?=/i.test(p)) || raw.split(";")[0];
      raw = part.split("=")[1] || "";
    }
    if (raw) {
      try {
        const normalized = normalizeProxyUrl(raw);
        add({
          label: `Windows 系统代理 (${raw})`,
          proxyUrl: normalized,
          maskedUrl: maskProxyUrl(normalized),
          source: "系统设置",
        });
      } catch { /* ignore */ }
    }
  }

  // 2. Common local proxy ports
  const knownPorts = [
    [7897, "Clash Verge 混合端口"],
    [7890, "Clash / Mihomo 混合端口"],
    [7891, "Clash SOCKS 端口"],
    [10808, "v2rayN SOCKS 端口"],
    [10809, "v2rayN HTTP 端口"],
    [2080, "Sing-box / NekoRay 本地端口"],
    [1080, "本地 SOCKS5 端口"],
  ];
  const probes = await Promise.all(
    knownPorts.map(async ([port, name]) => ({ port, name, open: await probeLocalPort(port) })),
  );
  for (const item of probes) {
    if (!item.open) continue;
    const proto = item.port === 1080 || item.port === 7891 || item.port === 10808 ? "socks5" : "http";
    const url = `${proto}://127.0.0.1:${item.port}`;
    add({
      label: `${item.name} (127.0.0.1:${item.port})`,
      proxyUrl: url,
      maskedUrl: url,
      source: "本机监听",
    });
  }

  // 3. Direct HTTP/SOCKS5 proxies from Clash Verge / Clash Mi profiles (e.g., residential ISP nodes)
  for (const item of scanClashDirectProxies()) {
    add(item);
  }

  return { systemProxy: sys, presets };
}

module.exports = {
  createProxyBridgeManager,
  detectLocalProxies,
  parseUpstream,
};
