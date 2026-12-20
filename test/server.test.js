const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { after, before, test } = require('node:test');
const { JSDOM } = require('jsdom');


const root = path.resolve(__dirname, '..');
const bucket = 'r2-uploader-tests';
const password = 'correct horse battery staple';
let tempDirectory;
let s3Process;
let appProcess;
let openAppProcess;
let s3Port;
let appPort;
let openAppPort;
let baseUrl;
let openBaseUrl;
let cookies;
let csrfToken;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function startChild(command, args, options) {
  const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  child.output = '';
  child.stderrOutput = '';
  child.stdout.on('data', chunk => { child.output += chunk.toString(); });
  child.stderr.on('data', chunk => { child.stderrOutput += chunk.toString(); });
  return child;
}

async function waitForOutput(child, pattern, label) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (pattern.test(child.output)) return;
    if (child.exitCode !== null) throw new Error(`${label} exited ${child.exitCode}: ${child.stderrOutput}`);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${label}: ${child.output}\n${child.stderrOutput}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 5000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

function readCookies(response) {
  return response.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ');
}

async function login() {
  const response = await fetch(`${baseUrl}/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const body = await response.json();
  cookies = readCookies(response);
  csrfToken = body.csrfToken;
  return { response, body };
}

function authenticatedHeaders(extra = {}) {
  return { cookie: cookies, 'x-csrf-token': csrfToken, ...extra };
}

async function upload(name, bytes, type = 'image/png', idempotencyKey) {
  const body = new FormData();
  body.append('asset', new Blob([bytes], { type }), name);
  const headers = authenticatedHeaders();
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  return fetch(`${baseUrl}/upload`, { method: 'POST', headers, body });
}

async function waitUntil(predicate, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

before(async () => {
  tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'r2-uploader-test-'));
  s3Port = await freePort();
  appPort = await freePort();
  openAppPort = await freePort();
  s3Process = startChild(process.execPath, [
    path.join(root, 'test-support/s3-server.js'), String(s3Port), path.join(tempDirectory, 'objects'), bucket,
  ]);
  await waitForOutput(s3Process, /S3 emulator ready/, 'S3 emulator');

  baseUrl = `http://127.0.0.1:${appPort}`;
  const commonEnv = {
    ...process.env,
    R2_ENDPOINT: `http://127.0.0.1:${s3Port}`,
    R2_ACCESS_KEY_ID: 'local-test-key',
    R2_SECRET_ACCESS_KEY: 'local-test-secret',
    R2_BUCKET_NAME: bucket,
    MAX_FILE_SIZE_MB: '1',
    NODE_ENV: 'test',
  };
  appProcess = startChild(process.execPath, ['server.js'], {
    env: { ...commonEnv, PORT: String(appPort), ACCESS_PASSWORD: password, PUBLIC_BASE_URL: baseUrl },
  });
  await waitForOutput(appProcess, /Server running on port/, 'application server');

  openBaseUrl = `http://127.0.0.1:${openAppPort}`;
  openAppProcess = startChild(process.execPath, ['server.js'], {
    env: { ...commonEnv, PORT: String(openAppPort), ACCESS_PASSWORD: '', PUBLIC_BASE_URL: openBaseUrl },
  });
  await waitForOutput(openAppProcess, /Server running on port/, 'open-mode server');
});

after(async () => {
  await stopChild(openAppProcess);
  await stopChild(appProcess);
  await stopChild(s3Process);
  if (tempDirectory) await fs.rm(tempDirectory, { recursive: true, force: true });
});

test('serves the nonce-protected application with security headers', async () => {
  const response = await fetch(baseUrl);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /script-src 'nonce-[^']+'/);
  assert.match(response.headers.get('content-security-policy'), /object-src 'none'/);
  assert.match(response.headers.get('x-content-type-options'), /nosniff/i);
  assert.equal(response.headers.get('x-powered-by'), null);
  assert.match(html, /name="robots" content="noindex, nofollow, noarchive"/);
  const nonce = response.headers.get('content-security-policy').match(/script-src 'nonce-([^']+)'/)[1];
  assert.ok(html.includes(`<script nonce="${nonce}">`));
  assert.ok(html.includes(`<style nonce="${nonce}">`));
});

