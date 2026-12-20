const express = require('express');
const compression = require('compression');
const {
  S3Client,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsCommand,
  DeleteObjectCommand,
  CopyObjectCommand,
  NoSuchKey
} = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const path = require('path');
const crypto = require('crypto');
const Busboy = require('busboy');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');
const fs = require('fs');
const { pipeline } = require('stream/promises');

// ── App Initialisation ──
const app = express();
app.disable('x-powered-by');
app.use(morgan('dev'));
app.use(compression());
app.use(express.json({ limit: '1mb' }));

// ── Config from environment ──
const R2_ENDPOINT = process.env.R2_ENDPOINT;
const R2_ACCESS_KEY = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET = process.env.R2_BUCKET_NAME || 'bndrllc-store-images';
const configuredMaxFileSizeMb = Number(process.env.MAX_FILE_SIZE_MB || 5000);
if (!Number.isSafeInteger(configuredMaxFileSizeMb) || configuredMaxFileSizeMb < 1 || configuredMaxFileSizeMb > 5000) {
  throw new Error('MAX_FILE_SIZE_MB must be an integer from 1 to 5000.');
}
const MAX_FILE_SIZE = configuredMaxFileSizeMb * 1024 * 1024;
const MAX_FILES_PER_UPLOAD = 20;
const ALLOWED_MIMES = /^(image\/(jpeg|png|gif|webp)|video\/(mp4|webm|ogg|quicktime|x-msvideo)|application\/(pdf|zip|x-zip-compressed))$/i;
const ACCESS_PASSWORD = process.env.ACCESS_PASSWORD;
let PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL;
const sessions = new Map();
const uploadRequests = new Map();
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const LIST_CACHE_TTL_MS = 5000;
const LIST_SNAPSHOT_TTL_MS = 60 * 1000;
const LIST_SNAPSHOT_LIMIT = 32;
const LIST_MAX_KEYS = 1000;
const LIST_PAGE_SIZE = 50;
const LIST_SORTS = new Set(['date-desc', 'date-asc', 'name-asc', 'name-desc', 'size-desc', 'size-asc']);
const CURSOR_SECRET = crypto.randomBytes(32);
let objectInventory = null;
let objectInventoryPromise = null;
let objectInventoryExpiresAt = 0;
let objectInventoryVersion = 0;
let lastMutationTime = Date.now();
const recentMutationTimes = new Map();
const sortedViews = new Map();
const listSnapshots = new Map();

if (PUBLIC_BASE_URL) {
  let parsedBaseUrl;
  try { parsedBaseUrl = new URL(PUBLIC_BASE_URL); } catch { throw new Error('PUBLIC_BASE_URL must be a valid absolute URL.'); }
  if (!['http:', 'https:'].includes(parsedBaseUrl.protocol) || parsedBaseUrl.pathname !== '/' || parsedBaseUrl.search || parsedBaseUrl.hash || parsedBaseUrl.username || parsedBaseUrl.password) {
    throw new Error('PUBLIC_BASE_URL must be an http(s) origin without credentials, a path, query, or fragment.');
  }
  PUBLIC_BASE_URL = parsedBaseUrl.origin;
}

if (R2_ENDPOINT) {
  let endpoint;
  try { endpoint = new URL(R2_ENDPOINT); } catch { throw new Error('R2_ENDPOINT must be a valid absolute URL.'); }
  const localHttp = endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') {
    throw new Error('R2_ENDPOINT must be an origin without credentials, a path, query, or fragment.');
  }
  if (endpoint.protocol !== 'https:' && !localHttp) throw new Error('R2_ENDPOINT must use HTTPS (HTTP is allowed for a local emulator).');
}

if (!R2_ENDPOINT || !R2_ACCESS_KEY || !R2_SECRET_KEY) {
  console.error('CRITICAL: Missing R2 credentials in environment variables.');
  process.exit(1);
}
if (!ACCESS_PASSWORD) console.warn('WARNING: ACCESS_PASSWORD is unset; all management endpoints are open.');

