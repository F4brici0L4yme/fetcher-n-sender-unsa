import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { chromium, type BrowserContext } from 'playwright';
import type { ProofStore } from '../../core/application/ports/persistence';
import { PersonalBrowser } from './personal-browser';

const portal = 'https://aula.example.invalid/2099B/';
const email = 'student@example.invalid';

test('personal browser persists isolated login, captures and delivers only authorized bytes, detects expiry', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-test-'));
  t.diagnostic('Browser scratch for parent cleanup: ' + root);
  let expired = false;
  let identity = email;
  let uploadedName = '';
  let uploadedBody = '';
  let submitted = false;
  let visible = 0;
  let viewerStops = 0;
  const headlessModes: boolean[] = [];
  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    headlessModes.push(headless);
    // The fixture records the requested visible mode, but uses headless Chromium in CI.
    const context = await chromium.launchPersistentContext(profile, { headless: true, chromiumSandbox: true, executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (expired || !(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${identity}">${identity}</a></dd></dl></div>`;
      else if (u.pathname.endsWith('/mod/assign/view.php')) {
        const action = u.searchParams.get('action');
        if (request.method() === 'POST') {
          const raw = request.postData() ?? '';
          if (action === 'savesubmission') { uploadedBody = raw; uploadedName = raw.match(/filename="([^"]+)"/)?.[1] ?? ''; }
          if (action === 'submit') submitted = true;
          return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div></body>` });
        }
        if (action === 'editsubmission') body = `<form method="post" enctype="multipart/form-data" action="?id=3&action=savesubmission"><input type="file" name="file"><button name="submitbutton">Guardar cambios</button></form>`;
        else body = `<h1>Trabajo final</h1><nav class="breadcrumb"><a href="${portal}course/view.php?id=2">Métodos Numéricos</a></nav><div class="submissionstatustable"><table><tr><th>Estado de la entrega</th><td>${submitted ? 'Enviado para calificar' : uploadedName ? 'Borrador (no enviado)' : 'No se ha enviado nada en esta tarea'}</td></tr><tr><th>Fecha de entrega</th><td>5 de diciembre de 2099, 23:59</td></tr><tr><th>Archivos enviados</th><td>${uploadedName ? `<div class="fileuploadsubmission"><a href="${portal}pluginfile.php/3/submission/${uploadedName}">${uploadedName}</a></div>` : ''}</td></tr></table></div><a href="?id=3&action=editsubmission">Agregar entrega</a><form method="post" action="?id=3&action=submit"><button>Enviar tarea</button></form>`;
      } else if (u.pathname.includes('/pluginfile.php/')) return route.fulfill({ contentType: 'application/pdf', body: Buffer.from('%PDF-1.4 authorized') });
      else body = `<a href="${portal}mod/assign/view.php?id=3">Trabajo final</a>`;
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>` });
    });
    return context;
  };
  const proofs = new Map<string, Uint8Array>();
  const discardedProofs: string[] = [];
  let proofCounter = 0;
  const proofStore: ProofStore = {
    async writePng(content: Uint8Array) {
      const key = `proof-${++proofCounter}.png`;
      proofs.set(key, Uint8Array.from(content));
      return key;
    },
    async readPng(storageKey: string) {
      return proofs.get(storageKey) ?? null;
    },
    async discard(storageKey: string) {
      discardedProofs.push(storageKey);
      proofs.delete(storageKey);
    },
  };
  const options = { portalUrl: portal, profileDir: join(root, 'profiles'), accountNamespace: 'personal', initialAccountId: 'initial', viewer: { async start() { visible++; }, async stop() { viewerStops++; } }, proofStore };
  const browser = new PersonalBrowser(pool, options, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });
  t.after(async () => { await browser.close(); await pool.end(); await admin.query('drop database ' + database); await admin.end(); });
  await browser.initialize();
  assert.equal((await browser.status()).state, 'disconnected');
  await browser.connect(email);
  assert.equal((await browser.fetch({ jobId: 'busy', accountId: browser.current() })).kind, 'unavailable');
  const competitor = new PersonalBrowser(pool, options, { launch });
  await assert.rejects(competitor.initialize(), /instancia/);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  const accountId = browser.current();
  assert.notEqual(accountId, 'initial');
  assert.equal(visible, 1);
  assert.equal(viewerStops, 1);
  assert.equal((await stat(options.profileDir)).mode & 0o777, 0o700);
  const capture = await browser.fetch({ jobId: 'capture', accountId });
  assert.equal(capture.kind, 'success');
  if (capture.kind !== 'success') return;
  assert.equal(capture.assignments[0]?.title, 'Trabajo final');
  assert.equal(capture.assignments[0]?.deadline, '2099-12-06T04:59:00.000Z');
  const path = join(root, 'opaque-storage-key.pdf');
  const buffer = Buffer.from('%PDF-1.4 authorized');
  await writeFile(path, buffer, { mode: 0o600 });
  const order = { accountId, jobId: 'delivery', externalId: '3', activityUrl: portal + 'mod/assign/view.php?id=3', pdfId: 'pdf', localFilePath: path, originalName: 'student-authorized.pdf', sha256: createHash('sha256').update(buffer).digest('hex') };
  assert.equal((await browser.submit({ ...order, sha256: '0'.repeat(64) })).state, 'failed');
  assert.equal(uploadedName, '');
  assert.equal(proofs.size, 0);
  const delivery = await browser.submit(order);
  assert.equal(delivery.state, 'confirmed');
  assert.ok(delivery.evidence.proofKey, 'Expected confirmed delivery to include a proofKey');
  assert.ok(
    delivery.evidence.capturedAt && !Number.isNaN(Date.parse(delivery.evidence.capturedAt)),
    'Expected confirmed delivery to include an ISO capturedAt timestamp',
  );
  const proofBytes = await proofStore.readPng(delivery.evidence.proofKey);
  assert.ok(proofBytes, 'Expected ProofStore to contain the captured proof PNG');
  assert.deepEqual(
    Array.from(proofBytes.subarray(0, 8)),
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    'Expected captured proof to begin with the PNG magic header',
  );
  assert.ok(proofBytes.byteLength > 500, `Expected proof PNG > 500 bytes, got ${proofBytes.byteLength}`);
  assert.equal(proofs.size, 1, 'Expected superseded intermediate draft proof PNGs to be cleaned up');
  assert.ok(discardedProofs.length >= 1, 'Expected superseded draft proof key to be discarded');
  assert.equal(uploadedName, order.originalName);
  assert.ok(uploadedBody.includes('%PDF-1.4 authorized'));
  assert.equal(submitted, true);
  assert.equal(headlessModes[0], false);
  assert.ok(headlessModes.slice(1).every(Boolean));
  expired = true;
  assert.equal((await browser.fetch({ jobId: 'expired', accountId })).kind, 'session_expired');
  assert.equal((await browser.status()).state, 'expired');
  const cancelledId = randomUUID();
  await pool.query("insert into jobs(id, account_id, kind, state) values($1,$2,'delivery','authorized')", [cancelledId, accountId]);
  await browser.disconnect();
  assert.equal((await pool.query('select state from jobs where id=$1', [cancelledId])).rows[0]?.state, 'failed');
  expired = false;
  identity = 'different@example.invalid';
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'error');
  assert.notEqual((await browser.fetch({ jobId: 'wrong', accountId })).kind, 'success');
  await browser.disconnect();
  await browser.connect(identity);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  assert.notEqual(browser.current(), accountId);
  assert.equal((await browser.submit(order)).state, 'failed');
});

test('personal browser verifies identity via /user/edit.php fallback, mailto links, and tolerates transient empty profile pages', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-fallback-'));
  t.diagnostic('Browser scratch for parent cleanup: ' + root);

  type ProfileMode = 'hidden-edit-input' | 'hidden-edit-readonly' | 'mailto-no-dt' | 'transient-empty';
  let mode: ProfileMode = 'hidden-edit-input';
  let profileHits = 0;

  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        profileHits += 1;
        if (mode === 'hidden-edit-input' || mode === 'hidden-edit-readonly') {
          body = '<div class="userprofile"><dl><dt>País</dt><dd>Perú</dd></dl></div>';
        } else if (mode === 'mailto-no-dt') {
          body = `<main><section><p>Contacto institucional: <a href="mailto:${email}?subject=DUTIC">Enviar correo</a></p></section></main>`;
        } else if (mode === 'transient-empty') {
          body = profileHits < 2
            ? '<div class="userprofile"><p>Cargando perfil...</p></div>'
            : `<div class="userprofile"><dl><dt>Correo electrónico</dt><dd>${email} (Solo visible para participantes)</dd></dl></div>`;
        }
      } else if (u.pathname.endsWith('/user/edit.php')) {
        if (mode === 'hidden-edit-input') {
          body = `<form><div id="fitem_id_email"><input id="id_email" name="email" type="text" value="${email}"></div></form>`;
        } else if (mode === 'hidden-edit-readonly') {
          body = `<form><div id="fitem_id_email"><div class="felement">${email}</div></div></form>`;
        } else {
          body = '<main><p>Sin correo editable</p></main>';
        }
      } else {
        body = '<main><p>Área personal</p></main>';
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const options = {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-fallback',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
  };
  const browser = new PersonalBrowser(pool, options, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });
  t.after(async () => { await browser.close(); await pool.end(); await admin.query('drop database ' + database); await admin.end(); });
  await browser.initialize();

  // 1. Hidden email on /user/profile.php falls back to /user/edit.php input[name="email"], including in read-only fetch.
  mode = 'hidden-edit-input';
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  const capture = await browser.fetch({ jobId: 'capture-hidden-email', accountId: browser.current() });
  assert.equal(capture.kind, 'success');
  await browser.disconnect();

  // 2. Hidden email on /user/profile.php falls back to read-only OAuth-locked #fitem_id_email .felement on /user/edit.php.
  mode = 'hidden-edit-readonly';
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  await browser.disconnect();

  // 3. Profile exposing email via mailto: link without matching <dt> text.
  mode = 'mailto-no-dt';
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  await browser.disconnect();

  // 4. Transient empty profile page keeps polling instead of failing with error, then connects once email renders.
  mode = 'transient-empty';
  profileHits = 0;
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  assert.ok(profileHits >= 2, 'Expected transient empty profile page to trigger at least one retry');
  await browser.disconnect();
});

