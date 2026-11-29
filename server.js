const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const ROOT_DIR = __dirname;

function loadDotEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && !(key in process.env)) process.env[key] = val;
  }
}
loadDotEnv();

const PORT = Number(process.env.PORT) || 3000;
const MAAS_API_KEY = (process.env.MAAS_API_KEY || '').trim();
const MAAS_ENDPOINT = (process.env.MAAS_ENDPOINT || 'https://api.modelarts-maas.com/v2/chat/completions').trim();
const DEFAULT_MODEL = (process.env.MAAS_MODEL || 'deepseek-v4.1-flash-1017').trim();
const MAX_BODY_BYTES = 6 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 120000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav'
};

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function sendJson(res, statusCode, obj) {
  setCors(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}

function postToHuaweiMaaS(endpoint, apiKey, payloadStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(endpoint);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'POST',
        timeout: UPSTREAM_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payloadStr, 'utf8'),
          'Authorization': `Bearer ${apiKey}`
        }
      },
      (upstreamRes) => {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          resolve({
            statusCode: upstreamRes.statusCode || 200,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('呼叫華為雲 MaaS 超時（超過 120 秒）')));
    req.on('error', reject);
    req.write(payloadStr);
    req.end();
  });
}

function serveStatic(reqPath, res) {
  const cleanPath = decodeURIComponent(reqPath.split('?')[0]);
  const targetRel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
  const fullPath = path.resolve(ROOT_DIR, targetRel);
  const baseName = path.basename(fullPath).toLowerCase();
  if (!fullPath.startsWith(ROOT_DIR) || baseName === '.env' || baseName === 'server.js') {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }
  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(fullPath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const startTime = Date.now();
  setCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  if (req.method === 'GET' && req.url === '/api/health') {
    return sendJson(res, 200, { ok: true, hasApiKey: Boolean(MAAS_API_KEY), model: DEFAULT_MODEL });
  }

  if (req.method === 'POST' && req.url === '/api/chat') {
    if (!MAAS_API_KEY) {
      return sendJson(res, 500, { error: '後端未設定 MAAS_API_KEY，請檢查 .env 檔案' });
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        sendJson(res, 413, { error: '請求內容超過 2MB 上限' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', async () => {
      if (aborted) return;
      try {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(rawBody || '{}');
        if (!Array.isArray(parsed.messages) || parsed.messages.length === 0) {
          return sendJson(res, 400, { error: '缺少有效的 messages 陣列' });
        }

        const model = parsed.model || DEFAULT_MODEL;
        const temperature = typeof parsed.temperature === 'number' ? parsed.temperature : 0.35;
        const maxTokens = Math.min(Number(parsed.max_tokens) || 8192, 8192);

        const wantFast = parsed.fastMode !== false; // 默认开启极速模式
        const buildPayload = (messages, limit, disableThinking = wantFast) => {
          const bodyObj = {
            model,
            temperature,
            max_tokens: limit,
            messages
          };
          if (disableThinking) {
            bodyObj.thinking = { type: 'disabled' };
          }
          return JSON.stringify(bodyObj);
        };

        let usedFast = wantFast;
        let result = await postToHuaweiMaaS(MAAS_ENDPOINT, MAAS_API_KEY, buildPayload(parsed.messages, maxTokens, usedFast));

        // 自动兼容：若接口不支持 thinking 参数或 max_tokens 超限，自动降级重试
        if (result.statusCode === 400 && /thinking/i.test(result.body)) {
          usedFast = false;
          result = await postToHuaweiMaaS(MAAS_ENDPOINT, MAAS_API_KEY, buildPayload(parsed.messages, maxTokens, false));
        }
        if (result.statusCode === 400 && /max_tokens/i.test(result.body)) {
          result = await postToHuaweiMaaS(MAAS_ENDPOINT, MAAS_API_KEY, buildPayload(parsed.messages, 4096, usedFast));
        }

        // 若仍遇到 length 截斷且已有部分 content，自動接續補全 JSON
        let stitched = false;
        if (result.statusCode === 200) {
          try {
            const j1 = JSON.parse(result.body);
            const ch1 = j1?.choices?.[0];
            if (ch1?.finish_reason === 'length' && ch1?.message?.content) {
              const contMsgs = [
                ...parsed.messages,
                { role: 'assistant', content: ch1.message.content },
                { role: 'user', content: '接續上一個字元補完剩餘未閉合的 JSON，禁止重複前面任何字，禁止加說明。' }
              ];
              const res2 = await postToHuaweiMaaS(MAAS_ENDPOINT, MAAS_API_KEY, buildPayload(contMsgs, 4096));
              if (res2.statusCode === 200) {
                const j2 = JSON.parse(res2.body);
                const extra = j2?.choices?.[0]?.message?.content || '';
                if (extra) {
                  ch1.message.content += extra;
                  ch1.finish_reason = j2?.choices?.[0]?.finish_reason || 'stop';
                  result.body = JSON.stringify(j1);
                  stitched = true;
                }
              }
            }
          } catch (_) {}
        }

        let diagNote = `len=${result.body.length}`;
        try {
          const j = JSON.parse(result.body);
          const ch = j?.choices?.[0];
          if (ch) {
            diagNote = `finish=${ch.finish_reason || '?'}${stitched ? '(續寫)' : ''}, content=${(ch.message?.content || '').length}字, reasoning=${(ch.message?.reasoning_content || '').length}字`;
          }
        } catch (_) {}
        const hasImg = parsed.messages.some(m => Array.isArray(m.content) && m.content.some(c => c.type === 'image_url'));
      console.log(`[${new Date().toLocaleTimeString()}] POST /api/chat ${hasImg ? '[帶圖]' : '[純文]'} -> ${result.statusCode} (${Date.now() - startTime}ms) | ${diagNote}`);

        return sendJson(res, result.statusCode, result.body);
      } catch (err) {
        console.error(`[${new Date().toLocaleTimeString()}] POST /api/chat 失敗:`, err.message);
        return sendJson(res, 502, { error: err.message || '呼叫華為雲失敗' });
      }
    });
    return;
  }

  if (req.method === 'GET') return serveStatic(req.url || '/', res);
  return sendJson(res, 404, { error: 'Not Found' });
});

server.listen(PORT, () => {
  console.log('===============================================');
  console.log(`✅ PitchLab 後端已啟動：http://localhost:${PORT}`);
  console.log(`🔑 金鑰狀態：${MAAS_API_KEY ? '已載入' : '⚠️ 未設定（請檢查 .env）'}`);
  console.log(`🤖 預設模型：${DEFAULT_MODEL}`);
  console.log('===============================================');
});