test('authentication, CSRF, and request validation are enforced', async () => {
  assert.equal((await fetch(`${baseUrl}/list`)).status, 401);
  assert.equal((await fetch(`${baseUrl}/files/anything.png`, { method: 'DELETE' })).status, 401);
  assert.equal((await fetch(`${baseUrl}/files/anything.png`, { method: 'PATCH', body: '{}' })).status, 401);
  const badLogin = await fetch(`${baseUrl}/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);

  const { response, body } = await login();
  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(typeof body.csrfToken, 'string');
  assert.match(cookies, /auth_token=/);
  assert.match(cookies, /csrf_token=/);
  assert.notEqual(cookies.match(/auth_token=([^;]+)/)[1], password);

  assert.equal((await fetch(`${baseUrl}/list?limit=0`, { headers: authenticatedHeaders() })).status, 400);
  assert.equal((await fetch(`${baseUrl}/list?limit=1001`, { headers: authenticatedHeaders() })).status, 400);
  assert.equal((await fetch(`${baseUrl}/list?limit=1&token%5B%5D=x`, { headers: authenticatedHeaders() })).status, 400);
  assert.equal((await fetch(`${baseUrl}/logout`, { method: 'POST', headers: { cookie: cookies } })).status, 403);

  const malformed = await fetch(`${baseUrl}/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{broken json',
  });
  assert.equal(malformed.status, 400);
  const invalidUpload = await fetch(`${baseUrl}/upload`, {
    method: 'POST', headers: authenticatedHeaders({ 'content-type': 'text/plain' }), body: 'no multipart boundary',
  });
  assert.equal(invalidUpload.status, 400);
  const badIdempotencyKey = await fetch(`${baseUrl}/upload`, {
    method: 'POST', headers: authenticatedHeaders({ 'Idempotency-Key': 'not allowed!' }), body: 'not parsed',
  });
  assert.equal(badIdempotencyKey.status, 400);
});