test('proof capture failures never break confirmed deliveries and verify captures PNG proof', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-proof-'));

  let uploadedName = '';
  let submitted = false;
  let failWrites = true;
  const proofs = new Map<string, Uint8Array>();
  let proofCounter = 0;
  const proofStore: ProofStore = {
    async writePng(content: Uint8Array) {
      if (failWrites) throw new Error('Simulated proof store write failure');
      const key = `verify-proof-${++proofCounter}.png`;
      proofs.set(key, Uint8Array.from(content));
      return key;
    },
    async readPng(storageKey: string) {
      return proofs.get(storageKey) ?? null;
    },
    async discard(storageKey: string) {
      proofs.delete(storageKey);
    },
  };

  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div>`;
      } else if (u.pathname.endsWith('/mod/assign/view.php')) {
        const action = u.searchParams.get('action');
        if (request.method() === 'POST') {
          const raw = request.postData() ?? '';
          if (action === 'savesubmission') uploadedName = raw.match(/filename="([^"]+)"/)?.[1] ?? '';
          if (action === 'submit') submitted = true;
          return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div></body>` });
        }
        if (action === 'editsubmission') {
          body = '<form method="post" enctype="multipart/form-data" action="?id=7&action=savesubmission"><input type="file" name="file"><button name="submitbutton">Guardar cambios</button></form>';
        } else {
          body = `<div id="region-main"><h1>Tarea 7</h1><div class="submissionstatustable"><table><tr><th>Estado de la entrega</th><td>${submitted ? 'Enviado para calificar' : uploadedName ? 'Borrador (no enviado)' : 'No se ha enviado nada en esta tarea'}</td></tr><tr><th>Archivos enviados</th><td>${uploadedName ? `<div class="fileuploadsubmission"><a href="${portal}pluginfile.php/7/submission/${uploadedName}">${uploadedName}</a></div>` : ''}</td></tr></table></div><form method="post" action="?id=7&action=submit"><button>Enviar tarea</button></form></div>`;
        }
      } else {
        body = `<a href="${portal}mod/assign/view.php?id=7">Tarea 7</a>`;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-proof',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
    proofStore,
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');

  const pdfPath = join(root, 'authorized.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4 authorized proof test');
  await writeFile(pdfPath, pdfBytes, { mode: 0o600 });
  const order = {
    accountId: browser.current(),
    jobId: 'delivery-proof-resilience',
    externalId: '7',
    activityUrl: portal + 'mod/assign/view.php?id=7',
    pdfId: 'pdf-7',
    localFilePath: pdfPath,
    originalName: 'tarea-7.pdf',
    sha256: createHash('sha256').update(pdfBytes).digest('hex'),
  };

  // Proof store failure must not break a confirmed delivery.
  const delivery = await browser.submit(order);
  assert.equal(delivery.state, 'confirmed');
  assert.equal(delivery.evidence.proofKey, undefined);
  assert.equal(proofs.size, 0);

  // Verification captures PNG proof when proof store is healthy.
  failWrites = false;
  const verified = await browser.verify(order);
  assert.equal(verified.state, 'needs_verification');
  assert.ok(verified.evidence?.proofKey, 'Expected verify() to capture visual PNG proof');
  assert.ok(verified.evidence?.capturedAt && !Number.isNaN(Date.parse(verified.evidence.capturedAt)));
  const verifiedPng = await proofStore.readPng(verified.evidence.proofKey);
  assert.ok(verifiedPng);
  assert.deepEqual(Array.from(verifiedPng.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(verifiedPng.byteLength > 500);
});

test('DUTIC UNSA Moodle 4.x compatibility: captures full course name, .activity-dates, ignores teacher introattachment, and delivers Practica06.pdf', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-dutic-'));

  let uploadedName = '';
  let confirmPending = false;
  let submitted = false;
  const proofs = new Map<string, Uint8Array>();
  let proofCounter = 0;
  const proofStore: ProofStore = {
    async writePng(content: Uint8Array) {
      const key = `dutic-proof-${++proofCounter}.png`;
      proofs.set(key, Uint8Array.from(content));
      return key;
    },
    async readPng(storageKey: string) {
      return proofs.get(storageKey) ?? null;
    },
    async discard(storageKey: string) {
      proofs.delete(storageKey);
    },
  };

  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div>`;
      } else if (u.pathname.endsWith('/course/view.php') && u.searchParams.get('id') === '20') {
        body = `
          <header id="page-header"><div class="page-header-headings"><h1>26B SISTEMAS: METODOS NUMERICOS GB</h1></div></header>
          <main id="region-main">
            <a href="${portal}mod/assign/view.php?id=354676">Práctica 06 - Interpolación</a>
            <a href="${portal}mod/assign/view.php?id=354678">Práctica cerrada</a>
            <a href="${portal}mod/assign/view.php?id=354679">Práctica ya enviada</a>
            <a href="${portal}mod/assign/view.php?id=354680">Práctica retrasada abierta</a>
            <a href="${portal}mod/assign/view.php?id=354681">Práctica vencida sin botón</a>
          </main>`;
      } else if (u.pathname.endsWith('/mod/assign/view.php')) {
        const id = u.searchParams.get('id');
        const action = u.searchParams.get('action');
        if (id === '354676') {
          if (request.method() === 'POST') {
            const raw = request.postData() ?? '';
            if (action === 'savesubmission') {
              const params = new URLSearchParams(raw);
              uploadedName = params.get('uploaded_filename') ?? '';
              return route.fulfill({
                status: 303,
                headers: { location: `${portal}mod/assign/view.php?id=354676` },
                contentType: 'text/html; charset=utf-8',
                body: '',
              });
            }
            if (action === 'submit') {
              confirmPending = true;
              return route.fulfill({
                contentType: 'text/html; charset=utf-8',
                body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div><div id="region-main"><h1>Confirmar entrega</h1><form method="post" action="?id=354676&action=confirm"><button type="submit">Confirmar</button></form></div></body>`,
              });
            }
            if (action === 'confirm' && confirmPending) {
              submitted = true;
              confirmPending = false;
              return route.fulfill({
                status: 303,
                headers: { location: `${portal}mod/assign/view.php?id=354676` },
                contentType: 'text/html; charset=utf-8',
                body: '',
              });
            }
          }
          if (action === 'editsubmission') {
            body = `
              <div id="region-main">
                <h1>Práctica 06 - Interpolación</h1>
                <div class="hidden-modal" style="display:none">
                  <div class="fp-upload-form">
                    <input type="file" name="decoy_file">
                  </div>
                </div>
                <form method="post" action="?id=354676&action=savesubmission">
                  <div class="filemanager fm-loading">
                    <div class="fp-btn-add"><a href="#" role="button" id="open-picker">Agregar...</a></div>
                    <div class="fp-content"></div>
                  </div>
                  <input type="hidden" name="uploaded_filename" id="uploaded-filename" value="">
                  <button type="submit" name="submitbutton">Guardar cambios</button>
                </form>
                <div id="filepicker-dialog" style="display:none">
                  <div class="fp-repo-area">
                    <div class="fp-repo"><a href="#">Archivos recientes</a></div>
                    <div class="fp-repo" id="repo-upload"><a href="#">Subir un archivo</a></div>
                  </div>
                  <div class="fp-upload-form" id="active-upload-form" style="display:none">
                    <input type="file" name="repo_upload_file" id="picker-file">
                    <input type="text" name="title" id="picker-title">
                    <button type="button" class="fp-upload-btn" id="picker-upload-btn">Subir este archivo</button>
                  </div>
                </div>
                <script>
                  setTimeout(() => {
                    document.querySelector('.filemanager').classList.remove('fm-loading');
                  }, 40);
                  document.getElementById('open-picker').addEventListener('click', (e) => {
                    e.preventDefault();
                    const dlg = document.getElementById('filepicker-dialog');
                    dlg.classList.add('moodle-dialogue-focused');
                    dlg.style.display = 'block';
                  });
                  document.getElementById('repo-upload').addEventListener('click', (e) => {
                    e.preventDefault();
                    document.getElementById('active-upload-form').style.display = 'block';
                  });
                  document.getElementById('picker-upload-btn').addEventListener('click', () => {
                    const fileInput = document.getElementById('picker-file');
                    const titleInput = document.getElementById('picker-title');
                    const name = titleInput.value || (fileInput.files && fileInput.files[0] ? fileInput.files[0].name : '');
                    if (!name) return;
                    document.getElementById('uploaded-filename').value = name;
                    const item = document.createElement('div');
                    item.className = 'fp-file';
                    item.textContent = name;
                    document.querySelector('.filemanager .fp-content').appendChild(item);
                    const dlg = document.getElementById('filepicker-dialog');
                    dlg.style.display = 'none';
                    dlg.classList.remove('moodle-dialogue-focused');
                  });
                </script>
              </div>`;
          } else {
            const statusText = submitted
              ? 'Enviado para calificar'
              : uploadedName
                ? 'Borrador (no enviado)'
                : 'Todavía no se han realizado envíos';
            const studentFilesCell = uploadedName
              ? `<div class="fileuploadsubmission">
                   <a href="${portal}pluginfile.php/999/assignsubmission_file/submission_files/1/${uploadedName}"><img alt="pdf"></a>
                   <a href="${portal}pluginfile.php/999/assignsubmission_file/submission_files/1/${uploadedName}">${uploadedName}</a>
                   <a href="${portal}pluginfile.php/999/assignsubmission_file/submission_files/1/${uploadedName}">${uploadedName}</a>
                 </div>`
              : '';
            body = `
              <nav aria-label="Ruta de navegación" class="breadcrumb">
                <a href="${portal}course/view.php?id=20" title="26B SISTEMAS: METODOS NUMERICOS GB">26B_20-1703244B</a>
              </nav>
              <div id="region-main">
                <div class="page-header-headings"><h1>Práctica 06 - Interpolación</h1></div>
                <div data-region="activity-dates" class="activity-dates">
                  <div class="description-inner">
                    <div><strong>Apertura:</strong> lunes, 1 de diciembre de 2099, 00:00</div>
                    <div><strong>Cierre:</strong> domingo, 6 de diciembre de 2099, 23:59</div>
                  </div>
                </div>
                <div id="intro" class="activity-description">
                  <p>Resuelva los ejercicios de la guía adjunta.</p>
                  <div class="fileuploadsubmission">
                    <a href="${portal}pluginfile.php/123/mod_assign/introattachment/0/practica07MN2026Bver1.pdf">practica07MN2026Bver1.pdf</a>
                  </div>
                </div>
                <div class="submissionstatustable">
                  <table>
                    <tr><th>Estado de la entrega</th><td>${statusText}</td></tr>
                    <tr><th>Envíos de archivo</th><td>${studentFilesCell}</td></tr>
                  </table>
                </div>
                <a href="?id=354676&action=editsubmission">Agregar entrega</a>
                <form method="post" action="?id=354676&action=submit"><button type="submit">Enviar envío</button></form>
              </div>`;
          }
        } else if (id === '354677') {
          body = `
            <nav aria-label="Ruta de navegación" class="breadcrumb">
              <a href="${portal}course/view.php?id=99" title="26B SISTEMAS: INGENIERIA DE SOFTWARE">26B_99-1703999A</a>
            </nav>
            <div id="region-main">
              <h1>Laboratorio 04</h1>
              <div class="activity-dates">
                <div><strong>Vencimiento:</strong> 10 dic 2099, 11:59 p. m.</div>
              </div>
              <div class="submissionstatustable">
                <table>
                  <tr><th>Estado de la entrega</th><td>Sin intento</td></tr>
                </table>
              </div>
            </div>`;
        } else if (id === '354678') {
          body = `
            <nav class="breadcrumb"><a href="${portal}course/view.php?id=20" title="26B SISTEMAS: METODOS NUMERICOS GB">26B_20-1703244B</a></nav>
            <div id="region-main">
              <h1>Práctica cerrada</h1>
              <div class="submissionstatustable"><table><tr><th>Estado de la entrega</th><td>No se aceptan entregas</td></tr></table></div>
            </div>`;
        } else if (id === '354679') {
          body = `
            <nav class="breadcrumb"><a href="${portal}course/view.php?id=20" title="26B SISTEMAS: METODOS NUMERICOS GB">26B_20-1703244B</a></nav>
            <div id="region-main">
              <h1>Práctica ya enviada</h1>
              <div class="submissionstatustable"><table><tr><th>Estado de la entrega</th><td>Enviado para calificación</td></tr></table></div>
            </div>`;
        } else if (id === '354680') {
          body = `
            <nav class="breadcrumb"><a href="${portal}course/view.php?id=20" title="26B SISTEMAS: METODOS NUMERICOS GB">26B_20-1703244B</a></nav>
            <div id="region-main">
              <h1>Práctica retrasada abierta</h1>
              <div class="activity-dates">
                <div><strong>Apertura:</strong> domingo, 8 de noviembre de 2020, 00:00</div>
                <div><strong>Cierre:</strong> martes, 10 de noviembre de 2020, 23:59</div>
              </div>
              <div class="submissionstatustable"><table><tr><th>Estado de la entrega</th><td>Todavía no se han realizado envíos</td></tr></table></div>
              <button type="submit">Agregar entrega</button>
            </div>`;
        } else if (id === '354681') {
          body = `
            <nav class="breadcrumb"><a href="${portal}course/view.php?id=20" title="26B SISTEMAS: METODOS NUMERICOS GB">26B_20-1703244B</a></nav>
            <div id="region-main">
              <h1>Práctica vencida sin botón</h1>
              <div class="activity-dates">
                <div><strong>Cierre:</strong> martes, 10 de noviembre de 2020, 23:59</div>
              </div>
              <div class="submissionstatustable"><table><tr><th>Estado de la entrega</th><td>Todavía no se han realizado envíos</td></tr></table></div>
            </div>`;
        }
      } else {
        body = `
          <a href="${portal}course/view.php?id=20">26B_20-1703244B</a>
          <a href="${portal}mod/assign/view.php?id=354677">Laboratorio 04</a>`;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-dutic',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
    proofStore,
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  const accountId = browser.current();

  // 1. Capture verifies full course name (both course page heading & breadcrumb title fallback),
  //    .activity-dates deadline parsing, open status variants, and exclusion of closed/submitted.
  const capture = await browser.fetch({ jobId: 'dutic-capture', accountId });
  assert.equal(capture.kind, 'success');
  if (capture.kind !== 'success') return;
  const byId = new Map(capture.assignments.map((item) => [item.externalId, item]));
  assert.equal(byId.size, 3, 'Expected future and open-late Moodle 4.x assignments to be captured, excluding closed/expired');

  const mnTask = byId.get('354676');
  assert.ok(mnTask, 'Expected assignment 354676 to be captured');
  assert.equal(mnTask.course, '26B SISTEMAS: METODOS NUMERICOS GB');
  assert.notEqual(mnTask.course, '26B_20-1703244B');
  assert.equal(mnTask.deadline, '2099-12-07T04:59:00.000Z');

  const swTask = byId.get('354677');
  assert.ok(swTask, 'Expected assignment 354677 to be captured');
  assert.equal(swTask.course, '26B SISTEMAS: INGENIERIA DE SOFTWARE');
  assert.equal(swTask.deadline, '2099-12-11T04:59:00.000Z');

  // Past-due assignment with "Agregar entrega" stays deliverable (deadline null) with full course name.
  const openLateTask = byId.get('354680');
  assert.ok(openLateTask, 'Expected past-due open-late assignment 354680 to be captured');
  assert.equal(openLateTask.course, '26B SISTEMAS: METODOS NUMERICOS GB');
  assert.equal(openLateTask.deadline, null);

  // Past-due assignment without any submission button is excluded as expired.
  assert.equal(byId.has('354681'), false, 'Expected past-due buttonless assignment 354681 to be filtered out');

  // 2. Submit Practica06.pdf: must NOT abort on "Todavía no se han realizado envíos"
  //    or teacher guide practica07MN2026Bver1.pdf in #intro.
  const pdfPath = join(root, 'practica06-stored.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4 practica 06 dutic unsa');
  await writeFile(pdfPath, pdfBytes, { mode: 0o600 });
  const delivery = await browser.submit({
    accountId,
    jobId: 'dutic-delivery-354676',
    externalId: '354676',
    activityUrl: portal + 'mod/assign/view.php?id=354676',
    pdfId: 'pdf-354676',
    localFilePath: pdfPath,
    originalName: 'Practica06.pdf',
    sha256: createHash('sha256').update(pdfBytes).digest('hex'),
  });
  assert.equal(delivery.state, 'confirmed');
  assert.equal(uploadedName, 'Practica06.pdf');
  assert.equal(submitted, true);
  assert.equal(delivery.evidence.visibleStatus, 'Enviado para calificar');
  assert.equal(delivery.evidence.fileName, 'Practica06.pdf');
  assert.ok(delivery.evidence.proofKey, 'Expected confirmed DUTIC delivery to include a PNG proofKey');
  const pngBytes = await proofStore.readPng(delivery.evidence.proofKey);
  assert.ok(pngBytes, 'Expected ProofStore to contain the DUTIC PNG proof');
  assert.deepEqual(
    Array.from(pngBytes.subarray(0, 8)),
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    'Expected DUTIC proof to be a real PNG',
  );
  assert.ok(pngBytes.byteLength > 500);
});