const s3 = new S3Client({
  region: 'auto',
  endpoint: R2_ENDPOINT,
  credentials: {
    accessKeyId: R2_ACCESS_KEY,
    secretAccessKey: R2_SECRET_KEY,
  },
  forcePathStyle: true,
});

// ── Security: Helmet & CSP ──
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
}));

app.use(cookieParser());

// ── Rate Limiting ──
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'Too many requests, please try again later.' }),
});

const uploadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 50,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'Upload limit reached. Please wait.' }),
});

const actionLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 100,
  handler: (_req, res) => res.status(429).json({ success: false, error: 'Too many actions. Please wait.' }),
});

// ── Helpers ──
function secureCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function guessMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const map = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.ogg': 'video/ogg',
    '.mov': 'video/quicktime',
    '.avi': 'video/x-msvideo',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
  };
  return map[ext] || 'application/octet-stream';
}

function getPublicUrl(req, key) {
  const origin = PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
  return `${origin.replace(/\/$/, '')}/files/${encodeURIComponent(key)}`;
}

function isValidObjectKey(key) {
  if (typeof key !== 'string' || key.length === 0 || key.includes('\0') || Buffer.byteLength(key, 'utf8') > 1024) return false;
  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = key.charCodeAt(++index);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
    } else if (code >= 0xDC00 && code <= 0xDFFF) return false;
  }
  return true;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareFiles(sort) {
  return (left, right) => {
    const keyOrder = compareText(left.key, right.key);
    if (sort === 'name-asc') return keyOrder;
    if (sort === 'name-desc') return -keyOrder;
    if (sort === 'size-asc' && left.size !== right.size) return left.size - right.size;
    if (sort === 'size-desc' && left.size !== right.size) return right.size - left.size;
    const leftTime = Date.parse(left.lastModified) || 0;
    const rightTime = Date.parse(right.lastModified) || 0;
    if (sort === 'date-asc' && leftTime !== rightTime) return leftTime - rightTime;
    if (sort !== 'date-asc' && sort !== 'size-asc' && sort !== 'size-desc' && leftTime !== rightTime) return rightTime - leftTime;
    if (sort === 'size-desc' || sort === 'size-asc') return keyOrder;
    return keyOrder;
  };
}

function markRecentMutation(key) {
  lastMutationTime = Math.max(Date.now(), lastMutationTime + 1);
  recentMutationTimes.set(key, lastMutationTime);
  if (recentMutationTimes.size > 10000) {
    const oldest = [...recentMutationTimes.entries()].sort((a, b) => a[1] - b[1]).slice(0, 1000);
    for (const [oldKey] of oldest) recentMutationTimes.delete(oldKey);
  }
  return lastMutationTime;
}

function invalidateObjectInventory() {
  objectInventoryVersion++;
  objectInventoryExpiresAt = 0;
  sortedViews.clear();
}

function updateCachedObject(key, size, modifiedAt = markRecentMutation(key)) {
  if (!objectInventory) {
    invalidateObjectInventory();
    return;
  }
  objectInventoryVersion++;
  const record = { key, size, lastModified: new Date(modifiedAt).toISOString() };
  objectInventory = objectInventory.filter(file => file.key !== key).concat(record);
  objectInventoryExpiresAt = Date.now() + LIST_CACHE_TTL_MS;
  sortedViews.clear();
}

function removeCachedObject(key) {
  recentMutationTimes.delete(key);
  if (!objectInventory) {
    invalidateObjectInventory();
    return;
  }
  objectInventoryVersion++;
  objectInventory = objectInventory.filter(file => file.key !== key);
  objectInventoryExpiresAt = Date.now() + LIST_CACHE_TTL_MS;
  sortedViews.clear();
}

