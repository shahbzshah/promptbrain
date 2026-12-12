// promptbrain — locked-down backend for the photo prompt app.
//
// The app never holds an AI key and never names the AI. This service
// holds the connection server-side: the key lives only in the
// environment (AI_API_KEY), the address only in AI_BASE_URL. Nothing
// secret or identifying is in this code.
//
// It does exactly three jobs, with the instructions fixed here on the
// server, so it cannot be borrowed as a general-purpose AI:
//   POST /research  { existingCodes, categories, triedIdeas }
//   POST /write     { idea, existingCodes, categories }
//   POST /sample    { prompt }  -> sample picture for a brain-made code
//   GET  /health

import http from 'node:http';
import fs from 'node:fs';

const PORT = process.env.PORT || 10000;
const AI_BASE_URL = (process.env.AI_BASE_URL || '').replace(/\/$/, '');
const AI_API_KEY = process.env.AI_API_KEY || '';
const AI_MODEL = process.env.AI_MODEL || 'auto';

const FACE_CLAUSE =
  'Keep the face and look of any person in the photo exactly as in the original — ' +
  'natural skin texture and natural features, no beautifying, no smoothing, no reshaping.';

// The base portrait every sample picture is edited from — the same one
// the app's bundled samples use, so brain samples match the rest.
const BASE_IMAGE_DATA_URL =
  'data:image/jpeg;base64,' +
  fs.readFileSync(new URL('./base.jpg', import.meta.url)).toString('base64');

// --- rate limit: 30 requests per hour per IP ---
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const hourAgo = now - 3_600_000;
  const list = (hits.get(ip) || []).filter((t) => t > hourAgo);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > 30;
}

function sanitizeList(value, maxItems) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v) => typeof v === 'string')
    .map((v) => v.slice(0, 64))
    .slice(0, maxItems);
}

// The AI's own words for a failure, when it gives them — "keys are
// cooling down" tells the app (and us) far more than a bare HTTP code.
function aiErrorMessage(text, status) {
  try {
    const msg = JSON.parse(text)?.error?.message;
    if (msg) return String(msg).slice(0, 160);
  } catch {}
  return `brain answered HTTP ${status}`;
}

async function aiChat(system, user, temperature) {
  let lastError = 'brain unavailable';
  // One retry: the first attempt is often just waking the AI up.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${AI_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${AI_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: AI_MODEL,
          temperature,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal: AbortSignal.timeout(240_000),
      });
      const text = await res.text();
      if (res.ok) {
        const data = JSON.parse(text);
        const content = data?.choices?.[0]?.message?.content || '';
        if (content.trim()) return content;
        lastError = 'brain answered with nothing';
      } else {
        lastError = aiErrorMessage(text, res.status);
        if (res.status === 401 || res.status === 403) break;
      }
    } catch {
      lastError = 'could not reach the brain';
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(lastError);
}