test('Moodle 4.x long filename with truncated .fp-file label and .filemanager.fp-select decoy confirms cleanly', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-longname-'));

  const longFileName = 'Guia_Lab10_Sistemas_Agenticos_2026B_v2.pdf';
  let uploadedName = '';
  let submitted = false;
  const proofs = new Map<string, Uint8Array>();
  let proofCounter = 0;
  const proofStore: ProofStore = {
    async writePng(content: Uint8Array) {
      const key = `longname-proof-${++proofCounter}.png`;
      proofs.set(key, Uint8Array.from(content));
      return key;
    },
    async readPng(storageKey: string) {
      return proofs.get(storageKey) ?? null;
    },
    async discard(storageKey: string) {
      proofs.delete(storageKey);
    },
  };

  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div>`;
      } else if (u.pathname.endsWith('/mod/assign/view.php') && u.searchParams.get('id') === '354663') {
        const action = u.searchParams.get('action');
        if (request.method() === 'POST') {
          const raw = request.postData() ?? '';
          if (action === 'savesubmission') {
            const params = new URLSearchParams(raw);
            uploadedName = params.get('uploaded_filename') ?? '';
            submitted = true;
            return route.fulfill({
              status: 303,
              headers: { location: `${portal}mod/assign/view.php?id=354663` },
              contentType: 'text/html; charset=utf-8',
              body: '',
            });
          }
        }
        if (action === 'editsubmission') {
          body = `
            <div id="region-main">
              <h1>Práctica 04 - Agentes</h1>
              <!-- Hidden Moodle 4.x fp-select template decoy with .fp-btn-add and .fp-file -->
              <div class="filemanager fp-select" style="display:none">
                <div class="fp-btn-add"><a href="#">Decoy add</a></div>
                <div class="fp-file"><span class="fp-filename">template-decoy.pdf</span></div>
              </div>
              <form method="post" action="?id=354663&action=savesubmission">
                <div class="filemanager w-100 fm-loading" id="real-filemanager">
                  <div class="fp-btn-add"><a href="#" role="button" id="open-picker">Agregar...</a></div>
                  <div class="fp-content"></div>
                </div>
                <input type="hidden" name="uploaded_filename" id="uploaded-filename" value="">
                <button type="submit" name="submitbutton">Guardar cambios</button>
              </form>
              <div id="filepicker-dialog" style="display:none">
                <div class="fp-repo-area">
                  <div class="fp-repo" id="repo-upload"><a href="#">Subir un archivo</a></div>
                </div>
                <div class="fp-upload-form" id="active-upload-form" style="display:none">
                  <input type="file" name="repo_upload_file" id="picker-file">
                  <input type="text" name="title" id="picker-title">
                  <button type="button" class="fp-upload-btn" id="picker-upload-btn">Subir este archivo</button>
                </div>
              </div>
              <script>
                setTimeout(() => {
                  const fm = document.getElementById('real-filemanager');
                  fm.classList.remove('fm-loading');
                  fm.classList.add('fm-loaded');
                }, 30);
                document.getElementById('open-picker').addEventListener('click', (e) => {
                  e.preventDefault();
                  const dlg = document.getElementById('filepicker-dialog');
                  dlg.classList.add('moodle-dialogue-focused');
                  dlg.style.display = 'block';
                });
                document.getElementById('repo-upload').addEventListener('click', (e) => {
                  e.preventDefault();
                  document.getElementById('active-upload-form').style.display = 'block';
                });
                document.getElementById('picker-upload-btn').addEventListener('click', () => {
                  const fileInput = document.getElementById('picker-file');
                  const titleInput = document.getElementById('picker-title');
                  const fullName = titleInput.value || (fileInput.files && fileInput.files[0] ? fileInput.files[0].name : '');
                  if (!fullName) return;
                  document.getElementById('uploaded-filename').value = fullName;
                  const item = document.createElement('div');
                  item.className = 'fp-file';
                  // Moodle icon view truncates long filenames visually.
                  item.innerHTML = '<span class="fp-filename">Guia_Lab10_Sistemas_Age...</span>';
                  document.querySelector('#real-filemanager .fp-content').appendChild(item);
                  const dlg = document.getElementById('filepicker-dialog');
                  dlg.style.display = 'none';
                  dlg.classList.remove('moodle-dialogue-focused');
                });
              </script>
            </div>`;
        } else {
          const statusText = submitted ? 'Enviado para calificar' : 'Todavía no se han realizado envíos';
          const fileCell = uploadedName
            ? `<div class="fileuploadsubmission"><a href="${portal}pluginfile.php/354663/assignsubmission_file/submission_files/1/${uploadedName}?forcedownload=1">${uploadedName}</a></div>`
            : '';
          body = `
            <div id="region-main">
              <h1>Práctica 04 - Agentes</h1>
              <div class="submissionstatustable">
                <table>
                  <tr><th>Estado de la entrega</th><td>${statusText}</td></tr>
                  <tr><th>Archivos enviados</th><td>${fileCell}</td></tr>
                </table>
              </div>
              <a href="?id=354663&action=editsubmission">Agregar entrega</a>
            </div>`;
        }
      } else {
        body = `<a href="${portal}mod/assign/view.php?id=354663">Práctica 04 - Agentes</a>`;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-longname',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
    proofStore,
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');

  const pdfPath = join(root, 'longname-stored.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4 long filename dutic test');
  await writeFile(pdfPath, pdfBytes, { mode: 0o600 });

  const delivery = await browser.submit({
    accountId: browser.current(),
    jobId: 'dutic-longname-354663',
    externalId: '354663',
    activityUrl: portal + 'mod/assign/view.php?id=354663',
    pdfId: 'pdf-354663',
    localFilePath: pdfPath,
    originalName: longFileName,
    sha256: createHash('sha256').update(pdfBytes).digest('hex'),
  });

  assert.equal(delivery.state, 'confirmed');
  assert.equal(uploadedName, longFileName);
  assert.equal(delivery.evidence.visibleStatus, 'Enviado para calificar');
  assert.equal(delivery.evidence.fileName, longFileName);
  assert.ok(delivery.evidence.proofKey, 'Expected confirmed long-filename delivery to include a PNG proofKey');
});

test('browser.verify returns failed on empty DUTIC status and confirmed with real SHA-256 verification on pluginfile.php', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-verify-sha-'));

  const fileName = 'Guia_Lab10_Sistemas_Agenticos_2026B_v2.pdf';
  const exactBytes = Buffer.from('%PDF-1.4 exact submitted bytes for real sha256 verification\n%%EOF\n');
  const wrongBytes = Buffer.from('%PDF-1.4 tampered or different file bytes\n%%EOF\n');
  let mode: 'empty' | 'submitted-wrong-bytes' | 'submitted-exact-bytes' | 'submitted-redirect-logout' = 'empty';
  let pluginfileHits = 0;
  let logoutHits = 0;

  const proofs = new Map<string, Uint8Array>();
  let proofCounter = 0;
  const proofStore: ProofStore = {
    async writePng(content: Uint8Array) {
      const key = `verify-sha-proof-${++proofCounter}.png`;
      proofs.set(key, Uint8Array.from(content));
      return key;
    },
    async readPng(storageKey: string) {
      return proofs.get(storageKey) ?? null;
    },
    async discard(storageKey: string) {
      proofs.delete(storageKey);
    },
  };

  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      if (u.pathname.endsWith('/login/logout.php')) {
        logoutHits += 1;
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<p>logged out</p>' });
      }
      if (u.pathname.includes('/pluginfile.php/') && !u.pathname.includes('/introattachment/')) {
        pluginfileHits += 1;
        if (mode === 'submitted-redirect-logout') {
          return route.fulfill({
            status: 302,
            headers: { location: `${portal}login/logout.php` },
            body: '',
          });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/pdf',
          headers: { 'content-disposition': `attachment; filename="${fileName}"` },
          body: mode === 'submitted-exact-bytes' ? exactBytes : wrongBytes,
        });
      }
      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div>`;
      } else if (u.pathname.endsWith('/mod/assign/view.php') && u.searchParams.get('id') === '354664') {
        const isEmpty = mode === 'empty';
        const statusText = isEmpty ? 'Todavía no se han realizado envíos' : 'Enviado para calificar';
        const fileCell = isEmpty
          ? ''
          : `<div class="fileuploadsubmission"><a href="${portal}pluginfile.php/354664/assignsubmission_file/submission_files/9/${fileName}?forcedownload=1">${fileName}</a></div>`;
        body = `
          <div id="region-main">
            <h1>Práctica 04 - Verificación</h1>
            <div id="intro"><a href="${portal}pluginfile.php/354664/mod_assign/introattachment/0/guia.pdf">guia.pdf</a></div>
            <div class="submissionstatustable">
              <table>
                <tr><th>Estado de la entrega</th><td>${statusText}</td></tr>
                <tr><th>Archivos enviados</th><td>${fileCell}</td></tr>
              </table>
            </div>
          </div>`;
      } else {
        body = `<a href="${portal}mod/assign/view.php?id=354664">Práctica 04 - Verificación</a>`;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-verify-sha',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
    proofStore,
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');

  const pdfPath = join(root, 'verify-sha.pdf');
  await writeFile(pdfPath, exactBytes, { mode: 0o600 });
  const order = {
    accountId: browser.current(),
    jobId: 'dutic-verify-354664',
    externalId: '354664',
    activityUrl: portal + 'mod/assign/view.php?id=354664',
    pdfId: 'pdf-354664',
    localFilePath: pdfPath,
    originalName: fileName,
    sha256: createHash('sha256').update(exactBytes).digest('hex'),
  };

  // 1. Empty DUTIC assignment returns definitive failed (with evidence + PNG proof), never stuck in needs_verification.
  mode = 'empty';
  const emptyResult = await browser.verify(order);
  assert.equal(emptyResult.state, 'failed');
  assert.equal(emptyResult.evidence?.visibleStatus, 'Todavía no se han realizado envíos');
  assert.equal(emptyResult.evidence?.fileName, undefined);
  assert.ok(emptyResult.evidence?.proofKey, 'Expected PNG proof on empty DUTIC verification');
  assert.equal(pluginfileHits, 0);

  // 2. Submitted assignment with mismatched bytes at pluginfile.php stays needs_verification.
  mode = 'submitted-wrong-bytes';
  const mismatchResult = await browser.verify(order);
  assert.equal(mismatchResult.state, 'needs_verification');
  assert.equal(pluginfileHits, 1);

  // 3. Submitted assignment whose pluginfile.php returns 302 to logout.php MUST NOT follow redirects!
  mode = 'submitted-redirect-logout';
  const redirectResult = await browser.verify(order);
  assert.equal(redirectResult.state, 'needs_verification');
  assert.equal(logoutHits, 0, 'Read-only verification fetch must never follow HTTP redirects');
  assert.equal(pluginfileHits, 2);

  // 4. Submitted assignment serving exact PDF bytes at pluginfile.php confirms with real SHA-256 verification.
  mode = 'submitted-exact-bytes';
  const confirmedResult = await browser.verify(order);
  assert.equal(confirmedResult.state, 'confirmed');
  assert.equal(confirmedResult.evidence.visibleStatus, 'Enviado para calificar');
  assert.equal(confirmedResult.evidence.fileName, fileName);
  assert.ok(confirmedResult.evidence.proofKey, 'Expected PNG proof on SHA-256 confirmed verification');
  assert.equal(pluginfileHits, 3);
});