test('real S3-compatible upload, idempotency, list, range-read, rename, collision, and delete flows work', async () => {
  const firstBytes = Buffer.from('first-image-bytes');
  const firstRequest = upload('first.png', firstBytes, 'image/png', 'first-upload-request');
  const inFlightDuplicate = await upload('first.png', firstBytes, 'image/png', 'first-upload-request');
  const first = await firstRequest;
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.success, true);
  assert.equal(firstBody.files.length, 1);
  const listedKey = firstBody.files[0].filename;
  assert.ok([200, 409].includes(inFlightDuplicate.status));
  if (inFlightDuplicate.status === 200) assert.equal((await inFlightDuplicate.json()).files[0].filename, listedKey);
  const duplicate = await upload('first.png', firstBytes, 'image/png', 'first-upload-request');
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).files[0].filename, listedKey);

  const listingResponse = await fetch(`${baseUrl}/list?limit=10`, { headers: authenticatedHeaders() });
  assert.equal(listingResponse.status, 200);
  const listing = await listingResponse.json();
  assert.equal(listing.files.length, 1);
  assert.equal(listing.files[0].key, listedKey);
  assert.equal(new URL(listing.files[0].url).origin, baseUrl);

  const fileUrl = `${baseUrl}/files/${encodeURIComponent(listedKey)}`;
  const head = await fetch(fileUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-type'), 'image/png');
  assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(head.headers.get('accept-ranges'), 'bytes');

  const ranged = await fetch(fileUrl, { headers: { range: 'bytes=0-4' } });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), 'first');
  assert.match(ranged.headers.get('content-range'), /^bytes 0-4\//);

  const rename = await fetch(`${baseUrl}/files/${encodeURIComponent(listedKey)}`, {
    method: 'PATCH', headers: authenticatedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ newName: 'renamed.png' }),
  });
  assert.equal(rename.status, 200);
  assert.equal((await rename.json()).newKey, 'renamed.png');

  const second = await upload('second.png', Buffer.from('second-image-bytes'));
  assert.equal((await second.json()).success, true);
  const secondKey = (await (await fetch(`${baseUrl}/list?limit=10`, { headers: authenticatedHeaders() })).json()).files
    .find(file => file.key !== 'renamed.png').key;
  const collision = await fetch(`${baseUrl}/files/${encodeURIComponent(secondKey)}`, {
    method: 'PATCH', headers: authenticatedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ newName: 'renamed.png' }),
  });
  assert.equal(collision.status, 409);

  const overwrite = await fetch(`${baseUrl}/files/${encodeURIComponent(secondKey)}`, {
    method: 'PATCH', headers: authenticatedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ newName: 'renamed.png', overwrite: true }),
  });
  assert.equal(overwrite.status, 200);
  assert.equal(await (await fetch(`${baseUrl}/files/renamed.png`)).text(), 'second-image-bytes');

  const deletion = await fetch(`${baseUrl}/files/renamed.png`, { method: 'DELETE', headers: authenticatedHeaders() });
  assert.equal(deletion.status, 200);
  assert.deepEqual(await deletion.json(), { success: true });
  assert.equal((await fetch(`${baseUrl}/files/renamed.png`)).status, 404);
  const invalidOverwrite = await fetch(`${baseUrl}/files/${encodeURIComponent(secondKey)}`, {
    method: 'PATCH', headers: authenticatedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ newName: 'else.png', overwrite: 'true' }),
  });
  assert.equal(invalidOverwrite.status, 404);

  const submittedName = '  résumé / folder 100% 🐈.png ';
  const exactUpload = await upload(submittedName, Buffer.from('exact-name-bytes'), 'image/png');
  assert.equal(exactUpload.status, 200);
  const exactResult = await exactUpload.json();
  assert.equal(exactResult.files[0].filename, submittedName);
  assert.ok(Buffer.from(exactResult.files[0].filename, 'utf8').equals(Buffer.from(submittedName, 'utf8')));
  const exactPage = await (await fetch(`${baseUrl}/list?limit=50&sort=date-desc&q=${encodeURIComponent('résumé')}`, {
    headers: authenticatedHeaders(),
  })).json();
  assert.equal(exactPage.files[0].key, submittedName);
  const exactFile = await fetch(`${baseUrl}/files/${encodeURIComponent(submittedName)}`);
  assert.equal(await exactFile.text(), 'exact-name-bytes');

  const renamedName = 'renamed / 🐈 exact copy (100%).png ';
  const exactRename = await fetch(`${baseUrl}/files/${encodeURIComponent(submittedName)}`, {
    method: 'PATCH', headers: authenticatedHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ newName: renamedName }),
  });
  assert.equal(exactRename.status, 200, await exactRename.clone().text());
  const exactRenameBody = await exactRename.json();
  assert.equal(exactRenameBody.newKey, renamedName);
  assert.ok(Buffer.from(exactRenameBody.newKey, 'utf8').equals(Buffer.from(renamedName, 'utf8')));
  const reloaded = await (await fetch(`${baseUrl}/list?limit=50&sort=date-desc`, {
    headers: authenticatedHeaders(),
  })).json();
  assert.equal(reloaded.files[0].key, renamedName);
  assert.equal(await (await fetch(`${baseUrl}/files/${encodeURIComponent(renamedName)}`)).text(), 'exact-name-bytes');
  console.log(`FILENAME_FIDELITY uploaded=${JSON.stringify(submittedName)} renamed=${JSON.stringify(renamedName)} upload_utf8_bytes=${Buffer.byteLength(submittedName, 'utf8')} rename_utf8_bytes=${Buffer.byteLength(renamedName, 'utf8')} status=PASS`);
  assert.equal((await fetch(`${baseUrl}/files/${encodeURIComponent(renamedName)}`, {
    method: 'DELETE', headers: authenticatedHeaders(),
  })).status, 200);
});

