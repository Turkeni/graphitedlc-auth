/**
 * GraphiteDLC Auth Server
 * Роли + аватары на сервере
 *
 * Env: JWT_SECRET, CREATOR_LOGINS, STAZHER_LOGINS, BETA_LOGINS
 *      PUBLIC_URL — публичный URL сервера (для абсолютных ссылок на аватар)
 *      DONATEPAY_API_KEY — секретный ключ DonatePay, только на Railway
 *      DONATEPAY_URL — ссылка на вашу страницу оплаты DonatePay
 */

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const { createHash, randomUUID } = require('crypto');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { gunzipSync } = require('node:zlib');

const PORT = Number(process.env.PORT) || 8787;
const JWT_SECRET = process.env.JWT_SECRET || '';
if (Buffer.byteLength(JWT_SECRET, 'utf8') < 32 || JWT_SECRET.startsWith('CHANGE_ME_')) {
  throw new Error('Set JWT_SECRET to a random secret of at least 32 bytes.');
}
const TURNSTILE_SECRET = String(process.env.TURNSTILE_SECRET || '').trim();
const SITE_ORIGINS = parseList(process.env.SITE_ORIGINS).map(value => {
  const origin = new URL(value);
  if (!['https:', 'http:'].includes(origin.protocol) || origin.origin !== value) {
    throw new Error('SITE_ORIGINS entries must be origins without paths or trailing slashes.');
  }
  return origin.origin;
});
if (TURNSTILE_SECRET && !SITE_ORIGINS.some(origin => origin.startsWith('https://'))) {
  throw new Error('Set the HTTPS site origin in SITE_ORIGINS when using Turnstile.');
}
const TURNSTILE_HOSTNAMES = new Set(SITE_ORIGINS.filter(origin => origin.startsWith('https://'))
  .map(origin => new URL(origin).hostname));
const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS || 0);
if (!Number.isSafeInteger(TRUST_PROXY_HOPS) || TRUST_PROXY_HOPS < 0 || TRUST_PROXY_HOPS > 5) {
  throw new Error('TRUST_PROXY_HOPS must be an integer from 0 to 5.');
}
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/$/, '');
const DONATEPAY_API_KEY = String(process.env.DONATEPAY_API_KEY || '').trim();
const DONATEPAY_URL = String(process.env.DONATEPAY_URL || '').trim();
const BETA_PRICE = 99;
const ORDER_TTL_MS = 24 * 60 * 60 * 1000;
const DONATEPAY_API_BASE = 'https://donatepay.ru/api/v2';

function parseList(envVal) {
  return String(envVal || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
}

const CREATOR_LOGINS = parseList(process.env.CREATOR_LOGINS);
const STAZHER_LOGINS = parseList(process.env.STAZHER_LOGINS);
const BETA_LOGINS = parseList(process.env.BETA_LOGINS);

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR, { recursive: true });
if (!fs.existsSync(USERS_FILE)) {
  const importValue = process.env.GRAPHITE_USERS_IMPORT;
  if (importValue) {
    const users = JSON.parse(gunzipSync(Buffer.from(importValue, 'base64'), { maxOutputLength: 16 * 1024 * 1024 }).toString('utf8'));
    if (!Array.isArray(users) || users.length === 0 || users.some(user => !user || typeof user.login !== 'string' || typeof user.passwordHash !== 'string')) {
      throw new Error('Invalid user database import.');
    }
    saveUsers(users);
  } else if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    throw new Error('User database is missing on the Railway volume.');
  } else {
    fs.writeFileSync(USERS_FILE, '[]', 'utf8');
  }
}
if (!fs.existsSync(ORDERS_FILE)) fs.writeFileSync(ORDERS_FILE, '[]', 'utf8');

function loadUsers() {
  return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
}

function saveList(file, entries) {
  const temporary = file + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(entries, null, 2), 'utf8');
  fs.renameSync(temporary, file);
}

function saveUsers(users) {
  saveList(USERS_FILE, users);
}

function loadOrders() {
  return JSON.parse(fs.readFileSync(ORDERS_FILE, 'utf8'));
}