test('Moodle 4.x read-only AJAX course discovery, URL canonicalization, profile fallback, and anchor submit controls', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-moodle4-ajax-'));

  let dashboardMode: 'ajax' | 'profile-fallback' = 'ajax';
  let readAjaxHits = 0;
  let writeAjaxHits = 0;
  let uploadedName = '';
  let confirmPending = false;
  let submitted = false;

  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      if (u.pathname.endsWith('/lib/ajax/service.php') && request.method() === 'POST') {
        const calls = JSON.parse(request.postData() ?? '[]') as Array<{ methodname?: string }>;
        if (calls.some((call) => call.methodname === 'mod_assign_save_submission')) {
          writeAjaxHits += 1;
          return route.fulfill({ status: 200, contentType: 'application/json', body: '[{"error":false}]' });
        }
        if (calls.some((call) => call.methodname === 'core_course_get_enrolled_courses_by_timeline_classification')) {
          readAjaxHits += 1;
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify([{
              error: false,
              data: {
                courses: [{
                  id: 55,
                  fullname: '26B SISTEMAS: COMPILADORES',
                  viewurl: `${portal}course/view.php?id=55`,
                }],
              },
            }]),
          });
        }
        return route.fulfill({ status: 400, contentType: 'application/json', body: '[]' });
      }

      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        const courseList = dashboardMode === 'profile-fallback'
          ? `<section class="node_category"><ul><li><a href="${portal}user/view.php?id=7&course=77">Sistemas Distribuidos</a></li></ul></section>`
          : '';
        body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl>${courseList}</div>`;
      } else if (u.pathname.endsWith('/my/courses.php')) {
        if (dashboardMode === 'ajax') {
          body = `
            <main id="region-main"><div id="myoverview"></div></main>
            <script>
              (async () => {
                let writeBlocked = false;
                try {
                  await fetch(${JSON.stringify(`${portal}lib/ajax/service.php?sesskey=synthetic-key&info=mod_assign_save_submission`)}, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify([{ index: 0, methodname: 'mod_assign_save_submission', args: { assignmentid: 99 } }]),
                  });
                } catch {
                  writeBlocked = true;
                }
                if (!writeBlocked) return;
                const response = await fetch(${JSON.stringify(`${portal}lib/ajax/service.php?sesskey=synthetic-key&info=core_course_get_enrolled_courses_by_timeline_classification`)}, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify([{ index: 0, methodname: 'core_course_get_enrolled_courses_by_timeline_classification', args: { classification: 'inprogress' } }]),
                });
                const payload = await response.json();
                const container = document.getElementById('myoverview');
                for (const course of payload[0].data.courses) {
                  const link = document.createElement('a');
                  link.href = course.viewurl;
                  link.textContent = course.fullname;
                  container.appendChild(link);
                }
              })();
            </script>`;
        } else {
          body = '<main id="region-main"><p>Sin cursos en vista general</p></main>';
        }
      } else if (u.pathname.endsWith('/course/view.php') && u.searchParams.get('id') === '55') {
        body = `
          <header id="page-header"><div class="page-header-headings"><h1>26B SISTEMAS: COMPILADORES</h1></div></header>
          <main id="region-main">
            <a href="${portal}mod/assign/view.php?id=99&forceview=1">Laboratorio 09</a>
          </main>`;
      } else if (u.pathname.endsWith('/course/view.php') && u.searchParams.get('id') === '77') {
        body = `
          <header id="page-header"><div class="page-header-headings"><h1>26B SISTEMAS: DISTRIBUIDOS</h1></div></header>
          <main id="region-main">
            <a href="${portal}mod/assign/view.php?id=101&forceview=1">Laboratorio 10</a>
          </main>`;
      } else if (u.pathname.endsWith('/mod/assign/view.php') && u.searchParams.get('id') === '99') {
        const action = u.searchParams.get('action');
        if (request.method() === 'POST') {
          const raw = request.postData() ?? '';
          if (action === 'savesubmission') {
            uploadedName = raw.match(/filename="([^"]+)"/)?.[1] ?? '';
            return route.fulfill({
              status: 303,
              headers: { location: `${portal}mod/assign/view.php?id=99` },
              contentType: 'text/html; charset=utf-8',
              body: '',
            });
          }
          if (action === 'confirm' && confirmPending) {
            submitted = true;
            confirmPending = false;
            return route.fulfill({
              status: 303,
              headers: { location: `${portal}mod/assign/view.php?id=99` },
              contentType: 'text/html; charset=utf-8',
              body: '',
            });
          }
        }
        if (action === 'editsubmission') {
          body = '<form method="post" enctype="multipart/form-data" action="?id=99&action=savesubmission"><input type="file" name="file"><button type="submit">Guardar cambios</button></form>';
        } else if (action === 'submit') {
          confirmPending = true;
          body = '<main id="region-main"><h1>Confirmar entrega</h1><form method="post" action="?id=99&action=confirm"><input type="submit" value="Continuar"></form></main>';
        } else {
          const statusText = submitted
            ? 'Enviado para calificar'
            : uploadedName
              ? 'Borrador (no enviado)'
              : 'Todavía no se han realizado envíos';
          const fileCell = uploadedName
            ? `<div class="fileuploadsubmission"><a href="${portal}pluginfile.php/99/assignsubmission_file/submission_files/1/${uploadedName}">${uploadedName}</a></div>`
            : '';
          body = `
            <nav class="breadcrumb"><a href="${portal}course/view.php?id=55" title="26B SISTEMAS: COMPILADORES">26B_55-COMP</a></nav>
            <header id="page-header"><div class="page-header-headings"><h1>Laboratorio 09</h1></div></header>
            <main role="main" id="region-main">
              <div class="submissionstatustable">
                <table>
                  <tr><th>Estado de la entrega</th><td>${statusText}</td></tr>
                  <tr><th>Fecha de entrega</th><td>12 de diciembre de 2099, 23:59</td></tr>
                  <tr><th>Archivos enviados</th><td>${fileCell}</td></tr>
                </table>
              </div>
              <a href="?id=99&action=editsubmission">Agregar entrega</a>
              <a class="btn btn-primary" href="?id=99&action=submit">Enviar tarea</a>
            </main>
            <footer><h1>Pie de página</h1></footer>`;
        }
      } else if (u.pathname.endsWith('/mod/assign/view.php') && u.searchParams.get('id') === '101') {
        body = `
          <nav class="breadcrumb"><a href="${portal}course/view.php?id=77" title="26B SISTEMAS: DISTRIBUIDOS">26B_77-DIST</a></nav>
          <main role="main" id="region-main">
            <h1>Laboratorio 10</h1>
            <div class="submissionstatustable">
              <table>
                <tr><th>Estado de la entrega</th><td>Todavía no se han realizado envíos</td></tr>
                <tr><th>Fecha de entrega</th><td>15 de diciembre de 2099, 23:59</td></tr>
              </table>
            </div>
          </main>`;
      } else {
        body = '<main id="region-main"><p>Área personal</p></main>';
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-moodle4-ajax',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  const accountId = browser.current();

  // 1. Capture via Moodle 4.x read-only AJAX course discovery; write AJAX is aborted; forceview=1 is canonicalized.
  const capture = await browser.fetch({ jobId: 'moodle4-ajax-capture', accountId });
  assert.equal(capture.kind, 'success');
  if (capture.kind !== 'success') return;
  assert.ok(readAjaxHits >= 1, 'Expected allowlisted read-only Moodle 4.x AJAX POST to succeed');
  assert.equal(writeAjaxHits, 0, 'Expected non-allowlisted write AJAX POST to be aborted under secureContext');
  assert.equal(capture.assignments.length, 1);
  assert.equal(capture.assignments[0]?.externalId, '99');
  assert.equal(capture.assignments[0]?.title, 'Laboratorio 09');
  assert.equal(capture.assignments[0]?.course, '26B SISTEMAS: COMPILADORES');
  assert.equal(capture.assignments[0]?.activityUrl, `${portal}mod/assign/view.php?id=99`);

  // 2. Submit using the canonicalized activityUrl and Moodle <a class="btn"> submit + <input type="submit"> confirmation.
  const pdfPath = join(root, 'lab09.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4 lab 09 anchor submit');
  await writeFile(pdfPath, pdfBytes, { mode: 0o600 });
  const delivery = await browser.submit({
    accountId,
    jobId: 'moodle4-anchor-submit-99',
    externalId: '99',
    activityUrl: capture.assignments[0]!.activityUrl,
    pdfId: 'pdf-99',
    localFilePath: pdfPath,
    originalName: 'Lab09.pdf',
    sha256: createHash('sha256').update(pdfBytes).digest('hex'),
  });
  assert.equal(delivery.state, 'confirmed');
  assert.equal(uploadedName, 'Lab09.pdf');
  assert.equal(submitted, true);

  // 3. When my/ and my/courses.php yield zero courses, capture falls back to user/profile.php user/view.php?course=... links.
  dashboardMode = 'profile-fallback';
  const fallbackCapture = await browser.fetch({ jobId: 'moodle4-profile-fallback', accountId });
  assert.equal(fallbackCapture.kind, 'success');
  if (fallbackCapture.kind !== 'success') return;
  assert.equal(fallbackCapture.assignments.length, 1);
  assert.equal(fallbackCapture.assignments[0]?.externalId, '101');
  assert.equal(fallbackCapture.assignments[0]?.title, 'Laboratorio 10');
  assert.equal(fallbackCapture.assignments[0]?.course, '26B SISTEMAS: DISTRIBUIDOS');
  assert.equal(fallbackCapture.assignments[0]?.activityUrl, `${portal}mod/assign/view.php?id=101`);
});

test('file-picker upload POST followed by wait failure settles to needs_verification instead of failed', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-upload-mutated-'));

  let uploadPostHits = 0;

  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      if (u.pathname.endsWith('/repository/repository_ajax.php') && request.method() === 'POST') {
        uploadPostHits += 1;
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ id: 1, file: 'stalled-draft.pdf' }),
        });
      }
      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div>`;
      } else if (u.pathname.endsWith('/mod/assign/view.php') && u.searchParams.get('id') === '202') {
        if (u.searchParams.get('action') === 'editsubmission') {
          body = `
            <main id="region-main">
              <h1>Tarea con carga incompleta</h1>
              <form method="post" action="?id=202&action=savesubmission">
                <div class="filemanager">
                  <div class="fp-btn-add"><a href="#" role="button" id="open-picker">Agregar...</a></div>
                  <div class="fp-content"></div>
                </div>
                <button type="submit">Guardar cambios</button>
              </form>
              <div id="filepicker-dialog" style="display:none">
                <div class="fp-repo-area">
                  <div class="fp-repo" id="repo-upload"><a href="#">Subir un archivo</a></div>
                </div>
                <div class="fp-upload-form" id="active-upload-form" style="display:none">
                  <input type="file" name="repo_upload_file" id="picker-file">
                  <input type="text" name="title" id="picker-title">
                  <button type="button" class="fp-upload-btn" id="picker-upload-btn">Subir este archivo</button>
                </div>
              </div>
              <script>
                document.getElementById('open-picker').addEventListener('click', (e) => {
                  e.preventDefault();
                  const dlg = document.getElementById('filepicker-dialog');
                  dlg.classList.add('moodle-dialogue-focused');
                  dlg.style.display = 'block';
                });
                document.getElementById('repo-upload').addEventListener('click', (e) => {
                  e.preventDefault();
                  document.getElementById('active-upload-form').style.display = 'block';
                });
                document.getElementById('picker-upload-btn').addEventListener('click', () => {
                  // Fire real upload POST, then omit rendering .fp-file so the post-upload wait times out.
                  void fetch(${JSON.stringify(`${portal}repository/repository_ajax.php?action=upload`)}, {
                    method: 'POST',
                    headers: { 'content-type': 'application/x-www-form-urlencoded' },
                    body: 'action=upload',
                  });
                });
              </script>
            </main>`;
        } else {
          body = `
            <main id="region-main">
              <h1>Tarea con carga incompleta</h1>
              <div class="submissionstatustable">
                <table>
                  <tr><th>Estado de la entrega</th><td>Todavía no se han realizado envíos</td></tr>
                  <tr><th>Archivos enviados</th><td></td></tr>
                </table>
              </div>
              <a href="?id=202&action=editsubmission">Agregar entrega</a>
            </main>`;
        }
      } else {
        body = `<a href="${portal}mod/assign/view.php?id=202">Tarea con carga incompleta</a>`;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-upload-mutated',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');

  const pdfPath = join(root, 'stalled-draft.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4 stalled draft upload test');
  await writeFile(pdfPath, pdfBytes, { mode: 0o600 });

  const result = await browser.submit({
    accountId: browser.current(),
    jobId: 'upload-post-mutated-202',
    externalId: '202',
    activityUrl: `${portal}mod/assign/view.php?id=202`,
    pdfId: 'pdf-202',
    localFilePath: pdfPath,
    originalName: 'stalled-draft.pdf',
    sha256: createHash('sha256').update(pdfBytes).digest('hex'),
  });

  assert.equal(uploadPostHits, 1, 'Expected file-picker upload POST to reach the portal');
  assert.equal(result.state, 'needs_verification', 'Post-upload failure must settle to needs_verification, not failed');
});

