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

function stripQuotes(val) {
  const s = String(val ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function quoteYamlStr(val) {
  return `"${String(val ?? '').replace(/"/g, '\\"')}"`;
}

function parseInlineObject(raw) {
  const s = String(raw || '').trim().replace(/^\{|\}$/g, '').trim();
  if (!s) return {};
  const obj = {};
  let cur = '';
  let quote = null;
  let braceDepth = 0;
  const tokens = [];

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === quote && s[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '{') {
      braceDepth += 1;
      cur += ch;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      cur += ch;
    } else if (ch === ',' && braceDepth === 0) {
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
    const k = stripQuotes(tk.slice(0, idx));
    const vRaw = tk.slice(idx + 1).trim();
    if (!k) continue;
    if (vRaw.startsWith('{') && vRaw.endsWith('}')) {
      obj[k] = parseInlineObject(vRaw);
    } else {
      const unquoted = stripQuotes(vRaw);
      if (unquoted.toLowerCase() === 'true') obj[k] = true;
      else if (unquoted.toLowerCase() === 'false') obj[k] = false;
      else if (unquoted.toLowerCase() === 'null') obj[k] = null;
      else obj[k] = unquoted;
    }
  }
  return obj;
}

function parseFlowMap(inner) {
  return parseInlineObject(inner);
}

function formatNormalizedProxy(node) {
  if (!node.name || !node.type || !node.server || !node.port) return null;
  if (isNoticeNode(node.name)) return null;

  const nodeType = String(stripQuotes(node.type)).toLowerCase();
  const lines = [];
  lines.push(`  - name: ${cleanFlagAndQuoteName(node.name)}`);
  lines.push(`    type: ${nodeType}`);
  lines.push(`    server: ${stripQuotes(node.server)}`);
  lines.push(`    port: ${Number(stripQuotes(node.port)) || stripQuotes(node.port)}`);

  if (node.ports) lines.push(`    ports: ${quoteYamlStr(stripQuotes(node.ports))}`);
  if (node.mport) lines.push(`    mport: ${quoteYamlStr(stripQuotes(node.mport))}`);
  if (node.cipher) lines.push(`    cipher: ${stripQuotes(node.cipher)}`);

  if (node.password !== undefined && node.password !== null) {
    lines.push(`    password: ${quoteYamlStr(stripQuotes(node.password))}`);
  }
  if (nodeType === 'hysteria2') {
    const authVal =
      node.auth !== undefined && node.auth !== null && String(node.auth) !== ''
        ? stripQuotes(node.auth)
        : node.password !== undefined && node.password !== null
          ? stripQuotes(node.password)
          : '';
    lines.push(`    auth: ${quoteYamlStr(authVal)}`);
  } else if (node.auth !== undefined && node.auth !== null) {
    lines.push(`    auth: ${quoteYamlStr(stripQuotes(node.auth))}`);
  }

  if (node.uuid !== undefined && node.uuid !== null) {
    lines.push(`    uuid: ${quoteYamlStr(stripQuotes(node.uuid))}`);
  }
  if (node.flow && node.flow !== 'null') {
    lines.push(`    flow: ${stripQuotes(node.flow)}`);
  }
  if (node.alterId !== undefined && nodeType === 'vmess') {
    lines.push(`    alterId: ${Number(stripQuotes(node.alterId)) || 0}`);
  }
  if (node.tls !== undefined && node.tls !== null && nodeType !== 'anytls') {
    lines.push(`    tls: ${Boolean(node.tls)}`);
  }
  if (node.servername) {
    lines.push(`    servername: ${stripQuotes(node.servername)}`);
  }
  if (node.sni) {
    lines.push(`    sni: ${stripQuotes(node.sni)}`);
  }
  if (Array.isArray(node.alpn) && node.alpn.length > 0) {
    const alpnItems = node.alpn.map((item) => stripQuotes(item)).filter(Boolean);
    if (alpnItems.length > 0) {
      lines.push(`    alpn: [${alpnItems.join(', ')}]`);
    }
  } else if (typeof node.alpn === 'string' && node.alpn.trim()) {
    lines.push(`    alpn: [${stripQuotes(node.alpn)}]`);
  }
  if (node['server-cert-fingerprint']) {
    lines.push(`    server-cert-fingerprint: ${stripQuotes(node['server-cert-fingerprint'])}`);
  }
  if (node['client-fingerprint'] && node['client-fingerprint'] !== 'null') {
    lines.push(`    client-fingerprint: ${stripQuotes(node['client-fingerprint'])}`);
  }
  if (node['skip-cert-verify'] !== undefined && node['skip-cert-verify'] !== null) {
    lines.push(`    skip-cert-verify: ${Boolean(node['skip-cert-verify'])}`);
  } else if (node.skipCertVerify !== undefined && node.skipCertVerify !== null) {
    lines.push(`    skip-cert-verify: ${Boolean(node.skipCertVerify)}`);
  }

  const realOpts =
    node['reality-opts'] && typeof node['reality-opts'] === 'object'
      ? node['reality-opts']
      : null;
  if (realOpts && (realOpts['public-key'] || realOpts['short-id'])) {
    lines.push(`    reality-opts:`);
    if (realOpts['public-key']) {
      lines.push(`      public-key: ${stripQuotes(realOpts['public-key'])}`);
    }
    if (realOpts['short-id'] !== undefined && realOpts['short-id'] !== null) {
      lines.push(`      short-id: ${quoteYamlStr(stripQuotes(realOpts['short-id']))}`);
    }
  }

  const netType = node.network || (node['ws-opts'] || node['ws-path'] ? 'ws' : '');
  if (netType && nodeType !== 'anytls') {
    lines.push(`    network: ${stripQuotes(netType)}`);
  }

  const wsObj =
    node['ws-opts'] && typeof node['ws-opts'] === 'object'
      ? node['ws-opts']
      : node.wsOpts && typeof node.wsOpts === 'object'
        ? node.wsOpts
        : null;
  const wsPath = wsObj?.path ?? node['ws-path'] ?? null;
  const wsHost =
    (wsObj?.headers && typeof wsObj.headers === 'object' && (wsObj.headers.Host || wsObj.headers.host)) ||
    (node['ws-headers'] && typeof node['ws-headers'] === 'object' && (node['ws-headers'].Host || node['ws-headers'].host)) ||
    null;

  if (wsPath || wsHost) {
    lines.push(`    ws-opts:`);
    lines.push(`      path: ${quoteYamlStr(stripQuotes(wsPath || '/'))}`);
    if (wsHost) {
      lines.push(`      headers:`);
      lines.push(`        Host: ${stripQuotes(wsHost)}`);
    }
    if (wsPath) {
      lines.push(`    ws-path: ${quoteYamlStr(stripQuotes(wsPath))}`);
    }
    if (wsHost) {
      lines.push(`    ws-headers:`);
      lines.push(`      Host: ${stripQuotes(wsHost)}`);
    }
  }

  if (node.udp !== undefined && node.udp !== null) {
    const udpBool =
      typeof node.udp === 'boolean'
        ? node.udp
        : String(stripQuotes(node.udp)).toLowerCase() === 'true';
    lines.push(`    udp: ${udpBool ? 'true' : 'false'}`);
  } else if (nodeType === 'anytls') {
    lines.push(`    udp: true`);
  }

  const obfsMode = node.obfs || node['plugin-mode'] || '';
  const obfsHost = node['obfs-host'] || node['plugin-host'] || '';
  if (node.plugin === 'obfs' || obfsMode) {
    lines.push(`    plugin: obfs`);
    lines.push(`    plugin-opts:`);
    lines.push(`      mode: ${stripQuotes(obfsMode || 'http')}`);
    if (obfsHost) lines.push(`      host: ${stripQuotes(obfsHost)}`);
  }

  return lines.join('\n');
}

function normalizeBlockLinesWithHy2Auth(lines) {
  if (!lines || lines.length === 0) return [];

  let isHy2 = false;
  let isAnyTls = false;
  let hasAuth = false;
  let hasUdp = false;
  let passwordRaw = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^type\s*:\s*hysteria2\b/i.test(trimmed)) {
      isHy2 = true;
    }
    if (/^type\s*:\s*anytls\b/i.test(trimmed)) {
      isAnyTls = true;
    }
    if (/^auth\s*:/i.test(trimmed)) {
      hasAuth = true;
    }
    if (/^udp\s*:/i.test(trimmed)) {
      hasUdp = true;
    }
    const pwMatch = trimmed.match(/^password\s*:\s*(.+)$/i);
    if (pwMatch) {
      passwordRaw = pwMatch[1].trim();
    }
  }

  const normalized = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('-')) {
      normalized.push('  ' + trimmed);
    } else {
      normalized.push('    ' + trimmed);
    }
  }

  if (isHy2 && !hasAuth) {
    const authValue = passwordRaw !== null ? passwordRaw : '""';
    normalized.push(`    auth: ${authValue}`);
  }
  if (isAnyTls && !hasUdp) {
    normalized.push(`    udp: true`);
  }

  return normalized;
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
    return null;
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
    const chunks = [];
    let current = [];

    for (const line of blockLines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('-')) {
        if (current.length > 0) chunks.push(current);
        current = [trimmed];
      } else if (current.length > 0) {
        current.push(trimmed);
      }
    }
    if (current.length > 0) chunks.push(current);

    const fallback = [];
    for (const chunk of chunks) {
      fallback.push(...normalizeBlockLinesWithHy2Auth(chunk));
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
          error: '未在该订阅中检测到 Clash / Stash 的 proxies: YAML 节点区块，请确认订阅格式。',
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