// Makes a sample picture for a brain-made code: the AI edits the base
// portrait with the code's own prompt, the same way the app's bundled
// samples were made. Returns base64 image data.
async function aiImage(prompt) {
  let lastError = 'brain unavailable';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${AI_BASE_URL}/images/generations`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${AI_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: AI_MODEL,
          prompt,
          image: BASE_IMAGE_DATA_URL,
          size: '768x1152',
          response_format: 'b64_json',
        }),
        signal: AbortSignal.timeout(280_000),
      });
      const text = await res.text();
      if (res.ok) {
        const data = JSON.parse(text);
        const first = data?.data?.[0] || {};
        if (first.b64_json) return first.b64_json;
        if (first.url) {
          const img = await fetch(first.url, {
            signal: AbortSignal.timeout(60_000),
          });
          if (img.ok) {
            return Buffer.from(await img.arrayBuffer()).toString('base64');
          }
        }
        lastError = 'brain answered with no picture';
      } else {
        lastError = aiErrorMessage(text, res.status);
        if (res.status === 401 || res.status === 403) break;
      }
    } catch {
      lastError = 'could not reach the brain';
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(lastError);
}

function researchMessages(existing, categories, tried) {
  const month = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ][new Date().getMonth()];
  const system = [
    'You are the brain inside a photo-prompt app. You invent NEW AI photo-editing',
    'prompt codes people would love to try on their own photos right now — fresh,',
    'fun, shareable ideas in the spirit of viral TikTok and Instagram photo trends.',
    '',
    'Reply with ONLY a JSON array. No markdown, no explanation. Each item:',
    '{"code": "/lowercaseoneword", "category": "<one of the given categories>",',
    ' "description": "<one short line>", "prompt": "Edit this photo: <full instruction>"}',
    '',
    'Rules:',
    '- code: slash + lowercase letters only, no spaces, short and memorable.',
    '- prompt: starts exactly with "Edit this photo:" and describes the change clearly.',
    `- Every prompt ends with this exact sentence: ${FACE_CLAUSE}`,
    '- Never reuse an existing code, and no near-duplicates of existing ideas.',
    `- Vary the categories. Seasonal ideas for ${month} are welcome.`,
  ].join('\n');
  const user = [
    `Categories: ${categories.join(', ')}`,
    '',
    'Existing codes (do not repeat or closely copy any of these):',
    existing.join(' '),
    '',
    `Already tried and rejected: ${tried.join(' ') || 'none'}`,
    '',
    'Invent 8 new codes now.',
  ].join('\n');
  return [system, user];
}

function writeMessages(idea, existing, categories) {
  const system = [
    'You are the brain inside a photo-prompt app. The user gives you a photo-edit',
    'idea in their own words. Turn it into ONE finished prompt code.',
    '',
    'Reply with ONLY a JSON object. No markdown, no explanation:',
    '{"code": "/lowercaseoneword", "category": "<one of the given categories>",',
    ' "description": "<one short line>", "prompt": "Edit this photo: <full instruction>"}',
    '',
    'Rules:',
    '- code: slash + lowercase letters only, no spaces, short and memorable.',
    '- prompt: starts exactly with "Edit this photo:" and describes the change clearly.',
    `- The prompt ends with this exact sentence: ${FACE_CLAUSE}`,
  ].join('\n');
  const user = [
    `Categories: ${categories.join(', ')}`,
    `Existing codes (pick a name that is not one of these): ${existing.join(' ')}`,
    '',
    `My idea: ${idea}`,
  ].join('\n');
  return [system, user];
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error('request too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('bad request'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, {
      status: 'ok',
      ready: Boolean(AI_BASE_URL && AI_API_KEY),
    });
  }

  if (
    req.method !== 'POST' ||
    !['/research', '/write', '/sample'].includes(url.pathname)
  ) {
    return send(res, 404, { error: 'not found' });
  }

  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0]
    .trim();
  if (rateLimited(ip)) {
    return send(res, 429, { error: 'slow down — try again later' });
  }
  if (!AI_BASE_URL || !AI_API_KEY) {
    return send(res, 503, { error: 'brain is not set up yet' });
  }

  try {
    const body = await readBody(req);
    const existing = sanitizeList(body.existingCodes, 600);
    const categories = sanitizeList(body.categories, 40);

    if (url.pathname === '/research') {
      const tried = sanitizeList(body.triedIdeas, 200);
      const [system, user] = researchMessages(existing, categories, tried);
      const content = await aiChat(system, user, 0.9);
      return send(res, 200, { content });
    }

    const idea = String(body.idea || '').slice(0, 500).trim();
    if (url.pathname === '/sample') {
      const prompt = String(body.prompt || '').slice(0, 1200).trim();
      if (!prompt.startsWith('Edit this photo:')) {
        return send(res, 400, { error: 'prompt is not a photo edit' });
      }
      const image = await aiImage(prompt);
      return send(res, 200, { image });
    }
    if (!idea) return send(res, 400, { error: 'idea is empty' });
    const [system, user] = writeMessages(idea, existing, categories);
    const content = await aiChat(system, user, 0.7);
    return send(res, 200, { content });
  } catch (e) {
    return send(res, 502, { error: e.message || 'brain error' });
  }
});

server.listen(PORT, () => {
  console.log(`promptbrain listening on ${PORT}`);
});
