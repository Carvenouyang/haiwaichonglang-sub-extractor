const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const { URL } = require('url');

const PORT = 3000;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10000;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60 * 1000;
const MAX_REDIRECTS = 3;

const rateMap = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of rateMap.entries()) {
    if (now > record.resetAt) rateMap.delete(ip);
  }
}, 5 * 60 * 1000).unref();

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.headers['x-real-ip'] || req.socket.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  let rec = rateMap.get(ip);
  if (!rec || now > rec.resetAt) {
    rec = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateMap.set(ip, rec);
  }
  rec.count += 1;
  return rec.count <= RATE_LIMIT;
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 0) return true;
    if (parts[0] === 10) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)) return true;
    if (parts[0] >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    if (low === '::' || low === '::1') return true;
    if (low.startsWith('fc') || low.startsWith('fd')) return true;
    if (low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) return true;
    if (low.startsWith('::ffff:')) {
      return isPrivateIp(low.slice(7));
    }
    return false;
  }
  return true;
}

async function validateTargetUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('订阅链接格式无效，请检查是否包含 https:// 或 http://');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 HTTP 或 HTTPS 订阅链接');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (hostname.toLowerCase() === 'localhost') {
    throw new Error('出于安全限制，不允许访问内网或本地地址');
  }

  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new Error('出于安全限制，不允许访问内网或保留 IP 地址');
    }
    return parsed;
  }

  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error('订阅域名无法解析，请确认链接是否正确');
  }
  if (!addresses || addresses.length === 0) {
    throw new Error('订阅域名未解析到有效 IP');
  }
  for (const addr of addresses) {
    if (isPrivateIp(addr.address)) {
      throw new Error('出于安全限制，目标域名解析到内网或保留地址，已拦截');
    }
  }
  return parsed;
}

async function fetchSubscription(rawUrl, redirectCount = 0) {
  if (redirectCount > MAX_REDIRECTS) {
    throw new Error('订阅链接重定向次数过多');
  }
  const parsed = await validateTargetUrl(rawUrl);
  const client = parsed.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = client.get(
      parsed.toString(),
      {
        headers: {
          'User-Agent': 'Stash/2.6.0 Clash.Meta',
          'Accept': '*/*',
        },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, parsed).toString();
          fetchSubscription(nextUrl, redirectCount + 1).then(resolve).catch(reject);
          return;
        }

        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(new Error(`订阅服务器返回异常状态码: HTTP ${res.statusCode}`));
          return;
        }

        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_BYTES) {
            req.destroy();
            reject(new Error('订阅内容超过 2MB 上限，已中止读取'));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', (err) => reject(err));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('请求订阅超时（10 秒）'));
    });

    req.on('error', (err) => reject(new Error(`拉取订阅失败: ${err.message}`)));
  });
}

function cleanFlagAndQuoteName(rawName) {
  let s = String(rawName || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/[\u{1F1E6}-\u{1F1FF}]{2}/gu, '').trim();
  return `"${s.replace(/"/g, '\\"')}"`;
}

function isNoticeNode(rawName) {
  return /(过滤掉|升级客户端|到期时间|剩余流量|套餐|官网|客服|群组)/.test(String(rawName || ''));
}

