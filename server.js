const http = require("http");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY_SIZE = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20000;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(body);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_SIZE) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isValidSubscriptionUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function fetchSubscriptionText(subUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(subUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "Stash/2.6.0 (ClashMeta)",
        "Accept": "*/*"
      }
    });
    if (!response.ok) {
      throw new Error(`订阅请求失败（HTTP ${response.status}）`);
    }
    const text = await response.text();
    if (!text || !text.trim()) {
      throw new Error("订阅返回内容为空");
    }
    return text;
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error("获取订阅超时（20秒）");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function isNoticeNode(name) {
  const text = String(name || "").trim();
  if (!text) return true;
  return /剩余流量|套餐到期|到期时间|距离下次重置|重置剩余|官网|公告|客服|频道|订阅|节点故障|更新订阅|墙内访问|域名:|过滤掉|升级客户端|⚠️|https?:\/\//i.test(text);
}

function unquote(val) {
  const s = String(val ?? "").trim();
  if (
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2)
  ) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function parseBoolean(val, fallback = false) {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  const s = unquote(val).toLowerCase();
  if (s === "true") return true;
  if (s === "false") return false;
  return fallback;
}

function parseNumber(val, fallback = undefined) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const n = Number(unquote(val));
  return Number.isFinite(n) ? n : fallback;
}

function normalizeAlpn(val) {
  if (!val) return undefined;
  let items = [];
  if (Array.isArray(val)) {
    items = val.flat(Infinity).map((v) => unquote(v)).filter(Boolean);
  } else {
    let s = unquote(val);
    while (s.startsWith("[") && s.endsWith("]") && s.length >= 2) {
      s = s.slice(1, -1).trim();
    }
    if (!s) return undefined;
    items = s
      .split(",")
      .map((v) => unquote(v).replace(/^\[+|\]+$/g, "").trim())
      .filter(Boolean);
  }
  return items.length ? Array.from(new Set(items)) : undefined;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let current = "";
  let quote = null;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const prev = i > 0 ? str[i - 1] : "";

    if (quote) {
      current += ch;
      if (ch === quote && prev !== "\\") {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);

    if (ch === "," && braceDepth === 0 && bracketDepth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }

  if (current.trim()) {
    parts.push(current.trim());
  }
  return parts;
}

function parseInlineValue(rawVal) {
  const v = String(rawVal ?? "").trim();
  if (!v || v === "null" || v === "~") return null;

  if (v.startsWith("{") && v.endsWith("}")) {
    const inner = v.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const pair of splitTopLevelCommas(inner)) {
      const idx = pair.indexOf(":");
      if (idx === -1) continue;
      const k = unquote(pair.slice(0, idx));
      const valStr = pair.slice(idx + 1).trim();
      obj[k] = parseInlineValue(valStr);
    }
    return obj;
  }

  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelCommas(inner).map((item) => parseInlineValue(item));
  }

  if (
    (v.startsWith("'") && v.endsWith("'")) ||
    (v.startsWith('"') && v.endsWith('"'))
  ) {
    return unquote(v);
  }

  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

function parseFlowObjectLine(line) {
  const trimmed = line.trim().replace(/^-\s*/, "");
  if (!trimmed.startsWith("{")) return null;

  let depth = 0;
  let quote = null;
  let endIndex = -1;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const prev = i > 0 ? trimmed[i - 1] : "";
    if (quote) {
      if (ch === quote && prev !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        endIndex = i;
        break;
      }
    }
  }

  if (endIndex === -1) return null;
  const objStr = trimmed.slice(0, endIndex + 1);
  const parsed = parseInlineValue(objStr);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

