// Nourish meal planner — server: accounts, per-user storage (Postgres) and an AI proxy.
// The Anthropic API key stays here, on the server, and is never sent to the browser.
import express from 'express';
import pg from 'pg';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  PORT = 3000,
  DATABASE_URL,
  ANTHROPIC_API_KEY,
  ANTHROPIC_MODEL = 'claude-sonnet-5-5',
  AI_DAILY_LIMIT = '150',
  SIGNUP_CODE = '',
  NODE_ENV = 'development',
  ANTHROPIC_BASE_URL = 'https://api.anthropic.com',
} = process.env;

if (!DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(1); }
if (!ANTHROPIC_API_KEY) console.warn('ANTHROPIC_API_KEY is not set — AI features will be unavailable and the app will use its built-in recipe library.');

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) || !/sslmode|render\.com/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
  max: 5,
});
const q = (text, params) => pool.query(text, params);

await q(`
  create table if not exists users (
    id text primary key,
    email text unique not null,
    pass text not null,
    created_at timestamptz default now()
  );
  create table if not exists sessions (
    token_hash text primary key,
    user_id text not null references users(id) on delete cascade,
    expires_at timestamptz not null
  );
  create table if not exists docs (
    user_id text not null references users(id) on delete cascade,
    k text not null,
    v jsonb not null,
    updated_at timestamptz default now(),
    primary key (user_id, k)
  );
  create table if not exists ai_usage (
    user_id text not null references users(id) on delete cascade,
    day date not null,
    calls int not null default 0,
    primary key (user_id, day)
  );
`);

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  });
  next();
});

/* ---------- auth helpers ---------- */
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, (e, k) => e ? rej(e) : res(k.toString('hex'))));
async function hashPass(pw) { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + await scrypt(pw, salt); }
async function checkPass(pw, stored) {
  const [salt, key] = String(stored).split(':');
  const got = await scrypt(pw, salt);
  return crypto.timingSafeEqual(Buffer.from(got, 'hex'), Buffer.from(key, 'hex'));
}
const COOKIE = 'nourish_session';
function readCookie(req) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}
async function newSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q(`insert into sessions(token_hash,user_id,expires_at) values($1,$2,now()+interval '60 days')`, [sha(token), userId]);
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: NODE_ENV === 'production', maxAge: 60 * 864e5, path: '/' });
}
async function auth(req, res, next) {
  const t = readCookie(req);
  if (!t) return res.status(401).json({ error: 'Not signed in' });
  const r = await q(`select u.id,u.email from sessions s join users u on u.id=s.user_id where s.token_hash=$1 and s.expires_at>now()`, [sha(t)]);
  if (!r.rows[0]) return res.status(401).json({ error: 'Session expired' });
  req.user = r.rows[0];
  next();
}
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// very small in-memory limiter for sign-in attempts
const attempts = new Map();
function limited(key, max = 10, windowMs = 15 * 60e3) {
  const now = Date.now();
  const a = (attempts.get(key) || []).filter(t => now - t < windowMs);
  a.push(now); attempts.set(key, a);
  return a.length > max;
}

/* ---------- auth routes ---------- */
const validEmail = e => typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length < 200;

app.post('/api/signup', wrap(async (req, res) => {
  if (limited('signup:' + req.ip, 10)) return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  const { email, password, code } = req.body || {};
  if (SIGNUP_CODE && code !== SIGNUP_CODE) return res.status(403).json({ error: 'That invite code is not right.' });
  if (!validEmail(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  const id = crypto.randomUUID();
  try { await q('insert into users(id,email,pass) values($1,$2,$3)', [id, email.toLowerCase().trim(), await hashPass(password)]); }
  catch (e) { if (e.code === '23505') return res.status(409).json({ error: 'An account with this email already exists. Sign in instead.' }); throw e; }
  await newSession(res, id);
  res.json({ id, email });
}));

app.post('/api/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  if (limited('login:' + req.ip, 15) || limited('login:' + String(email).toLowerCase(), 8)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const r = await q('select id,email,pass from users where email=$1', [String(email || '').toLowerCase().trim()]);
  const u = r.rows[0];
  if (!u || !(await checkPass(String(password || ''), u.pass))) return res.status(401).json({ error: 'Email or password is incorrect.' });
  await newSession(res, u.id);
  res.json({ id: u.id, email: u.email });
}));

app.post('/api/logout', wrap(async (req, res) => {
  const t = readCookie(req);
  if (t) await q('delete from sessions where token_hash=$1', [sha(t)]);
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
}));

app.get('/api/me', auth, (req, res) => res.json({ id: req.user.id, email: req.user.email, ai: !!ANTHROPIC_API_KEY, signupCode: !!SIGNUP_CODE }));
app.get('/api/config', (req, res) => res.json({ signupCode: !!SIGNUP_CODE, ai: !!ANTHROPIC_API_KEY }));