function parseFlowMap(inner) {
  const obj = {};
  let cur = '';
  let quote = null;
  const tokens = [];

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === quote && inner[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      tokens.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) tokens.push(cur.trim());

  for (const tk of tokens) {
    const idx = tk.indexOf(':');
    if (idx === -1) continue;
    const k = tk.slice(0, idx).trim();
    let v = tk.slice(idx + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    obj[k] = v;
  }
  return obj;
}

function formatNormalizedProxy(node) {
  if (!node.name || !node.type || !node.server || !node.port) return null;
  if (isNoticeNode(node.name)) return null;

  const lines = [];
  lines.push(`  - name: ${cleanFlagAndQuoteName(node.name)}`);
  lines.push(`    type: ${node.type}`);
  lines.push(`    server: ${node.server}`);
  lines.push(`    port: ${node.port}`);

  if (node.cipher) lines.push(`    cipher: ${node.cipher}`);
  if (node.password !== undefined) {
    lines.push(`    password: "${String(node.password).replace(/"/g, '\\"')}"`);
  }
  if (node.uuid !== undefined) {
    lines.push(`    uuid: "${String(node.uuid).replace(/"/g, '\\"')}"`);
  }
  if (node.alterId !== undefined && node.type === 'vmess') {
    lines.push(`    alterId: ${Number(node.alterId) || 0}`);
  }
  if (node.tls !== undefined) {
    lines.push(`    tls: ${Boolean(node.tls)}`);
  }
  if (node.servername) {
    lines.push(`    servername: ${node.servername}`);
  }
  if (node.sni) {
    lines.push(`    sni: ${node.sni}`);
  }
  if (node.skipCertVerify !== undefined) {
    lines.push(`    skip-cert-verify: ${Boolean(node.skipCertVerify)}`);
  }
  if (node.network) {
    lines.push(`    network: ${node.network}`);
  }
  if (node.wsOpts) {
    lines.push(`    ws-opts:`);
    lines.push(`      path: "${String(node.wsOpts.path || '/').replace(/"/g, '\\"')}"`);
    if (node.wsOpts.host) {
      lines.push(`      headers:`);
      lines.push(`        Host: ${node.wsOpts.host}`);
    }
  }
  if (node.udp !== undefined) {
    lines.push(`    udp: ${String(node.udp).toLowerCase() === 'true' || node.udp === true ? 'true' : 'false'}`);
  }

  const obfsMode = node.obfs || node['plugin-mode'] || '';
  const obfsHost = node['obfs-host'] || node['plugin-host'] || '';
  if (node.plugin === 'obfs' || obfsMode) {
    lines.push(`    plugin: obfs`);
    lines.push(`    plugin-opts:`);
    lines.push(`      mode: ${obfsMode || 'http'}`);
    if (obfsHost) lines.push(`      host: ${obfsHost}`);
  }

  return lines.join('\n');
}

function decodeBase64Safe(str) {
  const cleaned = str.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
  const padLen = (4 - (cleaned.length % 4)) % 4;
  const padded = cleaned + '='.repeat(padLen);
  const decoded = Buffer.from(padded, 'base64').toString('utf8');
  if (!decoded || decoded.includes('\uFFFD')) return null;
  return decoded;
}

function parseShareUriToNode(rawUri) {
  const line = rawUri.trim();
  if (!line) return null;

  // 1. ss://
  if (line.startsWith('ss://')) {
    try {
      const withoutScheme = line.slice(5);
      const hashIdx = withoutScheme.indexOf('#');
      let name = 'SS Node';
      if (hashIdx >= 0) {
        try {
          name = decodeURIComponent(withoutScheme.slice(hashIdx + 1));
        } catch {
          name = withoutScheme.slice(hashIdx + 1);
        }
      }
      const mainPart = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
      const qIdx = mainPart.indexOf('?');
      const bodyPart = qIdx >= 0 ? mainPart.slice(0, qIdx) : mainPart;
      const queryPart = qIdx >= 0 ? new URLSearchParams(mainPart.slice(qIdx + 1)) : null;

      let userInfo = '';
      let hostPort = '';
      const atIdx = bodyPart.lastIndexOf('@');
      if (atIdx >= 0) {
        userInfo = bodyPart.slice(0, atIdx);
        hostPort = bodyPart.slice(atIdx + 1);
        const decodedUser = decodeBase64Safe(userInfo);
        if (decodedUser && decodedUser.includes(':')) userInfo = decodedUser;
      } else {
        const decodedAll = decodeBase64Safe(bodyPart);
        if (!decodedAll) return null;
        const m = decodedAll.match(/^([^:]+):(.+)@([^@]+)$/);
        if (!m) return null;
        userInfo = `${m[1]}:${m[2]}`;
        hostPort = m[3];
      }

      const colonIdx = userInfo.indexOf(':');
      if (colonIdx === -1) return null;
      const cipher = userInfo.slice(0, colonIdx);
      const password = userInfo.slice(colonIdx + 1);

      const lastColon = hostPort.lastIndexOf(':');
      if (lastColon === -1) return null;
      const server = hostPort.slice(0, lastColon).replace(/^\[|\]$/g, '');
      const port = Number(hostPort.slice(lastColon + 1));
      if (!server || !port) return null;

      const node = { name, type: 'ss', server, port, cipher, password, udp: true };
      if (queryPart && queryPart.get('plugin')) {
        let pStr = queryPart.get('plugin');
        try {
          pStr = decodeURIComponent(pStr);
        } catch {}
        if (pStr.includes('obfs')) {
          node.plugin = 'obfs';
          const modeMatch = pStr.match(/(?:^|;)obfs=([^;]+)/);
          const hostMatch = pStr.match(/(?:^|;)obfs-host=([^;]+)/);
          node.obfs = modeMatch ? modeMatch[1] : 'http';
          if (hostMatch) node['obfs-host'] = hostMatch[1];
        }
      }
      return node;
    } catch {
      return null;
    }
  }

  // 2. vmess://
  if (line.startsWith('vmess://')) {
    try {
      const jsonStr = decodeBase64Safe(line.slice(8));
      if (!jsonStr) return null;
      const cfg = JSON.parse(jsonStr);
      const server = cfg.add;
      const port = Number(cfg.port);
      if (!server || !port || !cfg.id) return null;

      const node = {
        name: cfg.ps || 'VMess Node',
        type: 'vmess',
        server,
        port,
        uuid: cfg.id,
        alterId: Number(cfg.aid || 0),
        cipher: cfg.scy || 'auto',
        udp: true,
      };
      if (cfg.tls === 'tls') {
        node.tls = true;
        if (cfg.sni) node.servername = cfg.sni;
      }
      if (cfg.net === 'ws') {
        node.network = 'ws';
        node.wsOpts = { path: cfg.path || '/', host: cfg.host || cfg.sni || '' };
      }
      return node;
    } catch {
      return null;
    }
  }

  // 3. vless://
  if (line.startsWith('vless://')) {
    try {
      const u = new URL(line);
      const server = u.hostname.replace(/^\[|\]$/g, '');
      const port = Number(u.port);
      const uuid = decodeURIComponent(u.username || '');
      if (!server || !port || !uuid) return null;

      const q = u.searchParams;
      const node = {
        name: u.hash ? decodeURIComponent(u.hash.slice(1)) : 'VLESS Node',
        type: 'vless',
        server,
        port,
        uuid,
        udp: true,
      };
      const sec = q.get('security');
      if (sec === 'tls' || sec === 'reality') {
        node.tls = true;
        if (q.get('sni')) node.servername = q.get('sni');
      }
      if (q.get('type') === 'ws') {
        node.network = 'ws';
        node.wsOpts = { path: q.get('path') || '/', host: q.get('host') || q.get('sni') || '' };
      }
      return node;
    } catch {
      return null;
    }
  }

  // 4. trojan://
  if (line.startsWith('trojan://')) {
    try {
      const u = new URL(line);
      const server = u.hostname.replace(/^\[|\]$/g, '');
      const port = Number(u.port);
      const password = decodeURIComponent(u.username || '');
      if (!server || !port || !password) return null;

      const q = u.searchParams;
      const node = {
        name: u.hash ? decodeURIComponent(u.hash.slice(1)) : 'Trojan Node',
        type: 'trojan',
        server,
        port,
        password,
        udp: true,
      };
      if (q.get('sni')) node.sni = q.get('sni');
      if (q.get('allowInsecure') === '1') node.skipCertVerify = true;
      if (q.get('type') === 'ws') {
        node.network = 'ws';
        node.wsOpts = { path: q.get('path') || '/', host: q.get('host') || q.get('sni') || '' };
      }
      return node;
    } catch {
      return null;
    }
  }

  // 5. hysteria2:// 或 hy2://
  if (line.startsWith('hysteria2://') || line.startsWith('hy2://')) {
    try {
      const u = new URL(line);
      const server = u.hostname.replace(/^\[|\]$/g, '');
      const port = Number(u.port);
      const password = decodeURIComponent(u.username || '');
      if (!server || !port || !password) return null;

      const q = u.searchParams;
      const node = {
        name: u.hash ? decodeURIComponent(u.hash.slice(1)) : 'Hysteria2 Node',
        type: 'hysteria2',
        server,
        port,
        password,
        udp: true,
      };
      if (q.get('sni')) node.sni = q.get('sni');
      if (q.get('insecure') === '1') node.skipCertVerify = true;
      return node;
    } catch {
      return null;
    }
  }

  return null;
}

function extractProxiesFromBase64(content) {
  const decoded = decodeBase64Safe(content.trim());
  if (!decoded) return null;

  const lines = decoded.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;

  const formattedItems = [];
  for (const line of lines) {
    if (/^(STATUS|REMARKS|USERINFO)=/i.test(line)) continue;
    const parsedNode = parseShareUriToNode(line);
    if (!parsedNode) continue;
    const norm = formatNormalizedProxy(parsedNode);
    if (norm) formattedItems.push(norm);
  }

  if (formattedItems.length === 0) return null;
  return {
    yaml: 'proxies:\n' + formattedItems.join('\n\n'),
    count: formattedItems.length,
  };
}

function extractProxiesFromYaml(content) {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  let startIdx = -1;
  let baseIndent = 0;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)proxies:\s*(#.*)?$/);
    if (m) {
      startIdx = i;
      baseIndent = m[1].length;
      break;
    }
  }

  if (startIdx === -1) {
    return extractProxiesFromBase64(content);
  }

  const blockLines = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.match(/^\s*/)[0].length;
    if (indent <= baseIndent && !trimmed.startsWith('-')) break;
    blockLines.push(line);
  }

  const formattedItems = [];
  for (const rawLine of blockLines) {
    const trimmed = rawLine.trim();
    const flowMatch = trimmed.match(/^-\s*\{([\s\S]+)\}\s*$/);
    if (flowMatch) {
      const parsedObj = parseFlowMap(flowMatch[1]);
      const norm = formatNormalizedProxy(parsedObj);
      if (norm) formattedItems.push(norm);
    }
  }

  if (formattedItems.length === 0 && blockLines.length > 0) {
    const fallback = [];
    for (const line of blockLines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('-')) {
        fallback.push('  ' + trimmed);
      } else {
        fallback.push('    ' + trimmed);
      }
    }
    const count = fallback.filter((l) => l.startsWith('  -')).length;
    if (count === 0) return null;
    return { yaml: 'proxies:\n' + fallback.join('\n'), count };
  }

  if (formattedItems.length === 0) return null;
  return {
    yaml: 'proxies:\n' + formattedItems.join('\n\n'),
    count: formattedItems.length,
  };
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8192) {
        req.destroy();
        reject(new Error('请求体过大'));
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        reject(new Error('请求 JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const parsedReq = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && parsedReq.pathname === '/health') {
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'POST' && parsedReq.pathname === '/api/extract') {
    const ip = getClientIp(req);
    if (!checkRateLimit(ip)) {
      return sendJson(res, 429, { error: '请求过于频繁，每分钟最多提取 20 次，请稍后再试' });
    }

    try {
      const body = await readJsonBody(req);
      const subUrl = (body.url || '').trim();
      if (!subUrl) {
        return sendJson(res, 400, { error: '请先输入订阅链接' });
      }

      const rawText = await fetchSubscription(subUrl);
      const result = extractProxiesFromYaml(rawText);

      if (!result) {
        return sendJson(res, 422, {
          error: '未在该订阅中检测到 Clash / Stash 的 proxies: YAML 节点区块或可解析的 Base64 节点列表，请确认订阅格式。',
        });
      }

      return sendJson(res, 200, { yaml: result.yaml, count: result.count });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '提取失败，请稍后重试' });
    }
  }

  return sendJson(res, 404, { error: 'Not Found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`sub-extractor backend listening on port ${PORT}`);
});