function parseBlockProxies(rawText) {
  const lines = rawText.split(/\r?\n/);
  const result = [];
  let inProxies = false;
  let current = null;
  let currentListKey = null;
  let currentObjKey = null;

  const flushCurrent = () => {
    if (current && Object.keys(current).length > 0) {
      result.push(current);
    }
    current = null;
    currentListKey = null;
    currentObjKey = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (!inProxies) {
      if (/^proxies\s*:\s*$/.test(trimmed)) {
        inProxies = true;
      }
      continue;
    }

    if (/^[a-zA-Z0-9_-]+\s*:/.test(line) && !/^\s+/.test(line)) {
      flushCurrent();
      break;
    }

    const indent = line.match(/^\s*/)[0].length;

    if (/^\s*-\s*\{/.test(line)) {
      flushCurrent();
      const inlineObj = parseFlowObjectLine(trimmed);
      if (inlineObj) {
        result.push(inlineObj);
      }
      continue;
    }

    if (/^\s*-\s+([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.test(line)) {
      flushCurrent();
      current = {};
      const m = line.match(/^\s*-\s+([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      const key = m[1];
      const valStr = m[2].trim();
      if (!valStr) {
        currentListKey = key;
      } else {
        current[key] = parseInlineValue(valStr);
      }
      continue;
    }

    if (!current) continue;

    if (currentListKey && /^\s*-\s+(.+)$/.test(line)) {
      const itemVal = unquote(line.match(/^\s*-\s+(.+)$/)[1]);
      if (!Array.isArray(current[currentListKey])) {
        current[currentListKey] = [];
      }
      current[currentListKey].push(itemVal);
      continue;
    }

    if (indent >= 4 && currentObjKey && /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.test(trimmed)) {
      const m = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!current[currentObjKey] || typeof current[currentObjKey] !== "object") {
        current[currentObjKey] = {};
      }
      current[currentObjKey][m[1]] = parseInlineValue(m[2]);
      continue;
    }

    if (/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.test(trimmed)) {
      currentListKey = null;
      currentObjKey = null;
      const m = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      const key = m[1];
      const valStr = m[2].trim();
      if (!valStr) {
        currentObjKey = key;
        current[key] = {};
      } else {
        current[key] = parseInlineValue(valStr);
      }
    }
  }

  flushCurrent();
  return result;
}

function formatNormalizedProxy(p) {
  if (!p || typeof p !== "object") return null;
  const type = String(p.type || "").trim().toLowerCase();
  const name = String(p.name || "").trim();
  const server = String(p.server || "").trim();
  const port = parseNumber(p.port);

  if (!type || !name || !server || !port) return null;
  if (isNoticeNode(name)) return null;

  if (type === "tuic") {
    const uuid = String(p.uuid || "").trim();
    const password = String(p.password || "").trim();
    if (!uuid && !password) return null;
    const alpn = normalizeAlpn(p.alpn);

    return {
      name,
      type: "tuic",
      server,
      port,
      ...(uuid ? { uuid } : {}),
      ...(password ? { password } : {}),
      version: parseNumber(p.version, 5),
      ...(p["congestion-controller"] ? { "congestion-controller": unquote(p["congestion-controller"]) } : {}),
      ...(p["udp-relay-mode"] ? { "udp-relay-mode": unquote(p["udp-relay-mode"]) } : {}),
      ...(alpn ? { alpn } : {}),
      sni: unquote(p.sni || p.servername || server),
      "skip-cert-verify": parseBoolean(p["skip-cert-verify"], false),
      ...(p["reduce-rtt"] !== undefined ? { "reduce-rtt": parseBoolean(p["reduce-rtt"], true) } : {}),
      ...(p["fast-open"] !== undefined ? { "fast-open": parseBoolean(p["fast-open"], true) } : {}),
      ...(parseNumber(p["heartbeat-interval"]) !== undefined ? { "heartbeat-interval": parseNumber(p["heartbeat-interval"]) } : {}),
      ...(parseNumber(p["request-timeout"]) !== undefined ? { "request-timeout": parseNumber(p["request-timeout"]) } : {}),
      ...(parseNumber(p["max-udp-relay-packet-size"]) !== undefined ? { "max-udp-relay-packet-size": parseNumber(p["max-udp-relay-packet-size"]) } : {})
    };
  }

  if (type === "anytls") {
    const password = String(p.password || "").trim();
    if (!password) return null;
    const alpn = normalizeAlpn(p.alpn);
    return {
      name,
      type: "anytls",
      server,
      port,
      password,
      sni: unquote(p.sni || p.servername || server),
      ...(alpn ? { alpn } : {}),
      "skip-cert-verify": parseBoolean(p["skip-cert-verify"], false),
      udp: parseBoolean(p.udp, true)
    };
  }

  if (type === "vless") {
    const uuid = String(p.uuid || "").trim();
    if (!uuid) return null;
    const alpn = normalizeAlpn(p.alpn);
    const out = {
      name,
      type: "vless",
      server,
      port,
      uuid,
      tls: parseBoolean(p.tls, true),
      udp: parseBoolean(p.udp, true),
      ...(p.network ? { network: unquote(p.network) } : {}),
      ...(p.flow && p.flow !== "null" ? { flow: unquote(p.flow) } : {}),
      servername: unquote(p.servername || p.sni || server),
      sni: unquote(p.sni || p.servername || server),
      ...(p["client-fingerprint"] ? { "client-fingerprint": unquote(p["client-fingerprint"]) } : {}),
      ...(alpn ? { alpn } : {}),
      "skip-cert-verify": parseBoolean(p["skip-cert-verify"], false)
    };

    if (p["reality-opts"] && typeof p["reality-opts"] === "object") {
      const ro = {};
      if (p["reality-opts"]["public-key"]) ro["public-key"] = unquote(p["reality-opts"]["public-key"]);
      if (p["reality-opts"]["short-id"] && p["reality-opts"]["short-id"] !== "null") {
        ro["short-id"] = unquote(p["reality-opts"]["short-id"]);
      }
      if (Object.keys(ro).length > 0) {
        out["reality-opts"] = ro;
      }
    }

    if (p["ws-opts"] && typeof p["ws-opts"] === "object") {
      out["ws-opts"] = p["ws-opts"];
    }

    return out;
  }

  if (type === "hysteria2" || type === "hy2") {
    const auth = String(p.auth || p.password || "").trim();
    if (!auth) return null;
    const alpn = normalizeAlpn(p.alpn);
    return {
      name,
      type: "hysteria2",
      server,
      port,
      auth,
      ...(p.ports ? { ports: unquote(p.ports) } : {}),
      sni: unquote(p.sni || server),
      ...(alpn ? { alpn } : {}),
      ...(p["obfs"] ? { obfs: unquote(p["obfs"]) } : {}),
      ...(p["obfs-password"] ? { "obfs-password": unquote(p["obfs-password"]) } : {}),
      "skip-cert-verify": parseBoolean(p["skip-cert-verify"], false),
      udp: parseBoolean(p.udp, true)
    };
  }

  if (type === "vmess") {
    const uuid = String(p.uuid || "").trim();
    if (!uuid) return null;
    return {
      name,
      type: "vmess",
      server,
      port,
      uuid,
      alterId: parseNumber(p.alterId, 0),
      cipher: unquote(p.cipher || "auto"),
      tls: parseBoolean(p.tls, false),
      udp: parseBoolean(p.udp, true),
      ...(p.network ? { network: unquote(p.network) } : {}),
      ...(p.servername || p.sni ? { servername: unquote(p.servername || p.sni) } : {}),
      "skip-cert-verify": parseBoolean(p["skip-cert-verify"], false),
      ...(p["ws-opts"] && typeof p["ws-opts"] === "object" ? { "ws-opts": p["ws-opts"] } : {})
    };
  }

  if (type === "ss") {
    const cipher = String(p.cipher || "").trim();
    const password = String(p.password || "").trim();
    if (!cipher || !password) return null;
    return {
      name,
      type: "ss",
      server,
      port,
      cipher,
      password,
      udp: parseBoolean(p.udp, true)
    };
  }

  return null;
}

function extractProxiesFromText(rawText) {
  const normalizedList = [];
  const seenKeys = new Set();

  const pushProxy = (rawProxy) => {
    const item = formatNormalizedProxy(rawProxy);
    if (!item) return;
    const dedupKey = `${item.type}|${item.name}|${item.server}|${item.port}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    normalizedList.push(item);
  };

  const candidates = [];
  for (const obj of parseBlockProxies(rawText)) {
    candidates.push(obj);
  }

  const lines = rawText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("- {") && !trimmed.startsWith("{")) continue;
    const obj = parseFlowObjectLine(trimmed);
    if (obj) candidates.push(obj);
  }

  for (const c of candidates) {
    pushProxy(c);
  }

  return normalizedList;
}

function yamlQuoteStr(val) {
  return `"${String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatYamlValue(val, indent = 4) {
  const pad = " ".repeat(indent);
  if (Array.isArray(val)) {
    if (val.length === 0) return "[]";
    return `[${val.map((v) => (typeof v === "string" ? v : String(v))).join(", ")}]`;
  }
  if (val && typeof val === "object") {
    const entries = Object.entries(val);
    if (!entries.length) return "{}";
    return (
      "\n" +
      entries
        .map(([k, v]) => `${pad}${k}: ${typeof v === "string" ? yamlQuoteStr(v) : String(v)}`)
        .join("\n")
    );
  }
  if (typeof val === "string") {
    return yamlQuoteStr(val);
  }
  return String(val);
}

function buildProxiesYaml(proxies) {
  if (!proxies.length) {
    return "proxies: []\n";
  }

  const blocks = proxies.map((proxy) => {
    const lines = [];
    const entries = Object.entries(proxy);
    entries.forEach(([key, val], idx) => {
      const prefix = idx === 0 ? "  - " : "    ";
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const subLines = Object.entries(val).map(
          ([sk, sv]) => `      ${sk}: ${typeof sv === "string" ? yamlQuoteStr(sv) : String(sv)}`
        );
        lines.push(`${prefix}${key}:\n${subLines.join("\n")}`);
      } else {
        lines.push(`${prefix}${key}: ${formatYamlValue(val, 6)}`);
      }
    });
    return lines.join("\n");
  });

  return `proxies:\n${blocks.join("\n\n")}\n`;
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    res.end();
    return;
  }

  if (req.url === "/health" && req.method === "GET") {
    sendJson(res, 200, { ok: true, status: "healthy" });
    return;
  }

  if (req.url === "/api/extract" && req.method === "POST") {
    try {
      const rawBody = await readRequestBody(req);
      let parsedBody = {};
      try {
        parsedBody = JSON.parse(rawBody || "{}");
      } catch {
        sendJson(res, 400, { ok: false, error: "请求体不是有效的 JSON" });
        return;
      }

      const subUrl = String(parsedBody.url || "").trim();
      if (!isValidSubscriptionUrl(subUrl)) {
        sendJson(res, 400, { ok: false, error: "请输入有效的 http 或 https 订阅链接" });
        return;
      }

      const subText = await fetchSubscriptionText(subUrl);
      const proxies = extractProxiesFromText(subText);
      const yamlText = buildProxiesYaml(proxies);

      sendJson(res, 200, {
        ok: true,
        count: proxies.length,
        yaml: yamlText
      });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err && err.message ? err.message : "提取失败"
      });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not Found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`sub-extractor listening on port ${PORT}`);
});