async function loadObjectInventory() {
  const now = Date.now();
  if (objectInventory && objectInventoryExpiresAt > now) return { files: objectInventory, cacheHit: true, version: objectInventoryVersion };
  if (objectInventoryPromise) return objectInventoryPromise;
  const version = objectInventoryVersion;
  objectInventoryPromise = (async () => {
    const files = [];
    let marker;
    const seenMarkers = new Set();
    do {
      const page = await s3.send(new ListObjectsCommand({
        Bucket: R2_BUCKET,
        MaxKeys: LIST_MAX_KEYS,
        Marker: marker,
      }));
      const contents = page.Contents || [];
      for (const object of contents) {
        if (!object.Key) continue;
        const modified = recentMutationTimes.get(object.Key) || object.LastModified?.getTime() || 0;
        files.push({ key: object.Key, size: object.Size || 0, lastModified: new Date(modified).toISOString() });
      }
      if (page.IsTruncated) {
        const nextMarker = page.NextMarker || contents.at(-1)?.Key;
        if (!nextMarker || nextMarker === marker || seenMarkers.has(nextMarker)) {
          throw new Error('Storage omitted or repeated its next listing marker.');
        }
        marker = nextMarker;
        seenMarkers.add(marker);
      } else {
        marker = undefined;
      }
    } while (marker);

    if (version === objectInventoryVersion) {
      const liveKeys = new Set(files.map(file => file.key));
      for (const key of recentMutationTimes.keys()) if (!liveKeys.has(key)) recentMutationTimes.delete(key);
      objectInventory = files;
      objectInventoryExpiresAt = Date.now() + LIST_CACHE_TTL_MS;
      sortedViews.clear();
    }
    return { files: objectInventory || files, cacheHit: false, version };
  })().finally(() => { objectInventoryPromise = null; });
  return objectInventoryPromise;
}

async function getSortedView(sort, query) {
  const viewKey = `${sort}\0${query}`;
  const cached = sortedViews.get(viewKey);
  if (cached && cached.version === objectInventoryVersion && objectInventory && objectInventoryExpiresAt > Date.now()) {
    return { files: cached.files, cacheHit: true };
  }
  const inventory = await loadObjectInventory();
  if (inventory.version !== objectInventoryVersion) return getSortedView(sort, query);
  const normalizedQuery = query.toLowerCase();
  const files = inventory.files.filter(file => !normalizedQuery || file.key.toLowerCase().includes(normalizedQuery));
  files.sort(compareFiles(sort));
  sortedViews.set(viewKey, { files, version: objectInventoryVersion });
  if (sortedViews.size > 32) sortedViews.delete(sortedViews.keys().next().value);
  return { files, cacheHit: inventory.cacheHit };
}

function encodeListCursor(snapshotId, offset, sort, query, limit) {
  const payload = Buffer.from(JSON.stringify({ snapshotId, offset, sort, query, limit })).toString('base64url');
  const signature = crypto.createHmac('sha256', CURSOR_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function decodeListCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length > 2048) return null;
  const [payload, signature, extra] = cursor.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', CURSOR_SECRET).update(payload).digest();
  let supplied;
  try { supplied = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
}

function pruneListSnapshots() {
  const now = Date.now();
  for (const [id, snapshot] of listSnapshots) if (snapshot.expiresAt <= now) listSnapshots.delete(id);
  while (listSnapshots.size >= LIST_SNAPSHOT_LIMIT) listSnapshots.delete(listSnapshots.keys().next().value);
}

function generateCSRFToken() {
  return crypto.randomBytes(32).toString('hex');
}

// ── CSRF Protection ──
function csrfProtection(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const cookieToken = req.cookies?.csrf_token;
  const headerToken = req.headers['x-csrf-token'];
  if (!cookieToken || !headerToken || !secureCompare(cookieToken, headerToken)) {
    return res.status(403).json({ error: 'Invalid CSRF token' });
  }
  next();
}

// ── Authentication Middleware ──
function authMiddleware(req, res, next) {
  if (!ACCESS_PASSWORD) return next();
  if (req.method === 'GET' && (req.path === '/' || req.path === '/health')) return next();

  const token = req.cookies?.auth_token;
  const session = token && sessions.get(token);
  if (session && session.expiresAt > Date.now()) return next();
  if (token) sessions.delete(token);

  // Uploaded files are intentionally public so generated links can be embedded elsewhere.
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.path.startsWith('/files/')) return next();
  return res.status(401).json({ error: 'Unauthorized' });
}