function saveOrders(orders) {
  saveList(ORDERS_FILE, orders);
}

function makeOrderCode() {
  return 'GDLC-' + randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase();
}

function findValuesDeep(value, keys = [], out = {}) {
  if (!value || typeof value !== 'object') return out;
  for (const [k, v] of Object.entries(value)) {
    const key = String(k).toLowerCase();
    if (['id', 'amount', 'sum', 'value', 'message', 'text', 'comment', 'donation', 'donate'].includes(key)) {
      if (out[key] === undefined) out[key] = v;
    }
    if (v && typeof v === 'object') findValuesDeep(v, keys.concat(k), out);
  }
  return out;
}

function transactionList(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['data', 'transactions', 'items', 'results']) {
    if (Array.isArray(payload[key])) return payload[key];
    if (payload[key] && typeof payload[key] === 'object') {
      const nested = transactionList(payload[key]);
      if (nested.length) return nested;
    }
  }
  return [];
}

function normalizeAmount(v) {
  if (typeof v === 'number') return v;
  const n = Number(String(v ?? '').replace(',', '.').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : NaN;
}

function transactionInfo(tx) {
  const x = findValuesDeep(tx);
  const amountCandidates = [x.amount, x.sum, x.value];
  const messageCandidates = [x.message, x.text, x.comment];
  const amount = amountCandidates.map(normalizeAmount).find(Number.isFinite);
  const message = messageCandidates.find(v => typeof v === 'string') || '';
  const id = x.id != null ? String(x.id) : JSON.stringify(tx);
  return { id, amount, message, raw: tx };
}

async function donatePayTransactions() {
  if (!DONATEPAY_API_KEY) throw new Error('Не задан DONATEPAY_API_KEY');
  const url = new URL(DONATEPAY_API_BASE + '/transactions');
  url.searchParams.set('access_token', DONATEPAY_API_KEY);
  const response = await fetch(url, {
    headers: { Authorization: 'Bearer ' + DONATEPAY_API_KEY, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch { throw new Error('DonatePay вернул не JSON: HTTP ' + response.status); }
  if (!response.ok) throw new Error('DonatePay HTTP ' + response.status + ': ' + JSON.stringify(payload).slice(0, 500));
  return transactionList(payload);
}

function publicOrder(order) {
  return { id: order.id, code: order.code, amount: order.amount, status: order.status, createdAt: order.createdAt, paidAt: order.paidAt || null, donatePayUrl: DONATEPAY_URL || null };
}

let transactionLookup;
let nextTransactionLookup = 0;

async function tryCompleteOrders() {
  if (transactionLookup) return transactionLookup;
  if (Date.now() < nextTransactionLookup || !DONATEPAY_API_KEY) return;
  nextTransactionLookup = Date.now() + 10000;
  transactionLookup = (async () => {
    const transactions = (await donatePayTransactions()).map(transactionInfo);
    const orders = loadOrders();
    const users = loadUsers();
    const usedTransactions = new Set(orders.map(order => order.transactionId).filter(Boolean));
    const now = Date.now();
    let changed = false;
    let usersChanged = false;
    for (const order of orders) {
      if (order.status !== 'pending') continue;
      if (now - Date.parse(order.createdAt) > ORDER_TTL_MS) {
        order.status = 'expired';
        changed = true;
        continue;
      }
      const transaction = transactions.find(tx => tx.amount === order.amount
        && !usedTransactions.has(tx.id)
        && tx.message.toUpperCase().split(/[^A-Z0-9-]+/).includes(order.code.toUpperCase()));
      if (!transaction) continue;
      const user = users.find(candidate => candidate.id === order.userId);
      if (!user) continue;
      if (user.group === 'Игрок') {
        user.group = 'Бета тестер';
        usersChanged = true;
      }
      order.status = 'paid';
      order.transactionId = transaction.id;
      order.paidAt = new Date(now).toISOString();
      usedTransactions.add(transaction.id);
      changed = true;
    }
    if (usersChanged) saveUsers(users);
    if (changed) saveOrders(orders);
  })().catch(error => {
    console.error('DonatePay check failed:', error.message);
  }).finally(() => {
    transactionLookup = null;
  });
  return transactionLookup;
}

function isValidLogin(login) {
  return typeof login === 'string' && /^[A-Za-z0-9_]{3,16}$/.test(login);
}

function isValidPassword(password) {
  return typeof password === 'string' && password.length >= 6 && password.length <= 64;
}

function resolveGroup(login, existingGroup) {
  const key = String(login).toLowerCase();
  if (CREATOR_LOGINS.includes(key)) return 'Создатель';
  if (STAZHER_LOGINS.includes(key)) return 'Стажер';
  if (BETA_LOGINS.includes(key)) return 'Бета тестер';
  if (['Создатель', 'Стажер', 'Бета тестер', 'Игрок'].includes(existingGroup)) {
    return existingGroup;
  }
  return 'Игрок';
}

function publicUser(user) {
  const avatar = typeof user.avatarFile === 'string'
    && /^[A-Za-z0-9_-]+\.(?:png|jpg|webp|gif)$/.test(user.avatarFile)
    ? '/avatars/' + user.avatarFile : null;
  return {
    id: user.id,
    login: user.login,
    group: resolveGroup(user.login, user.group),
    avatarUrl: avatar && PUBLIC_URL ? PUBLIC_URL + avatar : avatar,
    createdAt: user.createdAt
  };
}

function authMiddleware(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return res.status(401).json({ ok: false, error: 'Нет токена' });
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    const users = loadUsers();
    const user = users.find(u => u.id === payload.sub);
    if (!user) return res.status(401).json({ ok: false, error: 'Пользователь не найден' });
    req.user = user;
    req.users = users;
    next();
  } catch {
    return res.status(401).json({ ok: false, error: 'Сессия истекла, войдите снова' });
  }
}

function rateLimit(max, windowMs, keyFor = req => req.ip) {
  const counters = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of counters) if (entry.until <= now) counters.delete(key);
  }, windowMs);
  cleanup.unref();
  return (req, res, next) => {
    const key = keyFor(req);
    const now = Date.now();
    let entry = counters.get(key);
    if (!entry || entry.until <= now) {
      if (!entry && counters.size >= 50000) {
        return res.status(503).json({ ok: false, error: 'Сервер перегружен' });
      }
      entry = { count: 0, until: now + windowMs };
      counters.set(key, entry);
    }
    if (++entry.count > max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.until - now) / 1000))));
      return res.status(429).json({ ok: false, error: 'Слишком много запросов. Попробуйте позже.' });
    }
    next();
  };
}