test('Moodle 4.x filepicker async repository_ajax list form-rerender race still uploads and confirms cleanly', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-fp-race-'));
  let submitted = false;
  let uploadedFileName = '';
  let uploadedPdfBytes = Buffer.alloc(0);
  let repoListCalls = 0;
  let uploadCalls = 0;

  const launch = async (profileDir: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await req.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      if (u.pathname.endsWith('/repository/repository_ajax.php') && u.searchParams.get('action') === 'list') {
        repoListCalls += 1;
        // Simulate real Moodle 4.x network latency before returning repo upload metadata.
        await sleep(300);
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ nologin: true, upload: { label: 'Adjunto', id: 'repo-form' }, repo_id: 5 }),
        });
        return;
      }
      if (u.pathname.endsWith('/repository/repository_ajax.php') && u.searchParams.get('action') === 'upload') {
        uploadCalls += 1;
        await route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ id: 987654, file: uploadedFileName || 'Articulo.pdf' }),
        });
        return;
      }
      if (u.pathname.endsWith('/pluginfile.php/77/assignsubmission_file/submission_files/1/Articulo.pdf')) {
        await route.fulfill({ status: 200, contentType: 'application/pdf', body: uploadedPdfBytes });
        return;
      }
      if (u.pathname.endsWith('/mod/assign/view.php') && req.method() === 'POST') {
        submitted = true;
        await route.fulfill({ status: 303, headers: { location: `${portal}mod/assign/view.php?id=303` } });
        return;
      }
      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div>`;
      } else if (u.pathname.endsWith('/mod/assign/view.php') && u.searchParams.get('id') === '303') {
        if (u.searchParams.get('action') === 'editsubmission') {
          body = `
            <main>
              <h1>Threads en Java</h1>
              <form method="post" action="${portal}mod/assign/view.php?id=303">
                <div class="filemanager w-100 fm-loaded fm-updating">
                  <div class="fp-btn-add"><a href="#" id="open-fp">Agregar...</a></div>
                  <div class="fp-content"></div>
                </div>
                <div id="picker-host"></div>
                <button type="submit">Guardar cambios</button>
              </form>
              <script>
                setTimeout(() => {
                  const fm = document.querySelector('.filemanager');
                  fm.classList.remove('fm-updating');
                  fm.classList.add('fm-nofiles');
                }, 120);
                function renderUploadForm(container) {
                  container.innerHTML =
                    '<div class="moodle-dialogue filepicker moodle-dialogue-focused">' +
                      '<div class="fp-repo-area"><div class="fp-repo active">Subir un archivo</div></div>' +
                      '<div class="fp-upload-form">' +
                        '<input type="file" name="repo_upload_file" />' +
                        '<input type="text" name="title" />' +
                        '<button type="button" class="fp-upload-btn">Subir este archivo</button>' +
                      '</div>' +
                    '</div>';
                  container.querySelector('.fp-upload-btn').addEventListener('click', async () => {
                    const input = container.querySelector('input[type="file"]');
                    const title = container.querySelector('input[name="title"]');
                    if (!input || !input.files || input.files.length === 0) {
                      container.querySelector('.filepicker').classList.remove('moodle-dialogue-focused');
                      const err = document.createElement('div');
                      err.className = 'moodle-dialogue moodle-dialogue-focused';
                      err.innerHTML = '<div>Error No se han adjuntado archivos</div><button type="button" class="fp-msg-butok">OK</button>';
                      err.querySelector('.fp-msg-butok').addEventListener('click', () => {
                        err.remove();
                        container.querySelector('.filepicker').classList.add('moodle-dialogue-focused');
                      });
                      container.appendChild(err);
                      return;
                    }
                    const name = (title && title.value) || input.files[0].name;
                    await fetch('${portal}repository/repository_ajax.php?action=upload', { method: 'POST', body: name });
                    const fp = container.querySelector('.filepicker');
                    if (fp) fp.remove();
                    const fm = document.querySelector('.filemanager');
                    fm.classList.remove('fm-nofiles');
                    fm.querySelector('.fp-content').innerHTML = '<div class="fp-file"><span>' + name + '</span></div>';
                  });
                }
                document.getElementById('open-fp').addEventListener('click', (event) => {
                  event.preventDefault();
                  const host = document.getElementById('picker-host');
                  // Render skeleton immediately (reproducing Moodle 4.x cached upload repo),
                  // then wipe & re-render the form when repository_ajax.php?action=list resolves.
                  renderUploadForm(host);
                  fetch('${portal}repository/repository_ajax.php?action=list', {
                    method: 'POST',
                    headers: { 'content-type': 'application/x-www-form-urlencoded' },
                    body: 'repo_id=5',
                  })
                    .then(() => renderUploadForm(host));
                });
              </script>
            </main>`;
        } else {
          body = `
            <main>
              <h1>Threads en Java</h1>
              <div class="submissionstatustable">
                <table>
                  <tr><th>Estado de la entrega</th><td>${submitted ? 'Enviado para calificar' : 'Todavía no se han realizado envíos'}</td></tr>
                  <tr><th>Archivos enviados</th><td>${submitted ? `<a href="${portal}pluginfile.php/77/assignsubmission_file/submission_files/1/Articulo.pdf">Articulo.pdf</a>` : ''}</td></tr>
                </table>
              </div>
              ${submitted ? '' : '<a href="?id=303&action=editsubmission">Agregar entrega</a>'}
            </main>`;
        }
      } else {
        body = `<a href="${portal}mod/assign/view.php?id=303">Threads en Java</a>`;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-fp-race',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');

  const pdfPath = join(root, 'Articulo.pdf');
  uploadedPdfBytes = Buffer.from('%PDF-1.5 race test payload for moodle filepicker');
  uploadedFileName = 'Articulo.pdf';
  await writeFile(pdfPath, uploadedPdfBytes, { mode: 0o600 });

  const result = await browser.submit({
    accountId: browser.current(),
    jobId: 'fp-race-303',
    externalId: '303',
    activityUrl: `${portal}mod/assign/view.php?id=303`,
    pdfId: 'pdf-303',
    localFilePath: pdfPath,
    originalName: 'Articulo.pdf',
    sha256: createHash('sha256').update(uploadedPdfBytes).digest('hex'),
  });

  assert.equal(repoListCalls, 1, 'Expected repository_ajax.php?action=list to have been called');
  assert.equal(uploadCalls, 1, 'Expected repository_ajax.php?action=upload to succeed once');
  assert.equal(result.state, 'confirmed', 'Delivery must confirm cleanly despite async filepicker form re-render');
  assert.equal(result.evidence?.fileName, 'Articulo.pdf');
});

test('PersonalBrowser.fetch returns submittedExternalIds without loading heavy images, and PersonalBrowser.remove deletes submission in DUTIC', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-remove-'));
  let submitted = true;
  let imageRequestedDuringCapture = false;
  let connectedNotified = '';

  const launch = async (profileDir: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await req.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      if (u.pathname.endsWith('/logo.png')) {
        imageRequestedDuringCapture = true;
        return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('') });
      }
      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div>`;
      } else if (u.pathname.endsWith('/my/') || u.pathname.endsWith('/my/courses.php')) {
        body = `<img src="${portal}logo.png"><a href="${portal}course/view.php?id=55">Curso Test</a>`;
      } else if (u.pathname.endsWith('/course/view.php')) {
        body = `<h1>26B TEST: CURSO</h1><a href="${portal}mod/assign/view.php?id=404">Tarea Entregada</a><a href="${portal}mod/assign/view.php?id=405">Tarea Abierta</a>`;
      } else if (u.pathname.endsWith('/mod/assign/view.php')) {
        const id = u.searchParams.get('id');
        if (u.searchParams.get('action') === 'removesubmissionconfirm') {
          if (req.method() === 'POST') {
            submitted = false;
            await route.fulfill({ status: 303, headers: { location: `${portal}mod/assign/view.php?id=${id}` } });
            return;
          }
          body = `<main><h1>Confirmar</h1><form method="post" action="${portal}mod/assign/view.php?id=${id}&action=removesubmissionconfirm"><button type="submit">Continuar</button></form></main>`;
        } else if (id === '404') {
          body = `
            <main>
              <div class="page-header-headings"><h1>Tarea Entregada</h1></div>
              <div class="submissionstatustable"><table>
                <tr><th>Estado de la entrega</th><td>${submitted ? 'Enviado para calificar' : 'Todavía no se han realizado envíos'}</td></tr>
                <tr><th>Archivos enviados</th><td>${submitted ? `<a href="${portal}pluginfile.php/1/assignsubmission_file/submission_files/1/Doc.pdf">Doc.pdf</a>` : ''}</td></tr>
              </table></div>
              ${submitted ? `<form method="get" action="${portal}mod/assign/view.php"><input type="hidden" name="id" value="404"><input type="hidden" name="action" value="removesubmissionconfirm"><button type="submit">Borrar entrega</button></form>` : ''}
            </main>`;
        } else {
          body = `
            <main>
              <nav class="breadcrumb"><a href="${portal}course/view.php?id=55">26B TEST: CURSO</a></nav>
              <div class="page-header-headings"><h1>Tarea Abierta</h1></div>
              <div class="submissionstatustable"><table>
                <tr><th>Estado de la entrega</th><td>Todavía no se han realizado envíos</td></tr>
              </table></div>
            </main>`;
        }
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-remove',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });
  browser.onConnected((acc) => { connectedNotified = acc; });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  assert.equal(connectedNotified, browser.current());

  const fetched = await browser.fetch({ jobId: 's-1', accountId: browser.current() });
  assert.equal(fetched.kind, 'success');
  assert.equal(imageRequestedDuringCapture, false, 'Images must be aborted during read-only capture');
  assert.deepEqual(fetched.assignments.map((a) => a.externalId), ['405']);
  assert.deepEqual(fetched.submittedExternalIds, ['404']);

  const removed = await browser.remove({
    accountId: browser.current(),
    externalId: '404',
    activityUrl: `${portal}mod/assign/view.php?id=404`,
  });
  assert.equal(removed.state, 'removed');
  assert.equal(submitted, false);
});