// ── Serve index.html with nonce-based CSP ──
function serveIndexWithCSP(req, res) {
  if (!ACCESS_PASSWORD && !req.cookies?.csrf_token) {
    res.cookie('csrf_token', generateCSRFToken(), {
      httpOnly: false,
      sameSite: 'strict',
      secure: req.secure || process.env.NODE_ENV === 'production',
      path: '/',
    });
  }
  const nonce = crypto.randomBytes(16).toString('base64');
  const htmlPath = path.join(__dirname, 'public', 'index.html');
  let html;
  try {
    const resolvedPath = fs.existsSync(htmlPath) ? htmlPath : path.join(__dirname, 'index.html');
    html = fs.readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    console.error('Failed to read index.html:', err);
    return res.status(500).send('Internal Server Error');
  }
  html = html.replace(/NONCE_PLACEHOLDER/g, nonce);
  res.set(
    'Content-Security-Policy',
    `default-src 'self'; ` +
    `script-src 'nonce-${nonce}' 'strict-dynamic'; ` +
    `style-src 'nonce-${nonce}'; ` +
    `style-src-attr 'unsafe-inline'; ` +
    `img-src 'self' data: blob: https:; ` +
    `media-src 'self' blob: https:; ` +
    `connect-src 'self'; ` +
    `object-src 'none'; ` +
    `frame-ancestors 'none'; ` +
    `base-uri 'self'; ` +
    `form-action 'self';`
  );
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.send(html);
}