const registrationTokens = new Map();
if (TURNSTILE_SECRET) {
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, expires] of registrationTokens) if (expires <= now) registrationTokens.delete(key);
  }, 60_000);
  cleanup.unref();
}

async function verifyRegistration(req, res, next) {
  if (!TURNSTILE_SECRET) return next();
  const token = req.body?.turnstileToken;
  if (typeof token !== 'string' || !token || token.length > 2048) {
    return res.status(403).json({ ok: false, error: 'Для регистрации пройдите проверку на сайте.' });
  }
  const key = createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  if ((registrationTokens.get(key) || 0) > now) {
    return res.status(403).json({ ok: false, error: 'Проверка уже использована. Повторите её.' });
  }
  if (registrationTokens.size >= 50000 && !registrationTokens.has(key)) {
    return res.status(503).json({ ok: false, error: 'Проверка временно недоступна.' });
  }
  registrationTokens.set(key, now + 300_000);
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: token }),
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('Turnstile HTTP ' + response.status);
    const result = await response.json();
    if (result.success !== true || result.action !== 'register' || !TURNSTILE_HOSTNAMES.has(result.hostname)) {
      return res.status(403).json({ ok: false, error: 'Проверка истекла или не пройдена. Повторите её.' });
    }
    next();
  } catch (error) {
    console.error('Turnstile verification failed:', error.message);
    res.status(503).json({ ok: false, error: 'Проверка временно недоступна.' });
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', TRUST_PROXY_HOPS);
app.use((_req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
app.use(cors({
  origin: (origin, done) => done(null, typeof origin === 'string' && SITE_ORIGINS.includes(origin))
}));
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use('/api/register', rateLimit(5, 15 * 60_000));
app.use('/api/login', rateLimit(30, 15 * 60_000));
app.use('/api/avatar', rateLimit(20, 60_000));
app.use('/api/orders', rateLimit(30, 60_000));

const authJson = express.json({ limit: '8kb' });
app.use('/avatars', express.static(AVATAR_DIR, { maxAge: '5m', index: false, redirect: false }));
const signToken = user => jwt.sign({ sub: user.id, login: user.login }, JWT_SECRET,
  { algorithm: 'HS256', expiresIn: '30d' });

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'GraphiteDLC Auth', version: '1.4.0' });
});