test('Moodle 4.x show_recent_repository() race, private-repo switch, and read-only action=list mutation guard', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-fp-recent-repo-'));

  let listRequestCount = 0;
  let privateListCount = 0;
  let uploadListCount = 0;
  let draftListCount = 0;
  let uploadRequestCount = 0;
  const submittedIds = new Set<string>();
  const uploadedNames = new Map<string, string>();
  const pdfBytes = Buffer.from('%PDF-1.5 dutic recentrepository race regression test');

  const launch = async (profileDir: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profileDir, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await req.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      if (u.pathname.endsWith('/repository/draftfiles_ajax.php') && u.searchParams.get('action') === 'list') {
        draftListCount += 1;
        return route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ list: [] }) });
      }
      if (u.pathname.endsWith('/repository/repository_ajax.php') && u.searchParams.get('action') === 'list') {
        const repoKind = u.searchParams.get('repo') ?? 'upload';
        listRequestCount += 1;
        if (repoKind === 'private') privateListCount += 1;
        else uploadListCount += 1;
        await sleep(repoKind === 'private' ? 80 : 120);
        return route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ repo: repoKind, nologin: true }),
        });
      }
      if (u.pathname.endsWith('/repository/repository_ajax.php') && u.searchParams.get('action') === 'upload') {
        uploadRequestCount += 1;
        const id = u.searchParams.get('assignid') ?? '401';
        const name = (req.postData() ?? '').trim() || 'Entrega.pdf';
        uploadedNames.set(id, name);
        return route.fulfill({
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ id: 555, file: name }),
        });
      }
      if (u.pathname.endsWith('/mod/assign/view.php') && req.method() === 'POST') {
        const id = u.searchParams.get('id') ?? '';
        submittedIds.add(id);
        return route.fulfill({ status: 303, headers: { location: `${portal}mod/assign/view.php?id=${id}` } });
      }

      let body = '';
      if (u.pathname.endsWith('/user/profile.php')) {
        body = `<div class="userprofile"><dl><dt>Dirección de correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div>`;
      } else if (u.pathname.endsWith('/mod/assign/view.php')) {
        const id = u.searchParams.get('id') ?? '';
        const action = u.searchParams.get('action');
        if (action === 'editsubmission') {
          const initialRepo = id === '402' ? 'private' : 'upload';
          const ambiguousUpload = ['403', '404', '405'].includes(id);
          const listPayloadMode = id === '404' ? 'encoded-delete' : id === '405' ? 'multipart' : 'normal';
          body = `
            <main id="region-main">
              <h1>Tarea ${id}</h1>
              <form method="post" action="${portal}mod/assign/view.php?id=${id}">
                <div class="filemanager w-100 fm-loaded">
                  <div class="fp-btn-add"><a href="#" id="open-fp">Agregar...</a></div>
                  <div class="fp-content"></div>
                </div>
                <div id="picker-host"></div>
                <button type="submit">Guardar cambios</button>
              </form>
              <script>
                void fetch(${JSON.stringify(`${portal}repository/draftfiles_ajax.php?action=list`)}, {
                  method: 'POST',
                  headers: { 'content-type': 'application/x-www-form-urlencoded' },
                  body: 'action=list&itemid=123',
                });

                function mountUploadForm(contentEl) {
                  contentEl.innerHTML = ${ambiguousUpload}
                    ? '<div class="fp-upload-form"><input type="file" name="repo_upload_file"><input type="file" name="repo_upload_file_dup"><button type="button" class="fp-upload-btn">Subir este archivo</button></div>'
                    : '<div class="fp-upload-form"><input type="file" name="repo_upload_file"><input type="text" name="title"><button type="button" class="fp-upload-btn">Subir este archivo</button></div>';
                  const btn = contentEl.querySelector('.fp-upload-btn');
                  if (!btn) return;
                  btn.addEventListener('click', async () => {
                    const input = contentEl.querySelector('input[type="file"]');
                    const title = contentEl.querySelector('input[name="title"]');
                    if (!input || !input.files || input.files.length === 0) {
                      const err = document.createElement('div');
                      err.className = 'moodle-dialogue moodle-dialogue-focused';
                      err.innerHTML = '<div class="fp-msg fp-msg-error"><p class="fp-msg-text">No se han adjuntado archivos</p></div>';
                      document.getElementById('picker-host').appendChild(err);
                      return;
                    }
                    const name = (title && title.value) || input.files[0].name;
                    await fetch(${JSON.stringify(`${portal}repository/repository_ajax.php?action=upload&assignid=${id}`)}, {
                      method: 'POST',
                      body: name,
                    });
                    document.getElementById('picker-host').innerHTML = '';
                    document.querySelector('.filemanager .fp-content').innerHTML = '<div class="fp-file"><span>' + name + '</span></div>';
                  });
                }

                function loadRepo(contentEl, repoKind) {
                  contentEl.innerHTML = '<div class="fp-content-loading">Cargando...</div>';
                  const mode = ${JSON.stringify(listPayloadMode)};
                  let fetchInit;
                  if (mode === 'encoded-delete') {
                    fetchInit = {
                      method: 'POST',
                      headers: { 'content-type': 'application/x-www-form-urlencoded' },
                      body: '%61ction=delete&repo_id=5',
                    };
                  } else if (mode === 'multipart') {
                    const fd = new FormData();
                    fd.append('action', 'list');
                    fd.append('repo_id', '5');
                    fetchInit = { method: 'POST', body: fd };
                  } else {
                    fetchInit = {
                      method: 'POST',
                      headers: { 'content-type': 'application/x-www-form-urlencoded' },
                      body: 'action=list&repo_id=' + (repoKind === 'private' ? '3' : '5'),
                    };
                  }
                  fetch(${JSON.stringify(`${portal}repository/repository_ajax.php?action=list&repo=`)} + repoKind, fetchInit).then(() => {
                    if (repoKind === 'private') {
                      contentEl.innerHTML = '<div class="fp-private-list"><p>Sin archivos privados</p></div>';
                    } else {
                      // Real Moodle content.setContent(template): wipes any previous upload form and mounts a fresh empty one.
                      mountUploadForm(contentEl);
                    }
                  });
                }

                document.getElementById('open-fp').addEventListener('click', (event) => {
                  event.preventDefault();
                  const host = document.getElementById('picker-host');
                  const initialRepo = ${JSON.stringify(initialRepo)};
                  host.innerHTML =
                    '<div class="moodle-dialogue filepicker moodle-dialogue-focused">' +
                      '<div class="fp-repo-area">' +
                        '<div class="fp-repo' + (initialRepo === 'private' ? ' active' : '') + '" id="repo-private"><a href="#">Archivos privados</a></div>' +
                        '<div class="fp-repo' + (initialRepo === 'upload' ? ' active' : '') + '" id="repo-upload"><a href="#">Subir un archivo</a></div>' +
                      '</div>' +
                      '<div class="fp-content"></div>' +
                    '</div>';
                  const contentEl = host.querySelector('.fp-content');
                  host.querySelector('#repo-upload').addEventListener('click', (e) => {
                    e.preventDefault();
                    host.querySelectorAll('.fp-repo').forEach((n) => n.classList.remove('active'));
                    host.querySelector('#repo-upload').classList.add('active');
                    loadRepo(contentEl, 'upload');
                  });
                  // Auto-trigger Moodle show_recent_repository() immediately on modal open.
                  loadRepo(contentEl, initialRepo);
                });
              </script>
            </main>`;
        } else {
          const isSubmitted = submittedIds.has(id);
          const fileName = uploadedNames.get(id) ?? '';
          body = `
            <main id="region-main">
              <h1>Tarea ${id}</h1>
              <div class="submissionstatustable">
                <table>
                  <tr><th>Estado de la entrega</th><td>${isSubmitted ? 'Enviado para calificar' : 'Todavía no se han realizado envíos'}</td></tr>
                  <tr><th>Archivos enviados</th><td>${isSubmitted && fileName ? `<div class="fileuploadsubmission"><a href="${portal}pluginfile.php/${id}/assignsubmission_file/submission_files/1/${fileName}">${fileName}</a></div>` : ''}</td></tr>
                </table>
              </div>
              ${isSubmitted ? '' : `<a href="?id=${id}&action=editsubmission">Agregar entrega</a>`}
            </main>`;
        }
      } else {
        body = `<a href="${portal}mod/assign/view.php?id=401">Tarea 401</a>`;
      }
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-fp-recent-repo',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
  const accountId = browser.current();

  const pdfPath = join(root, 'Entrega.pdf');
  await writeFile(pdfPath, pdfBytes, { mode: 0o600 });
  const sha256 = createHash('sha256').update(pdfBytes).digest('hex');

  // 1. Live UNSA DUTIC race: recentrepository = "Subir un archivo" auto-fires action=list (120ms);
  //    must NOT click "Subir un archivo" a second time, so listRequestCount === 1 and delivery confirms.
  const recentUploadResult = await browser.submit({
    accountId,
    jobId: 'recent-upload-401',
    externalId: '401',
    activityUrl: `${portal}mod/assign/view.php?id=401`,
    pdfId: 'pdf-401',
    localFilePath: pdfPath,
    originalName: 'Entrega401.pdf',
    sha256,
  });
  assert.equal(recentUploadResult.state, 'confirmed');
  assert.equal(listRequestCount, 1, 'Expected exactly one repository_ajax.php?action=list when upload repo is already active');
  assert.equal(uploadRequestCount, 1, 'Expected exactly one upload POST');

  // 2. Non-upload recentrepository = "Archivos privados": waits for initial private list,
  //    clicks "Subir un archivo" ONCE, uploads cleanly, and confirms.
  listRequestCount = 0;
  privateListCount = 0;
  uploadListCount = 0;
  uploadRequestCount = 0;
  const recentPrivateResult = await browser.submit({
    accountId,
    jobId: 'recent-private-402',
    externalId: '402',
    activityUrl: `${portal}mod/assign/view.php?id=402`,
    pdfId: 'pdf-402',
    localFilePath: pdfPath,
    originalName: 'Entrega402.pdf',
    sha256,
  });
  assert.equal(recentPrivateResult.state, 'confirmed');
  assert.equal(privateListCount, 1, 'Expected initial private-repo action=list');
  assert.equal(uploadListCount, 1, 'Expected exactly one upload-repo action=list after clicking Subir un archivo');
  assert.equal(uploadRequestCount, 1, 'Expected exactly one upload POST');

  // 3. Read-only draftfiles_ajax.php?action=list and repository_ajax.php?action=list must NOT
  //    mark the page as mutated when a pre-upload guard fails before pickerUpload.click().
  draftListCount = 0;
  uploadListCount = 0;
  uploadRequestCount = 0;
  const preFlightFailResult = await browser.submit({
    accountId,
    jobId: 'preflight-list-403',
    externalId: '403',
    activityUrl: `${portal}mod/assign/view.php?id=403`,
    pdfId: 'pdf-403',
    localFilePath: pdfPath,
    originalName: 'Entrega403.pdf',
    sha256,
  });
  assert.ok(draftListCount >= 1, 'Expected read-only draftfiles_ajax.php?action=list POST to fire');
  assert.equal(uploadListCount, 1, 'Expected read-only repository_ajax.php?action=list POST to fire');
  assert.equal(uploadRequestCount, 0, 'Expected zero upload POSTs on ambiguous input pre-flight failure');
  assert.equal(preFlightFailResult.state, 'failed', 'Read-only action=list POSTs must not flip hasMutated() to true');

  // 4. Negative checks: URL-encoded %61ction=delete override or multipart/form-data on action=list
  //    MUST be treated as mutating (hasMutated() === true -> needs_verification).
  for (const [id, label] of [['404', 'percent-encoded action override'], ['405', 'multipart/form-data payload']] as const) {
    uploadListCount = 0;
    const smuggledResult = await browser.submit({
      accountId,
      jobId: `smuggled-list-${id}`,
      externalId: id,
      activityUrl: `${portal}mod/assign/view.php?id=${id}`,
      pdfId: `pdf-${id}`,
      localFilePath: pdfPath,
      originalName: `Entrega${id}.pdf`,
      sha256,
    });
    assert.equal(uploadListCount, 1, `Expected smuggled action=list (${label}) POST to fire`);
    assert.equal(
      smuggledResult.state,
      'needs_verification',
      `Smuggled action=list (${label}) must mark the page as mutated`,
    );
  }
});