// ── Login (no CSRF needed) ──
app.post('/login', authLimiter, (req, res) => {
  if (!ACCESS_PASSWORD) {
    const csrfToken = generateCSRFToken();
    const secure = req.secure || process.env.NODE_ENV === 'production';
    res.cookie('csrf_token', csrfToken, {
      httpOnly: false,
      sameSite: 'strict',
      secure,
      path: '/',
    });
    return res.json({ success: true, message: 'No password set.', csrfToken });
  }
  
  const { password } = req.body;
  if (secureCompare(password, ACCESS_PASSWORD)) {
    const now = Date.now();
    for (const [sessionToken, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(sessionToken);
    }
    if (sessions.size >= 10000) return res.status(503).json({ success: false, error: 'Session capacity reached. Try again later.' });
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = now + 30 * 24 * 60 * 60 * 1000;
    sessions.set(token, { expiresAt });
    const secure = req.secure || process.env.NODE_ENV === 'production';
    res.cookie('auth_token', token, {
      httpOnly: true,
      sameSite: 'strict',
      secure,
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });
    const csrfToken = generateCSRFToken();
    res.cookie('csrf_token', csrfToken, {
      httpOnly: false,
      sameSite: 'strict',
      secure,
      maxAge: 30 * 24 * 60 * 60 * 1000,
      path: '/',
    });
    return res.json({ success: true, csrfToken });
  }
  res.status(401).json({ success: false, error: 'Incorrect credentials.' });
});

app.use(authMiddleware);
app.use(csrfProtection);

// ── Logout ──
app.post('/logout', (req, res) => {
  if (req.cookies?.auth_token) sessions.delete(req.cookies.auth_token);
  const secure = req.secure || process.env.NODE_ENV === 'production';
  
  // Browsers require absolute parity with the Set-Cookie definition to authorize a deletion
  res.clearCookie('auth_token', { 
    path: '/', 
    sameSite: 'strict', 
    secure, 
    httpOnly: true 
  });
  
  res.clearCookie('csrf_token', { 
    path: '/', 
    sameSite: 'strict', 
    secure, 
    httpOnly: false 
  });
  
  res.json({ success: true });
});

// ── Upload (streaming, multi-file) ──
app.post('/upload', uploadLimiter, (req, res) => {
  const requestId = req.get('Idempotency-Key');
  let idempotencyRecord = null;
  if (requestId !== undefined) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(requestId)) {
      return res.status(400).json({ success: false, error: 'Invalid Idempotency-Key.' });
    }
    const now = Date.now();
    for (const [key, record] of uploadRequests) {
      if (record.state === 'complete' && now - record.completedAt > IDEMPOTENCY_TTL_MS) uploadRequests.delete(key);
    }
    const identity = req.cookies?.auth_token || req.cookies?.csrf_token || req.ip;
    const scopedKey = crypto.createHash('sha256').update(`${identity}:${requestId}`).digest('hex');
    const previous = uploadRequests.get(scopedKey);
    if (previous) {
      req.resume();
      if (previous.state === 'processing') {
        return res.status(409).json({ success: false, error: 'This upload request is still processing. Retry with the same key shortly.' });
      }
      return res.status(previous.statusCode).json(previous.response);
    }
    if (uploadRequests.size >= 10000) return res.status(503).json({ success: false, error: 'Upload request cache is full. Try again later.' });
    idempotencyRecord = { state: 'processing', createdAt: now };
    uploadRequests.set(scopedKey, idempotencyRecord);
    idempotencyRecord.scopedKey = scopedKey;
  }
  const sendResult = (statusCode, response) => {
    if (idempotencyRecord) {
      idempotencyRecord.state = 'complete';
      idempotencyRecord.statusCode = statusCode;
      idempotencyRecord.response = response;
      idempotencyRecord.completedAt = Date.now();
    }
    return res.status(statusCode).json(response);
  };
  let filesLimitReached = false;
  let aborted = false;
  const results = [];
  const uploadPromises = [];
  const activeStreams = new Set();
  const reservedKeys = new Set();
  let nameCollision = false;
  let busboy;
  try {
    busboy = Busboy({
      headers: req.headers,
      defParamCharset: 'utf8',
      preservePath: true,
      limits: { fileSize: MAX_FILE_SIZE, files: MAX_FILES_PER_UPLOAD, fields: 0 },
    });
  } catch {
    if (idempotencyRecord) uploadRequests.delete(idempotencyRecord.scopedKey);
    return res.status(400).json({ success: false, error: 'A valid multipart upload is required.' });
  }

  busboy.on('file', (_fieldname, fileStream, info) => {
    const filename = info.filename;
    const result = { originalName: filename, success: false };
    results.push(result);
    if (!isValidObjectKey(filename)) {
      result.error = 'Filename must be valid UTF-8 and no more than 1024 bytes.';
      fileStream.resume();
      return;
    }
    const extensionMime = guessMimeType(filename.trimEnd());
    const mimeType = ALLOWED_MIMES.test(extensionMime) ? extensionMime :
      ALLOWED_MIMES.test(info.mimeType) ? info.mimeType : extensionMime;
    if (!ALLOWED_MIMES.test(mimeType)) {
      result.error = `Unsupported file type: ${mimeType}`;
      fileStream.resume();
      return;
    }
    if (reservedKeys.has(filename)) {
      nameCollision = true;
      result.error = 'This upload contains the same filename more than once.';
      fileStream.resume();
      return;
    }
    reservedKeys.add(filename);

    let exceededLimit = false;
    let fileSize = 0;
    fileStream.once('limit', () => { exceededLimit = true; });
    activeStreams.add(fileStream);
    uploadPromises.push((async () => {
      let objectMayExist = false;
      try {
        try {
          await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: filename }));
          nameCollision = true;
          result.error = 'A file with this name already exists.';
          fileStream.resume();
          return;
        } catch (error) {
          if (!(error instanceof NoSuchKey) && error.$metadata?.httpStatusCode !== 404 && error.name !== 'NotFound') throw error;
        }

        fileStream.on('data', chunk => { fileSize += chunk.length; });
        const upload = new Upload({
          client: s3,
          params: { Bucket: R2_BUCKET, Key: filename, Body: fileStream, ContentType: mimeType },
          queueSize: 1,
          leavePartsOnError: false,
        });
        await upload.done();
        objectMayExist = true;
        if (exceededLimit) {
          await s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: filename }));
          result.error = `File exceeds the configured ${configuredMaxFileSizeMb} MB limit.`;
          return;
        }
        result.success = true;
        result.url = getPublicUrl(req, filename);
        result.filename = filename;
        updateCachedObject(filename, fileSize, markRecentMutation(filename));
      } catch (err) {
        if (objectMayExist) {
          try { await s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: filename })); } catch (cleanupError) {
            console.error('Failed to remove incomplete upload:', cleanupError);
          }
        }
        console.error(`Upload failed for ${filename}:`, err);
        result.error = exceededLimit
          ? `File exceeds the configured ${configuredMaxFileSizeMb} MB limit.`
          : 'Storage upload failed.';
      } finally {
        activeStreams.delete(fileStream);
        if (!fileStream.destroyed) fileStream.resume();
      }
    })());
  });

  busboy.on('filesLimit', () => { filesLimitReached = true; });
  busboy.on('fieldsLimit', () => { filesLimitReached = true; });
  busboy.on('finish', async () => {
    if (aborted) return;
    await Promise.allSettled(uploadPromises);
    if (filesLimitReached) {
      return sendResult(400, { success: false, error: `Maximum ${MAX_FILES_PER_UPLOAD} files per upload.`, files: results });
    }
    const success = results.length > 0 && results.every(file => file.success);
    return sendResult(nameCollision && results.length === 1 ? 409 : 200, { success, files: results });
  });

  busboy.on('error', err => {
    if (aborted) return;
    aborted = true;
    if (idempotencyRecord) uploadRequests.delete(idempotencyRecord.scopedKey);
    for (const stream of activeStreams) if (!stream.destroyed) stream.destroy();
    if (!res.headersSent) res.status(400).json({ success: false, error: err.code === 'LIMIT_FILE_SIZE'
      ? `File exceeds the configured ${configuredMaxFileSizeMb} MB limit.`
      : 'Invalid or interrupted upload.' });
  });
  req.on('aborted', () => {
    aborted = true;
    if (idempotencyRecord) uploadRequests.delete(idempotencyRecord.scopedKey);
    for (const stream of activeStreams) if (!stream.destroyed) stream.destroy();
    busboy.destroy();
  });
  req.pipe(busboy);
});