test('global sort, filter, and snapshot pagination return exact deterministic orders', async () => {
  const sampleFiles = [
    ['zeta.png', 5], ['beta.png', 3], ['delta.png', 2], ['alpha.png', 4], ['omega.png', 5], ['newest.png', 1],
  ];
  for (const [name, size] of sampleFiles) {
    const response = await upload(name, Buffer.alloc(size, 0x41));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).files[0].filename, name);
  }

  const firstPage = await (await fetch(`${baseUrl}/list?limit=2&sort=date-desc`, {
    headers: authenticatedHeaders(),
  })).json();
  assert.deepEqual(firstPage.files.map(file => file.key), ['newest.png', 'omega.png']);
  const frozenToken = firstPage.nextContinuationToken;
  const insertedKey = '000-after-snapshot.png';
  const inserted = await upload(insertedKey, Buffer.alloc(1, 0x42));
  assert.equal((await inserted.json()).files[0].filename, insertedKey);
  for (const sort of ['date-desc', 'name-asc', 'size-asc']) {
    const refreshed = await (await fetch(`${baseUrl}/list?limit=2&sort=${sort}`, { headers: authenticatedHeaders() })).json();
    assert.equal(refreshed.files[0].key, insertedKey, `new object should be first for ${sort}`);
  }
  const searched = await (await fetch(`${baseUrl}/list?limit=2&sort=name-asc&q=${encodeURIComponent('000-after')}`, {
    headers: authenticatedHeaders(),
  })).json();
  assert.equal(searched.files[0].key, insertedKey);
  const oldSnapshotPage = await (await fetch(`${baseUrl}/list?limit=2&sort=date-desc&token=${encodeURIComponent(frozenToken)}`, {
    headers: authenticatedHeaders(),
  })).json();
  assert.deepEqual(oldSnapshotPage.files.map(file => file.key), ['alpha.png', 'delta.png']);
  const freshPage = await (await fetch(`${baseUrl}/list?limit=2&sort=date-desc`, {
    headers: authenticatedHeaders(),
  })).json();
  assert.equal(freshPage.files[0].key, insertedKey);

  async function allPages(sort, query = '') {
    const keys = [];
    let token = null;
    do {
      const params = new URLSearchParams({ limit: '2', sort, q: query });
      if (token) params.set('token', token);
      const response = await fetch(`${baseUrl}/list?${params}`, { headers: authenticatedHeaders() });
      assert.equal(response.status, 200);
      const data = await response.json();
      keys.push(...data.files.map(file => file.key));
      token = data.nextContinuationToken;
    } while (token);
    return keys;
  }

  async function checkOrder(sort, expected, query = '') {
    const actual = await allPages(sort, query);
    assert.deepEqual(actual, expected);
    console.log(`ORDER sort=${sort} query=${JSON.stringify(query)} keys=${JSON.stringify(actual)}`);
  }
  await checkOrder('date-desc', ['000-after-snapshot.png', 'newest.png', 'omega.png', 'alpha.png', 'delta.png', 'beta.png', 'zeta.png']);
  await checkOrder('date-asc', ['zeta.png', 'beta.png', 'delta.png', 'alpha.png', 'omega.png', 'newest.png', '000-after-snapshot.png']);
  await checkOrder('name-asc', ['000-after-snapshot.png', 'alpha.png', 'beta.png', 'delta.png', 'newest.png', 'omega.png', 'zeta.png']);
  await checkOrder('name-desc', ['zeta.png', 'omega.png', 'newest.png', 'delta.png', 'beta.png', 'alpha.png', '000-after-snapshot.png']);
  await checkOrder('size-desc', ['omega.png', 'zeta.png', 'alpha.png', 'beta.png', 'delta.png', '000-after-snapshot.png', 'newest.png']);
  await checkOrder('size-asc', ['000-after-snapshot.png', 'newest.png', 'delta.png', 'beta.png', 'alpha.png', 'omega.png', 'zeta.png']);
  await checkOrder('date-desc', ['delta.png', 'beta.png', 'zeta.png'], 'ta');

  for (const [name] of [...sampleFiles, ['000-after-snapshot.png', 1]]) {
    assert.equal((await fetch(`${baseUrl}/files/${encodeURIComponent(name)}`, {
      method: 'DELETE', headers: authenticatedHeaders(),
    })).status, 200);
  }
});