app.get('/health', (_req, res) => res.json({ ok: true }));

app.post('/api/register', authJson, verifyRegistration, async (req, res) => {
  try {
    const login = typeof req.body?.login === 'string' ? req.body.login.trim() : '';
    const password = req.body?.password;

    if (!isValidLogin(login)) {
      return res.status(400).json({ ok: false, error: 'Логин: 3–16 символов (латиница, цифры, _)' });
    }
    if (!isValidPassword(password) || Buffer.byteLength(password) > 72) {
      return res.status(400).json({ ok: false, error: 'Пароль: минимум 6 символов' });
    }

    const key = login.toLowerCase();
    const unavailable = users => users.some(u => u.login.toLowerCase() === key)
      || CREATOR_LOGINS.includes(key) || STAZHER_LOGINS.includes(key) || BETA_LOGINS.includes(key);
    if (unavailable(loadUsers())) {
      return res.status(409).json({ ok: false, error: 'Логин недоступен' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const users = loadUsers();
    if (unavailable(users)) return res.status(409).json({ ok: false, error: 'Логин недоступен' });
    const user = {
      id: randomUUID(),
      login,
      passwordHash,
      group: 'Игрок',
      avatarFile: null,
      createdAt: new Date().toISOString()
    };
    users.push(user);
    saveUsers(users);

    const token = signToken(user);
    return res.json({ ok: true, token, user: publicUser(user) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, error: 'Ошибка сервера' });
  }
});

const loginAccountLimit = rateLimit(10, 15 * 60_000, req =>
  req.ip + '|' + (typeof req.body?.login === 'string' ? req.body.login.trim().toLowerCase().slice(0, 16) : ''));
const dummyPasswordHash = bcrypt.hashSync(randomUUID(), 10);
app.post('/api/login', authJson, loginAccountLimit, async (req, res) => {
  try {
    const login = typeof req.body?.login === 'string' ? req.body.login.trim() : '';
    const password = req.body?.password;

    if (!isValidLogin(login) || !isValidPassword(password)) {
      return res.status(400).json({ ok: false, error: 'Введите логин и пароль' });
    }

    const users = loadUsers();
    const user = users.find(u => u.login.toLowerCase() === login.toLowerCase());
    const match = await bcrypt.compare(password, user?.passwordHash || dummyPasswordHash);
    if (!user || !match) {
      return res.status(401).json({ ok: false, error: 'Неверный логин или пароль' });
    }

    const token = signToken(user);
    return res.json({ ok: true, token, user: publicUser(user) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, error: 'Ошибка сервера' });
  }
});

app.get('/api/me', authMiddleware, (req, res) => {
  return res.json({ ok: true, user: publicUser(req.user) });
});

app.post('/api/orders', authMiddleware, (req, res) => {
  try {
    if (!DONATEPAY_URL) return res.status(503).json({ ok: false, error: 'На сервере не задан DONATEPAY_URL' });
    const orders = loadOrders();
    const existing = orders.find(o => o.userId === req.user.id && o.status === 'pending' && Date.now() - new Date(o.createdAt).getTime() < ORDER_TTL_MS);
    if (existing) return res.json({ ok: true, order: publicOrder(existing) });
    const order = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8), userId: req.user.id, login: req.user.login, code: makeOrderCode(), amount: BETA_PRICE, status: 'pending', createdAt: new Date().toISOString(), transactionId: null, paidAt: null };
    orders.push(order);
    saveOrders(orders);
    return res.json({ ok: true, order: publicOrder(order) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, error: 'Не удалось создать заказ' });
  }
});

app.get('/api/orders/:id', authMiddleware, async (req, res) => {
  try {
    const ownsOrder = order => order.id === req.params.id && order.userId === req.user.id;
    let order = loadOrders().find(ownsOrder);
    if (!order) return res.status(404).json({ ok: false, error: 'Заказ не найден' });
    if (order.status === 'pending') {
      await tryCompleteOrders();
      order = loadOrders().find(ownsOrder) || order;
    }
    const users = loadUsers();
    const user = users.find(u => u.id === req.user.id) || req.user;
    return res.json({ ok: true, order: publicOrder(order), user: publicUser(user) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, error: 'Не удалось проверить оплату' });
  }
});


/**
 * Загрузка аватара (base64 data URL)
 * POST /api/avatar  Authorization: Bearer <token>
 * body: { image: "data:image/png;base64,...." }
 */
function isImageSignature(buffer, extension) {
  if (extension === 'png') return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (extension === 'jpg') return buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255;
  if (extension === 'gif') return ['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6));
  return extension === 'webp' && buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WEBP';
}

app.post('/api/avatar', authMiddleware, express.json({ limit: '2050kb' }), (req, res) => {
  try {
    const image = String(req.body?.image || '');
    const match = image.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i);
    if (!match) {
      return res.status(400).json({ ok: false, error: 'Нужна картинка в формате data URL (png/jpg/webp)' });
    }

    const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length > 1.5 * 1024 * 1024) {
      return res.status(400).json({ ok: false, error: 'Максимум 1.5 МБ' });
    }
    if (!isImageSignature(buf, ext)) {
      return res.status(400).json({ ok: false, error: 'Содержимое не соответствует формату изображения' });
    }

    const previous = req.user.avatarFile;
    const fileName = randomUUID() + '.' + ext;
    fs.writeFileSync(path.join(AVATAR_DIR, fileName), buf, { flag: 'wx' });

    const users = req.users;
    const u = users.find(x => x.id === req.user.id);
    if (u) {
      u.avatarFile = fileName;
      saveUsers(users);
      req.user = u;
    }

    removeAvatar(previous);
    return res.json({ ok: true, user: publicUser(req.user) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, error: 'Не удалось сохранить аватар' });
  }
});