// ── Global Preflight for Files (Guarantees Embeddability) ──
app.options('/files/:key', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.set('Access-Control-Allow-Headers', '*');
  res.status(204).end();
});

// ── File serving with conditional requests & permissive CORS ──
async function serveFile(req, res, method) {
  const key = req.params.key;
  try {
    const headCmd = new HeadObjectCommand({ Bucket: R2_BUCKET, Key: key });
    const headResp = await s3.send(headCmd);

    let contentType = headResp.ContentType;
    if (!contentType || contentType === 'application/octet-stream' || contentType === 'binary/octet-stream') {
      contentType = guessMimeType(key);
    }
    if (!ALLOWED_MIMES.test(contentType)) contentType = 'application/octet-stream';

    res.set('Content-Type', contentType);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition', contentType === 'application/octet-stream' ? 'attachment' : 'inline');
    res.set('Accept-Ranges', 'bytes');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    
    // Unrestricted Embedding Logic Applied Here
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.set('Timing-Allow-Origin', '*');
    res.removeHeader('X-Frame-Options'); // Allows external iframing (PDFs/Videos)
    res.removeHeader('Content-Security-Policy'); // Prevents host CSP blocking media streams
    
    if (headResp.ETag) res.set('ETag', headResp.ETag);
    if (headResp.LastModified) res.set('Last-Modified', headResp.LastModified.toUTCString());

    if (method === 'GET' && headResp.ETag && req.headers['if-none-match'] === headResp.ETag) {
      return res.status(304).end();
    }

    if (method === 'HEAD') {
      if (headResp.ContentLength !== undefined) {
        res.set('Content-Length', headResp.ContentLength.toString());
      }
      return res.status(200).end();
    }

    const getParams = { Bucket: R2_BUCKET, Key: key };
    if (req.headers.range) getParams.Range = req.headers.range;

    const getCmd = new GetObjectCommand(getParams);
    const getResp = await s3.send(getCmd);

    const statusCode = getResp.$metadata.httpStatusCode || 200;
    res.status(statusCode);

    if (getResp.ContentRange) res.set('Content-Range', getResp.ContentRange);
    if (getResp.ContentLength !== undefined) res.set('Content-Length', getResp.ContentLength.toString());

    let streamEnded = false;
    getResp.Body.once('end', () => { streamEnded = true; });
    res.once('close', () => {
      if (!streamEnded) getResp.Body.destroy();
    });
    await pipeline(getResp.Body, res);
  } catch (error) {
    if (res.headersSent) return res.destroy(error);
    if (error instanceof NoSuchKey || error.$metadata?.httpStatusCode === 404 || error.name === 'NotFound') {
      return res.status(404).send('File not found');
    }
    if (error.$metadata?.httpStatusCode === 416) {
      if (error.ContentRange) res.set('Content-Range', error.ContentRange);
      return res.status(416).send('Range Not Satisfiable');
    }
    console.error('Proxy error:', error);
    return res.status(500).send('Internal server error');
  }
}