test('personal browser disconnect cancels in-flight fetch cleanly and allows reconnect', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-cancel-'));
  t.diagnostic('Browser scratch for parent cleanup: ' + root);

  let releaseSlowCourse!: () => void;
  const slowCourseGate = new Promise<void>((resolve) => { releaseSlowCourse = resolve; });
  let slowCourseReached = false;

  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      if (u.pathname.endsWith('/user/profile.php')) {
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<body class="loggedin"><div class="userprofile"><dl><dt>Correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div></body>`,
        });
      }
      if (u.pathname.endsWith('/course/view.php')) {
        slowCourseReached = true;
        await slowCourseGate;
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div><h1>Curso Lento</h1></body>`,
        });
      }
      const body = u.pathname.endsWith('/my/') || u.pathname.endsWith('/my/courses.php')
        ? `<a href="${portal}course/view.php?id=10">Curso Lento</a>`
        : '<main>Portal</main>';
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-cancel-fetch',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    releaseSlowCourse();
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');

  const accountId = browser.current();
  const inFlightFetch = browser.fetch({ jobId: 'slow-fetch', accountId });
  for (let n = 0; n < 200 && !slowCourseReached; n++) await sleep(25);
  assert.equal(slowCourseReached, true, 'Expected in-flight fetch to reach slow course');

  const disconnected = await browser.disconnect();
  assert.equal(disconnected.state, 'disconnected');
  assert.equal(disconnected.busy, false);

  const fetchOutcome = await inFlightFetch;
  assert.equal(fetchOutcome.kind, 'unavailable');

  // Reconnecting afterwards succeeds cleanly.
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  assert.equal((await browser.status()).state, 'connected');
});

