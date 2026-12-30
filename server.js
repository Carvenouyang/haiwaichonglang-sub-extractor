const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const { URL } = require('url');

const PORT = 3000;
const MAX_BYTES = 2 * 1024 * 1024; // 2MB
const TIMEOUT_MS = 10000;          // 10s
const RATE_LIMIT = 20;             // 20 次/分钟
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
        if (
          [301, 302, 303, 307, 308].includes(res.statusCode) &&
          res.headers.location
        ) {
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

        res.on('end', () => {
          resolve(Buffer.concat(chunks).toString('utf8'));
        });

        res.on('error', (err) => reject(err));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('请求订阅超时（10 秒）'));
    });

    req.on('error', (err) => {
      reject(new Error(`拉取订阅失败: ${err.message}`));
    });
  });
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

  if (startIdx === -1) return null;

  const extracted = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const indent = line.match(/^\s*/)[0].length;
    if (indent <= baseIndent && !trimmed.startsWith('-')) {
      break;
    }

    if (trimmed.startsWith('-')) {
      extracted.push('  ' + trimmed);
    } else {
      extracted.push('    ' + trimmed);
    }
  }

  if (extracted.length === 0) return null;
  const count = extracted.filter((l) => l.startsWith('  -')).length;
  return { yaml: 'proxies:\n' + extracted.join('\n'), count };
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
          error: '未在该订阅中检测到 Clash / Stash 的 proxies: YAML 节点区块，请确认订阅格式或联系机场确认是否支持 Clash 格式。',
        });
      }

      return sendJson(res, 200, {
        yaml: result.yaml,
        count: result.count,
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '提取失败，请稍后重试' });
    }
  }

  return sendJson(res, 404, { error: 'Not Found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`sub-extractor backend listening on port ${PORT}`);
});