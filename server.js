'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3001;
const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const REGIONS_FILE = path.join(__dirname, 'regions_store.json');

function log(level, msg) {
  console.log(`[${new Date().toISOString()}] [${level}] ${msg}`);
}

function httpsGet(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'Accept': 'application/json', ...headers },
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

function loadRegionsStore() {
  try { return JSON.parse(fs.readFileSync(REGIONS_FILE, 'utf8')); } catch { return {}; }
}

function saveRegionsStore(store) {
  fs.writeFileSync(REGIONS_FILE, JSON.stringify(store, null, 2));
}

function httpsPost(urlStr, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const bodyBuf = Buffer.from(body, 'utf8');
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': bodyBuf.length,
        ...headers,
      },
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.write(bodyBuf);
    req.end();
  });
}

async function analyzeWithClaude(base64Image, mediaType) {
  if (!ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set.');

  const requestBody = JSON.stringify({
    model: 'claude-haiku-4-5',
    max_tokens: 1024,
    messages: [{
      role: 'user',
      content: [
        {
          type: 'image',
          source: { type: 'base64', media_type: mediaType, data: base64Image },
        },
        {
          type: 'text',
          text: `You are analyzing an airport diagram. Identify all runways, taxiways, and aprons visible.
Return ONLY a JSON array (no markdown, no explanation) where each element has:
- label: string (e.g. "RWY 04L/22R", "TWY A", "Apron")
- type: "runway" | "taxiway" | "apron"
- x: number (left edge as 0-100 percent of image width)
- y: number (top edge as 0-100 percent of image height)
- w: number (width as 0-100 percent of image width)
- h: number (height as 0-100 percent of image height)

Be generous with bounding boxes so the entire feature is enclosed. Return only the JSON array.`,
        },
      ],
    }],
  });

  const { status, body } = await httpsPost(
    'https://api.anthropic.com/v1/messages',
    {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    requestBody
  );

  if (status !== 200) throw new Error(`Claude API returned HTTP ${status}: ${body.slice(0, 300)}`);

  const resp = JSON.parse(body);
  const text = resp.content?.[0]?.text || '[]';
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) throw new Error('Claude did not return a JSON array');
  return JSON.parse(jsonMatch[0]);
}

async function fetchNotams(icao) {
  if (!RAPIDAPI_KEY) {
    throw new Error('RAPIDAPI_KEY is not set.');
  }

  const { status, body } = await httpsGet(
    `https://skylink-api.p.rapidapi.com/v3/notams/${encodeURIComponent(icao)}`,
    {
      'x-rapidapi-key': RAPIDAPI_KEY,
      'x-rapidapi-host': 'skylink-api.p.rapidapi.com',
    }
  );

  if (status !== 200) {
    throw new Error(`SkyLink API returned HTTP ${status}: ${body.slice(0, 200)}`);
  }

  const data = JSON.parse(body);
  return data;
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://localhost:${PORT}`);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  function json(status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  }

  const regionsMatch = parsed.pathname.match(/^\/api\/regions\/([A-Z]{3,4})$/);
  if (regionsMatch) {
    const icao = regionsMatch[1];
    if (req.method === 'GET') {
      const store = loadRegionsStore();
      return json(200, { icao, regions: store[icao] || [] });
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        try {
          const { regions: incoming } = JSON.parse(body);
          if (!Array.isArray(incoming)) return json(400, { error: 'regions must be an array' });
          const store = loadRegionsStore();
          store[icao] = incoming;
          saveRegionsStore(store);
          log('INFO', `Saved ${incoming.length} regions for ${icao}`);
          return json(200, { icao, regions: store[icao] });
        } catch (e) {
          return json(400, { error: e.message });
        }
      });
      return;
    }
  }

  if (parsed.pathname === '/api/analyze' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const { image, mediaType } = JSON.parse(body);
        if (!image) return json(400, { error: 'Missing image field' });
        log('INFO', 'Running Claude vision analysis on uploaded diagram');
        const regions = await analyzeWithClaude(image, mediaType || 'image/png');
        log('INFO', `Claude detected ${regions.length} regions`);
        return json(200, { regions });
      } catch (e) {
        log('ERROR', e.message);
        return json(502, { error: e.message });
      }
    });
    return;
  }

  if (parsed.pathname === '/api/notams') {
    const icao = (parsed.searchParams.get('airport') || '').toUpperCase().trim();
    if (!icao || !/^[A-Z]{3,4}$/.test(icao)) {
      return json(400, { error: 'Invalid airport code' });
    }
    try {
      log('INFO', `Fetching NOTAMs for ${icao}`);
      const data = await fetchNotams(icao);
      const items = data.notams || [];
      log('INFO', `Got ${items.length} NOTAMs for ${icao}`);
      return json(200, { totalCount: data.total_count ?? items.length, items, format: 'skylink' });
    } catch (e) {
      log('ERROR', e.message);
      return json(502, { error: e.message });
    }
  }

  if (parsed.pathname === '/api/status') {
    return json(200, {
      configured: !!RAPIDAPI_KEY,
      uptime: Math.floor(process.uptime()),
    });
  }

  if (parsed.pathname === '/' || parsed.pathname === '/index.html') {
    const file = path.join(__dirname, 'index.html');
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(data);
    });
    return;
  }

  json(404, { error: 'Not found', endpoints: ['/api/notams?airport=KXXX', '/api/status'] });
});

process.on('SIGINT', () => { server.close(); process.exit(0); });
process.on('SIGTERM', () => { server.close(); process.exit(0); });

server.listen(PORT, () => {
  log('INFO', `NOTAM Visualizer server on port ${PORT} — using SkyLink NOTAM API via RapidAPI`);
  if (!RAPIDAPI_KEY) log('WARN', 'RAPIDAPI_KEY not set');
});