test('personal browser SSR fetch crawls courses/assignments fast and flags login redirect as session_expired', async (t) => {
  assert.ok(process.env.DATABASE_URL, 'Run in Docker with isolated PostgreSQL.');
  const url = new URL(process.env.DATABASE_URL);
  const database = 'browser_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: url.href });
  await admin.query('create database ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({ connectionString: url.href });
  await migrate(drizzle(pool), { migrationsFolder: 'src/adapters/persistence/migrations' });
  const root = await mkdtemp(join(tmpdir(), 'personal-browser-ssr-'));
  t.diagnostic('Browser scratch for parent cleanup: ' + root);

  let expireDuringActivityFetch = false;

  const launch = async (profile: string, headless: boolean): Promise<BrowserContext> => {
    const context = await chromium.launchPersistentContext(profile, {
      headless: true,
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    });
    if (!headless) await context.addCookies([{ name: 'MoodleSession', value: 'synthetic-session', url: portal }]);
    await context.route('**/*', async (route) => {
      const request = route.request();
      const u = new URL(request.url());
      if (u.origin !== new URL(portal).origin) return route.abort();
      if (!(await request.headerValue('cookie'))?.includes('MoodleSession=synthetic-session')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<form id="login"><input name="username"></form>' });
      }
      if (u.pathname.endsWith('/user/profile.php')) {
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<body class="loggedin"><div class="userprofile"><dl><dt>Correo</dt><dd><a href="mailto:${email}">${email}</a></dd></dl></div></body>`,
        });
      }
      if (u.pathname.endsWith('/course/view.php')) {
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<body class="loggedin"><div class="usermenu"><a href="/2099B/user/profile.php">Perfil</a></div><div class="page-header-headings"><h1>Curso SSR</h1></div><a href="/2099B/mod/assign/view.php?id=501">Abierta</a><a href="/2099B/mod/assign/view.php?id=502">Entregada</a><a href="/2099B/mod/assign/view.php?id=503">Restringida</a></body>`,
        });
      }
      if (u.pathname.endsWith('/mod/assign/view.php')) {
        const id = u.searchParams.get('id');
        if (expireDuringActivityFetch && id === '502') {
          return route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: '<form id="login"><input name="username"></form>',
          });
        }
        if (id === '503') {
          return route.fulfill({
            contentType: 'text/html; charset=utf-8',
            body: '<body class="loggedin"><div class="availabilityinfo">No disponible</div></body>',
          });
        }
        const submitted = id === '502';
        return route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<body class="loggedin"><div class="usermenu"><a href="/2099B/user/profile.php">Perfil</a></div><div class="page-header-headings"><h1>Tarea ${id}</h1></div><nav class="breadcrumb"><a href="/2099B/course/view.php?id=20">Curso SSR</a></nav><div class="submissionstatustable"><table><tr><th>Estado de la entrega</th><td>${submitted ? 'Enviado para calificar' : 'Todavía no se han realizado envíos'}</td></tr></table></div></body>`,
        });
      }
      const body = u.pathname.endsWith('/my/') || u.pathname.endsWith('/my/courses.php')
        ? `<a href="${portal}course/view.php?id=20">Curso SSR</a>`
        : '<main>Portal</main>';
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<body class="loggedin"><div class="usermenu"><a href="${portal}user/profile.php">Perfil</a></div>${body}</body>`,
      });
    });
    return context;
  };

  const browser = new PersonalBrowser(pool, {
    portalUrl: portal,
    profileDir: join(root, 'profiles'),
    accountNamespace: 'personal-ssr-capture',
    initialAccountId: 'initial',
    viewer: { async start() {}, async stop() {} },
  }, { launch, loginTimeoutMs: 15000, loginPollMs: 20 });

  t.after(async () => {
    await browser.close();
    await pool.end();
    await admin.query('drop database ' + database);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });

  await browser.initialize();
  await browser.connect(email);
  for (let n = 0; n < 500 && (await browser.status()).state === 'connecting'; n++) await sleep(20);
  const accountId = browser.current();

  const ok = await browser.fetch({ jobId: 'ssr-ok', accountId });
  assert.equal(ok.kind, 'success');
  if (ok.kind !== 'success') return;
  assert.deepEqual(ok.assignments.map((a) => a.externalId), ['501']);
  assert.equal(ok.assignments[0]?.course, 'Curso SSR');
  assert.deepEqual(ok.submittedExternalIds, ['502']);

  expireDuringActivityFetch = true;
  const expired = await browser.fetch({ jobId: 'ssr-expired', accountId });
  assert.equal(expired.kind, 'session_expired');
  assert.equal((await browser.status()).state, 'expired');
});