test('unsupported formats and oversized streams are rejected without leaving partial objects', async () => {
  const svg = await upload('unsafe.svg', Buffer.from('<svg/>'), 'image/svg+xml');
  assert.equal(svg.status, 200);
  assert.equal((await svg.json()).success, false);
  const tooLarge = await upload('over-limit.png', Buffer.alloc(1024 * 1024 + 1, 0x41));
  assert.ok(tooLarge.status === 200 || tooLarge.status === 400);
  const tooLargeBody = await tooLarge.json();
  assert.equal(tooLargeBody.success, false);
  assert.match(JSON.stringify(tooLargeBody), /configured 1 MB limit/i);
  const listing = await (await fetch(`${baseUrl}/list?limit=50`, { headers: authenticatedHeaders() })).json();
  assert.equal(listing.files.length, 0);
});

test('upload requests above the 20-file boundary report the accepted partial results', async () => {
  const body = new FormData();
  for (let index = 0; index < 21; index++) {
    body.append('asset', new Blob([`bytes-${index}`], { type: 'image/png' }), `item-${index}.png`);
  }
  const response = await fetch(`${baseUrl}/upload`, { method: 'POST', headers: authenticatedHeaders(), body });
  assert.equal(response.status, 400);
  const result = await response.json();
  assert.match(result.error, /Maximum 20 files/);
  assert.equal(result.files.length, 20);
  assert.ok(result.files.every(file => file.success));
  for (const file of result.files) {
    const deleted = await fetch(`${baseUrl}/files/${encodeURIComponent(file.filename)}`, {
      method: 'DELETE', headers: authenticatedHeaders(),
    });
    assert.equal(deleted.status, 200);
  }
});