app.delete('/api/account', auth, wrap(async (req, res) => {
  await q('delete from users where id=$1', [req.user.id]);
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
}));

/* ---------- per-user documents ---------- */
const validKey = k => /^[a-z0-9-]{1,24}$/.test(k);
app.get('/api/docs', auth, wrap(async (req, res) => {
  const r = await q('select k,v from docs where user_id=$1', [req.user.id]);
  res.json(r.rows.map(x => Object.assign({}, x.v, { _k: x.k })));
}));
app.put('/api/docs/:k', auth, wrap(async (req, res) => {
  const k = req.params.k;
  if (!validKey(k)) return res.status(400).json({ error: 'Bad key' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return res.status(400).json({ error: 'Bad body' });
  const n = await q('select count(*)::int c from docs where user_id=$1', [req.user.id]);
  if (n.rows[0].c > 200) return res.status(413).json({ error: 'Storage limit reached' });
  await q(`insert into docs(user_id,k,v,updated_at) values($1,$2,$3,now())
           on conflict(user_id,k) do update set v=excluded.v, updated_at=now()`, [req.user.id, k, req.body]);
  res.json({ ok: true });
}));
app.delete('/api/docs/:k', auth, wrap(async (req, res) => {
  await q('delete from docs where user_id=$1 and k=$2', [req.user.id, req.params.k]);
  res.json({ ok: true });
}));

/* ---------- AI proxy ---------- */
async function countAi(userId) {
  const r = await q(`insert into ai_usage(user_id,day,calls) values($1,current_date,1)
                     on conflict(user_id,day) do update set calls=ai_usage.calls+1 returning calls`, [userId]);
  return r.rows[0].calls > Number(AI_DAILY_LIMIT);
}
async function anthropic(body) {
  const r = await fetch(ANTHROPIC_BASE_URL + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(Object.assign({ model: ANTHROPIC_MODEL }, body)),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data?.error?.message || 'AI request failed');
    err.status = r.status === 429 || r.status === 529 ? 429 : 502;
    throw err;
  }
  return data;
}
function cleanMessages(m) {
  if (!Array.isArray(m) || !m.length || m.length > 40) return null;
  return m.map(x => ({ role: x.role === 'assistant' ? 'assistant' : 'user', content: x.content }));
}
function aiGuard(req, res) {
  if (!ANTHROPIC_API_KEY) { res.status(503).json({ code: 'not_granted', error: 'AI is not configured on this server.' }); return false; }
  return true;
}

// Ask for JSON; returns the parsed value.
app.post('/api/ai/json', auth, wrap(async (req, res) => {
  if (!aiGuard(req, res)) return;
  if (await countAi(req.user.id)) return res.status(429).json({ code: 'rate_limited', error: 'Daily AI limit reached.' });
  const prompt = String(req.body?.prompt || '').slice(0, 30000);
  if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
  const data = await anthropic({
    max_tokens: 12000,
    system: 'You reply with a single valid JSON value and nothing else: no prose, no markdown fences.',
    messages: [{ role: 'user', content: prompt }],
  });
  const text = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  const s = text.indexOf('{'), e = text.lastIndexOf('}');
  try { res.json({ value: JSON.parse(text.slice(s, e + 1)) }); }
  catch { res.status(502).json({ error: 'The AI answer was not valid JSON.' }); }
}));

// Plain message call (supports tools). The browser runs tool calls and sends results back.
app.post('/api/ai/messages', auth, wrap(async (req, res) => {
  if (!aiGuard(req, res)) return;
  if (await countAi(req.user.id)) return res.status(429).json({ code: 'rate_limited', error: 'Daily AI limit reached.' });
  const messages = cleanMessages(req.body?.messages);
  if (!messages) return res.status(400).json({ error: 'Bad messages' });
  const tools = Array.isArray(req.body?.tools) ? req.body.tools.slice(0, 8).map(t => ({ name: String(t.name), description: String(t.description || ''), input_schema: t.input_schema || { type: 'object' } })) : undefined;
  const data = await anthropic({ max_tokens: 4000, messages, ...(tools?.length ? { tools } : {}) });
  res.json({ content: data.content, stop_reason: data.stop_reason });
}));

/* ---------- static app ---------- */
const dir = path.dirname(fileURLToPath(import.meta.url));
app.get('/healthz', (req, res) => res.send('ok'));
app.use(express.static(path.join(dir, 'public'), { maxAge: '5m' }));
app.get(/.*/, (req, res) => res.sendFile(path.join(dir, 'public', 'index.html')));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ code: err.status === 429 ? 'rate_limited' : 'error', error: err.status ? err.message : 'Server error' });
});

app.listen(PORT, () => console.log('Nourish running on port ' + PORT));