app.head('/files/:key', (req, res) => serveFile(req, res, 'HEAD'));
app.get('/files/:key', (req, res) => serveFile(req, res, 'GET'));

// ── Delete ──
app.delete('/files/:key', actionLimiter, async (req, res) => {
  const key = req.params.key;
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
    removeCachedObject(key);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to delete file.' });
  }
});

// ── Rename (with collision check) ──
app.patch('/files/:key', actionLimiter, async (req, res) => {
  const oldKey = req.params.key;
  const { newName, overwrite } = req.body || {};
  if (!isValidObjectKey(newName)) {
    return res.status(400).json({ success: false, error: 'The new filename must be valid UTF-8 and no more than 1024 bytes.' });
  }
  if (newName === oldKey) return res.json({ success: true, newKey: oldKey, message: 'Name unchanged.' });

  try {
    const source = await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: oldKey }));
    if (overwrite !== true) {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: newName }));
        return res.status(409).json({ success: false, error: 'A file with that name already exists.' });
      } catch (error) {
        if (!(error instanceof NoSuchKey) && error.$metadata?.httpStatusCode !== 404 && error.name !== 'NotFound') throw error;
      }
    }

    await s3.send(new CopyObjectCommand({
      Bucket: R2_BUCKET,
      CopySource: encodeURIComponent(`${R2_BUCKET}/${oldKey}`).replace(/%2F/gi, '/'),
      Key: newName,
    }));
    await s3.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: oldKey }));
    removeCachedObject(oldKey);
    updateCachedObject(newName, source.ContentLength || 0, markRecentMutation(newName));
    return res.json({ success: true, newKey: newName, url: getPublicUrl(req, newName) });
  } catch (err) {
    if (err instanceof NoSuchKey || err.$metadata?.httpStatusCode === 404 || err.name === 'NotFound') {
      return res.status(404).json({ success: false, error: 'Source file not found.' });
    }
    return res.status(500).json({ success: false, error: 'Failed to rename file.' });
  }
});