/** Удалить аватар */
app.delete('/api/avatar', authMiddleware, (req, res) => {
  try {
    const previous = req.user.avatarFile;
    const users = req.users;
    const u = users.find(x => x.id === req.user.id);
    if (u) {
      u.avatarFile = null;
      saveUsers(users);
      req.user = u;
    }
    removeAvatar(previous);
    return res.json({ ok: true, user: publicUser(req.user) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, error: 'Ошибка сервера' });
  }
});

function removeAvatar(file) {
  if (typeof file !== 'string' || !/^[A-Za-z0-9_-]+\.(?:png|jpg|webp|gif)$/.test(file)) return;
  fs.rmSync(path.join(AVATAR_DIR, file), { force: true });
}

app.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.status === 400 || error.status === 413) {
    return res.status(error.status).json({ ok: false, error: error.status === 413 ? 'Запрос слишком большой' : 'Некорректный JSON' });
  }
  console.error(error);
  res.status(500).json({ ok: false, error: 'Ошибка сервера' });
});

app.listen(PORT, () => {
  console.log(`GraphiteDLC Auth listening on port ${PORT}`);
  console.log('Creators:', CREATOR_LOGINS.join(', ') || '(none)');
  console.log('Stazhery:', STAZHER_LOGINS.join(', ') || '(none)');
  console.log('Beta:', BETA_LOGINS.join(', ') || '(none)');
  console.log('DonatePay:', DONATEPAY_API_KEY ? 'API key set' : 'API key NOT set', DONATEPAY_URL ? 'payment URL set' : 'payment URL NOT set');
});