test('10k-object listing benchmark and live DOM sorting/search/pagination work under real HTTP load', async () => {
  const dataset = 10000;
  const keys = Array.from({ length: dataset }, (_, index) => `dom-${String(index).padStart(5, '0')}.png`);
  const bucketPath = path.join(tempDirectory, 'objects', bucket);
  async function seedObject(Key, sequence) {
    const objectPath = path.join(bucketPath, Key);
    await fs.mkdir(objectPath, { recursive: true });
    await fs.writeFile(path.join(objectPath, '.dummys3_content'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]));
    await fs.writeFile(path.join(objectPath, '.dummys3_content.md5'), 'd41d8cd98f00b204e9800998ecf8427e');
    await fs.writeFile(path.join(objectPath, '.dummys3_metadata'), JSON.stringify({
      contentType: 'image/png', customMetaData: [],
    }));
    const timestamp = new Date(Date.UTC(2020, 0, 1) + sequence * 1000);
    await fs.utimes(path.join(objectPath, '.dummys3_content'), timestamp, timestamp);
  }
  try {
    for (let index = 0; index < keys.length; index += 1) await seedObject(keys[index], index);
    const latestKey = 'zz-ui-latest.png';
    await seedObject(latestKey, dataset);
    keys.push(latestKey);

    const listUrl = `${openBaseUrl}/list?limit=50&sort=date-desc`;
    let started = performance.now();
    const cold = await fetch(listUrl);
    const coldMs = performance.now() - started;
    assert.equal(cold.status, 200);
    assert.equal(cold.headers.get('x-list-cache'), 'MISS');
    const coldData = await cold.json();
    assert.equal(coldData.totalCount, dataset + 1);
    assert.equal(coldData.files[0].key, latestKey);

    const warmTimes = [];
    let warmData;
    for (let i = 0; i < 5; i++) {
      started = performance.now();
      const warm = await fetch(listUrl);
      warmTimes.push(performance.now() - started);
      assert.equal(warm.headers.get('x-list-cache'), 'HIT');
      warmData = await warm.json();
      assert.equal(warmData.files[0].key, latestKey);
    }
    const sortedWarm = [...warmTimes].sort((a, b) => a - b);
    const medianWarm = sortedWarm[Math.floor(sortedWarm.length / 2)];

    const pageKeys = [];
    let token = null;
    do {
      const params = new URLSearchParams({ limit: '1000', sort: 'date-desc' });
      if (token) params.set('token', token);
      const pageResponse = await fetch(`${openBaseUrl}/list?${params}`);
      assert.equal(pageResponse.status, 200);
      const page = await pageResponse.json();
      pageKeys.push(...page.files.map(file => file.key));
      token = page.nextContinuationToken;
    } while (token);
    assert.equal(pageKeys.length, dataset + 1);
    assert.equal(new Set(pageKeys).size, dataset + 1);
    assert.equal(pageKeys[0], latestKey);
    console.log(`LIST_BENCH dataset=${dataset + 1} cold_ms=${coldMs.toFixed(2)} warm_ms=${warmTimes.map(value => value.toFixed(2)).join(',')} median_warm_ms=${medianWarm.toFixed(2)} pages=${Math.ceil((dataset + 1) / 1000)} cache=${cold.headers.get('x-list-cache')}->HIT`);

    const dom = await JSDOM.fromURL(openBaseUrl, {
      resources: 'usable',
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      beforeParse(window) {
        window.fetch = (input, options) => globalThis.fetch(new URL(input, openBaseUrl), options);
      },
    });
    try {
      const document = dom.window.document;
      await waitUntil(() => !document.getElementById('mainUI').classList.contains('hidden') && document.querySelectorAll('#grid .name').length === 50, 'first library page');
      assert.equal(document.querySelector('#grid .name').textContent, latestKey);
      document.getElementById('nextBtn').click();
      await waitUntil(() => document.getElementById('pageInfo').textContent === 'Page 2 of 201' && document.querySelector('#grid .name')?.textContent === 'dom-09950.png', 'second DOM page');
      assert.equal(document.querySelector('#grid .name').textContent, 'dom-09950.png');

      const sortSelect = document.getElementById('sortSelect');
      sortSelect.value = 'name-asc';
      sortSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      await waitUntil(() => document.getElementById('pageInfo').textContent === 'Page 1 of 201' && document.querySelector('#grid .name')?.textContent === 'dom-00000.png', 'globally sorted DOM page one');
      document.getElementById('nextBtn').click();
      await waitUntil(() => document.getElementById('pageInfo').textContent === 'Page 2 of 201' && document.querySelector('#grid .name')?.textContent === 'dom-00050.png', 'globally sorted DOM page two');
      assert.deepEqual([...document.querySelectorAll('#grid .name')].slice(0, 3).map(node => node.textContent), [
        'dom-00050.png', 'dom-00051.png', 'dom-00052.png',
      ]);

      const search = document.getElementById('searchInput');
      search.value = 'dom-09999.png';
      search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      await waitUntil(() => document.querySelectorAll('#grid .name').length === 1 && document.querySelector('#grid .name').textContent === 'dom-09999.png', 'server-filtered DOM search');
      assert.equal(document.getElementById('pagination').classList.contains('hidden'), true);
      console.log('DOM_FLOW first=zz-ui-latest.png name-sort=dom-00000..dom-09999 search=dom-09999.png pagination=201-pages status=PASS');
    } finally {
      dom.window.close();
    }
  } finally {
    for (const key of keys) await fs.rm(path.join(bucketPath, key), { recursive: true, force: true });
  }
});

test('logout revokes the server-side session instead of merely clearing cookies', async () => {
  const response = await fetch(`${baseUrl}/logout`, { method: 'POST', headers: authenticatedHeaders() });
  assert.equal(response.status, 200);
  assert.equal((await fetch(`${baseUrl}/list?limit=1`, { headers: authenticatedHeaders() })).status, 401);
});

test('open mode receives a CSRF token so intended anonymous writes can use the app', async () => {
  const page = await fetch(openBaseUrl);
  assert.equal(page.status, 200);
  const openCookies = readCookies(page);
  const csrfMatch = openCookies.match(/csrf_token=([^;]+)/);
  assert.ok(csrfMatch, 'root response should seed a CSRF cookie in open mode');
  const csrf = csrfMatch[1];
  const denied = await fetch(`${openBaseUrl}/files/nonexistent.png`, { method: 'DELETE', headers: { cookie: openCookies } });
  assert.equal(denied.status, 403);
  const allowed = await fetch(`${openBaseUrl}/files/nonexistent.png`, {
    method: 'DELETE', headers: { cookie: openCookies, 'x-csrf-token': csrf },
  });
  assert.equal(allowed.status, 200);
});