// ── Cached, globally ordered library snapshots ──
app.get('/list', async (req, res) => {
  const limitValue = req.query.limit;
  const cursor = req.query.token;
  const sort = req.query.sort === undefined ? 'date-desc' : req.query.sort;
  const query = req.query.q === undefined ? '' : req.query.q;
  if (limitValue !== undefined && (typeof limitValue !== 'string' || !/^\d+$/.test(limitValue) || Number(limitValue) < 1 || Number(limitValue) > LIST_MAX_KEYS)) {
    return res.status(400).json({ success: false, error: `limit must be an integer from 1 to ${LIST_MAX_KEYS}.` });
  }
  if (typeof sort !== 'string' || !LIST_SORTS.has(sort)) return res.status(400).json({ success: false, error: 'Invalid sort order.' });
  if (typeof query !== 'string' || query.length > 200) return res.status(400).json({ success: false, error: 'Search query must be 200 characters or fewer.' });
  if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 2048)) {
    return res.status(400).json({ success: false, error: 'Invalid continuation token.' });
  }

  const limit = limitValue === undefined ? LIST_PAGE_SIZE : Number(limitValue);
  const startedAt = process.hrtime.bigint();
  try {
    pruneListSnapshots();
    let snapshot;
    let offset = 0;
    let cacheHit = true;
    if (cursor) {
      const decoded = decodeListCursor(cursor);
      snapshot = decoded && listSnapshots.get(decoded.snapshotId);
      if (!snapshot || decoded.offset < 0 || !Number.isInteger(decoded.offset) ||
          decoded.sort !== sort || decoded.query !== query || decoded.limit !== limit ||
          snapshot.sort !== sort || snapshot.query !== query || snapshot.limit !== limit) {
        return res.status(400).json({ success: false, error: 'Invalid or expired continuation token.' });
      }
      offset = decoded.offset;
    } else {
      const view = await getSortedView(sort, query);
      cacheHit = view.cacheHit;
      const snapshotId = crypto.randomUUID();
      snapshot = { files: view.files, sort, query, limit, expiresAt: Date.now() + LIST_SNAPSHOT_TTL_MS };
      listSnapshots.set(snapshotId, snapshot);
      snapshot.id = snapshotId;
    }

    const page = snapshot.files.slice(offset, offset + limit).map(file => ({
      ...file,
      url: getPublicUrl(req, file.key),
    }));
    const nextOffset = offset + page.length;
    const nextToken = nextOffset < snapshot.files.length
      ? encodeListCursor(snapshot.id, nextOffset, sort, query, limit)
      : null;
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    res.set('X-List-Cache', cacheHit ? 'HIT' : 'MISS');
    res.set('Server-Timing', `library;dur=${durationMs.toFixed(2)}`);
    return res.json({
      success: true,
      files: page,
      nextContinuationToken: nextToken,
      isTruncated: nextToken !== null,
      totalCount: snapshot.files.length,
      sort,
      query,
    });
  } catch (error) {
    console.error('Library listing failed:', error);
    return res.status(500).json({ success: false, error: 'Failed to list files.' });
  }
});

app.get('/health', (_req, res) => res.send('ok'));
app.get('/', serveIndexWithCSP);

app.use((err, _req, res, _next) => {
  if (res.headersSent) return res.destroy(err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  return res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Invalid request.' });
});

const PORT = Number(process.env.PORT || 3000);
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) throw new Error('PORT must be an integer from 0 to 65535.');
const server = app.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${server.address().port}`));

server.timeout = 10 * 60 * 1000;
server.requestTimeout = 30 * 60 * 1000;
server.headersTimeout = 65 * 1000;
server.keepAliveTimeout = 5 * 1000;

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
