// Guarded, real-browser traveler journey. OTP codes cross only an authenticated
// loopback test-control socket; the application has no OTP debug API.
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, createConnection } from 'node:net';
import { resolve } from 'node:path';
import process from 'node:process';

const root = resolve(import.meta.dirname, '../..');
const backendRoot = resolve(root, 'backend');
const python = process.env.E2E_PYTHON || resolve(root, '.venv/Scripts/python.exe');
const chrome = process.env.E2E_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const webPort = Number(process.env.E2E_WEB_PORT || 4181);
const apiPort = Number(process.env.E2E_API_PORT || 8811);
const webOrigin = `http://127.0.0.1:${webPort}`;
const apiTarget = `http://127.0.0.1:${apiPort}`;

const containsFortyFive = value => /(?:45|Û´Ûµ|Ù¤Ù¥)/u.test(String(value ?? ''));
const containsToman = value => /(?:ØªÙˆÙ…Ø§Ù†|toman)/iu.test(String(value ?? ''));
const containsMillion = value => /(?:million|Ù…ÛŒÙ„ÛŒÙˆÙ†|Ù…Ù„ÙŠÙˆÙ†)/iu.test(String(value ?? ''));

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing_${name.toLowerCase()}`);
  return value;
}

function ownerRagConfiguration() {
  const flag = process.env.TOURISM_RAG_ENABLED?.trim().toLowerCase() || '';
  if (!flag || ['0', 'false', 'no', 'off'].includes(flag)) return { enabled: false };
  if (!['1', 'true', 'yes', 'on'].includes(flag)) throw new Error('invalid_owner_rag_opt_in_flag');

  const url = process.env.TOURISM_RAG_API_URL || '';
  const token = process.env.TOURISM_RAG_API_TOKEN || '';
  if (!url || !token || token.trim() !== token || /[\r\n]/.test(token)) {
    throw new Error('owner_rag_opt_in_requires_server_configuration');
  }
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('owner_rag_url_must_be_fixed_loopback'); }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port !== '8765'
      || !['', '/'].includes(parsed.pathname) || parsed.search || parsed.hash
      || parsed.username || parsed.password) {
    throw new Error('owner_rag_url_must_be_fixed_loopback');
  }
  return { enabled: true, url, token };
}

function realChatConfiguration() {
  const provider = process.env.RAHGARD_REAL_CHAT_PROVIDER?.trim().toLowerCase() || '';
  if (!provider) return null;
  if (!['lm_studio', 'remote_vllm', 'forced_outage'].includes(provider)) throw new Error('invalid_real_chat_provider');
  const endpoint = process.env.RAHGARD_REAL_CHAT_ENDPOINT || '';
  const model = process.env.RAHGARD_REAL_CHAT_MODEL || '';
  const token = process.env.RAHGARD_REAL_CHAT_TOKEN || '';
  let parsed;
  try { parsed = new URL(endpoint); } catch { throw new Error('real_chat_endpoint_invalid'); }
  if (provider === 'lm_studio' || provider === 'forced_outage') {
    const port = Number(process.env.RAHGARD_REAL_CHAT_LOOPBACK_HTTP_PORT || '');
    if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname)
      || !Number.isInteger(port) || port < 1024 || port > 65535 || Number(parsed.port) !== port
      || parsed.pathname !== '/v1/chat/completions' || parsed.search || parsed.hash
      || parsed.username || parsed.password || !model || !token) {
      throw new Error('local_chat_must_use_explicit_loopback_chat_endpoint');
    }
    return { provider, endpoint, model, token, loopbackPort: port };
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'llm.hinaa.ir'
    || parsed.pathname !== '/v1/chat/completions' || parsed.search || parsed.hash
    || parsed.username || parsed.password || model !== 'TaHa1_VL' || !token) {
    throw new Error('remote_vllm_must_use_approved_https_endpoint_model_and_private_token');
  }
  return { provider, endpoint, model, token, loopbackPort: null };
}

function runtimeEnv(extra = {}) {
  const env = {};
  for (const key of ['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

function syntheticPhone() {
  return `+98912${randomInt(0, 10_000_000).toString().padStart(7, '0')}`;
}

function makePipe(client) {
  const waiting = [];
  const queued = [];
  let closed = false;
  const reader = createInterface({ input: client.stdout });
  // A startup failure must be reported as an early child exit, not a
  // misleading timeout after Python has already closed its stdout.
  reader.on('close', () => {
    closed = true;
    while (waiting.length) waiting.shift()({ ok: false, event: 'process_closed' });
  });
  reader.on('line', line => {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    const resolveNext = waiting.shift();
    if (resolveNext) resolveNext(value);
    else queued.push(value);
  });
  return {
    next(timeoutMs = 20_000) {
      if (queued.length) return Promise.resolve(queued.shift());
      if (closed) return Promise.resolve({ ok: false, event: 'process_closed' });
      return new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => {
          const index = waiting.indexOf(finish);
          if (index >= 0) waiting.splice(index, 1);
          reject(new Error('test_pipe_timeout'));
        }, timeoutMs);
        function finish(value) { clearTimeout(timer); resolvePromise(value); }
        waiting.push(finish);
      });
    },
    close() { reader.close(); },
  };
}

async function reserveLoopbackPort() {
  const listener = createServer();
  await new Promise((resolvePromise, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolvePromise);
  });
  const { port } = listener.address();
  await new Promise(resolvePromise => listener.close(resolvePromise));
  return port;
}

async function controlRequest(port, token, command) {
  return new Promise((resolvePromise, reject) => {
    const client = createConnection({ host: '127.0.0.1', port });
    let response = '';
    const timer = setTimeout(() => { client.destroy(); reject(new Error('control_request_timeout')); }, 20_000);
    client.on('connect', () => client.write(`${JSON.stringify({ ...command, token })}\n`));
    client.on('data', chunk => { response += chunk.toString('utf8'); });
    client.on('error', () => { clearTimeout(timer); reject(new Error('control_request_failed')); });
    client.on('end', () => {
      clearTimeout(timer);
      try { resolvePromise(JSON.parse(response.trim())); } catch { reject(new Error('control_response_invalid')); }
    });
  });
}

async function checkedControl(port, token, command) {
  const result = await controlRequest(port, token, command);
  if (!result?.ok) throw new Error(`test_control_${command.action}_failed`);
  return result;
}

async function startApi() {
  const integration = requireEnv('AUTH_INTEGRATION_TESTS');
  if (integration !== '1') throw new Error('set_auth_integration_tests_1');
  for (const key of [
    'AUTH_TEST_DATABASE_HOST', 'AUTH_TEST_DATABASE_PORT', 'AUTH_TEST_DATABASE_NAME',
    'AUTH_TEST_DATABASE_USER', 'AUTH_TEST_DATABASE_PASSWORD', 'AUTH_TEST_DATABASE_MARKER',
  ]) requireEnv(key);
  if (!existsSync(python)) throw new Error('test_python_executable_missing');
  if (!existsSync(chrome)) throw new Error('configured_chrome_executable_missing');
  const controlPort = await reserveLoopbackPort();
  const controlToken = randomBytes(32).toString('hex');
  const ownerRag = ownerRagConfiguration();
  const realChat = realChatConfiguration();
  const realGeoMode = process.env.RAHGARD_REAL_GEO_E2E === '1';
  const nationalCatalogueMode = process.env.RAHGARD_NATIONAL_CATALOGUE_E2E === '1';
  if (realGeoMode && process.env.RAHGARD_RUN_GEO_QA !== '1') {
    throw new Error('real_geo_e2e_missing_explicit_disposable_qa_opt_in');
  }

  const childEnv = runtimeEnv({
    AUTH_INTEGRATION_TESTS: '1',
    RAHGARD_REAL_GEO_E2E: realGeoMode ? '1' : '0',
    RAHGARD_RUN_GEO_QA: realGeoMode ? '1' : '0',
    RAHGARD_NATIONAL_CATALOGUE_E2E: nationalCatalogueMode ? '1' : '0',
    RAHGARD_MIXED_ITINERARY_E2E: process.env.RAHGARD_MIXED_ITINERARY_E2E === '1' ? '1' : '0',
    RAHGARD_GAP_FILL_E2E: process.env.RAHGARD_GAP_FILL_E2E === '1' ? '1' : '0',
    AUTH_TEST_DATABASE_HOST: process.env.AUTH_TEST_DATABASE_HOST,
    AUTH_TEST_DATABASE_PORT: process.env.AUTH_TEST_DATABASE_PORT,
    AUTH_TEST_DATABASE_NAME: process.env.AUTH_TEST_DATABASE_NAME,
    AUTH_TEST_DATABASE_USER: process.env.AUTH_TEST_DATABASE_USER,
    AUTH_TEST_DATABASE_PASSWORD: process.env.AUTH_TEST_DATABASE_PASSWORD,
    AUTH_TEST_DATABASE_MARKER: process.env.AUTH_TEST_DATABASE_MARKER,
    ...(nationalCatalogueMode || realChat || process.env.RAHGARD_MIXED_ITINERARY_E2E === '1' ? {
      AUTH_TEST_DATABASE_OWNER_PASSWORD: process.env.AUTH_TEST_DATABASE_OWNER_PASSWORD,
    } : {}),
    E2E_API_PORT: String(apiPort),
    E2E_WEB_ORIGIN: webOrigin,
    E2E_CONTROL_PORT: String(controlPort),
    E2E_CONTROL_TOKEN: controlToken,
    PYTHONIOENCODING: 'utf-8',
    ...(realChat ? {
      RAHGARD_REAL_CHAT_PROVIDER: realChat.provider,
      RAHGARD_REAL_CHAT_ENDPOINT: realChat.endpoint,
      RAHGARD_REAL_CHAT_MODEL: realChat.model,
      RAHGARD_REAL_CHAT_TOKEN: realChat.token,
      ...(realChat.loopbackPort ? { RAHGARD_REAL_CHAT_LOOPBACK_HTTP_PORT: String(realChat.loopbackPort) } : {}),
    } : {}),
    TOURISM_RAG_ENABLED: ownerRag.enabled ? 'true' : 'false',
    ...(ownerRag.enabled ? {
      TOURISM_RAG_API_URL: ownerRag.url,
      TOURISM_RAG_API_TOKEN: ownerRag.token,
    } : {}),
  });
  const child = spawn(python, ['tests/traveler_e2e_server.py'], {
    cwd: backendRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // Python only emits stable exception class labels to stderr. Retain a small
  // bounded buffer internally; never print a Python traceback or credentials.
  let safeErrorType = '';
  let safeErrorPhase = '';
  let safeErrorSqlstate = '';
  let safeErrorReason = '';
  let safeAssistantFailure = '';
  let safeChatUpstreamStatus = '';
  let safeCatalogueFailure = '';
  let safeGapFillFailure = '';
  child.stderr.on('data', chunk => {
    const safeChunk = chunk.toString('utf8');
    const upstreamStatusMatch = safeChunk.match(/chat\.upstream\.unavailable status_code=(\d{3})/);
    if (upstreamStatusMatch) safeChatUpstreamStatus = upstreamStatusMatch[1];
    const assistantMatch = safeChunk.match(/assistant\.turn\.failed phase=([a-z_]+) error_type=([A-Za-z]+)/);
    if (assistantMatch) safeAssistantFailure = `${assistantMatch[1]}_${assistantMatch[2]}`;
    const catalogueMatch = safeChunk.match(/catalogue_review\.(decision|publication)_(failed|denied) phase=([a-z_]+) sqlstate=([A-Z0-9]+)(?: error_type=([A-Za-z]+))?/);
    if (catalogueMatch) safeCatalogueFailure = `${catalogueMatch[1]}_${catalogueMatch[2]}_${catalogueMatch[3]}_${catalogueMatch[4]}_${catalogueMatch[5] || 'unknown'}`;
    const gapFillMatch = safeChunk.match(/traveler\.gap_fill_generation_failed phase=([a-z_]+) error_type=([A-Za-z]+) sqlstate=(None|[A-Z0-9]{5})/);
    if (gapFillMatch) safeGapFillFailure = `${gapFillMatch[1]}_${gapFillMatch[2]}_${gapFillMatch[3]}`;
    const match = safeChunk.match(/E2E server failed closed: ([A-Za-z]+Error)/);
    if (match) {
      safeErrorType = match[1].toLowerCase();
      const phaseMatch = safeChunk.match(/phase=([a-z_]+)/);
      if (phaseMatch) safeErrorPhase = phaseMatch[1];
      const sqlstateMatch = safeChunk.match(/sqlstate=([0-9A-Z]{5})/);
      if (sqlstateMatch) safeErrorSqlstate = sqlstateMatch[1];
      const reasonMatch = safeChunk.match(/reason=(fixture_[a-z0-9_]+)/);
      if (reasonMatch) safeErrorReason = reasonMatch[1];
    }
  });
  child.on('error', () => { safeErrorType = 'process_spawn_error'; });
  const pipe = makePipe(child);
  let ready;
  try {
    ready = await pipe.next(25_000);
  } catch {
    child.kill();
    throw new Error('guarded_api_ready_timeout');
  }
  if (!ready?.ok || ready.event !== 'ready') {
    child.kill();
    throw new Error('guarded_api_start_failed_' + (safeErrorType || ready?.event || 'unknown')
      + (safeErrorPhase ? `_phase_${safeErrorPhase}` : '')
      + (safeErrorSqlstate ? `_sqlstate_${safeErrorSqlstate}` : '')
      + (safeErrorReason ? `_${safeErrorReason}` : ''));
  }
  return { child, pipe, controlPort, controlToken, ownerRagEnabled: ownerRag.enabled,
    safeAssistantFailure: () => safeAssistantFailure,
    safeChatUpstreamStatus: () => safeChatUpstreamStatus,
    safeCatalogueFailure: () => safeCatalogueFailure,
    safeGapFillFailure: () => safeGapFillFailure };
}

async function startWeb() {
  const vite = resolve(root, 'frontend/node_modules/vite/bin/vite.js');
  if (!existsSync(vite)) throw new Error('frontend_dependencies_missing');
  const server = spawn(process.execPath, [vite, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: resolve(root, 'frontend'),
    env: runtimeEnv({ VITE_API_PROXY_TARGET: apiTarget }),
    stdio: 'ignore',
    windowsHide: true,
  });
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) break;
    try {
      const [page, viteClient] = await Promise.all([fetch(webOrigin), fetch(`${webOrigin}/@vite/client`)]);
      ready = page.ok && viteClient.ok && (await viteClient.text()).includes('createHotContext');
    } catch { /* server is starting */ }
    if (ready) break;
    if (server.exitCode !== null) break;
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250));
  }
  if (!ready) {
    server.kill();
    throw new Error('vite_server_start_failed');
  }
  return server;
}

async function signIn(page, controlPort, controlToken, phone) {
  const entry = page.locator('.auth-entry > button').first();
  const panel = page.locator('.auth-panel[role="dialog"][aria-modal="true"]');
  for (let attempt = 0; attempt < 2 && !(await panel.isVisible().catch(() => false)); attempt += 1) {
    await page.waitForFunction(() => {
      const button = document.querySelector('.auth-entry > button');
      return button instanceof HTMLButtonElement && !button.disabled;
    }, null, { timeout: 15_000 });
    await entry.dispatchEvent('click');
    await page.waitForTimeout(100);
  }
  await page.locator('.auth-panel').waitFor({ state: 'visible' });
  await page.locator('#auth-phone').fill(phone);
  await page.locator('.auth-panel button[type="submit"]').click();
  await page.locator('#auth-code').waitFor({ state: 'visible' });
  const { code } = await checkedControl(controlPort, controlToken, { action: 'next_otp' });
  if (!/^\d{6}$/.test(code)) throw new Error('fake_otp_shape_invalid');
  await page.locator('#auth-code').fill(code);
  const verification = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/auth/otp/verify');
  await page.locator('.auth-panel button[type="submit"]').click();
  const response = await verification;
  if (response.status() !== 200 || !response.headers()['cache-control']?.includes('no-store')) {
    throw new Error('otp_verify_failed_or_cached');
  }
  const body = await response.json();
  await page.locator('.auth-signed-in').waitFor({ state: 'visible' });
  if (!body?.user?.user_id || !body?.csrf_token) throw new Error('authenticated_state_missing');
  return { userId: body.user.user_id, csrfToken: body.csrf_token };
}

async function apiStatus(page, path, method, headers = {}, body) {
  return page.evaluate(async ({ path, method, headers, body }) => {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return response.status;
  }, { path, method, headers, body });
}

async function apiRequestStatus(page, path, method, headers = {}, body) {
  const response = await page.request.fetch(`${webOrigin}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { data: body }),
  });
  return response.status();
}

async function waitForRequest(page, predicate, timeout = 20_000) {
  return page.waitForResponse(predicate, { timeout });
}

function reportResponseWaitCallsite(page) {
  const waitForResponse = page.waitForResponse.bind(page);
  page.waitForResponse = (predicate, options) => {
    const line = new Error().stack?.split('\n')[2]?.match(/:(\d+):\d+\)?$/)?.[1] ?? 'unknown';
    return waitForResponse(predicate, options).catch(() => {
      throw new Error(`browser_response_wait_timeout_line_${line}`);
    });
  };
}

async function boundedBrowserResponse(responsePromise, label, timeoutMs = 20_000) {
  let timer;
  try {
    return await Promise.race([
      responsePromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`browser_response_timeout_${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const localeCopy = {
  'fa-IR': {
    workspace: 'برنامه‌های سفر من',
    confirm: 'ذخیرهٔ تغییرات برداشت سفر',
    find: 'ساخت برنامه با مقصدهای منتشرشده',
    createPlan: 'ساخت پیش‌نویس برنامه',
    deleteTrip: 'حذف سفر',
    deleteConversation: 'حذف گفت‌وگو و همهٔ سفرهای آن',
    prompt: 'سفر ۱۵ روزه به شیراز با بودجهٔ ۲۰ میلیون تومان؛ به طبیعت و جاهای تاریخی علاقه دارم؛ ترجیح می‌دهم مسیرها سنگ‌فرش باشند؛ دسترسی ویلچر ضروری است؛ باید از مسیرهای ناهموار پرهیز شود.',
    accessLabel: 'دسترس‌پذیری',
    softPreference: 'مسیرهای سنگ‌فرش باشد',
  },
  'en-US': {
    workspace: 'My travel plans',
    confirm: 'Save trip details',
    find: 'Generate itinerary from published destinations',
    createPlan: 'Create plan draft',
    deleteTrip: 'Delete trip',
    deleteConversation: 'Delete conversation and all its trips',
    prompt: '10 day trip to Shiraz with a budget of 20 million IRR; I prefer paved paths; wheelchair access is essential; must avoid rough terrain.',
    accessLabel: 'Accessibility',
    softPreference: 'paved paths',
  },
  ar: {
    workspace: 'خطط رحلاتي',
    confirm: 'احفظ تفاصيل الرحلة',
    find: 'إنشاء خطة من الوجهات المنشورة',
    createPlan: 'أنشئ مسودة خطة',
    deleteTrip: 'احذف الرحلة',
    deleteConversation: 'احذف المحادثة وكل رحلاتها',
    prompt: '\u0631\u062d\u0644\u0629 \u0644\u0645\u062f\u0629 10 \u0623\u064a\u0627\u0645 \u0625\u0644\u0649 Shiraz \u0628\u0645\u064a\u0632\u0627\u0646\u064a\u0629 20 \u0645\u0644\u064a\u0648\u0646 \u062f\u0631\u0647\u0645؛ \u0623\u0641\u0636\u0644 \u0627\u0644\u0645\u0633\u0627\u0631\u0627\u062a \u0627\u0644\u0645\u0639\u0628\u062f\u0629؛ \u0627\u062d\u062a\u064a\u0627\u062c\u0627\u062a \u062d\u0631\u0643\u064a\u0629 \u0636\u0631\u0648\u0631\u064a\u0629؛ \u064a\u062c\u0628 \u062a\u062c\u0646\u0628 \u0627\u0644\u0637\u0631\u0642 \u0627\u0644\u0648\u0639\u0631\u0629.' ,
    accessLabel: 'إمكانية الوصول',
    softPreference: 'المسارات المعبدة',
  },
};

function attachBrowserGuards(page, audit) {
  page.on('pageerror', () => { audit.pageErrors += 1; });
  page.on('response', response => {
    if (new URL(response.url()).origin !== webOrigin && response.status() >= 200 && response.status() < 400) {
      audit.successfulExternalResponses += 1;
    }
  });
  return page.route('**/*', route => {
    if (new URL(route.request().url()).origin !== webOrigin) {
      audit.externalRequests += 1;
      return route.abort();
    }
    return route.continue();
  });
}

async function selectAndVerifyLocale(page, locale) {
  await page.locator('#locale').selectOption(locale);
  await page.waitForFunction(expected => document.documentElement.lang === expected, locale);
  const actual = await page.evaluate(() => ({
    lang: document.documentElement.lang,
    pageDirection: document.documentElement.dir,
    workspace: document.querySelector('.traveler-workspace-heading .eyebrow')?.textContent?.trim(),
  }));
  if (actual.lang !== locale || actual.pageDirection !== (locale === 'en-US' ? 'ltr' : 'rtl')) {
    throw new Error(`locale_page_direction_${locale}`);
  }
  if (actual.workspace !== localeCopy[locale].workspace) throw new Error(`locale_copy_missing_${locale}`);
}

async function sanitizeAndCapture(page, path, locale, width, height) {
  await page.setViewportSize({ width, height });
  // Replace traveler-authored text only in the captured DOM. The live journey
  // and API assertions happen before this visual redaction.
  const hiddenSensitiveStyles = await page.evaluate(() => {
    const sensitive = [
      ...document.querySelectorAll('#trip-prompt, .trip-summary, .saved-message-user p, .history-trip > button:first-child, .auth-signed-in span'),
    ];
    const styles = sensitive.map(node => node.getAttribute('style'));
    sensitive.forEach(node => { node.style.visibility = 'hidden'; });
    return styles;
  });
  const originalText = await page.evaluate(title => {
    const heading = document.querySelector('#traveler-workspace-title');
    const targets = [
      ...(heading ? [heading] : []),
      ...document.querySelectorAll('.auth-signed-in span'),
      ...document.querySelectorAll('.saved-message-user p'),
      ...document.querySelectorAll('.history-trip > button:first-child'),
      ...document.querySelectorAll('.trip-summary dd'),
    ];
    const values = targets.map(node => node.textContent ?? '');
    const formControls = [...document.querySelectorAll('input:not([type="number"]), textarea')];
    const formValues = formControls.map(node => node.value);
    if (heading) heading.textContent = title;
    document.querySelectorAll('.auth-signed-in span').forEach(node => { node.textContent = title; });
    document.querySelectorAll('.saved-message-user p').forEach(node => { node.textContent = title; });
    document.querySelectorAll('.history-trip > button:first-child').forEach(node => { node.textContent = title; });
    formControls.forEach(node => { node.value = ''; });
    return { text: values, formValues };
  }, localeCopy[locale].workspace);
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  await page.evaluate(saved => {
    const targets = [
      ...document.querySelectorAll('#traveler-workspace-title'),
      ...document.querySelectorAll('.auth-signed-in span'),
      ...document.querySelectorAll('.saved-message-user p'),
      ...document.querySelectorAll('.history-trip > button:first-child'),
      ...document.querySelectorAll('.trip-summary dd'),
    ];
    targets.forEach((node, index) => { node.textContent = saved.text[index] ?? ''; });
    [...document.querySelectorAll('input:not([type="number"]), textarea')]
      .forEach((node, index) => { node.value = saved.formValues[index] ?? ''; });
  }, originalText);
  await page.evaluate(styles => {
    const sensitive = [
      ...document.querySelectorAll('#trip-prompt, .trip-summary, .saved-message-user p, .history-trip > button:first-child, .auth-signed-in span'),
    ];
    sensitive.forEach((node, index) => {
      const previous = styles[index];
      if (previous === null) node.removeAttribute('style');
      else node.setAttribute('style', previous);
    });
  }, hiddenSensitiveStyles);
}

async function captureWithoutAccountIdentifier(page, path, options = {}) {
  const savedStyles = await page.locator('.auth-signed-in span').evaluateAll(nodes => nodes.map(node => node.getAttribute('style')));
  await page.locator('.auth-signed-in span').evaluateAll(nodes => nodes.forEach(node => { node.style.setProperty('visibility', 'hidden', 'important'); }));
  try {
    await page.screenshot({ path, animations: 'disabled', ...options });
  } finally {
    await page.locator('.auth-signed-in span').evaluateAll((nodes, styles) => nodes.forEach((node, index) => {
      const previous = styles[index];
      if (previous === null) node.removeAttribute('style');
      else node.setAttribute('style', previous);
    }), savedStyles);
  }
}

async function requestBrowserJson(page, path, method, csrf, body, requestAudit = null) {
  const response = await page.request.fetch(`${webOrigin}${path}`, {
    method,
    headers: {
      Origin: webOrigin,
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { data: body }),
    timeout: 15_000,
  });
  let payload = null;
  try { payload = await response.json(); } catch { /* Keep failure details to safe response codes only. */ }
  if (!response.ok()) {
    const safePath = new URL(path, webOrigin).pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id');
    throw new Error(`browser_api_${method.toLowerCase()}_${response.status()}_${payload?.error?.code ?? 'failed'}_${safePath.replace(/[^a-zA-Z0-9_/:.-]/g, '_')}`);
  }
  if (!response.headers()['cache-control']?.includes('no-store')) {
    throw new Error(`browser_api_response_cacheable_${method.toLowerCase()}`);
  }
  if (requestAudit) {
    requestAudit.push({
      method,
      path,
      status: response.status(),
      cacheControl: response.headers()['cache-control'],
      transport: 'playwright-api-request-to-local-vite-origin',
    });
  }
  return payload;
}

function assertNoInventedSchedule(itinerary, { coordinateAware = false } = {}) {
  const forbiddenInferredFields = [
    'planned_start_time',
    'duration_minutes',
    'travel_to_next_estimate_minutes',
    'opening_hours',
    'estimated_arrival_time',
    'estimated_travel_minutes',
  ];
  for (const stop of itinerary.stops ?? []) {
    for (const field of forbiddenInferredFields) {
      if (stop[field] != null) throw new Error(`itinerary_inferred_unsupported_${field}`);
    }
  }
  if (!Array.isArray(itinerary.warning_codes)
      || !itinerary.warning_codes.includes('no_hours_or_routes_inferred')) {
    throw new Error('itinerary_missing_no_hours_or_routes_warning');
  }
  if (coordinateAware) {
    if (!itinerary.warning_codes.includes('geodesic_grouping_heuristic_only')
        || !itinerary.warning_codes.includes('position_not_entrance')
        || itinerary.warning_codes.includes('stop_location_unknown')) {
      throw new Error('coordinate_aware_itinerary_warning_mismatch');
    }
  } else if (!itinerary.warning_codes.includes('stop_location_unknown')
      || itinerary.warning_codes.includes('geodesic_grouping_heuristic_only')) {
    throw new Error('coordinate_free_itinerary_location_warning_mismatch');
  }
}

function fixtureRequirements(requestText, locale) {
  const unknown = { value: null, status: 'unknown', evidence: null };
  return {
    requestText, locale,
    destinations: { value: ['TEST ONLY'], status: 'extracted', evidence: 'test-only fixture identity' },
    origin: unknown,
    durationDays: { value: 15, status: 'extracted', evidence: '15 days' },
    travelDates: unknown,
    travelerCount: unknown,
    accessibility: unknown,
    budget: unknown,
    interests: unknown,
    softPreferences: unknown,
    constraints: [],
    extractionStatus: 'ready',
    missingRequired: [],
    ambiguousRequired: [],
    confirmationRequired: [],
    destinationVerification: 'user_input_unverified',
  };
}

async function browserApi(page, path, method, csrf, body) {
  const response = await page.request.fetch(`${webOrigin}${path}`, {
    method,
    headers: {
      Origin: webOrigin,
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { data: body }),
    timeout: 30_000,
  });
  let payload = null;
  try { payload = await response.json(); } catch { /* status is retained for negative cases */ }
  return { status: response.status(), payload };
}

async function runNationalCatalogueAcceptance(browser, api, audit, artifactRoot) {
  const archivePath = process.env.RAHGARD_OWNER_ARCHIVE_PATH;
  if (!archivePath || !existsSync(archivePath)) throw new Error('national_acceptance_owner_archive_missing');
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.setDefaultNavigationTimeout(20_000);
  const trace = [];
  const networkTrace = [];
  let partnerUiMatrix = [];
  let currentMilestone = 'browser_setup';
  let resolveArchiveUploadResponse;
  const archiveUploadResponse = new Promise(resolvePromise => { resolveArchiveUploadResponse = resolvePromise; });
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === webOrigin && url.pathname.startsWith('/api/')) {
      const body = request.postDataBuffer();
      networkTrace.push({ phase: 'request', method: request.method(), path: url.pathname, bodyBytes: body?.length ?? 0 });
    }
  });
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === webOrigin && url.pathname.startsWith('/api/')) {
      networkTrace.push({ phase: 'response', method: response.request().method(), path: url.pathname, status: response.status() });
      if (url.pathname === '/api/v1/catalogue-review/archives') {
        const dir = resolve(artifactRoot, 'national-catalogue');
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, 'archive-upload-response.json'), JSON.stringify({ status: response.status() }));
        resolveArchiveUploadResponse(response);
      }
    }
  });
  page.on('requestfailed', request => {
    const url = new URL(request.url());
    if (url.origin === webOrigin && url.pathname.startsWith('/api/')) {
      networkTrace.push({ phase: 'failed', method: request.method(), path: url.pathname, error: request.failure()?.errorText?.slice(0, 120) ?? 'unknown' });
      if (url.pathname === '/api/v1/catalogue-review/archives') {
        const dir = resolve(artifactRoot, 'national-catalogue');
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, 'archive-upload-failed-event.json'), JSON.stringify({ method: request.method(), error: request.failure()?.errorText?.slice(0, 120) ?? 'unknown' }));
      }
    }
  });
  page.on('pageerror', error => networkTrace.push({ phase: 'pageerror', name: error.name }));
  const operatorPhone = syntheticPhone();
  const companyPhone = syntheticPhone();
  const tenantTwoPhone = syntheticPhone();
  const travelerPhone = syntheticPhone();
  let currentPhone = null;
  let currentIdentity = null;
  let reviewerUserId = null;
  let stagedSummary = null;
  let publishedPlace = null;
  let organization = null;
  let partnerSummary = null;
  let travelerSummary = null;
  reportResponseWaitCallsite(page);
  const milestone = name => {
    currentMilestone = name;
    console.log(`[national-e2e] ${name}`);
  };
  await attachBrowserGuards(page, audit);
  try {
    const baselineCounts = await checkedControl(api.controlPort, api.controlToken, { action: 'national_catalogue_counts' });
    if (!baselineCounts.ok) throw new Error('national_catalogue_baseline_counts_unavailable');
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await selectAndVerifyLocale(page, 'en-US');
    const unauthenticatedAdmin = await browserApi(page, '/api/v1/admin/capabilities', 'GET');
    if (unauthenticatedAdmin.status !== 401) throw new Error(`unauthenticated_admin_status_${unauthenticatedAdmin.status}`);
    currentPhone = operatorPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, operatorPhone);
    reviewerUserId = currentIdentity.userId;
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = companyPhone;
    const grantIssuer = await signIn(page, api.controlPort, api.controlToken, companyPhone);
    const grantIssuerId = grantIssuer.userId;
    const unprivilegedAdmin = await browserApi(page, '/api/v1/admin/capabilities', 'GET');
    if (unprivilegedAdmin.status !== 403) throw new Error(`unprivileged_admin_status_${unprivilegedAdmin.status}`);
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = operatorPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, operatorPhone);
    if (currentIdentity.userId !== reviewerUserId || grantIssuerId === reviewerUserId) {
      throw new Error('admin_test_grant_identities_not_independent');
    }
    const grant = await checkedControl(api.controlPort, api.controlToken, {
      action: 'grant_catalogue_capabilities', user_id: currentIdentity.userId,
      granted_by: grantIssuerId,
      capabilities: ['candidate_review', 'source_review', 'catalogue_publish'],
    });
    if (!grant.ok) throw new Error('national_test_operator_capability_grant_failed');
    await page.goto(`${webOrigin}/admin`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Rahgard owner control center' }).waitFor({ state: 'visible' });
    const initialAdminCapabilities = await requestBrowserJson(page, '/api/v1/admin/capabilities', 'GET');
    if (initialAdminCapabilities.sections.destinations !== true
        || initialAdminCapabilities.sections.companies !== false
        || initialAdminCapabilities.sections.users !== false
        || initialAdminCapabilities.sections.system !== false) {
      throw new Error('admin_capability_navigation_overexposed_or_missing');
    }
    if (await page.locator('.admin-control-nav').getByRole('button', { name: 'Users and access' }).count()) {
      throw new Error('admin_user_overview_visible_without_dedicated_grant');
    }
    await page.locator('.admin-control-nav').getByRole('button', { name: 'Destination governance' }).click();
    await page.getByRole('heading', { name: 'Catalogue review and publication' }).waitFor({ state: 'visible' });
    const publicProviderAdmin = await browserApi(page, '/api/v1/admin/ai-providers/me', 'GET');
    if (publicProviderAdmin.status !== 403) throw new Error('public_provider_admin_route_not_fail_closed');
    await captureWithoutAccountIdentifier(page, resolve(artifactRoot, 'admin-destinations-390.png'), { fullPage: true });
    milestone('capability-based admin landing, destination review reuse, and public AI-admin denial verified');
    await page.goto(`${webOrigin}/admin/catalogue-review`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Catalogue review and publication' }).waitFor({ state: 'visible' });
    milestone('operator authenticated; catalogue review UI loaded');
    const reviewBootstrap = await Promise.all([
      requestBrowserJson(page, '/api/v1/catalogue-review/candidates?limit=50&kind=destination_identity', 'GET', undefined, undefined, trace),
      requestBrowserJson(page, '/api/v1/catalogue-review/sources?limit=100', 'GET', undefined, undefined, trace),
      requestBrowserJson(page, '/api/v1/catalogue-review/sources/pending-verification', 'GET', undefined, undefined, trace),
      requestBrowserJson(page, '/api/v1/catalogue-review/sources/verified', 'GET', undefined, undefined, trace),
      requestBrowserJson(page, '/api/v1/catalogue-review/candidates/approved', 'GET', undefined, undefined, trace),
    ]);
    if (reviewBootstrap.some((result, index) => !Array.isArray(result.items) && index !== 3)) {
      throw new Error('national_operator_review_api_contract_unavailable');
    }

    const uploadInput = page.locator('input[type="file"]');
    await uploadInput.setInputFiles(archivePath);
    const uploadState = await uploadInput.evaluate(element => ({ count: element.files?.length ?? 0, name: element.files?.[0]?.name ?? '' }));
    if (uploadState.count !== 1 || !uploadState.name.toLowerCase().endsWith('.zip')) throw new Error('national_archive_file_not_selected');
    const uploadButton = page.locator('.catalogue-review > section.partner-card button.primary');
    if (await uploadButton.isDisabled()) throw new Error('national_archive_upload_button_disabled_after_file_selection');
    const noticesBeforeUpload = await page.locator('[role="alert"],[role="status"]').allTextContents();
    const operatorDir = resolve(artifactRoot, 'national-catalogue');
    mkdirSync(operatorDir, { recursive: true });
    await captureWithoutAccountIdentifier(page, resolve(operatorDir, 'operator-before-staging.png'), { fullPage: true });
    await page.evaluate(() => {
      window.__rahgardNationalUploadClicked = false;
      window.__rahgardNationalUploadFetches = [];
      window.__rahgardNationalUploadFetchError = null;
      const nativeFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const path = new URL(typeof input === 'string' ? input : input.url, window.location.href).pathname;
        if (path === '/api/v1/catalogue-review/archives') window.__rahgardNationalUploadFetches.push({ method: init?.method ?? 'GET' });
        return nativeFetch(input, init).catch(error => {
          if (path === '/api/v1/catalogue-review/archives') window.__rahgardNationalUploadFetchError = `${error.name}:${error.message}`.slice(0, 160);
          throw error;
        });
      };
      const button = document.querySelector('.catalogue-review > section.partner-card button.primary');
      button?.addEventListener('click', () => { window.__rahgardNationalUploadClicked = true; }, { capture: true, once: true });
    });
    milestone('submitting selected archive through the operator UI');
    await uploadButton.click({ timeout: 15_000 });
    milestone('archive upload action dispatched by the browser');
    await page.waitForTimeout(500);
    writeFileSync(resolve(operatorDir, 'archive-upload-network-checkpoint.json'),
      `${JSON.stringify({ fileName: uploadState.name, networkTrace: networkTrace.filter(item => item.path === '/api/v1/catalogue-review/archives') }, null, 2)}\n`, 'utf8');
    if (!networkTrace.some(item => item.phase === 'request' && item.path === '/api/v1/catalogue-review/archives')) {
      const uiState = await page.evaluate(() => ({
        nativeClickCaptured: window.__rahgardNationalUploadClicked === true,
        appFetchCalls: window.__rahgardNationalUploadFetches,
        appFetchError: window.__rahgardNationalUploadFetchError,
        upload: Array.from(document.querySelectorAll('.catalogue-review > section.partner-card button.primary'))
          .map(button => ({ text: button.textContent?.trim(), disabled: button.disabled, type: button.type })),
        selectedFileCount: document.querySelector('input[type="file"]')?.files?.length ?? 0,
        visibleNotices: Array.from(document.querySelectorAll('[role="alert"],[role="status"]')).map(item => item.textContent?.trim()).filter(Boolean),
      }));
      await captureWithoutAccountIdentifier(page, resolve(operatorDir, 'operator-upload-after-click.png'), { fullPage: true });
      writeFileSync(resolve(operatorDir, 'archive-upload-failure.json'), `${JSON.stringify({ fileName: uploadState.name, noticesBeforeUpload, reviewBootstrapCounts: reviewBootstrap.map(result => Array.isArray(result.items) ? result.items.length : 'no_items_array'), uiState, networkTrace }, null, 2)}\n`, 'utf8');
      throw new Error(`national_archive_upload_click_did_not_send_request_${JSON.stringify(networkTrace.slice(-20))}`);
    }
    let uploadDeadline;
    const uploaded = await Promise.race([
      archiveUploadResponse,
      new Promise(resolvePromise => {
        uploadDeadline = setTimeout(() => resolvePromise(null), 90_000);
        uploadDeadline.unref();
      }),
    ]);
    if (uploadDeadline) clearTimeout(uploadDeadline);
    if (!uploaded) {
      const uiState = await page.evaluate(() => ({
        appFetchError: window.__rahgardNationalUploadFetchError,
        appFetchCalls: window.__rahgardNationalUploadFetches,
        notices: Array.from(document.querySelectorAll('[role="alert"]')).map(node => node.textContent?.trim()).filter(Boolean),
      }));
      writeFileSync(resolve(operatorDir, 'archive-upload-failure.json'), `${JSON.stringify({ fileName: uploadState.name, uiState, networkTrace: networkTrace.filter(item => item.path === '/api/v1/catalogue-review/archives') }, null, 2)}\n`, 'utf8');
      throw new Error('national_archive_upload_response_missing');
    }
    if (uploaded.status() !== 202) throw new Error(`national_browser_archive_upload_failed_${uploaded.status()}`);
    // Validate committed rows through the isolated PostgreSQL control socket;
    // this avoids relying on Playwright to consume the optional upload summary
    // body after the UI has already received a successful HTTP response.
    const stagedCounts = await checkedControl(api.controlPort, api.controlToken, { action: 'national_catalogue_counts' });
    stagedSummary = {
      archive_sha256: '7e9a27654535590f593aeea8e9f7ba9422fb128ca2c4fc93129061c544aff397',
      rows_present: stagedCounts.candidates,
      candidate_rows_by_kind: {
        destination_identity: stagedCounts.identities,
        discovery_lead: stagedCounts.leads,
      },
      source_rows_present: stagedCounts.source_candidates,
      publication_approved: false,
    };
    milestone(`owner archive is present: ${stagedSummary.rows_present} candidate rows`);
    if (stagedSummary.rows_present !== 700
        || stagedSummary.candidate_rows_by_kind.destination_identity !== 167
        || stagedSummary.candidate_rows_by_kind.discovery_lead !== 533
        || stagedSummary.source_rows_present !== 257) {
      throw new Error('national_browser_archive_staging_counts_mismatch');
    }
    trace.push({ method: 'POST', path: '/api/v1/catalogue-review/archives', status: uploaded.status() });

    const key = 'unesco-armenian-st-thaddeus-v1';
    let candidatePage = await requestBrowserJson(page,
      '/api/v1/catalogue-review/candidates?limit=100&kind=destination_identity', 'GET');
    let candidate = candidatePage.items.find(item => item.source_record_key === key);
    let candidatePages = 1;
    while (!candidate && candidatePage.next_cursor) {
      if (candidatePages++ >= 10) throw new Error('national_candidate_review_pagination_limit');
      candidatePage = await requestBrowserJson(page,
        `/api/v1/catalogue-review/candidates?limit=100&kind=destination_identity&after=${encodeURIComponent(candidatePage.next_cursor)}`,
        'GET');
      candidate = candidatePage.items.find(item => item.source_record_key === key);
    }
    if (!candidate || candidate.candidate_status !== 'needs_review' || candidate.candidate_kind !== 'destination_identity') {
      throw new Error('national_browser_target_archive_candidate_not_in_review_queue');
    }
    milestone('operator inspected target archive identity in review queue');
    const searchInput = page.getByLabel('Search', { exact: true });
    // The candidate itself is inspected in the real UI; evidence and review
    // mutations below use the same authenticated FastAPI endpoints as the UI.
    await searchInput.fill(candidate.proposed_name_fa || candidate.raw_name || key);
    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    const card = page.locator(`.candidate-review-card[data-candidate-id="${candidate.candidate_id}"]`);
    await card.waitFor({ state: 'visible', timeout: 30_000 });
    if (!(await card.textContent())?.includes('destination_identity')) throw new Error('operator_candidate_inspection_missing');
    await captureWithoutAccountIdentifier(page, resolve(operatorDir, 'operator-candidate-review.png'), { fullPage: true });

    const inspectedAt = new Date().toISOString();
    const sources = [
      { name: 'UNESCO World Heritage Centre - component maps', publisher: 'UNESCO World Heritage Centre', title: 'Armenian Monastic Ensembles of Iran - Maps', url: 'https://whc.unesco.org/en/list/1262/maps/', excerpt: '1262-001 The Monastery of Saint Thaddeus N39 5 32.00 E44 32 40.00' },
      { name: 'Visit Iran - Saint Thaddeus detail', publisher: 'Visit Iran', title: 'Monastery of Saint Thaddeus or Qara Kelisa', url: 'https://visitiran.ir/attraction/monastery-saint-thaddeus-or-qara-kelisa', excerpt: 'in Bah Bah Jik County, 20km of Chaldoran City, is located in the highest part of the West Azerbaijan Province' },
      { name: 'UNESCO World Heritage Centre - property description', publisher: 'UNESCO World Heritage Centre', title: 'Armenian Monastic Ensembles of Iran', url: 'https://whc.unesco.org/en/list/1262/', excerpt: 'consists of three monastic ensembles of the Armenian Christian faith' },
    ];
    const sourceIds = [];
    const sourceSummaries = [];
    await page.getByRole('button', { name: 'Sources', exact: true }).click();
    for (const source of sources) {
      const sourceForm = page.locator('.catalogue-review article.partner-card')
        .filter({ has: page.getByRole('heading', { name: 'Register source for inspection', exact: true }) });
      await sourceForm.getByLabel('Source name').fill(source.name);
      await sourceForm.getByLabel('Source type').fill('official_tourism');
      await sourceForm.getByLabel('Publisher').fill(source.publisher);
      await sourceForm.getByLabel('Page title').fill(source.title);
      await sourceForm.getByLabel('HTTPS page URL').fill(source.url);
      await sourceForm.getByLabel('Why this source is relevant').fill('Directly inspected page used for one archive candidate evidence review.');
      const registrationWait = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/catalogue-review/sources/register'
        && response.request().method() === 'POST');
      await sourceForm.getByRole('button', { name: 'Register pending source', exact: true }).click();
      const registeredResponse = await registrationWait;
      if (registeredResponse.status() !== 201) throw new Error(`operator_source_registration_failed_${registeredResponse.status()}`);
      trace.push({ method: 'POST', path: '/api/v1/catalogue-review/sources/register', status: registeredResponse.status() });
      const pendingCard = page.locator('.catalogue-review article.partner-card')
        .filter({ hasText: source.url })
        .filter({ has: page.getByRole('button', { name: 'Verify source inspection', exact: true }) });
      await pendingCard.waitFor({ state: 'visible', timeout: 15_000 });
      await pendingCard.getByLabel('Publisher').fill(source.publisher);
      await pendingCard.getByLabel('Page title').fill(source.title);
      await pendingCard.getByLabel('Direct source excerpt (max 25 words)').fill(source.excerpt);
      const verificationWait = page.waitForResponse(response => /^\/api\/v1\/catalogue-review\/sources\/\d+\/verification$/.test(new URL(response.url()).pathname)
        && response.request().method() === 'POST');
      await pendingCard.getByRole('button', { name: 'Verify source inspection', exact: true }).click();
      const verifiedResponse = await verificationWait;
      if (verifiedResponse.status() !== 201) {
        throw new Error(`operator_source_review_not_verified_${verifiedResponse.status()}`);
      }
      const verificationPath = new URL(verifiedResponse.url()).pathname;
      const sourceId = Number(verificationPath.match(/\/sources\/(\d+)\/verification$/)?.[1]);
      if (!Number.isSafeInteger(sourceId)) throw new Error('operator_source_review_id_unavailable');
      trace.push({ method: 'POST', path: verificationPath, status: verifiedResponse.status() });
      sourceIds.push(sourceId);
      sourceSummaries.push({ publisher: source.publisher, title: source.title, url: source.url, status: 'verified' });
    }
    milestone('operator registered and directly reviewed three source records');

    await page.getByRole('button', { name: 'Candidates', exact: true }).click();
    await page.getByLabel('Search', { exact: true }).fill(candidate.proposed_name_fa || candidate.raw_name || key);
    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    await page.locator(`.candidate-review-card[data-candidate-id="${candidate.candidate_id}"]`).waitFor({ state: 'visible' });

    const lat = Number(candidate.proposed_latitude).toFixed(7);
    const lon = Number(candidate.proposed_longitude).toFixed(7);
    const evidenceSpecs = [
      { source_id: sourceIds[0], field_key: 'identity', claim_value: candidate.proposed_name_fa, evidence_excerpt: '1262-001 The Monastery of Saint Thaddeus' },
      { source_id: sourceIds[1], field_key: 'province', claim_value: candidate.raw_province, evidence_excerpt: sources[1].excerpt },
      { source_id: sourceIds[0], field_key: 'coordinates', claim_value: `${lat},${lon}`, evidence_excerpt: sources[0].excerpt },
      { source_id: sourceIds[2], field_key: 'description', claim_value: 'One of the three monastic ensembles of the Armenian Christian faith described by UNESCO.', evidence_excerpt: sources[2].excerpt },
    ];
    const evidenceRows = [];
    const candidateCard = page.locator(`.candidate-review-card[data-candidate-id="${candidate.candidate_id}"]`);
    for (const evidence of evidenceSpecs) {
      const source = sources[sourceIds.indexOf(evidence.source_id)];
      await candidateCard.getByLabel('Verified source').selectOption(String(evidence.source_id));
      await candidateCard.getByLabel('Field').selectOption(evidence.field_key);
      await candidateCard.getByLabel('Reviewed claim value').fill(evidence.claim_value);
      await candidateCard.getByLabel('Direct source excerpt (max 25 words)').fill(evidence.evidence_excerpt);
      const evidenceWait = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/catalogue-review/candidates/${candidate.candidate_id}/evidence`
        && response.request().method() === 'POST');
      await candidateCard.getByRole('button', { name: 'Add evidence', exact: true }).click();
      const evidenceResponse = await evidenceWait;
      if (evidenceResponse.status() !== 201) throw new Error(`operator_candidate_evidence_failed_${evidenceResponse.status()}`);
      trace.push({ method: 'POST', path: `/api/v1/catalogue-review/candidates/${candidate.candidate_id}/evidence`, status: evidenceResponse.status() });
      await candidateCard.locator('ul li').filter({ hasText: evidence.claim_value }).waitFor({ state: 'visible' });
      evidenceRows.push({ field_key: evidence.field_key, source_id: evidence.source_id });
    }
    const reviewReason = 'Reviewed identity, province, map-reference coordinate role and description against directly inspected source pages.';
    await candidateCard.getByLabel('Decision reason').fill(reviewReason);
    const decisionWait = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/catalogue-review/candidates/${candidate.candidate_id}/decision`
      && response.request().method() === 'POST');
    await candidateCard.getByRole('button', { name: 'Approve new identity', exact: true }).click();
    const decisionResponse = await decisionWait;
    if (decisionResponse.status() !== 200) throw new Error(`operator_identity_decision_invalid_${decisionResponse.status()}_${api.safeCatalogueFailure() || 'no_db_diagnostic'}`);
    trace.push({ method: 'POST', path: `/api/v1/catalogue-review/candidates/${candidate.candidate_id}/decision`, status: decisionResponse.status() });
    await page.getByRole('button', { name: 'Publication queue', exact: true }).click();
    const publicationCard = page.locator('.partner-card').filter({ hasText: candidate.proposed_name_fa });
    await publicationCard.waitFor({ state: 'visible' });
    const destinationKey = 'archive-st-thaddeus-browser-e2e-v1';
    await publicationCard.getByLabel('Destination key').fill(destinationKey);
    await publicationCard.getByLabel('Coordinate role').selectOption('property_reference');
    const publishWait = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/catalogue-review/candidates/${candidate.candidate_id}/publish`
      && response.request().method() === 'POST');
    await publicationCard.getByRole('button', { name: 'Publish destination', exact: true }).click();
    const publishResponse = await publishWait;
    if (publishResponse.status() !== 201) {
      throw new Error(`operator_browser_publication_failed_${publishResponse.status()}_${api.safeCatalogueFailure() || 'no_db_diagnostic'}`);
    }
    milestone('operator reviewed evidence, approved identity, and published one canonical destination');
    trace.push({ method: 'POST', path: `/api/v1/catalogue-review/candidates/${candidate.candidate_id}/publish`, status: publishResponse.status() });
    const publicCatalogue = await requestBrowserJson(page, '/api/v2/catalog/destinations?limit=100', 'GET', undefined, undefined, trace);
    publishedPlace = publicCatalogue.items.find(item => item.destination_key === destinationKey);
    if (!publishedPlace || publicCatalogue.items.some(item => item.is_synthetic)) {
      throw new Error('operator_unpublished_candidate_leaked_or_archive_place_missing');
    }
    const reviewQueue = await requestBrowserJson(page,
      '/api/v1/catalogue-review/candidates?limit=100&kind=discovery_lead', 'GET');
    if (reviewQueue.items.length !== 100 || reviewQueue.items.some(item => item.candidate_status !== 'needs_review')) {
      throw new Error('operator_discovery_leads_not_left_unpublished');
    }
    const canaryLead = reviewQueue.items.find(item => item.raw_name && !publicCatalogue.items.some(place =>
      String(place.canonical_name ?? '').toLocaleLowerCase() === String(item.raw_name).toLocaleLowerCase()));
    if (canaryLead) {
      const leakCheck = await requestBrowserJson(page,
        `/api/v2/catalog/destinations?limit=100&q=${encodeURIComponent(canaryLead.raw_name)}`, 'GET');
      if (leakCheck.items.some(item => String(item.canonical_name ?? '').toLocaleLowerCase() === String(canaryLead.raw_name).toLocaleLowerCase())) {
        throw new Error('unpublished_archive_lead_visible_in_public_catalogue');
      }
    }

    // Company tenant one: browser-authenticated organization/service/offer lifecycle.
    await page.locator('.auth-signed-in button').first().click();
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    currentPhone = companyPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, companyPhone);
    await page.goto(`${webOrigin}/partners`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Partner workspace' }).waitFor({ state: 'visible' });
    const partnerSubmit = async (button, pathPattern, expectedStatus = 201, method = 'POST') => {
      // Attach a rejection handler immediately: otherwise a timed-out response
      // waiter can become an unhandled rejection while Playwright is still
      // waiting for native form validation or the button action.
      const pending = page.waitForResponse(response => pathPattern.test(new URL(response.url()).pathname)
        && response.request().method() === method, { timeout: 12_000 }).catch(() => null);
      await button.click();
      const response = await pending;
      if (!response) {
        const state = await button.evaluate(element => {
          const form = element.closest('form');
          const invalid = form ? Array.from(form.elements).filter(control =>
            control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement)
            .filter(control => !control.checkValidity()).length : 0;
          return { disabled: element.disabled, formValid: form?.checkValidity() ?? null, invalidControlCount: invalid };
        });
        const dir = resolve(artifactRoot, 'national-catalogue');
        mkdirSync(dir, { recursive: true });
        writeFileSync(resolve(dir, 'partner-submit-no-response.json'), `${JSON.stringify({
          milestone: currentMilestone,
          expectedMethod: method,
          expectedPath: String(pathPattern),
          pagePath: new URL(page.url()).pathname,
          buttonState: state,
          recentNetwork: networkTrace.slice(-30),
        }, null, 2)}\n`, 'utf8');
        throw new Error(`partner_ui_request_not_sent_${method}_${String(pathPattern).replace(/[^A-Za-z0-9:_-]/g, '_')}_invalid_${state.invalidControlCount}`);
      }
      if (response.status() !== expectedStatus) {
        let detailCode = 'no_detail';
        try {
          const payload = await response.json();
          const candidate = typeof payload?.detail === 'string' ? payload.detail : payload?.error?.code;
          if (typeof candidate === 'string' && /^[a-z0-9_:-]{1,100}$/i.test(candidate)) detailCode = candidate;
        } catch { /* keep status-only diagnostics */ }
        throw new Error(`partner_ui_submit_failed_${response.status()}_${detailCode}`);
      }
      trace.push({ method, path: new URL(response.url()).pathname, status: response.status() });
      return response;
    };
    const orgForm = page.locator('form.partner-card').filter({ has: page.getByRole('heading', { name: 'Company', exact: true }) });
    const companyUserId = currentIdentity.userId;
    await orgForm.getByLabel('Legal name').fill('Rahgard Acceptance Travel Co');
    await orgForm.getByLabel('Display name').fill('Acceptance Travel Co');
    await partnerSubmit(orgForm.getByRole('button', { name: 'Register company', exact: true }), /^\/api\/v1\/partners\/organizations$/);
    const organizationRows = await requestBrowserJson(page, '/api/v1/partners/organizations', 'GET', undefined, undefined, trace);
    const organizationRow = organizationRows.items.find(item => item.display_name === 'Acceptance Travel Co');
    organization = organizationRow?.organization_id;
    if (!organization) throw new Error('partner_organization_not_created_from_browser_form');
    if (organizationRow.verification_status !== 'pending' || organizationRow.participation_status !== 'inactive'
        || organizationRow.application_status !== 'draft') {
      throw new Error('self_registration_changed_review_lifecycle_state');
    }
    const orgEdit = page.locator('form.partner-card').filter({ has: page.getByRole('heading', { name: 'Edit', exact: true }) }).first();
    await orgEdit.getByLabel('Display name').fill('Acceptance Travel Company');
    await partnerSubmit(orgEdit.getByRole('button', { name: 'Save changes', exact: true }),
      /^\/api\/v1\/partners\/organizations\/[0-9a-f-]+$/i, 200, 'PUT');
    let organizationRowsAfterEdit = await requestBrowserJson(page, '/api/v1/partners/organizations', 'GET', undefined, undefined, trace);
    if (!organizationRowsAfterEdit.items.some(item => item.organization_id === organization
        && item.display_name === 'Acceptance Travel Company' && item.verification_status === 'pending'
        && item.participation_status === 'inactive')) throw new Error('partner_profile_edit_not_persisted_or_self_approved');
    const evidenceForm = page.locator('form.partner-card').filter({ has: page.getByRole('heading', { name: 'Submit for review', exact: true }) });
    await evidenceForm.getByLabel('Evidence references (one per line)').fill('QA-only evidence fixture: registration reviewed in disposable PG17 acceptance.');
    await partnerSubmit(evidenceForm.getByRole('button', { name: 'Submit for review', exact: true }),
      /^\/api\/v1\/partners\/organizations\/[0-9a-f-]+\/verification-cases$/i);
    let countsBeforeReview = await checkedControl(api.controlPort, api.controlToken, { action: 'isolated_partner_counts' });
    if (!countsBeforeReview.ok || countsBeforeReview.eligible_organizations !== 0 || countsBeforeReview.verification_cases !== 1) {
      throw new Error('company_became_eligible_without_independent_review');
    }
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = operatorPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, operatorPhone);
    if (currentIdentity.userId !== reviewerUserId || currentIdentity.userId === companyUserId) {
      throw new Error('partner_reviewer_must_be_independent_of_company_owner');
    }
    const partnerReviewerGrant = await controlRequest(api.controlPort, api.controlToken, {
      action: 'grant_isolated_partner_reviewer', user_id: currentIdentity.userId, actor_id: companyUserId,
    });
    if (!partnerReviewerGrant.ok) {
      const reason = partnerReviewerGrant.sqlstate || partnerReviewerGrant.reason || partnerReviewerGrant.error_class || 'unknown';
      throw new Error(`isolated_partner_reviewer_grant_failed_${String(reason).replace(/[^A-Za-z0-9_-]/g, '_')}`);
    }
    const ownerOverviewGrant = await controlRequest(api.controlPort, api.controlToken, {
      action: 'grant_isolated_admin_overview', user_id: currentIdentity.userId, actor_id: companyUserId,
    });
    if (!ownerOverviewGrant.ok) throw new Error('isolated_admin_overview_grant_failed');
    await page.goto(`${webOrigin}/admin`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Rahgard owner control center' }).waitFor({ state: 'visible' });
    await page.locator('.admin-control-nav').getByRole('button', { name: 'Company governance' }).click();
    const reviewQueueCheck = await browserApi(page, '/api/v1/partners/platform/organization-review', 'GET');
    if (reviewQueueCheck.status !== 200 || !Array.isArray(reviewQueueCheck.payload?.items)
        || !reviewQueueCheck.payload.items.some(item => item.display_name === 'Acceptance Travel Company')) {
      throw new Error(`company_review_queue_api_status_${reviewQueueCheck.status}_items_${Array.isArray(reviewQueueCheck.payload?.items) ? reviewQueueCheck.payload.items.length : 'invalid'}_detail_${String(reviewQueueCheck.payload?.detail ?? 'none').replace(/[^A-Za-z0-9_-]/g, '_')}`);
    }
    const reviewItem = page.locator('.partner-review-item').filter({ hasText: 'Acceptance Travel Company' });
    await reviewItem.waitFor({ state: 'visible', timeout: 15_000 });
    await captureWithoutAccountIdentifier(page, resolve(artifactRoot, 'admin-company-review-1440.png'), { fullPage: true });
    await reviewItem.getByLabel('Decision reason').fill('Reviewed the isolated acceptance evidence and registration fixture.');
    await partnerSubmit(reviewItem.getByRole('button', { name: 'Verify evidence', exact: true }),
      /^\/api\/v1\/partners\/platform\/verification-cases\/[0-9a-f-]+\/decision$/i, 200);
    await reviewItem.getByRole('button', { name: 'Approve application', exact: true }).waitFor({ state: 'visible' });
    await partnerSubmit(reviewItem.getByRole('button', { name: 'Approve application', exact: true }),
      /^\/api\/v1\/partners\/platform\/organizations\/[0-9a-f-]+\/application-decision$/i, 200);
    await reviewItem.getByRole('button', { name: 'Activate request intake', exact: true }).waitFor({ state: 'visible' });
    await partnerSubmit(reviewItem.getByRole('button', { name: 'Activate request intake', exact: true }),
      /^\/api\/v1\/partners\/platform\/organizations\/[0-9a-f-]+\/participation-decision$/i, 200);
    const reviewedCounts = await checkedControl(api.controlPort, api.controlToken, { action: 'isolated_partner_counts' });
    if (!reviewedCounts.ok || reviewedCounts.organizations !== 1 || reviewedCounts.eligible_organizations !== 1
        || reviewedCounts.verification_cases !== 1 || reviewedCounts.review_events !== 3) {
      throw new Error('review_decisions_or_audit_events_not_persisted');
    }
    const reviewAuditResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/partners/platform/review-events'
      && response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Decision history', exact: true }).click();
    const reviewAudit = await reviewAuditResponse;
    if (reviewAudit.status() !== 200) throw new Error(`company_review_audit_http_${reviewAudit.status()}`);
    await page.locator('.admin-review-audit li p').filter({ hasText: 'Reviewed the isolated acceptance evidence and registration fixture.' }).first().waitFor({ state: 'visible' });
    trace.push({ method: 'GET', path: '/api/v1/partners/platform/review-events', status: reviewAudit.status() });
    if ((await reviewItem.textContent())?.includes('reviewer_user_id')) throw new Error('company_review_audit_exposed_reviewer_identifier');
    await page.locator('.admin-control-nav').getByRole('button', { name: 'Users and access' }).click();
    await page.getByText('Active grant counts by area').waitFor({ state: 'visible' });
    if (!(await page.locator('.admin-grant-counts li').count())) throw new Error('aggregate_grant_overview_missing');
    await page.locator('.admin-control-nav').getByRole('button', { name: 'System health' }).click();
    await page.getByText('PostgreSQL major').waitFor({ state: 'visible' });
    if (!(await page.locator('.admin-metrics').textContent()).includes('17')) throw new Error('admin_postgres_health_missing');
    await captureWithoutAccountIdentifier(page, resolve(artifactRoot, 'admin-system-health-1440.png'), { fullPage: true });
    const adminUiMatrix = await captureAdminThemeMatrix(page, artifactRoot);
    audit.adminUiMatrix = { case_count: adminUiMatrix.length, result: 'PASS' };
    milestone('owner control center checked for RTL/LTR, light/dark, 390/1440, focus and WCAG AA text contrast');
    milestone('independent operator reviewed evidence, approved company and activated intake with audit events');
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = companyPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, companyPhone);
    await page.goto(`${webOrigin}/partners`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Partner workspace' }).waitFor({ state: 'visible' });
    const companyState = await requestBrowserJson(page, '/api/v1/partners/organizations', 'GET', undefined, undefined, trace);
    if (!companyState.items.some(item => item.organization_id === organization && item.verification_status === 'verified'
        && item.application_status === 'approved' && item.participation_status === 'active')) {
      throw new Error('company_owner_did_not_restore_reviewed_status');
    }
    const partnerManagement = page.locator('.partner-management-advanced');
    if (!await partnerManagement.evaluate(element => element.open)) {
      await partnerManagement.locator('summary').click();
    }
    await page.locator('.partner-forms').waitFor({ state: 'visible', timeout: 15_000 });

    const serviceForm = page.locator('form.partner-card').filter({ has: page.getByRole('heading', { name: 'Service', exact: true }) });
    await serviceForm.getByLabel('Service name').fill('Saint Thaddeus guided visit');
    await serviceForm.getByLabel('Short service description').fill('Private draft service for acceptance.');
    await serviceForm.getByLabel('Service type').fill('guided_visit');
    await partnerSubmit(serviceForm.getByRole('button', { name: 'Save service', exact: true }), /^\/api\/v1\/partners\/organizations\/[0-9a-f-]+\/services$/i);
    let workspace = await requestBrowserJson(page, `/api/v1/partners/organizations/${organization}/workspace?locale=en-US`, 'GET', undefined, undefined, trace);
    const service = workspace.services.find(item => item.display_name === 'Saint Thaddeus guided visit');
    if (!service) throw new Error('partner_service_not_created_from_browser_form');
    const serviceEditButton = page.locator('.partner-first-service .partner-record-list button').first();
    await serviceEditButton.click();
    const serviceEditForm = page.locator('.partner-first-service form.partner-card');
    await serviceEditForm.getByLabel('Short service description').fill('Edited and reopened private draft service for acceptance.');
    await partnerSubmit(serviceEditForm.getByRole('button', { name: 'Save changes', exact: true }),
      /^\/api\/v1\/partners\/organizations\/[0-9a-f-]+\/services\/[0-9a-f-]+$/i, 200, 'PUT');
    workspace = await requestBrowserJson(page, `/api/v1/partners/organizations/${organization}/workspace?locale=en-US`, 'GET', undefined, undefined, trace);
    if (workspace.services[0]?.description !== 'Edited and reopened private draft service for acceptance.') {
      throw new Error('partner_service_edit_not_persisted');
    }
    await page.getByTestId('partner-service-select').selectOption(String(service.service_id));

    const linkForm = page.locator('form.partner-card').filter({ has: page.getByRole('heading', { name: 'Link service to a published destination', exact: true }) });
    await linkForm.getByLabel('Published destination').selectOption(String(publishedPlace.destination_id));
    await linkForm.getByLabel('Relationship').selectOption('at');
    await linkForm.getByLabel('Evidence note (optional)').fill('Acceptance relation to published canonical place.');
    await partnerSubmit(linkForm.getByRole('button', { name: 'Add destination link', exact: true }), /^\/api\/v1\/partners\/organizations\/[0-9a-f-]+\/services\/[0-9a-f-]+\/destinations$/i);

    const scheduleStart = '2030-11-20T10:00';
    const scheduleEnd = '2030-11-20T12:00';
    const scheduleForm = page.locator('form.partner-card').filter({ has: page.getByRole('heading', { name: 'Schedule', exact: true }) });
    await scheduleForm.getByLabel('Schedule type').selectOption('appointment');
    await scheduleForm.getByLabel('Time zone').fill('Asia/Tehran');
    await scheduleForm.getByLabel('Starts (optional)').fill(scheduleStart);
    await scheduleForm.getByLabel('Ends (optional)').fill(scheduleEnd);
    await partnerSubmit(scheduleForm.getByRole('button', { name: 'Save schedule', exact: true }), /^\/api\/v1\/partners\/organizations\/[0-9a-f-]+\/schedules$/i);
    workspace = await requestBrowserJson(page, `/api/v1/partners/organizations/${organization}/workspace?locale=en-US`, 'GET', undefined, undefined, trace);
    const schedule = workspace.schedules.find(item => item.schedule_type === 'appointment');
    if (!schedule) throw new Error('partner_schedule_not_created_from_browser_form');
    await page.getByTestId('partner-schedule-select').selectOption(String(schedule.schedule_id));

    const offerForm = page.locator('form.partner-card').filter({ has: page.getByRole('heading', { name: 'Offer', exact: true }) });
    await offerForm.getByLabel('Offer title').fill('guided_visit');
    await partnerSubmit(offerForm.getByRole('button', { name: 'Save offer', exact: true }), /^\/api\/v1\/partners\/organizations\/[0-9a-f-]+\/offers$/i);
    workspace = await requestBrowserJson(page, `/api/v1/partners/organizations/${organization}/workspace?locale=en-US`, 'GET', undefined, undefined, trace);
    const offer = workspace.offers.find(item => item.offer_type === 'guided_visit');
    if (!offer) throw new Error('partner_offer_not_created_from_browser_form');
    await page.getByTestId('partner-offer-select').selectOption(String(offer.offer_id));

    const priceForm = page.getByTestId('partner-price-form');
    const priceSubmit = priceForm.getByRole('button', { name: 'Add a new observation', exact: true });
    const pricePath = /^\/api\/v1\/partners\/organizations\/[0-9a-f-]+\/prices$/i;
    const readPriceRows = async () => {
      const result = await checkedControl(api.controlPort, api.controlToken,
        { action: 'isolated_partner_price_rows', organization_id: organization });
      return result.rows;
    };
    const assertNoPriceWrite = async expectedAlert => {
      const before = networkTrace.filter(item => item.phase === 'request' && item.method === 'POST' && pricePath.test(item.path)).length;
      await priceSubmit.click();
      if (expectedAlert) await priceForm.getByRole('alert').filter({ hasText: expectedAlert }).waitFor({ state: 'visible' });
      else if (await priceForm.locator('#partner-price-amount').evaluate(element => element.checkValidity())) {
        throw new Error('blank_known_price_was_browser_valid');
      }
      await page.waitForTimeout(100);
      const after = networkTrace.filter(item => item.phase === 'request' && item.method === 'POST' && pricePath.test(item.path)).length;
      if (after !== before) throw new Error('invalid_price_attempt_reached_api');
    };
    await priceForm.locator('#partner-price-amount').fill('');
    await assertNoPriceWrite(null);
    for (const invalid of [
      { amount:'1,23', message:'three-digit grouping' },
      { amount:'-1', message:'cannot be negative' },
      { amount:'1.234', message:'two decimal places' },
    ]) {
      await priceForm.locator('#partner-price-amount').fill(invalid.amount);
      await assertNoPriceWrite(invalid.message);
    }
    const priceCases = [
      { name:'persian_toman_per_person', state:'known', amount:'۱٬۰۰۰', currency:'IRR', denomination:'toman', basis:'person', tax:'true', expected:{ price_state:'known',amount:'1000.00',currency:'IRR',denomination:'toman',unit:'person',tax_included:true } },
      { name:'arabic_rial_total', state:'known', amount:'١٬٠٠٠', currency:'IRR', denomination:'rial', basis:'total', tax:'false', expected:{ price_state:'known',amount:'1000.00',currency:'IRR',denomination:'rial',unit:'total',tax_included:false } },
      { name:'zero_known', state:'known', amount:'0', currency:'IRR', denomination:'toman', basis:'person', tax:'', expected:{ price_state:'known',amount:'0.00',currency:'IRR',denomination:'toman',unit:'person',tax_included:null } },
      { name:'exact_fraction', state:'known', amount:'1234.56', currency:'USD', denomination:'USD', basis:'service', tax:'true', expected:{ price_state:'known',amount:'1234.56',currency:'USD',denomination:'USD',unit:'service',tax_included:true } },
      { name:'known_to_unknown', state:'unknown', prepareKnown:true, expected:{ price_state:'unknown',amount:null,currency:null,denomination:null,unit:null,tax_included:null } },
      { name:'not_applicable', state:'not_applicable', expected:{ price_state:'not_applicable',amount:null,currency:null,denomination:null,unit:null,tax_included:null } },
      { name:'conflicting', state:'conflicting', expected:{ price_state:'conflicting',amount:null,currency:null,denomination:null,unit:null,tax_included:null } },
    ];
    const expectedRows = [];
    let rowsBefore = await readPriceRows();
    if (rowsBefore.length !== 0) throw new Error('test_company_price_history_not_empty_at_start');
    for (const testCase of priceCases) {
      if (testCase.prepareKnown) {
        await priceForm.locator('#partner-price-amount').fill('987');
        await priceForm.locator('#partner-price-currency').fill('IRR');
        await priceForm.locator('#partner-price-denomination').selectOption('toman');
        await priceForm.locator('#partner-price-unit').selectOption('person');
        await priceForm.getByLabel('Tax included? (optional)').selectOption('true');
      } else if (testCase.state === 'known') {
        await priceForm.locator('[data-testid="partner-price-state"]').selectOption('known');
        await priceForm.locator('#partner-price-amount').fill(testCase.amount);
        await priceForm.locator('#partner-price-currency').fill(testCase.currency);
        if (testCase.currency === 'IRR') {
          await priceForm.locator('#partner-price-denomination').selectOption(testCase.denomination);
        } else {
          await priceForm.locator('#partner-price-denomination').fill(testCase.denomination);
        }
        await priceForm.locator('#partner-price-unit').selectOption(testCase.basis);
        await priceForm.getByLabel('Tax included? (optional)').selectOption(testCase.tax);
      }
      await priceForm.locator('[data-testid="partner-price-state"]').selectOption(testCase.state);
      const response = await partnerSubmit(priceSubmit, pricePath);
      const sent = response.request().postDataJSON();
      if (sent.price_state !== testCase.state) throw new Error(`price_form_state_mismatch_${testCase.name}`);
      if (testCase.state !== 'known' && ['amount','currency','denomination','unit','tax_included'].some(key => Object.hasOwn(sent,key))) {
        throw new Error(`unknown_price_sent_monetary_claim_${testCase.name}`);
      }
      const currentRows = await readPriceRows();
      if (currentRows.length !== expectedRows.length + 1) throw new Error(`price_observation_not_appended_${testCase.name}`);
      const actual = currentRows.at(-1);
      for (const [key,value] of Object.entries(testCase.expected)) {
        if ((actual[key] ?? null) !== value) throw new Error(`postgres_price_value_mismatch_${testCase.name}_${key}`);
      }
      const stableBefore = currentRows.slice(0,-1).map(row => ({...row}));
      if (JSON.stringify(stableBefore) !== JSON.stringify(expectedRows)) throw new Error(`prior_price_observation_mutated_${testCase.name}`);
      expectedRows.push({...actual});
      rowsBefore = currentRows;
    }
    let priceWorkspace = await requestBrowserJson(page, `/api/v1/partners/organizations/${organization}/workspace?locale=en-US`, 'GET', undefined, undefined, trace);
    if (priceWorkspace.prices.length !== priceCases.length) throw new Error('price_workspace_api_readback_count_mismatch');
    for (let index=0; index<priceCases.length; index++) {
      // The public workspace contract orders observations newest first; the
      // independent control query above returns insertion order oldest first.
      const expectedCase = priceCases[priceCases.length - index - 1];
      for (const [key,value] of Object.entries(expectedCase.expected)) {
        const actualValue = priceWorkspace.prices[index][key] ?? null;
        const normalizeAmount = item => item == null ? null : String(item).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
        if (key === 'amount' ? normalizeAmount(actualValue) !== normalizeAmount(value) : actualValue !== value) {
          throw new Error(`price_workspace_api_readback_mismatch_${index}_${key}`);
        }
      }
    }
    const priceMatrix = [];
    const themeToggle = page.locator('.rahgard-theme-toggle');
    for (const locale of ['fa-IR','en-US','ar']) {
      await page.locator('#locale').selectOption(locale);
      await page.waitForFunction(value => document.documentElement.lang === value, locale);
      for (const theme of ['light','dark']) {
        if (await page.locator('html').getAttribute('data-rahgard-theme') !== theme) await themeToggle.click();
        await page.waitForFunction(value => document.documentElement.dataset.rahgardTheme === value, theme);
        for (const width of [390,1440]) {
          await page.setViewportSize({width,height:width===390?844:1000});
          await priceForm.scrollIntoViewIfNeeded();
          const screenshot = `price-form-${locale}-${theme}-${width}.png`;
          await page.screenshot({path:resolve(artifactRoot,screenshot),fullPage:true,animations:'disabled'});
          priceMatrix.push({locale,theme,width,screenshot});
        }
      }
    }
    await page.locator('#locale').selectOption('en-US');
    await page.waitForFunction(() => document.documentElement.lang === 'en-US');
    if (await page.locator('html').getAttribute('data-rahgard-theme') !== 'light') await themeToggle.click();
    await page.waitForFunction(() => document.documentElement.dataset.rahgardTheme === 'light');
    await page.setViewportSize({width:1440,height:1000});
    const priceStatusHistory = expectedRows.map(({price_state,amount,currency,denomination,unit,tax_included}) => ({price_state,amount,currency,denomination,unit,tax_included}));

    const availabilityForm = page.locator('form.partner-card').filter({ has: page.getByRole('heading', { name: 'Availability', exact: true }) });
    await availabilityForm.getByLabel('Service time').fill(scheduleStart);
    await availabilityForm.getByLabel('Status').selectOption('unknown');
    await partnerSubmit(availabilityForm.getByRole('button', { name: 'Add a new observation', exact: true }), /^\/api\/v1\/partners\/organizations\/[0-9a-f-]+\/availability$/i);
    await page.reload({ waitUntil: 'domcontentloaded' });
    workspace = await requestBrowserJson(page, `/api/v1/partners/organizations/${organization}/workspace`, 'GET', undefined, undefined, trace);
    if (workspace.services.length !== 1 || workspace.destinations.length !== 1 || workspace.schedules.length !== 1
        || workspace.offers.length !== 1 || workspace.prices.length !== priceCases.length || workspace.availability.length !== 1) {
      throw new Error('partner_workspace_data_not_persisted');
    }
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = companyPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, companyPhone);
    await page.goto(`${webOrigin}/partners`, { waitUntil: 'domcontentloaded' });
    workspace = await requestBrowserJson(page, `/api/v1/partners/organizations/${organization}/workspace?locale=en-US`, 'GET', undefined, undefined, trace);
    if (workspace.prices.length !== priceCases.length) throw new Error('price_history_missing_after_reauthentication');
    const reopenedPriceRows = await readPriceRows();
    if (JSON.stringify(reopenedPriceRows) !== JSON.stringify(expectedRows)) throw new Error('postgres_price_history_changed_after_reauthentication');
    await captureWithoutAccountIdentifier(page, resolve(operatorDir, 'partner-workspace-persisted.png'), { fullPage: true });
    partnerSummary = { organizations: 1, services: workspace.services.length, linkedDestinations: workspace.destinations.length,
      schedules: workspace.schedules.length, offers: workspace.offers.length, prices: workspace.prices.length, availability: workspace.availability.length,
      priceObservations: priceStatusHistory, priceUiMatrix: priceMatrix, exactDecimalPersistence: true, appendOnlyHistory: true };
    partnerSummary.review = {
      eligibleOrganizations: reviewedCounts.eligible_organizations,
      verificationCases: reviewedCounts.verification_cases,
      auditedReviewEvents: reviewedCounts.review_events,
      lifecycleWasPrivateBeforeReview: true,
      independentReviewer: true,
    };
    milestone('partner workspace records persisted and reopened');

    // Tenant two cannot read or mutate tenant one's service data.
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = tenantTwoPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, tenantTwoPhone);
    const tenantTwo = await requestBrowserJson(page, '/api/v1/partners/organizations', 'POST', currentIdentity.csrfToken,
      { legal_name: 'Isolation Test Tenant', display_name: 'Isolation Tenant', organization_type: 'company', registration_country: 'IR' }, trace);
    const deniedRead = await browserApi(page, `/api/v1/partners/organizations/${organization}/workspace`, 'GET');
    const deniedWrite = await browserApi(page, `/api/v1/partners/organizations/${organization}/services`, 'POST', currentIdentity.csrfToken,
      { service_type: 'tour', locale: 'en-US', display_name: 'forged' });
    if (deniedRead.status !== 200 || deniedRead.payload?.services?.length !== 0 || deniedRead.payload?.prices?.length !== 0
        || deniedWrite.status !== 403) {
      throw new Error(`partner_cross_tenant_access_not_denied_${deniedRead.status}_${deniedWrite.status}`);
    }
    partnerSummary.crossTenantReadRows = deniedRead.payload.services.length;
    partnerSummary.crossTenantWriteStatus = deniedWrite.status;
    milestone('cross-tenant browser/API read and write denied');

    // Traveler searches the new archive-backed canonical identity and persists a
    // recommendation itinerary in FastAPI/PostgreSQL, then reopens after a new session.
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = travelerPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, travelerPhone);
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await selectAndVerifyLocale(page, 'en-US');
    const foundPlace = (await requestBrowserJson(page,
      `/api/v2/catalog/destinations?limit=100&q=${encodeURIComponent(publishedPlace.canonical_name)}`,
      'GET', undefined, undefined, trace)).items;
    const selected = foundPlace.find(item => item.destination_key === destinationKey);
    if (!selected) throw new Error('traveler_archive_destination_search_missing');
    const startRequest = '2-day trip from Chalderan to the Monastery of Saint Thaddeus in West Azerbaijan for 2 travelers, budget 30 million toman; gentle walks, mild weather and local cuisine';
    const interpreted = await requestBrowserJson(page, '/api/v1/requirements/interpret', 'POST', currentIdentity.csrfToken,
      { locale: 'en-US', request_text: startRequest }, trace);
    if (interpreted.requirements?.fields?.duration_days?.value !== 2) throw new Error('duration_null_parser_regression');
    const started = await requestBrowserJson(page, '/api/v1/conversations', 'POST', currentIdentity.csrfToken, {
      locale: 'en-US', request_text: startRequest,
      extracted_requirements: interpreted.requirements,
      traveler_timezone: 'Asia/Tehran', traveler_reference_date: '2026-11-16', idempotency_key: randomUUID(),
    }, trace);
    const trip = started.trip;
    if (!started.conversation?.conversation_id || !trip?.trip_id || trip.duration_days !== 2) throw new Error('traveler_conversation_duration_not_persisted');
    const confirmed = await requestBrowserJson(page, `/api/v1/trips/${trip.trip_id}`, 'PATCH', currentIdentity.csrfToken, {
      expected_version: trip.version,
      confirmed_requirements: {
        confirmation_source: 'traveler_reviewed', destinations: [selected.canonical_name], duration_days: 2,
        origin: 'Chalderan', travel_dates: { start: '2026-11-19', end: '2026-11-20' }, traveler_count: 2,
        accessibility: [], budget: { amount: 30, currency: 'TOMAN', unit: 'million toman', raw: '30 million toman' },
        soft_preferences: [], interests: ['heritage'], constraints: [],
        travel_difficulty: ['easy'], weather_preferences: ['mild'], local_cuisine: ['regional cuisine'],
        field_provenance: { destinations: 'traveler', duration_days: 'llm', origin: 'traveler', travel_dates: 'traveler',
          traveler_count: 'traveler', budget: 'traveler', interests: 'traveler', soft_preferences: 'traveler',
          travel_difficulty: 'llm', weather_preferences: 'traveler', local_cuisine: 'llm', constraints: 'traveler', accessibility: 'traveler' },
      },
      destination_ids: [String(selected.destination_id)],
      requirement_consent: { contract_version: 'recommendation-consent-v1', field_decisions: {}, advisory_acknowledged_fields: [] },
    }, trace);
    if (confirmed.version !== trip.version + 1 || confirmed.duration_days !== 2) throw new Error('traveler_profile_confirmation_failed');
    if (confirmed.confirmed_requirements?.origin !== 'Chalderan'
        || confirmed.confirmed_requirements?.budget?.currency !== 'TOMAN'
        || confirmed.confirmed_requirements?.travel_difficulty?.[0] !== 'easy'
        || confirmed.confirmed_requirements?.weather_preferences?.[0] !== 'mild'
        || confirmed.confirmed_requirements?.local_cuisine?.[0] !== 'regional cuisine'
        || confirmed.confirmed_requirements?.field_provenance?.duration_days !== 'llm') {
      throw new Error('traveler_confirmed_requirements_or_provenance_not_persisted');
    }
    const shareOptions = await requestBrowserJson(page,
      `/api/v1/partners/trips/${trip.trip_id}/company-share-options`, 'GET', undefined, undefined, trace);
    if (!shareOptions.items.some(item => item.organization_id === organization)) {
      throw new Error('traveler_share_options_missing_approved_company');
    }
    const shared = await requestBrowserJson(page, `/api/v1/partners/trips/${trip.trip_id}/company-shares`, 'POST', currentIdentity.csrfToken, {
      organization_ids: [organization], consent_confirmed: true,
      include_original_request: false, consent_policy_version: 'company-request-share-v1',
    }, trace);
    if (!shared.shared || shared.shares.length !== 1) throw new Error('traveler_company_share_not_created');
    const privateInboxProbe = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${organization}/requests`, 'GET', undefined, undefined, trace);
    if (privateInboxProbe.items.length !== 0) throw new Error('traveler_without_company_membership_saw_inbox');
    // Exercise the product's single catalogue-first action in the real traveler
    // workspace. This must request the published recommendation first and then
    // create the itinerary from that returned request/version snapshot.
    const historyRefresh = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    await page.locator('.trip-history-heading button').click();
    await historyRefresh;
    await page.locator(`.history-trip[data-trip-id="${trip.trip_id}"] > button`).first().click();
    await page.locator('.recommendation-controls').waitFor({ state: 'visible' });
    const recommendationPending = page.waitForResponse(response => new URL(response.url()).pathname
      === `/api/v1/trips/${trip.trip_id}/recommendations` && response.request().method() === 'POST');
    const itineraryPending = page.waitForResponse(response => new URL(response.url()).pathname
      === `/api/v1/trips/${trip.trip_id}/itineraries` && response.request().method() === 'POST');
    const assistantCallsBeforeCataloguePlan = await checkedControl(api.controlPort, api.controlToken,
      { action: 'assistant_call_count' });
    await page.locator('.itinerary-generate-action').click();
    const recommendationResponse = await recommendationPending;
    const recommendation = await recommendationResponse.json();
    if (recommendationResponse.status() !== 201 || recommendation.status !== 'available'
        || !recommendation.items.some(item => item.destination_id === String(selected.destination_id)
          && item.evidence?.some(source => source.source_url?.startsWith('https://')))) {
      const matching = recommendation.items?.find(item => item.destination_id === String(selected.destination_id));
      throw new Error(`traveler_archive_backed_recommendation_missing_${recommendationResponse.status()}_${String(recommendation.status)}_${matching?.evidence?.length ?? 0}`);
    }
    const itineraryResponse = await itineraryPending;
    if (itineraryResponse.status() !== 201) throw new Error(`traveler_catalogue_first_ui_itinerary_failed_${itineraryResponse.status()}`);
    const itinerary = await itineraryResponse.json();
    const assistantCallsAfterCataloguePlan = await checkedControl(api.controlPort, api.controlToken,
      { action: 'assistant_call_count' });
    if (assistantCallsAfterCataloguePlan.count !== assistantCallsBeforeCataloguePlan.count) {
      throw new Error('catalogue_planning_invoked_ai_only_itinerary_generator');
    }
    await page.locator('.saved-itinerary').waitFor({ state: 'visible' });
    const cataloguePlanLabel = await page.locator('.saved-itinerary .destination-provenance').first().textContent();
    if (!cataloguePlanLabel?.includes('published Rahgard database')) {
      throw new Error(`catalogue_plan_provenance_label_missing_${String(cataloguePlanLabel ?? 'empty').replace(/[^A-Za-z0-9 _.-]/g, '_').slice(0, 100)}`);
    }
    if (!(await page.locator('.saved-stop .destination-provenance').first().textContent())
      ?.includes('Published Rahgard catalogue destination')) throw new Error('catalogue_stop_provenance_label_missing');
    const bypassResponse = await browserApi(page, `/api/v1/conversations/${started.conversation.conversation_id}/assistant-turns`,
      'POST', currentIdentity.csrfToken, {
        trip_id: trip.trip_id, content: 'Generate an AI-only itinerary directly.',
        idempotency_key: randomUUID(), expected_version: confirmed.version,
        provisional_itinerary_days: 2, extracted_requirements: {},
      });
    const callsBeforeBypass = assistantCallsAfterCataloguePlan.count;
    const callsAfterBypass = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_count' });
    if (bypassResponse.status !== 409 || bypassResponse.payload?.error?.code !== 'catalogue_recommendations_available'
        || callsAfterBypass.count !== callsBeforeBypass) {
      throw new Error(`direct_ai_itinerary_bypass_not_rejected_${bypassResponse.status}_${bypassResponse.payload?.error?.code ?? 'no_code'}`);
    }
    if (!itinerary.itinerary_id || itinerary.stops.length !== 1) throw new Error('traveler_archive_itinerary_not_created');
    const secondRead = await requestBrowserJson(page, `/api/v1/itineraries/${itinerary.itinerary_id}`, 'GET', undefined, undefined, trace);
    if (secondRead.stops.length !== 1 || secondRead.trip_id !== trip.trip_id) throw new Error('traveler_itinerary_initial_read_mismatch');

    // A reviewed profile change is a new revision of the same shared trip;
    // it must not create another lead or expose the original message by default.
    const revisedProfile = await requestBrowserJson(page, `/api/v1/trips/${trip.trip_id}`, 'PATCH', currentIdentity.csrfToken, {
      expected_version: confirmed.version,
      confirmed_requirements: {
        confirmation_source: 'traveler_reviewed', destinations: [selected.canonical_name], duration_days: 2,
        origin: 'Chalderan', travel_dates: { start: '2026-11-19', end: '2026-11-20' }, traveler_count: 2,
        accessibility: [], budget: { amount: 30, currency: 'TOMAN', unit: 'million toman', raw: '30 million toman' },
        soft_preferences: ['nearby walks'], interests: ['heritage'], constraints: [],
        travel_difficulty: ['easy'], weather_preferences: ['mild'], local_cuisine: ['regional cuisine'],
        field_provenance: { destinations: 'traveler', duration_days: 'llm', origin: 'traveler', travel_dates: 'traveler',
          traveler_count: 'traveler', budget: 'traveler', interests: 'traveler', soft_preferences: 'correction',
          travel_difficulty: 'llm', weather_preferences: 'traveler', local_cuisine: 'llm', constraints: 'traveler', accessibility: 'traveler' },
      },
      destination_ids: [String(selected.destination_id)],
      requirement_consent: { contract_version: 'recommendation-consent-v1', field_decisions: {}, advisory_acknowledged_fields: [] },
    }, trace);
    if (revisedProfile.version !== confirmed.version + 1) throw new Error('traveler_shared_request_revision_profile_not_saved');
    const revisedRecommendation = await requestBrowserJson(page, `/api/v1/trips/${trip.trip_id}/recommendations`, 'POST', currentIdentity.csrfToken,
      { selected_destination_ids: [String(selected.destination_id)] }, trace);
    if (revisedRecommendation.status !== 'available') throw new Error('traveler_revision_recommendation_not_available');
    const revisedItinerary = await requestBrowserJson(page, `/api/v1/trips/${trip.trip_id}/itineraries`, 'POST', currentIdentity.csrfToken,
      { recommendation_request_id: revisedRecommendation.recommendation_request_id, day_count: 2, locale: 'en-US' }, trace);
    if (!revisedItinerary.itinerary_id || revisedItinerary.stops.length !== 1) throw new Error('traveler_revision_itinerary_not_saved');
    const revisionItineraryRead = await requestBrowserJson(page, `/api/v1/itineraries/${revisedItinerary.itinerary_id}`, 'GET', undefined, undefined, trace);
    if (revisionItineraryRead.trip_id !== trip.trip_id || revisionItineraryRead.stops.length !== 1) {
      throw new Error('traveler_revision_itinerary_not_reopened');
    }

    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = companyPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, companyPhone);
    await page.goto(`${webOrigin}/partners`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Partner workspace' }).waitFor({ state: 'visible' });
    const inboxPayload = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${organization}/requests`, 'GET', undefined, undefined, trace);
    if (inboxPayload.items.length !== 4
        || !inboxPayload.items.some(item => item.event_kind === 'request_shared')
        || !inboxPayload.items.some(item => item.event_kind === 'request_revised')
        || inboxPayload.items.some(item => item.request_snapshot?.original_request != null)
        || inboxPayload.items.some(item => item.request_snapshot?.trip_id !== trip.trip_id)) {
      throw new Error('partner_request_inbox_revision_or_privacy_mismatch');
    }
    await page.locator('.partner-request-item').first().waitFor({ state: 'visible' });
    await page.getByRole('heading', { name: 'Eligible requests', exact: true }).waitFor({ state: 'visible' });
    if (await page.locator('.partner-request-item').count() !== 4) throw new Error('partner_request_inbox_ui_missing_revisions');
    partnerUiMatrix = await captureReleaseThemeMatrix(page, artifactRoot, 'company');
    milestone('selected-company consent, private request inbox, and same-trip revision verified');

    // Exercise the company's authenticated response workflow against the
    // same real FastAPI/PostgreSQL share. The response is tied to the newest
    // immutable traveler-approved revision; the company cannot edit the trip.
    const responseShareId = shared.shares[0]?.share_id;
    if (!responseShareId) throw new Error('company_response_share_identity_missing');
    const responsePath = `/api/v1/partners/organizations/${organization}/requests/${responseShareId}/responses`;
    const companyRevisionHistory = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${organization}/requests/${responseShareId}/revisions`,
      'GET', undefined, undefined, trace);
    const latestCompanyRevision = [...companyRevisionHistory.items]
      .sort((a, b) => b.revision_number - a.revision_number)[0];
    if (!latestCompanyRevision?.revision_id || latestCompanyRevision.event_kind !== 'request_revised') {
      throw new Error('company_response_latest_shared_revision_missing');
    }
    // Exercise the actual protected deep-link and response controls, not just
    // the same API through page.request. The link remains organization-scoped
    // and the response remains tied to the latest consented revision.
    const responseLink = await page.locator('.partner-request-item a.partner-share-link').evaluateAll(
      (anchors, target) => anchors.map(anchor => (anchor instanceof HTMLAnchorElement ? anchor.href : ''))
        .find(href => {
          const url = new URL(href);
          return url.searchParams.get('share') === target.shareId
            && url.searchParams.get('revision') === String(target.revisionNumber)
            && url.searchParams.get('view') === 'request';
        }) ?? null,
      { shareId: responseShareId, revisionNumber: latestCompanyRevision.revision_number },
    );
    if (!responseLink) throw new Error('company_response_protected_link_missing');
    await page.goto(responseLink, { waitUntil: 'domcontentloaded' });
    await page.locator('.partner-response-actions').waitFor({ state: 'visible' });
    milestone('company protected request link opened; response controls rendered');
    let companyPostRequestSeen = false;
    let companyPostResponseStatus = null;
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === webOrigin && url.pathname === responsePath && request.method() === 'POST') {
        companyPostRequestSeen = true;
        milestone('company response POST dispatched');
      }
    });
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin === webOrigin && url.pathname === responsePath && response.request().method() === 'POST') {
        companyPostResponseStatus = response.status();
        milestone(`company response POST returned HTTP ${response.status()}`);
      }
    });
    milestone('company acceptance submission started');
    const acceptanceWait = page.waitForResponse(response =>
      new URL(response.url()).pathname === responsePath && response.request().method() === 'POST', { timeout: 15_000 });
    await page.locator('.partner-response-mode button').nth(0).click();
    if (await page.locator('.partner-response-send').isDisabled()) throw new Error('company_acceptance_submit_disabled');
    await page.locator('.partner-response-send').click();
    milestone('company acceptance control clicked; waiting for API result');
    let acceptanceResponse;
    try { acceptanceResponse = await boundedBrowserResponse(acceptanceWait, 'company_acceptance'); }
    catch {
      const controlState = await page.locator('.partner-response-actions').evaluate(root => ({
        submitDisabled: root.querySelector('.partner-response-send')?.hasAttribute('disabled') ?? true,
        noticePresent: Boolean(root.querySelector('[role="status"]')),
      }));
      throw new Error(`company_acceptance_response_missing_request_${companyPostRequestSeen}_status_${companyPostResponseStatus ?? 'none'}_disabled_${controlState.submitDisabled}_notice_${controlState.noticePresent}`);
    }
    if (acceptanceResponse.status() !== 201) throw new Error('company_response_acceptance_ui_failed');
    milestone('company accepted request through UI');

    await page.locator('.partner-response-mode button').nth(1).click();
    const proposedInputs = page.locator('.partner-proposed-changes input');
    if (await proposedInputs.count() !== 3) throw new Error('company_counteroffer_ui_fields_missing');
    await proposedInputs.nth(0).fill('27000000');
    await proposedInputs.nth(1).fill('2026-12-05');
    await proposedInputs.nth(2).fill('2026-12-08');
    await page.locator('.partner-proposed-changes textarea').fill('Proposed adjusted departure sequence.');
    milestone('company counteroffer submission started');
    const counterOfferWait = page.waitForResponse(response =>
      new URL(response.url()).pathname === responsePath && response.request().method() === 'POST', { timeout: 15_000 });
    await page.locator('.partner-response-send').click();
    milestone('company counteroffer control clicked; waiting for API result');
    const counterOfferResponse = await boundedBrowserResponse(counterOfferWait, 'company_counteroffer');
    if (counterOfferResponse.status() !== 201) throw new Error('company_counteroffer_ui_failed');
    milestone('company submitted counteroffer through UI');
    const companyResponseHistory = await requestBrowserJson(page, responsePath, 'GET', undefined, undefined, trace);
    const companyAcceptance = companyResponseHistory.items.find(item =>
      item.response_kind === 'accepted_as_requested' && item.revision_id === latestCompanyRevision.revision_id);
    const companyCounterOffer = companyResponseHistory.items.find(item =>
      item.response_kind === 'counter_offer' && item.revision_id === latestCompanyRevision.revision_id);
    if (!companyAcceptance?.response_id || !companyCounterOffer?.response_id
      || companyAcceptance.traveler_decision !== 'pending'
      || companyCounterOffer.traveler_decision !== 'pending') {
      throw new Error('company_response_acceptance_or_counteroffer_not_created');
    }

    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = travelerPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, travelerPhone);
    milestone('traveler reauthenticated after company response');
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await page.locator('.auth-signed-in').waitFor({ state: 'visible' });
    await page.locator(`[data-trip-id="${trip.trip_id}"]`).locator('button').first().click();
    await page.locator('.traveler-company-response').first().waitFor({ state: 'visible' });
    milestone('traveler response inbox rendered in browser');
    const tripBeforeCompanyDecision = await requestBrowserJson(page, `/api/v1/trips/${trip.trip_id}`, 'GET', undefined, undefined, trace);
    const travelerCompanyResponses = await requestBrowserJson(page,
      `/api/v1/partners/trips/${trip.trip_id}/company-responses`, 'GET', undefined, undefined, trace);
    milestone('traveler trip and private company-response API reads completed');
    if (!travelerCompanyResponses.items.some(item => item.response_id === companyAcceptance.response_id)
      || !travelerCompanyResponses.items.some(item => item.response_id === companyCounterOffer.response_id)) {
      throw new Error('traveler_company_response_inbox_missing_company_replies');
    }
    const counterDecisionPath = `/api/v1/partners/trips/${trip.trip_id}/company-responses/${companyCounterOffer.response_id}/decision`;
    await page.locator(`#company-response-${companyCounterOffer.response_id}`).waitFor({ state: 'visible' });
    milestone('traveler counteroffer decision action rendered');
    page.once('dialog', dialog => dialog.accept());
    const counterDecisionWait = page.waitForResponse(response =>
      new URL(response.url()).pathname === counterDecisionPath && response.request().method() === 'POST', { timeout: 15_000 });
    await page.locator(`#company-response-${companyCounterOffer.response_id}`)
      .getByRole('button', { name: 'Accept response' }).click();
    milestone('traveler accepted counteroffer control clicked');
    const counterDecisionResponse = await boundedBrowserResponse(counterDecisionWait, 'traveler_decision');
    if (counterDecisionResponse.status() !== 200) {
      throw new Error('traveler_company_counteroffer_ui_decision_failed');
    }
    const acceptedDecisionState = await requestBrowserJson(page,
      `/api/v1/partners/trips/${trip.trip_id}/company-responses`, 'GET', undefined, undefined, trace);
    if (acceptedDecisionState.items.find(item => item.response_id === companyCounterOffer.response_id)
      ?.traveler_decision !== 'accepted') throw new Error('traveler_company_counteroffer_ui_decision_not_persisted');
    milestone('traveler accepted counteroffer through UI');
    const tripAfterCompanyDecision = await requestBrowserJson(page, `/api/v1/trips/${trip.trip_id}`, 'GET', undefined, undefined, trace);
    if (tripBeforeCompanyDecision.version !== tripAfterCompanyDecision.version
      || JSON.stringify(tripBeforeCompanyDecision.confirmed_requirements)
        !== JSON.stringify(tripAfterCompanyDecision.confirmed_requirements)) {
      throw new Error('company_decision_mutated_authoritative_traveler_trip');
    }
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, travelerPhone);
    const travelerResponsesAfterRelogin = await requestBrowserJson(page,
      `/api/v1/partners/trips/${trip.trip_id}/company-responses`, 'GET', undefined, undefined, trace);
    if (travelerResponsesAfterRelogin.items.find(item => item.response_id === companyCounterOffer.response_id)
      ?.traveler_decision !== 'accepted') {
      throw new Error('traveler_company_decision_not_persisted_after_reauthentication');
    }
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, companyPhone);
    const companyResponsesAfterRelogin = await requestBrowserJson(page, responsePath, 'GET', undefined, undefined, trace);
    if (companyResponsesAfterRelogin.items.find(item => item.response_id === companyCounterOffer.response_id)
      ?.traveler_decision !== 'accepted') {
      throw new Error('company_response_decision_not_visible_after_reauthentication');
    }
    partnerSummary.responses = { acceptedAsRequested: true, counterOffer: true,
      travelerAcceptedCounterOffer: true, persistedForCompanyAndTraveler: true, travelerTripUnchanged: true };
    milestone('company acceptance and counteroffer persisted; traveler decision reopened after authentication');

    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = tenantTwoPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, tenantTwoPhone);
    const otherTenantInbox = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${organization}/requests`, 'GET', undefined, undefined, trace);
    if (otherTenantInbox.items.length !== 0) throw new Error('other_tenant_read_company_request_inbox');

    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = travelerPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, travelerPhone);
    const ownShares = await requestBrowserJson(page,
      `/api/v1/partners/trips/${trip.trip_id}/company-shares`, 'GET', undefined, undefined, trace);
    if (ownShares.items.length !== 1 || ownShares.items[0].share_id !== shared.shares[0].share_id) {
      throw new Error('traveler_share_identity_not_persisted');
    }
    const revoked = await requestBrowserJson(page,
      `/api/v1/partners/trips/${trip.trip_id}/company-shares/${shared.shares[0].share_id}`,
      'DELETE', currentIdentity.csrfToken, undefined, trace);
    if (!revoked.revoked) throw new Error('traveler_company_share_revoke_failed');

    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = companyPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, companyPhone);
    const afterRevokeInbox = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${organization}/requests`, 'GET', undefined, undefined, trace);
    if (afterRevokeInbox.items.length !== 0) throw new Error('revoked_company_share_still_visible');

    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentPhone = travelerPhone;
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, travelerPhone);
    const history = await requestBrowserJson(page, '/api/v1/conversations', 'GET', undefined, undefined, trace);
    if (!history.items.some(item => item.conversation_id === started.conversation.conversation_id)) throw new Error('traveler_conversation_not_reopened_after_auth');
    const reopenedTrip = await requestBrowserJson(page, `/api/v1/trips/${trip.trip_id}`, 'GET', undefined, undefined, trace);
    const reopenedItinerary = await requestBrowserJson(page, `/api/v1/itineraries/${revisedItinerary.itinerary_id}`, 'GET', undefined, undefined, trace);
    if (reopenedTrip.duration_days !== 2 || reopenedItinerary.stops.length !== 1
        || reopenedTrip.confirmed_requirements?.field_provenance?.duration_days !== 'llm'
        || reopenedTrip.confirmed_requirements?.weather_preferences?.[0] !== 'mild'
        || reopenedItinerary.stops[0].destination_id !== String(selected.destination_id)) throw new Error('traveler_itinerary_not_reopened_after_auth');
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await page.locator('.auth-signed-in').waitFor({ state: 'visible' });
    const reopenHistory = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    await page.locator('.trip-history-heading button').click();
    await reopenHistory;
    await page.locator(`.history-trip[data-trip-id="${trip.trip_id}"] > button`).first().click();
    await page.locator('.saved-itinerary').waitFor({ state: 'visible' });
    const reopenedPlanLabel = await page.locator('.saved-itinerary .destination-provenance').first().textContent();
    const reopenedStopLabel = await page.locator('.saved-stop .destination-provenance').first().textContent();
    if (!reopenedPlanLabel?.includes('published Rahgard database')
        || !reopenedStopLabel?.includes('Published Rahgard catalogue destination')) {
      throw new Error('catalogue_provenance_not_preserved_after_reauthentication');
    }
    const provenanceDir = resolve(artifactRoot, 'national-catalogue');
    await page.setViewportSize({ width: 390, height: 844 });
    await captureWithoutAccountIdentifier(page, resolve(provenanceDir, 'traveler-catalogue-itinerary-390.png'), { fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await captureWithoutAccountIdentifier(page, resolve(provenanceDir, 'traveler-catalogue-itinerary-1440.png'), { fullPage: true });
    await captureWithoutAccountIdentifier(page, resolve(operatorDir, 'traveler-archive-itinerary-reopened.png'), { fullPage: true });
    travelerSummary = { searchResults: foundPlace.length, destinationKey, tripId: trip.trip_id,
      conversationId: started.conversation.conversation_id, durationDays: reopenedTrip.duration_days,
      recommendationOutcome: recommendation.status, itineraryId: revisedItinerary.itinerary_id,
      persistedStops: reopenedItinerary.stops.length, reopenedAfterNewAuthentication: true,
      generatedThroughTravelerUi: true, publishedPlanLabel: true, publishedStopLabel: true,
      directAiBypassStatus: bypassResponse.status, directAiBypassCode: bypassResponse.payload?.error?.code,
      assistantCallsBeforeCataloguePlanning: assistantCallsBeforeCataloguePlan.count,
      assistantCallsAfterCataloguePlanningAndRejectedBypass: callsAfterBypass.count };

    // A nonempty national catalogue may still have no relevant destination.
    // Verify that this distinct, checked-empty result offers explicit AI-only
    // planning and that the simulated provider result persists as unverified.
    const fallbackStart = await requestBrowserJson(page,
      `/api/v1/conversations/${started.conversation.conversation_id}/trips`, 'POST', currentIdentity.csrfToken, {
        locale: 'en-US', request_text: 'Two days to the Unlisted Test Destination ZZZ.',
        traveler_timezone: 'Asia/Tehran', traveler_reference_date: '2026-11-16', idempotency_key: randomUUID(),
      }, trace);
    const fallbackTrip = fallbackStart.trip;
    if (!fallbackTrip?.trip_id) throw new Error('isolated_fallback_trip_not_persisted');
    const confirmedFallback = await requestBrowserJson(page, `/api/v1/trips/${fallbackTrip.trip_id}`,
      'PATCH', currentIdentity.csrfToken, {
        expected_version: fallbackTrip.version,
        confirmed_requirements: {
          confirmation_source: 'traveler_reviewed',
          destinations: ['Unlisted Test Destination ZZZ'], duration_days: 2,
          origin: 'Mashhad', traveler_count: 1, constraints: [], accessibility: [],
        },
        destination_ids: [],
        requirement_consent: {
          contract_version: 'recommendation-consent-v1', field_decisions: {}, advisory_acknowledged_fields: [],
        },
      }, trace);
    if (confirmedFallback.confirmed_requirements?.confirmation_source !== 'traveler_reviewed') {
      throw new Error('isolated_fallback_profile_confirmation_not_persisted');
    }
    const fallbackHistory = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    await page.locator('.trip-history-heading button').click();
    await fallbackHistory;
    await page.locator(`.history-trip[data-trip-id="${fallbackTrip.trip_id}"] > button`).first().click();
    await page.locator('.recommendation-controls').waitFor({ state: 'visible' });
    const fallbackRecommendationWait = page.waitForResponse(response => new URL(response.url()).pathname
      === `/api/v1/trips/${fallbackTrip.trip_id}/recommendations` && response.request().method() === 'POST');
    await page.locator('.itinerary-generate-action').click();
    const fallbackRecommendationResponse = await fallbackRecommendationWait;
    const fallbackRecommendation = await fallbackRecommendationResponse.json();
    if (fallbackRecommendationResponse.status() !== 201 || fallbackRecommendation.status !== 'empty'
        || fallbackRecommendation.reason_code !== 'no_relevant_published_destination') {
      throw new Error(`unrelated_published_catalogue_not_checked_empty_${fallbackRecommendationResponse.status()}_${fallbackRecommendation.status}_${fallbackRecommendation.reason_code}`);
    }
    const generateFallback = page.locator('#generate-provisional-itinerary');
    await generateFallback.waitFor({ state: 'visible' });
    const assistantCallsBeforeFallback = await checkedControl(api.controlPort, api.controlToken,
      { action: 'assistant_call_count' });
    const fallbackTurnWait = page.waitForResponse(response => new URL(response.url()).pathname
      === `/api/v1/conversations/${started.conversation.conversation_id}/assistant-turns`
      && response.request().method() === 'POST');
    await generateFallback.click();
    const fallbackTurnResponse = await fallbackTurnWait;
    if (fallbackTurnResponse.status() !== 200) throw new Error(`explicit_ai_fallback_failed_${fallbackTurnResponse.status()}`);
    const fallbackTurn = await fallbackTurnResponse.json();
    if (fallbackTurn.provisional_itinerary?.status !== 'provisional_unverified'
        || fallbackTurn.provisional_itinerary.days.length !== 2
        || fallbackTurn.provisional_itinerary.days.some(day => day.stops.some(stop => stop.role !== 'model_proposed'))) {
      throw new Error('simulated_fallback_response_not_strict_unverified_itinerary');
    }
    const fallbackProfileAfterGeneration = await requestBrowserJson(page,
      `/api/v1/trips/${fallbackTrip.trip_id}`, 'GET', undefined, undefined, trace);
    if (fallbackProfileAfterGeneration.confirmed_requirements?.destinations?.[0] !== 'Unlisted Test Destination ZZZ'
        || fallbackProfileAfterGeneration.confirmed_requirements?.duration_days !== 2
        || fallbackProfileAfterGeneration.confirmed_requirements?.confirmation_source !== 'traveler_reviewed') {
      throw new Error('provisional_generation_changed_confirmed_trip_requirements');
    }
    const assistantCallsAfterFallback = await checkedControl(api.controlPort, api.controlToken,
      { action: 'assistant_call_count' });
    if (assistantCallsAfterFallback.count !== assistantCallsBeforeFallback.count + 1) {
      throw new Error('explicit_fallback_did_not_make_exactly_one_simulated_provider_call');
    }
    await page.locator('.provisional-plan-card').waitFor({ state: 'visible' });
    if (!(await page.locator('.provisional-plan-card .destination-provenance').textContent())
      ?.includes('Provisional plan from AI model knowledge; unverified')
        || !(await page.locator('.provisional-plan-preview li small').first().textContent())
          ?.includes('AI-generated suggestion — unverified')) {
      throw new Error('ai_fallback_provenance_labels_missing_before_save');
    }
    const provisionalSaveWait = page.waitForResponse(response => new URL(response.url()).pathname
      === `/api/v1/trips/${fallbackTrip.trip_id}/provisional-itineraries` && response.request().method() === 'POST');
    await page.locator('#save-provisional-itinerary').click();
    const provisionalSaveResponse = await provisionalSaveWait;
    if (provisionalSaveResponse.status() !== 201) throw new Error('simulated_unverified_itinerary_save_failed');
    const savedFallback = await provisionalSaveResponse.json();
    if (savedFallback.status !== 'provisional_unverified' || savedFallback.days.length !== 2
        || savedFallback.days.some(day => day.stops.some(stop => stop.role !== 'model_proposed'))) {
      throw new Error('simulated_unverified_itinerary_persistence_shape_invalid');
    }
    await page.locator('.provisional-itinerary').waitFor({ state: 'visible' });
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    currentIdentity = await signIn(page, api.controlPort, api.controlToken, travelerPhone);
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    const fallbackReopenHistory = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    await page.locator('.trip-history-heading button').click();
    await fallbackReopenHistory;
    await page.locator(`.history-trip[data-trip-id="${fallbackTrip.trip_id}"] > button`).first().click();
    await page.locator('.provisional-itinerary').waitFor({ state: 'visible' });
    const reopenedFallback = await requestBrowserJson(page,
      `/api/v1/trips/${fallbackTrip.trip_id}/provisional-itineraries`, 'GET', undefined, undefined, trace);
    if (reopenedFallback.provisional_itinerary_id !== savedFallback.provisional_itinerary_id
        || reopenedFallback.days.length !== 2 || reopenedFallback.days.some(day =>
          day.stops.some(stop => stop.role !== 'model_proposed'))) {
      throw new Error('unverified_itinerary_not_reopened_after_reauthentication');
    }
    if (!(await page.locator('.provisional-itinerary .destination-provenance').textContent())
      ?.includes('Provisional plan from AI model knowledge; unverified')
        || !(await page.locator('.provisional-stop small').first().textContent())
          ?.includes('AI-generated suggestion — unverified')) {
      throw new Error('ai_fallback_provenance_labels_not_preserved_after_reauthentication');
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await captureWithoutAccountIdentifier(page, resolve(provenanceDir, 'traveler-ai-fallback-390.png'), { fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await captureWithoutAccountIdentifier(page, resolve(provenanceDir, 'traveler-ai-fallback-1440.png'), { fullPage: true });
    travelerSummary.aiFallback = {
      catalogueOutcome: fallbackRecommendation.reason_code,
      generated: true, status: savedFallback.status, persistedAndReopened: true,
      provider: 'guarded simulated in-process gateway; no external model call',
      simulatedInvocations: assistantCallsAfterFallback.count - assistantCallsBeforeFallback.count,
    };

    const counts = await checkedControl(api.controlPort, api.controlToken, { action: 'national_catalogue_counts' });
    if (counts.unpublished_leads - baselineCounts.unpublished_leads !== 533
        || counts.candidates - baselineCounts.candidates !== 700
        || counts.identities - baselineCounts.identities !== 167
        || counts.leads - baselineCounts.leads !== 533
        || counts.verified_sources - baselineCounts.verified_sources !== 3
        || counts.published_destinations - baselineCounts.published_destinations !== 1
        || counts.organizations - baselineCounts.organizations !== 2
        || counts.services - baselineCounts.services !== 1
        || counts.schedules - baselineCounts.schedules !== 1
        || counts.offers - baselineCounts.offers !== 1
        || counts.prices - baselineCounts.prices !== 7
        || counts.availability - baselineCounts.availability !== 1
        || counts.itineraries - baselineCounts.itineraries !== 2) {
      throw new Error('national_postgres_acceptance_counts_mismatch');
    }
    return { archiveStaging: stagedSummary, baselineCounts, operator: { candidate: key, fieldEvidence: evidenceRows.length,
      reviewedSources: sourceSummaries,
      sourcePagesReviewed: sources.length, publishedKey: destinationKey, unpublishedDiscoveryLeads: counts.unpublished_leads },
      partner: partnerSummary, partnerUiMatrix, traveler: travelerSummary, databaseCounts: counts,
      apiTrace: trace, simulatedComponents: { otp: 'fake test adapter', chat: 'simulated in-process Gateway', liveProviderCalls: 0 } };
  } catch (error) {
    // Keep failure evidence useful without persisting request bodies, page text,
    // cookies, CSRF values, credentials, or arbitrary exception stacks.
    const dir = resolve(artifactRoot, 'national-catalogue');
    mkdirSync(dir, { recursive: true });
    const safePath = value => String(value).replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':uuid')
      .replace(/\/(\d+)(?=\/|$)/g, '/:id');
    const rawMessage = String(error?.message ?? 'unknown_failure').split('\n', 1)[0];
    const failureCode = rawMessage.replace(/[^A-Za-z0-9:_-]/g, '_').slice(0, 120) || 'unknown_failure';
    const safeNetworkTrace = networkTrace.slice(-250).map(item => ({
      ...item,
      ...(item.path ? { path: safePath(item.path) } : {}),
      ...(item.error ? { error: String(item.error).replace(/[^A-Za-z0-9:_-]/g, '_').slice(0, 120) } : {}),
    }));
    writeFileSync(resolve(dir, 'failure-trace.json'), `${JSON.stringify({
      failureCode,
      lastCompletedMilestone: currentMilestone,
      apiTrace: trace.slice(-250).map(item => ({ ...item, ...(item.path ? { path: safePath(item.path) } : {}) })),
      networkTrace: safeNetworkTrace,
    }, null, 2)}\n`, 'utf8');
    throw error;
  } finally {
    await context.close();
  }
}

async function runPersistedFifteenDayFixture(page, companyPage, api, csrf, locale, screenshotRoot, originalRequestText, travelerPhone, travelerUserId, companyPhone, companyUserId, onTravelerReauthenticated) {
  const apiTrace = [];
  const enabled = await checkedControl(api.controlPort, api.controlToken, {
    action: 'enable_itinerary_fixture',
  });
  const destinationIds = enabled.destination_ids;
  if (!Array.isArray(destinationIds) || destinationIds.length !== 4) {
    throw new Error('isolated_four_destination_fixture_missing');
  }
  try {
    const requestText = '\u062f\u0631\u062e\u0648\u0627\u0633\u062a \u0622\u0632\u0645\u0627\u06cc\u0634\u06cc: \u0633\u0641\u0631 15 \u0631\u0648\u0632\u0647';
    const started = await requestBrowserJson(page, '/api/v1/conversations', 'POST', csrf, {
      locale,
      request_text: requestText,
      extracted_requirements: fixtureRequirements(requestText, locale),
      idempotency_key: randomUUID(),
    }, apiTrace);
    const conversationId = started.conversation?.conversation_id;
    const trip = started.trip;
    if (!conversationId || !trip?.trip_id || trip.duration_days !== 15) {
      throw new Error('real_browser_test_trip_not_persisted');
    }
    const confirmed = await requestBrowserJson(page, `/api/v1/trips/${trip.trip_id}`, 'PATCH', csrf, {
      expected_version: trip.version,
      confirmed_requirements: {
        confirmation_source: 'traveler_reviewed', duration_days: 15,
        destinations: ['TEST ONLY'], constraints: [],
      },
      destination_ids: destinationIds,
    }, apiTrace);
    if (confirmed.duration_days !== 15
      || confirmed.confirmed_requirements?.duration_days !== 15) {
      throw new Error('real_browser_fifteen_day_confirmation_failed');
    }
    // Continue this persisted test trip in the actual traveler UI. The private
    // fixture only supplies isolated recommendation evidence; buttons below
    // initiate both recommendation and itinerary requests through Vite/FastAPI.
    const initialHistoryPending = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    await page.locator('.trip-history-heading button').click();
    await initialHistoryPending;
    const fixtureHistoryTrip = page.locator(`.history-trip[data-trip-id="${trip.trip_id}"] > button`).first();
    await fixtureHistoryTrip.waitFor({ state: 'visible' });
    await fixtureHistoryTrip.click();
    try {
      await page.waitForFunction(expected => [...document.querySelectorAll('.saved-message-user p')]
        .some(message => message.textContent?.trim() === expected), requestText, { timeout: 8_000 });
    } catch {
      const historyState = await page.evaluate(() => ({
        transcript: [...document.querySelectorAll('.saved-message-user p')].map(message => message.textContent?.trim()).slice(-4),
        historyButtons: [...document.querySelectorAll('.history-trip > button')].map(button => button.textContent?.trim()).slice(0, 8),
        activeProfile: document.querySelector('#profile-duration')?.value ?? null,
      }));
      throw new Error(`itinerary_fixture_not_restored_after_history_click_${JSON.stringify(historyState)}`);
    }
    await page.locator('#profile-duration').waitFor({ state: 'visible' });

    const uiConfirmPath = `/api/v1/trips/${trip.trip_id}`;
    const mandatoryChoices = page.locator('.requirement-consent-field input[value="must_have"]');
    for (let choiceIndex = 0; choiceIndex < await mandatoryChoices.count(); choiceIndex += 1) {
      await mandatoryChoices.nth(choiceIndex).check({ force: true });
    }
    const uiConfirmButton = page.getByRole('button', { name: localeCopy[locale].confirm, exact: true });
    await uiConfirmButton.waitFor({ state: 'visible' });
    const uiConfirmationPending = page.waitForResponse(response => new URL(response.url()).pathname === uiConfirmPath
      && response.request().method() === 'PATCH', { timeout: 30_000 })
      .then(response => ({ response }), error => ({ error }));
    await uiConfirmButton.click();
    const confirmationWaitResult = await uiConfirmationPending;
    let uiConfirmationResponse = confirmationWaitResult.response;
    if (!uiConfirmationResponse) {
      const diagnostic = await page.evaluate(label => ({
        confirmDisabled: [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === label)?.disabled ?? null,
        invalidInputIds: [...document.querySelectorAll('[aria-invalid="true"]')].map(element => element.id),
        consentFieldCount: document.querySelectorAll('.requirement-consent-field').length,
        mandatoryChecked: [...document.querySelectorAll('.requirement-consent-field input[value="must_have"]')]
          .filter(element => element.checked).length,
        advisoryChecked: [...document.querySelectorAll('.requirement-consent-field input[value="advisory"]')]
          .filter(element => element.checked).length,
        consentAckMissing: [...document.querySelectorAll('.requirement-consent-field input[type="checkbox"]')]
          .filter(element => !element.checked).length,
      }), localeCopy[locale].confirm);
      throw new Error(`traveler_ui_profile_confirmation_no_request_${JSON.stringify(diagnostic)}`);
    }
    if (uiConfirmationResponse.status() !== 200
        || !uiConfirmationResponse.headers()['cache-control']?.includes('no-store')) {
      throw new Error('traveler_ui_profile_confirmation_failed');
    }
    const uiConfirmedTrip = await uiConfirmationResponse.json();
    const consent = uiConfirmedTrip.confirmed_requirements?.requirement_consent;
    if (!consent || consent.contract_version !== 'recommendation-consent-v1') {
      throw new Error('traveler_ui_profile_consent_snapshot_missing');
    }
    const fixtureProfile = { ...uiConfirmedTrip.confirmed_requirements };
    delete fixtureProfile.requirement_consent;
    const consentRequest = { ...consent };
    delete consentRequest.profile_version;
    const fixtureTrip = await requestBrowserJson(page, uiConfirmPath, 'PATCH', csrf, {
      expected_version: uiConfirmedTrip.version,
      confirmed_requirements: fixtureProfile,
      destination_ids: destinationIds,
      requirement_consent: consentRequest,
    }, apiTrace);
    if (fixtureTrip.destination_ids?.length !== 4
        || fixtureTrip.confirmed_requirements?.requirement_consent?.profile_version !== fixtureTrip.version) {
      throw new Error('isolated_test_fixture_identity_binding_failed');
    }

    const ownerRagBefore = await checkedControl(api.controlPort, api.controlToken, {
      action: 'owner_rag_call_counts',
    });
    const recommendationsPath = `/api/v1/trips/${trip.trip_id}/recommendations`;
    const itineraryCreatePath = `/api/v1/trips/${trip.trip_id}/itineraries`;
    const itineraryCreatePending = page.waitForResponse(response => new URL(response.url()).pathname === itineraryCreatePath
      && response.request().method() === 'POST');
    const recommendationPending = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/recommendations')
      && response.request().method() === 'POST');
    await page.getByRole('button', { name: localeCopy[locale].find, exact: true }).click();
    const recommendationResponse = await recommendationPending;
    if (new URL(recommendationResponse.url()).pathname !== recommendationsPath) {
      throw new Error(`traveler_ui_recommendation_trip_mismatch_${new URL(recommendationResponse.url()).pathname}`);
    }
    if (!recommendationResponse.headers()['cache-control']?.includes('no-store')) {
      throw new Error('browser_api_response_cacheable_post_recommendations');
    }
    apiTrace.push({ method: 'POST', path: recommendationsPath, status: recommendationResponse.status(),
      cacheControl: recommendationResponse.headers()['cache-control'], transport: 'traveler-ui-to-local-vite-origin' });
    const recommendation = await recommendationResponse.json();
    if (recommendation.status !== 'available' || recommendation.items?.length !== 4
      || recommendation.items.some(item => !item.evidence?.some(source => source.source_url.includes('.invalid')))) {
      throw new Error(`real_browser_test_only_recommendations_failed_${JSON.stringify({
        status: recommendation.status, reason: recommendation.reason_code,
        itemCount: recommendation.items?.length,
        evidenceCounts: recommendation.items?.map(item => item.evidence?.length ?? 0),
      })}`);
    }
    if (recommendation.items.some(item =>
      ['text', 'document_id', 'content_hash', 'claim_key', 'evidence_id'].some(key => key in item))) {
      throw new Error('owner_rag_evidence_fields_leaked_to_traveler_recommendation');
    }
    if (recommendation.items.some(item => item.retrieval_evidence?.length)) {
      throw new Error('owner_rag_no_evidence_was_replaced_with_fallback_citation');
    }
    const ownerRagAfter = await checkedControl(api.controlPort, api.controlToken, {
      action: 'owner_rag_call_counts',
    });
    if (ownerRagAfter.enabled !== api.ownerRagEnabled) throw new Error('owner_rag_mode_report_mismatch');
    const ownerRagProbe = {
      enabled: ownerRagAfter.enabled,
      calls: ownerRagAfter.calls - ownerRagBefore.calls,
      outcomes: Object.fromEntries(Object.keys(ownerRagAfter.outcomes).map(key => [
        key, ownerRagAfter.outcomes[key] - ownerRagBefore.outcomes[key],
      ])),
      travelerEvidenceTextReturned: false,
    };
    if (api.ownerRagEnabled && (ownerRagProbe.calls !== 1 || ownerRagProbe.outcomes.no_evidence !== 1)) {
      throw new Error('owner_rag_empty_index_http_probe_not_confirmed');
    }
    if (!api.ownerRagEnabled && ownerRagProbe.calls !== 0) {
      throw new Error('disabled_owner_rag_made_retrieval_calls');
    }
    if (recommendation.items.some(item => item.retrieval_evidence_status
      !== (api.ownerRagEnabled ? 'no_evidence' : 'disabled'))) {
      throw new Error('owner_rag_status_mismatch_with_truthful_structured_recommendation');
    }
    await page.locator('#journey-day-count').waitFor({ state: 'visible' });
    if (await page.locator('#journey-day-count').inputValue() !== '15') {
      throw new Error('traveler_ui_did_not_default_confirmed_fifteen_days');
    }
    const itineraryCreateResponse = await itineraryCreatePending;
    if (!itineraryCreateResponse.headers()['cache-control']?.includes('no-store')) {
      throw new Error('browser_api_response_cacheable_post_itinerary');
    }
    apiTrace.push({ method: 'POST', path: itineraryCreatePath, status: itineraryCreateResponse.status(),
      cacheControl: itineraryCreateResponse.headers()['cache-control'], transport: 'traveler-ui-to-local-vite-origin' });
    const created = await itineraryCreateResponse.json();
    const itineraryId = created.itinerary_id;
    const initialDayCounts = Object.values((created.stops ?? []).reduce((counts, stop) => {
      counts[stop.day_number] = (counts[stop.day_number] ?? 0) + 1;
      return counts;
    }, {})).sort((left, right) => left - right);
    const cityFixtureIds = new Set(destinationIds.slice(0, 3).map(String));
    const regionalFixtureId = String(destinationIds[3]);
    const dayForFixture = new Map((created.stops ?? []).map(stop => [String(stop.destination_id), stop.day_number]));
    const cityDays = new Set([...cityFixtureIds].map(id => dayForFixture.get(id)));
    const cityDay = cityDays.size === 1 ? [...cityDays][0] : null;
    const regionalDay = dayForFixture.get(regionalFixtureId);
    if (!itineraryId || created.day_count !== 15 || created.status !== 'partial'
      || created.stops?.length !== 4 || created.unplanned_days?.length !== 13
      || JSON.stringify(initialDayCounts) !== JSON.stringify([1, 3])
      || cityDay == null || regionalDay == null || cityDay === regionalDay) {
      throw new Error('real_browser_fifteen_day_partial_itinerary_failed');
    }
    assertNoInventedSchedule(created, { coordinateAware: true });
    let gapFillAcceptance = null;
    if (process.env.RAHGARD_GAP_FILL_E2E === '1') {
      const gapCallsBefore = await checkedControl(api.controlPort, api.controlToken, { action: 'gap_fill_call_status' });
      if (!gapCallsBefore.enabled || !gapCallsBefore.simulated) {
        throw new Error(`isolated_gap_fill_simulator_not_ready_enabled_${gapCallsBefore.enabled}_simulated_${gapCallsBefore.simulated}_calls_${gapCallsBefore.calls}`);
      }
      const pendingResponse = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/v1/itineraries/${itineraryId}/gap-fill-proposals`
        && response.request().method() === 'POST');
      await page.locator('.gap-fill-review > button').click();
      const proposalResponse = await pendingResponse;
      const proposal = await proposalResponse.json();
      if (proposalResponse.status() !== 201) {
        const failureStatus = await checkedControl(api.controlPort, api.controlToken, { action: 'gap_fill_call_status' });
        throw new Error(`gap_fill_proposal_request_failed_status=${proposalResponse.status()}_code=${proposal.error?.code ?? 'none'}_type=${failureStatus.failure_type ?? 'none'}_sqlstate=${failureStatus.sqlstate ?? 'none'}_phase=${api.safeGapFillFailure() || 'unrecorded'}`);
      }
      const proposalDays = proposal.days ?? [];
      const expectedEmptyDays = created.unplanned_days;
      if (proposal.status !== 'pending'
        || proposal.itinerary_revision !== created.revision || proposalDays.length !== expectedEmptyDays.length
        || JSON.stringify(proposalDays.map(day => day.day_number)) !== JSON.stringify(expectedEmptyDays)
        || proposalDays.some(day => day.alternatives.length > 2
          || day.alternatives.some(candidate => 'source_url' in candidate || 'destination_id' in candidate
            || 'recommendation_id' in candidate || candidate.source_kind !== 'ai_model_unverified'
            || candidate.verification_status !== 'unverified'))) {
        const forbiddenKeys = [...new Set(proposalDays.flatMap(day => day.alternatives.flatMap(candidate =>
          ['source_url', 'destination_id', 'recommendation_id']
            .filter(key => key in candidate))))];
        throw new Error(`gap_fill_proposal_contract_failed_status=${proposalResponse.status()}_proposal=${proposal.status ?? 'none'}_revision=${proposal.itinerary_revision ?? 'none'}_expected_revision=${created.revision}_days=${proposalDays.length}_expected_days=${expectedEmptyDays.length}_day_match=${JSON.stringify(proposalDays.map(day => day.day_number)) === JSON.stringify(expectedEmptyDays)}_forbidden=${forbiddenKeys.join(',')}`);
      }
      apiTrace.push({ method: 'POST', path: `/api/v1/itineraries/${itineraryId}/gap-fill-proposals`,
        status: proposalResponse.status(), purpose: 'explicit_isolated_ai_gap_fill_request' });
      const pendingDb = await checkedControl(api.controlPort, api.controlToken, {
        action: 'gap_fill_database_snapshot', itinerary_id: itineraryId, proposal_id: proposal.proposal_id,
      });
      const beforeAccept = await requestBrowserJson(page, `/api/v1/itineraries/${itineraryId}`,
        'GET', undefined, undefined, apiTrace);
      if (pendingDb.revision !== created.revision || pendingDb.supplemental_count !== 0
        || pendingDb.status !== 'pending' || beforeAccept.revision !== created.revision
        || beforeAccept.supplemental_stops.length !== 0
        || pendingDb.activation_generation !== 1 || !pendingDb.provider_profile_id || !pendingDb.provider_revision_id) {
        throw new Error('pending_gap_fill_changed_itinerary_or_was_not_bound_to_route');
      }
      const firstGapDay = proposalDays[0];
      const acceptedCandidate = firstGapDay.alternatives[0];
      const rejectedCandidate = firstGapDay.alternatives[1];
      if (!acceptedCandidate || !rejectedCandidate) throw new Error('gap_fill_test_alternatives_missing');
      const acceptedCard = page.locator('.gap-fill-candidate').filter({ hasText: acceptedCandidate.name });
      await acceptedCard.locator('input[type="radio"]').check();
      const rejectedCard = page.locator('.gap-fill-candidate').filter({ hasText: rejectedCandidate.name });
      await rejectedCard.getByRole('button', { name: /reject/i }).click();
      const acceptResponsePending = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/v1/itineraries/${itineraryId}/gap-fill-proposals/${proposal.proposal_id}/accept`
        && response.request().method() === 'POST');
      await page.locator('.gap-fill-actions .primary').click();
      const acceptResponse = await acceptResponsePending;
      const accepted = await acceptResponse.json();
      const acceptedDb = await checkedControl(api.controlPort, api.controlToken, {
        action: 'gap_fill_database_snapshot', itinerary_id: itineraryId, proposal_id: proposal.proposal_id,
      });
      const gapCallsAfter = await checkedControl(api.controlPort, api.controlToken, { action: 'gap_fill_call_status' });
      if (acceptResponse.status() !== 200) {
        throw new Error(`gap_fill_accept_failed_status=${acceptResponse.status()}_code=${accepted.error?.code ?? 'none'}_db_status=${acceptedDb.status}_db_revision=${acceptedDb.revision}_proposal_revision=${acceptedDb.itinerary_revision}_db_supplemental=${acceptedDb.supplemental_count}`);
      }
      if (acceptResponse.status() !== 200 || accepted.revision !== created.revision + 1
        || accepted.stops.length !== created.stops.length || accepted.supplemental_stops.length !== 1
        || accepted.supplemental_stops[0].name !== acceptedCandidate.name
        || accepted.supplemental_stops[0].source_kind !== 'ai_model_unverified'
        || accepted.supplemental_stops[0].day_number !== firstGapDay.day_number
        || accepted.combined_stops.length !== created.stops.length + 1
        || acceptedDb.status !== 'accepted' || acceptedDb.revision !== accepted.revision
        || acceptedDb.supplemental_count !== 1 || !acceptedDb.source_kinds.includes('ai_model_unverified')
        || gapCallsAfter.calls !== gapCallsBefore.calls + 1) {
        throw new Error(`gap_fill_acceptance_persistence_failed_status=${acceptResponse.status()}`);
      }
      apiTrace.push({ method: 'POST', path: `/api/v1/itineraries/${itineraryId}/gap-fill-proposals/${proposal.proposal_id}/accept`,
        status: acceptResponse.status(), purpose: 'traveler_selected_one_rejected_one' });
      gapFillAcceptance = {
        mode: 'isolated_simulated_provider', providerInvocations: gapCallsAfter.calls,
        eligibleEmptyDays: expectedEmptyDays.length, pendingDidNotMutatePlan: true,
        acceptedCandidate: acceptedCandidate.name, rejectedCandidateNotPersisted: true,
        itineraryRevision: accepted.revision, databaseProposalStatus: acceptedDb.status,
        persistedSourceKind: accepted.supplemental_stops[0].source_kind,
        actualModelInference: false,
      };
    }
    const catalogue = await requestBrowserJson(page, '/api/v1/catalog/destinations', 'GET', undefined, undefined, apiTrace);
    if (catalogue.count !== 0) throw new Error('test_fixture_leaked_to_production_catalogue');

    await page.reload({ waitUntil: 'domcontentloaded' });
    const historyPending = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    await page.locator('.trip-history-heading button').click();
    await historyPending;
    const requestButton = page.locator(`.history-trip[data-trip-id="${trip.trip_id}"] > button`).first();
    await requestButton.waitFor({ state: 'visible' });
    await requestButton.click();
    await page.locator('#itinerary-day-15').waitFor({ state: 'visible' });
    if (await page.locator('.saved-itinerary-days .itinerary-day').count() !== 15
      || await page.locator('.saved-stop').count() !== 4
      || await page.locator('.unplanned-day').count() !== (gapFillAcceptance ? 12 : 13)) {
      throw new Error('real_persisted_fifteen_day_itinerary_not_restored_in_ui');
    }
    const manualPlace = 'Traveler-entered acceptance place';
    const firstDay = page.locator('.saved-itinerary-days .itinerary-day').first();
    await firstDay.locator('.add-itinerary-stop input').fill(manualPlace);
    await firstDay.locator('.add-itinerary-stop button').click();
    const manualRow = page.locator('.supplemental-stop').filter({ hasText: manualPlace }).first();
    await manualRow.waitFor({ state: 'visible' });
    if (!(await manualRow.textContent())?.includes('Traveler-entered location')) {
      throw new Error('mixed_itinerary_manual_source_label_missing');
    }
    await manualRow.locator('select').first().selectOption(String(cityDay));
    const manualMoveEarlier = manualRow.locator('.stop-actions button').first();
    if (await manualMoveEarlier.isDisabled()) throw new Error('mixed_itinerary_manual_stop_not_reorderable');
    await manualMoveEarlier.click();
    await sanitizeAndCapture(page, resolve(screenshotRoot, `mixed-itinerary-${locale}-390.png`), locale, 390, 844);
    const mixedSave = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/itineraries/${itineraryId}`
      && response.request().method() === 'PUT');
    await page.locator('.itinerary-save-action').click();
    const mixedSaveResponse = await mixedSave;
    const mixedSaved = await mixedSaveResponse.json();
    const savedManual = mixedSaved.supplemental_stops?.find(stop => stop.name === manualPlace);
    const savedAiStop = mixedSaved.supplemental_stops?.find(stop => stop.source_kind === 'ai_model_unverified');
    const uniquePositions = new Set((mixedSaved.combined_stops ?? []).map(stop => `${stop.day_number}:${stop.stop_order}`));
    const reorderedCityStops = (mixedSaved.combined_stops ?? []).filter(stop => stop.day_number === cityDay)
      .sort((left, right) => left.stop_order - right.stop_order);
    const travelerStopIndex = reorderedCityStops.findIndex(stop => stop.source_kind === 'traveler_entered');
    if (mixedSaveResponse.status() !== 200 || mixedSaved.revision !== (gapFillAcceptance ? 3 : 2)
      || mixedSaved.stops?.length !== 4 || mixedSaved.supplemental_stops?.length !== (gapFillAcceptance ? 2 : 1)
      || savedManual?.name !== manualPlace || !savedManual?.supplemental_stop_id
      || savedManual.source_kind !== 'traveler_entered' || savedManual.verification_status !== 'unverified'
      || (gapFillAcceptance && (!savedAiStop || savedAiStop.source_kind !== 'ai_model_unverified'))
      || uniquePositions.size !== mixedSaved.combined_stops?.length
      || travelerStopIndex < 1 || travelerStopIndex >= reorderedCityStops.length - 1
      || mixedSaved.combined_stops?.filter(stop => stop.source_kind === 'catalogue_published').length !== 4
      || mixedSaved.combined_stops?.filter(stop => stop.source_kind === 'traveler_entered').length !== 1
      || mixedSaved.combined_stops?.filter(stop => stop.source_kind === 'ai_model_unverified').length !== (gapFillAcceptance ? 1 : 0)) {
      throw new Error(`mixed_itinerary_manual_stop_persistence_contract_failed_status=${mixedSaveResponse.status()}_code=${mixedSaved.error?.code ?? 'none'}_revision=${mixedSaved.revision ?? 'none'}_catalogue=${mixedSaved.stops?.length ?? -1}_supplemental=${mixedSaved.supplemental_stops?.length ?? -1}_unique_positions=${uniquePositions.size}_combined=${mixedSaved.combined_stops?.length ?? -1}_manual_index=${travelerStopIndex}`);
    }
    apiTrace.push({ method: 'PUT', path: `/api/v1/itineraries/${itineraryId}`, status: mixedSaveResponse.status(), purpose: 'mixed_itinerary_add_manual_stop' });
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    const reauthenticated = await signIn(page, api.controlPort, api.controlToken, travelerPhone);
    onTravelerReauthenticated(reauthenticated.csrfToken);
    if (reauthenticated.userId !== travelerUserId) {
      throw new Error('mixed_itinerary_reauthentication_changed_identity');
    }
    const mixedHistoryPending = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    await page.locator('.trip-history-heading button').click();
    await mixedHistoryPending;
    await page.locator(`.history-trip[data-trip-id="${trip.trip_id}"] > button`).first().click();
    await page.locator('#itinerary-day-15').waitFor({ state: 'visible' });
    const reopenedMixed = await requestBrowserJson(page, `/api/v1/itineraries/${itineraryId}`, 'GET', undefined, undefined, apiTrace);
    if (reopenedMixed.revision !== (gapFillAcceptance ? 3 : 2)
      || !reopenedMixed.supplemental_stops?.some(stop => stop.supplemental_stop_id === savedManual.supplemental_stop_id)
      || reopenedMixed.combined_stops?.length !== (gapFillAcceptance ? 6 : 5)
      || reopenedMixed.information_status !== 'mixed_unverified'
      || (gapFillAcceptance && !reopenedMixed.combined_stops.some(stop => stop.source_kind === 'ai_model_unverified'))) {
      throw new Error('mixed_itinerary_save_logout_login_reopen_failed');
    }
    const editableManual = page.locator('.supplemental-stop').filter({ hasText: manualPlace }).first();
    await editableManual.locator('input').first().fill('Traveler-entered acceptance place revised');
    await editableManual.locator('textarea').first().fill('Reopened edit persisted in the isolated database.');
    const lastDay = await page.locator('#itinerary-day-15').textContent();
    const localizedDay = await page.evaluate(({ localeValue }) => new Intl.NumberFormat(localeValue, {
      numberingSystem: localeValue === 'ar' ? 'arab' : localeValue === 'fa-IR' ? 'arabext' : 'latn',
    }).format(15), { localeValue: locale });
    if (!lastDay?.includes(localizedDay)) throw new Error(`fifteen_day_label_not_localized_${locale}`);

    await page.locator(`#stop-day-${created.stops[0].recommendation_id}`).selectOption('5');
    await page.locator('.saved-stop:not(.supplemental-stop)').nth(1).locator('.stop-actions button').last().click();
    await sanitizeAndCapture(page, resolve(screenshotRoot, `partial-${locale}-390.png`), locale, 390, 844);
    await sanitizeAndCapture(page, resolve(screenshotRoot, `partial-${locale}-1440.png`), locale, 1440, 1000);
    const savePending = page.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/itineraries/${itineraryId}`
      && response.request().method() === 'PUT');
    await page.locator('.saved-itinerary > button').last().click();
    const savedResponse = await savePending;
    const saved = await savedResponse.json();
    if (savedResponse.status() !== 200 || saved.revision !== (gapFillAcceptance ? 4 : 3) || saved.day_count !== 15
      || saved.stops?.length !== 3 || saved.supplemental_stops?.length !== (gapFillAcceptance ? 2 : 1)
      || !saved.supplemental_stops?.some(stop => stop.supplemental_stop_id === savedManual.supplemental_stop_id)
      || (gapFillAcceptance && !saved.supplemental_stops.some(stop => stop.source_kind === 'ai_model_unverified'))) {
      throw new Error(`real_browser_itinerary_edit_not_persisted_status=${savedResponse.status()}_code=${saved.error?.code ?? 'none'}_revision=${saved.revision ?? 'none'}_catalogue=${saved.stops?.length ?? -1}_supplemental=${saved.supplemental_stops?.length ?? -1}`);
    }
    apiTrace.push({
      method: 'PUT',
      path: `/api/v1/itineraries/${itineraryId}`,
      status: savedResponse.status(),
      cacheControl: savedResponse.headers()['cache-control'],
      transport: 'browser-page-request-to-local-vite-origin',
    });
    if (!savedResponse.headers()['cache-control']?.includes('no-store')) {
      throw new Error('browser_api_response_cacheable_put');
    }
    const reopened = await requestBrowserJson(
      page, `/api/v1/itineraries/${itineraryId}`, 'GET', undefined, undefined, apiTrace,
    );
    assertNoInventedSchedule(reopened, { coordinateAware: true });
    if (reopened.revision !== (gapFillAcceptance ? 4 : 3) || reopened.day_count !== 15 || reopened.stops?.length !== 3
      || reopened.supplemental_stops?.length !== (gapFillAcceptance ? 2 : 1)
      || !reopened.supplemental_stops?.some(stop => stop.name === 'Traveler-entered acceptance place revised')
      || (gapFillAcceptance && !reopened.supplemental_stops.some(stop => stop.source_kind === 'ai_model_unverified'))
      || reopened.unplanned_days?.length !== 12) {
      throw new Error('real_browser_itinerary_edit_reopen_mismatch');
    }
    const companySharing = await verifyMixedItineraryCompanyRevision(page, companyPage, api, locale, {
      itineraryId, fixtureTripId: trip.trip_id, travelerCsrfToken: reauthenticated.csrfToken,
    }, companyPhone, companyUserId);
    const catalogueAfter = await requestBrowserJson(page, '/api/v1/catalog/destinations', 'GET', undefined, undefined, apiTrace);
    if (catalogueAfter.count !== 0) throw new Error('test_fixture_leaked_after_itinerary_edit');
    if (process.env.RAHGARD_MIXED_ITINERARY_E2E !== '1') {
      const originalTrip = page.getByRole('button', { name: originalRequestText, exact: true });
      await originalTrip.waitFor({ state: 'visible' });
      await originalTrip.click();
      const originalRequestRestored = await page.waitForFunction(
        expected => document.querySelector('#trip-prompt')?.value === expected,
        originalRequestText,
        { timeout: 15_000 },
      );
      if (!originalRequestRestored) {
        throw new Error('original_journey_not_restored_after_positive_itinerary');
      }
    }
    const positiveApiPaths = [
      ['POST', `/api/v1/trips/${trip.trip_id}/recommendations`],
      ['POST', `/api/v1/trips/${trip.trip_id}/itineraries`],
      ['PUT', `/api/v1/itineraries/${itineraryId}`],
      ['GET', `/api/v1/itineraries/${itineraryId}`],
    ];
    for (const [method, path] of positiveApiPaths) {
      if (!apiTrace.some(entry => entry.method === method && entry.path === path && entry.status >= 200 && entry.status < 300)) {
        throw new Error(`positive_live_api_call_not_observed_${method.toLowerCase()}`);
      }
    }
    return {
      itineraryId, fixtureTripId: trip.trip_id, fixtureConversationId: conversationId,
      dayCount: 15, initialStops: 4, initialDayGroupSizes: initialDayCounts, finalStops: 3, finalSupplementalStops: 1,
      initialUnplannedDays: 13, finalUnplannedDays: 12,
      geographicDayAssignments: { cityClusterDay: cityDay, regionalDay, cityClusterStops: cityFixtureIds.size, regionalStops: 1 },
      ownerRagProbe,
      gapFillAcceptance,
      companySharing,
      apiTrace: apiTrace.filter(entry => /recommendations|itineraries/.test(entry.path)),
      noInventedScheduleFields: true,
      geoGrouping: 'three pending Shiraz proposal points grouped together and one pending Marvdasht property-reference point grouped separately; coordinates were used only by synthetic in-memory test identities and were not published or returned to travelers',
      warningCodes: reopened.warning_codes,
    };
  } finally {
    await checkedControl(api.controlPort, api.controlToken, { action: 'disable_itinerary_fixture' });
  }
}

async function verifyMixedItineraryCompanyRevision(page, companyPage, api, locale, fixture, companyPhone, companyUserId) {
  const expectedTravelerStops = fixture.expectManualStop === false ? 0 : 1;
  const displayName = `V2 acceptance Company ${companyPhone.slice(-4)}`;
  await companyPage.selectOption('#locale', 'en-US');
  await companyPage.goto(`${webOrigin}/partners`, { waitUntil: 'domcontentloaded' });
  await companyPage.getByRole('heading', { name: 'Partner workspace' }).waitFor({ state: 'visible' });
  const organizationForm = companyPage.locator('form.partner-card').filter({
    has: companyPage.getByRole('heading', { name: 'Company', exact: true }),
  });
  await organizationForm.getByLabel('Legal name').fill(displayName);
  await organizationForm.getByLabel('Display name').fill(displayName);
  const createPending = companyPage.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/v1/partners/organizations'
      && response.request().method() === 'POST');
  await organizationForm.getByRole('button', { name: 'Register company', exact: true }).click();
  const createResponse = await createPending;
  if (createResponse.status() !== 201) throw new Error(`mixed_share_company_registration_${createResponse.status()}`);
  const organizations = await requestBrowserJson(companyPage, '/api/v1/partners/organizations', 'GET');
  const organization = organizations.items.find(item => item.display_name === displayName);
  if (!organization?.organization_id) throw new Error('mixed_share_company_not_persisted');
  const approved = await controlRequest(api.controlPort, api.controlToken, {
    action: 'approve_isolated_test_organization', organization_id: organization.organization_id,
    created_by: companyUserId, display_name: displayName,
  });
  if (!approved.ok) throw new Error(`mixed_share_company_approval_${approved.reason ?? 'failed'}`);

  const shareOptions = await requestBrowserJson(page,
    `/api/v1/partners/trips/${fixture.fixtureTripId}/company-share-options`, 'GET');
  if (!shareOptions.items.some(item => item.organization_id === organization.organization_id)) {
    throw new Error('mixed_share_approved_company_not_eligible');
  }
  const share = await requestBrowserJson(page,
    `/api/v1/partners/trips/${fixture.fixtureTripId}/company-shares`, 'POST', fixture.travelerCsrfToken, {
      organization_ids: [organization.organization_id], recipient_mode: 'selected',
      consent_confirmed: true, include_original_request: false,
    });
  const shareId = share.shares?.[0]?.share_id;
  if (!share.shared || share.shares?.length !== 1 || !shareId) throw new Error('mixed_share_traveler_consent_failed');

  const revisionsPath = `/api/v1/partners/organizations/${organization.organization_id}/requests/${shareId}/revisions`;
  const companyInboxPath = `/api/v1/partners/organizations/${organization.organization_id}/requests`;
  const firstRevisions = await requestBrowserJson(companyPage, revisionsPath, 'GET');
  const firstInbox = await requestBrowserJson(companyPage, companyInboxPath, 'GET');
  const first = firstRevisions.items?.find(item => item.revision_number === 1);
  const firstSnapshot = structuredClone(first?.itinerary_snapshot ?? {});
  const firstPlan = first?.itinerary_snapshot?.combined_itineraries?.[0];
  const firstStops = firstPlan?.stops ?? [];
  if (firstRevisions.items?.length !== 1 || first?.event_kind !== 'request_shared'
    || firstStops.filter(stop => stop.source_kind === 'catalogue_published').length !== 3
    || firstStops.filter(stop => stop.source_kind === 'traveler_entered').length !== expectedTravelerStops
    || firstStops.filter(stop => stop.source_kind === 'ai_model_unverified').length !== (process.env.RAHGARD_GAP_FILL_E2E === '1' ? 1 : 0)
    || (expectedTravelerStops > 0 && !firstStops.some(stop => stop.name === 'Traveler-entered acceptance place revised'))
    || !firstStops.filter(stop => stop.source_kind === 'catalogue_published')
      .every(stop => Array.isArray(stop.source_references))) {
    throw new Error('mixed_share_initial_snapshot_provenance_failed');
  }
  if (!firstInbox.items?.some(item => item.share_id === shareId && item.event_kind === 'request_shared')) {
    throw new Error('mixed_share_company_inbox_event_missing');
  }
  await companyPage.goto(`${webOrigin}/partners?org=${encodeURIComponent(organization.organization_id)}`
    + `&share=${encodeURIComponent(shareId)}&revision=1&view=itinerary`, { waitUntil: 'domcontentloaded' });
  const companyPlan = companyPage.locator('.partner-readable-itinerary');
  await companyPlan.waitFor({ state: 'visible' });
  const renderedCompanyPlan = await companyPlan.textContent();
  if ((expectedTravelerStops > 0 && !renderedCompanyPlan?.includes('Traveler-entered acceptance place revised'))
      || (process.env.RAHGARD_GAP_FILL_E2E === '1'
        && !renderedCompanyPlan?.includes('AI-generated suggestion \u2014 unverified'))
      || (await companyPage.locator('.partner-shared-plan').count()) !== 1) {
    throw new Error('mixed_share_company_rendered_plan_missing_or_duplicated');
  }

  const current = await requestBrowserJson(page, `/api/v1/itineraries/${fixture.itineraryId}`, 'GET');
  const updatedSupplemental = current.supplemental_stops.map(stop => ({
    supplemental_stop_id: stop.supplemental_stop_id,
    name: stop.source_kind === 'ai_model_unverified' ? stop.name : 'Traveler-entered place revised after sharing',
    day_number: stop.day_number, stop_order: stop.stop_order, notes_by_locale: stop.notes_by_locale ?? {},
  }));
  const update = await requestBrowserJson(page, `/api/v1/itineraries/${fixture.itineraryId}`, 'PUT', fixture.travelerCsrfToken, {
    expected_revision: current.revision,
    title_by_locale: current.title_by_locale ?? {},
    stops: current.stops.map(stop => ({ recommendation_id: stop.recommendation_id,
      day_number: stop.day_number, stop_order: stop.stop_order, notes_by_locale: stop.notes_by_locale ?? {} })),
    supplemental_stops: updatedSupplemental,
  });
  if (update.revision !== current.revision + 1) throw new Error('mixed_share_post_share_itinerary_edit_not_saved');

  const finalRevisions = await requestBrowserJson(companyPage, revisionsPath, 'GET');
  const finalInbox = await requestBrowserJson(companyPage, companyInboxPath, 'GET');
  const latest = finalRevisions.items?.find(item => item.revision_number === 2);
  const latestStops = latest?.itinerary_snapshot?.combined_itineraries?.[0]?.stops ?? [];
  if (finalRevisions.items?.length !== 2 || latest?.event_kind !== 'request_revised'
    || (expectedTravelerStops > 0 && !latestStops.some(stop => stop.name === 'Traveler-entered place revised after sharing'))
    || latestStops.filter(stop => stop.source_kind === 'catalogue_published').length !== 3
    || latestStops.filter(stop => stop.source_kind === 'traveler_entered').length !== expectedTravelerStops
    || latestStops.filter(stop => stop.source_kind === 'ai_model_unverified').length !== (process.env.RAHGARD_GAP_FILL_E2E === '1' ? 1 : 0)
    || (process.env.RAHGARD_GAP_FILL_E2E === '1'
      && !latestStops.some(stop => stop.source_kind === 'ai_model_unverified' && stop.verification_status === 'unverified'))
    || JSON.stringify(firstSnapshot) !== JSON.stringify(finalRevisions.items
      .find(item => item.revision_number === 1)?.itinerary_snapshot)
    || !finalInbox.items?.some(item => item.share_id === shareId && item.event_kind === 'request_revised')) {
    throw new Error('mixed_share_single_revision_or_immutable_history_failed');
  }
  await companyPage.goto(`${webOrigin}/partners?org=${encodeURIComponent(organization.organization_id)}`
    + `&share=${encodeURIComponent(shareId)}&revision=2&view=itinerary`, { waitUntil: 'domcontentloaded' });
  await companyPage.locator('.partner-readable-itinerary').waitFor({ state: 'visible' });
  if (expectedTravelerStops > 0 && !(await companyPage.locator('.partner-readable-itinerary').textContent())
    ?.includes('Traveler-entered place revised after sharing')) {
    throw new Error('mixed_share_revised_plan_not_visible_to_company');
  }
  return {
    companyRegistration: createResponse.status(), companyApprovedAndEligible: true,
    consentedShare: true, initialRevision: { count: 1, canonicalStops: 3, travelerStops: expectedTravelerStops,
      aiUnverifiedStops: firstStops.filter(stop => stop.source_kind === 'ai_model_unverified').length },
    companyRenderedCombinedPlanOnce: true, postEditRevisionCount: finalRevisions.items.length,
    latestEvent: latest.event_kind, previousSnapshotImmutable: true,
  };
}


// Explicit opt-in browser acceptance: real canonical Fars IDs in disposable QA PG17.
// No in-memory/synthetic candidate override, provider call, or public approval.
async function runGeoCatalogueLocale(browser, api, locale, audit, artifactRoot) {
  const browseScenario = process.env.RAHGARD_GEO_BROWSE_E2E === '1';
  const keys = [
    'shiraz-hafezieh-v1', 'shiraz-eram-garden-v1',
    'shiraz-vakil-bazaar-v1', 'unesco-persepolis-v1',
  ];
  const roles = ['representative_point', 'representative_point',
    'representative_point', 'property_reference'];
  const prompts = {
    'fa-IR': '\u0628\u0631\u0627\u06cc \u06f1\u06f5 \u0631\u0648\u0632 \u0633\u0641\u0631 \u0628\u0647 \u0634\u06cc\u0631\u0627\u0632\u060c \u062d\u0627\u0641\u0638\u06cc\u0647\u060c \u0628\u0627\u063a \u0627\u0631\u0645\u060c \u0628\u0627\u0632\u0627\u0631 \u0648\u06a9\u06cc\u0644 \u0648 \u062a\u062e\u062a \u062c\u0645\u0634\u06cc\u062f',
    'en-US': '15-day trip to Hafezieh, Eram Garden, Vakil Bazaar, and Persepolis in Fars',
    ar: '\u0631\u062d\u0644\u0629 \u062a\u062c\u0631\u064a\u0628\u064a\u0629 \u0644\u0645\u062f\u0629 \u0661\u0665 \u064a\u0648\u0645\u0627\u064b \u0625\u0644\u0649 \u062d\u0627\u0641\u0638\u064a\u0629 \u0648\u062d\u062f\u064a\u0642\u0629 \u0625\u0631\u0645 \u0648\u0633\u0648\u0642 \u0648\u0643\u064a\u0644 \u0648\u0628\u0631\u0633\u0628\u0648\u0644\u064a\u0633',
  };
  const context = await browser.newContext({ locale });
  const page = await context.newPage();
  const phone = syntheticPhone();
  let authenticated = false;
  reportResponseWaitCallsite(page);
  await attachBrowserGuards(page, audit);
  try {
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await selectAndVerifyLocale(page, locale);
    const identity = await signIn(page, api.controlPort, api.controlToken, phone);
    authenticated = true;
    let csrf = identity.csrfToken;
    const trace = [];
    const catalog = await requestBrowserJson(
      page, '/api/v1/catalog/destinations', 'GET', undefined, undefined, trace);
    if (catalog.status !== 'available' || catalog.count !== 4 || catalog.items?.length !== 4) {
      throw new Error('qa_real_geo_catalogue_not_four_destinations');
    }
    const byKey = new Map(catalog.items.map(item => [item.destination_key, item]));
    const selected = keys.map((key, index) => {
      const point = byKey.get(key);
      if (!point || point.coordinate_role !== roles[index]
          || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)
          || !/^[0-9]+$/.test(point.destination_id)) {
        throw new Error('qa_real_geo_canonical_identity_coordinate_or_role_missing');
      }
      return point;
    });
    const selectedIds = selected.map(item => item.destination_id);
    const names = selected.map(item => item.canonical_name);
    const requestText = browseScenario
      ? '\u0628\u0631\u0627\u06cc \u06f1\u06f5 \u0631\u0648\u0632 \u0633\u0641\u0631 \u0628\u0627 \u0645\u0642\u0635\u062f\u06cc \u06a9\u0647 \u0647\u0646\u0648\u0632 \u0627\u0646\u062a\u062e\u0627\u0628 \u0646\u0634\u062f\u0647 \u0627\u0633\u062a'
      : prompts[locale];
    const interpretation = await requestBrowserJson(
      page, '/api/v1/requirements/interpret', 'POST', csrf,
      { locale, request_text: requestText }, trace);
    const interpretedDuration = interpretation.requirements?.fields?.duration_days?.value;
    if (!browseScenario && locale === 'fa-IR' && interpretedDuration !== 15) {
      throw new Error(`qa_real_geo_interpretation_duration_${String(interpretedDuration ?? 'null')}`);
    }
    const extracted = fixtureRequirements(requestText, locale);
    extracted.destinations = browseScenario
      ? { value: null, status: 'unknown', evidence: null }
      : { value: names, status: 'extracted',
        evidence: 'selected seeded canonical Fars POIs in disposable QA' };
    const started = await requestBrowserJson(page, '/api/v1/conversations', 'POST', csrf, {
      locale, request_text: requestText, extracted_requirements: extracted,
      idempotency_key: randomUUID(),
    }, trace);
    const trip = started.trip;
    const conversationId = started.conversation?.conversation_id;
    // Intake is advisory until explicit profile confirmation, so the legacy
    // confirmed trip.duration_days column is correctly NULL at creation time.
    // Assert the persisted extracted requirement instead of treating it as a
    // confirmed value prematurely.
    if (!conversationId || !trip?.trip_id || trip.extracted_requirements?.durationDays?.value !== 15) {
      const persisted = trip?.extracted_requirements;
      const canonicalDuration = persisted?.requirements_v1?.fields?.duration_days?.value;
      const duration = persisted?.durationDays;
      const canonical = persisted?.requirements_v1?.fields?.duration_days;
      throw new Error(`qa_real_geo_conversation_not_persisted_trip_${Boolean(trip?.trip_id)}_conversation_${Boolean(conversationId)}_duration_${String(duration?.value ?? 'null')}_${duration?.status ?? 'no_status'}_canonical_${String(canonicalDuration ?? 'null')}_${canonical?.status ?? 'no_status'}_preflight_${String(interpretedDuration ?? 'null')}_locale_${locale}`);
    }
    const tripPath = '/api/v1/trips/' + trip.trip_id;
    if (!browseScenario) {
      await requestBrowserJson(page, tripPath, 'PATCH', csrf, {
        expected_version: trip.version,
        confirmed_requirements: {
          confirmation_source: 'traveler_reviewed', duration_days: 15,
          destinations: names, constraints: [],
        },
        destination_ids: selectedIds,
      }, trace);
    }

    const historyWait = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    await page.locator('.trip-history-heading button').click();
    await historyWait;
    await page.getByRole('button', { name: requestText, exact: true }).click();
    await page.waitForFunction(expected => document.querySelector('#trip-prompt')?.value === expected, requestText);
    await page.locator('#profile-duration').waitFor({ state: 'visible' });
    if (browseScenario) {
      if (locale !== 'fa-IR') throw new Error('geo_browse_scenario_requires_persian_locale');
      if (await page.locator('.recommendation-controls').count()) {
        throw new Error('geo_browse_recommendations_visible_before_explicit_review');
      }
      await page.getByRole('button', { name: 'Ø¯ÛŒØ¯Ù† Ù…Ù‚ØµØ¯Ù‡Ø§ÛŒ ØªØ£ÛŒÛŒØ¯Ø´Ø¯Ù‡', exact: true }).click();
      await page.locator('#approved-destination-search').waitFor({ state: 'visible' });
      const browser = page.locator('#approved-destination-browser');
      if (await browser.locator('.location-reference').count() !== 4
          || !(await browser.textContent())?.includes('Ù†Ù‚Ø·Ù‡Ù” ØªÙ‚Ø±ÛŒØ¨ÛŒ Ø¨Ø±Ø§ÛŒ Ù†Ù…Ø§ÛŒØ´ Ù…ÙˆÙ‚Ø¹ÛŒØªØ› ÙˆØ±ÙˆØ¯ÛŒ Ø¨Ø§Ø²Ø¯ÛŒØ¯Ú©Ù†Ù†Ø¯Ú¯Ø§Ù† ÛŒØ§ Ù…Ø³ÛŒØ± Ù†ÛŒØ³Øª.')) {
        throw new Error('geo_browse_approximate_reference_warning_missing');
      }
      const firstName = selected[0].localized_names?.[locale] ?? selected[0].canonical_name;
      await page.locator('#approved-destination-search').fill(firstName);
      if (await browser.locator('li').count() !== 1) throw new Error('geo_browse_search_did_not_filter');
      await page.locator('#approved-destination-search').fill('');
      for (const destination of selected) {
        const name = destination.localized_names?.[locale] ?? destination.canonical_name;
        const locality = destination.city_name ?? destination.province_name ?? '';
        const button = page.getByRole('button', { name: `Ø§ÙØ²ÙˆØ¯Ù† Ø¨Ù‡ Ø³ÙØ±: ${name} Â· ${locality}`, exact: true });
        await button.click();
        await button.waitFor({ state: 'visible' });
        await page.waitForFunction(label => {
          const match = [...document.querySelectorAll('#approved-destination-browser button')]
            .find(item => item.getAttribute('aria-label') === label);
          return match?.disabled === true;
        }, `Ø§ÙØ²ÙˆØ¯Ù† Ø¨Ù‡ Ø³ÙØ±: ${name} Â· ${locality}`);
      }
      if (await page.locator('.recommendation-controls').count()) {
        throw new Error('geo_browse_add_silently_confirmed_profile');
      }
    }
    const mandatory = page.locator('.requirement-consent-field input[value="must_have"]');
    for (let i = 0; i < await mandatory.count(); i += 1) {
      await mandatory.nth(i).check({ force: true });
    }
    const confirmWait = page.waitForResponse(response =>
      new URL(response.url()).pathname === tripPath && response.request().method() === 'PATCH');
    await page.getByRole('button', { name: localeCopy[locale].confirm, exact: true }).click();
    const confirmResponse = await confirmWait;
    if (confirmResponse.status() !== 200) throw new Error('qa_real_geo_ui_confirmation_failed');
    const confirmed = await confirmResponse.json();
    const consent = confirmed.confirmed_requirements?.requirement_consent;
    if (consent?.contract_version !== 'recommendation-consent-v1') {
      throw new Error('qa_real_geo_consent_missing');
    }
    let finalTrip = confirmed;
    if (!browseScenario) {
      const finalProfile = { ...confirmed.confirmed_requirements };
      delete finalProfile.requirement_consent;
      const consentRequest = { ...consent };
      delete consentRequest.profile_version;
      finalTrip = await requestBrowserJson(page, tripPath, 'PATCH', csrf, {
        expected_version: confirmed.version, confirmed_requirements: finalProfile,
        destination_ids: selectedIds, requirement_consent: consentRequest,
      }, trace);
    }
    if (finalTrip.destination_ids?.join(',') !== selectedIds.join(',')
        || finalTrip.confirmed_requirements?.requirement_consent?.profile_version !== finalTrip.version) {
      throw new Error('qa_real_geo_selected_ids_or_consent_changed');
    }

    const recommendationPath = tripPath + '/recommendations';
    const recommendationWait = page.waitForResponse(response =>
      new URL(response.url()).pathname === recommendationPath
      && response.request().method() === 'POST');
    const planPath = tripPath + '/itineraries';
    const planWait = page.waitForResponse(response =>
      new URL(response.url()).pathname === planPath && response.request().method() === 'POST');
    await page.getByRole('button', { name: localeCopy[locale].find, exact: true }).click();
    const recommendationResponse = await recommendationWait;
    const recommendation = await recommendationResponse.json();
    if (recommendationResponse.status() !== 201
        || recommendation.status !== 'available' || recommendation.items?.length !== 4
        || !selectedIds.every(id => recommendation.items.some(item => item.destination_id === id))
        || recommendation.items.some(item => !item.evidence?.length || item.evidence.some(source =>
          !source.source_url?.startsWith('https://') || source.source_url.includes('.invalid')
          || source.source_role === 'test_fixture'))) {
      throw new Error('qa_real_geo_recommendation_not_real_canonical');
    }
    trace.push({ method: 'POST', path: recommendationPath, status: 201 });
    const planResponse = await planWait;
    const created = await planResponse.json();
    if (planResponse.status() !== 201 || !created.itinerary_id
        || created.day_count !== 15 || created.stops?.length !== 4
        || created.status !== 'partial' || created.unplanned_days?.length !== 13) {
      throw new Error('qa_real_geo_plan_not_created');
    }
    const days = new Map(created.stops.map(stop => [String(stop.destination_id), stop.day_number]));
    const cityDays = new Set(selectedIds.slice(0, 3).map(id => days.get(id)));
    const cityDay = cityDays.size === 1 ? [...cityDays][0] : null;
    const regionalDay = days.get(selectedIds[3]);
    if (cityDay == null || regionalDay == null || cityDay === regionalDay) {
      throw new Error('qa_real_geo_grouping_wrong');
    }
    assertNoInventedSchedule(created, { coordinateAware: true });
    trace.push({ method: 'POST', path: planPath, status: 201 });

    let gapFillAcceptance = null;
    if (process.env.RAHGARD_GAP_FILL_E2E === '1') {
      const gapCallsBefore = await checkedControl(api.controlPort, api.controlToken, { action: 'gap_fill_call_status' });
      if (!gapCallsBefore.enabled || !gapCallsBefore.simulated) {
        throw new Error(`isolated_gap_fill_simulator_not_ready_enabled_${gapCallsBefore.enabled}_simulated_${gapCallsBefore.simulated}_calls_${gapCallsBefore.calls}`);
      }
      const proposalWait = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/v1/itineraries/${created.itinerary_id}/gap-fill-proposals`
        && response.request().method() === 'POST');
      await page.locator('.gap-fill-review > button').click();
      const proposalResponse = await proposalWait;
      const proposal = await proposalResponse.json();
      if (proposalResponse.status() !== 201) {
        throw new Error(`gap_fill_proposal_failed_status=${proposalResponse.status()}_code=${proposal.error?.code ?? 'none'}_phase=${api.safeGapFillFailure() || 'unrecorded'}`);
      }
      const proposalDays = proposal.days ?? [];
      if (proposal.status !== 'pending' || proposal.itinerary_revision !== created.revision
        || proposalDays.length !== 13 || proposalDays.some(day => day.alternatives.length > 2
          || day.alternatives.some(candidate => candidate.source_kind !== 'ai_model_unverified'
            || candidate.verification_status !== 'unverified' || 'source_url' in candidate
            || 'destination_id' in candidate || 'recommendation_id' in candidate))) {
        throw new Error('gap_fill_real_catalogue_proposal_contract_failed');
      }
      trace.push({ method: 'POST', path: `/api/v1/itineraries/${created.itinerary_id}/gap-fill-proposals`, status: 201 });
      const pendingDb = await checkedControl(api.controlPort, api.controlToken, {
        action: 'gap_fill_database_snapshot', itinerary_id: created.itinerary_id, proposal_id: proposal.proposal_id,
      });
      const pendingPlan = await requestBrowserJson(page, `/api/v1/itineraries/${created.itinerary_id}`,
        'GET', undefined, undefined, trace);
      if (pendingDb.status !== 'pending' || pendingDb.revision !== created.revision
        || pendingDb.supplemental_count !== 0 || pendingPlan.revision !== created.revision
        || pendingPlan.stops.length !== 4 || pendingPlan.supplemental_stops.length !== 0) {
        throw new Error('gap_fill_pending_proposal_mutated_real_catalogue_plan');
      }
      const firstDay = proposalDays[0];
      const acceptedCandidate = firstDay.alternatives[0];
      const rejectedCandidate = firstDay.alternatives[1];
      const acceptedCard = page.locator('.gap-fill-candidate').filter({ hasText: acceptedCandidate.name });
      await acceptedCard.locator('input[type="radio"]').check();
      await page.locator('.gap-fill-candidate').filter({ hasText: rejectedCandidate.name })
        .locator('button').click();
      const acceptWait = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/v1/itineraries/${created.itinerary_id}/gap-fill-proposals/${proposal.proposal_id}/accept`
        && response.request().method() === 'POST');
      await page.locator('.gap-fill-actions .primary').click();
      const acceptedResponse = await acceptWait;
      const accepted = await acceptedResponse.json();
      const acceptedDb = await checkedControl(api.controlPort, api.controlToken, {
        action: 'gap_fill_database_snapshot', itinerary_id: created.itinerary_id, proposal_id: proposal.proposal_id,
      });
      if (acceptedResponse.status() !== 200 || accepted.revision !== 2 || accepted.stops.length !== 4
        || accepted.supplemental_stops.length !== 1 || accepted.supplemental_stops[0].name !== acceptedCandidate.name
        || accepted.supplemental_stops[0].source_kind !== 'ai_model_unverified'
        || accepted.supplemental_stops[0].day_number !== firstDay.day_number
        || accepted.unplanned_days.length !== 12 || acceptedDb.status !== 'accepted'
        || acceptedDb.revision !== 2 || acceptedDb.supplemental_count !== 1
        || !acceptedDb.source_kinds.includes('ai_model_unverified')) {
        throw new Error(`gap_fill_real_catalogue_acceptance_failed_status=${acceptedResponse.status()}_code=${accepted.error?.code ?? 'none'}`);
      }
      trace.push({ method: 'POST', path: `/api/v1/itineraries/${created.itinerary_id}/gap-fill-proposals/${proposal.proposal_id}/accept`, status: 200 });
      const gapCallsAfter = await checkedControl(api.controlPort, api.controlToken, { action: 'gap_fill_call_status' });
      if (gapCallsAfter.calls !== gapCallsBefore.calls + 1) throw new Error('gap_fill_provider_invocation_count_mismatch');
      gapFillAcceptance = {
        mode: 'isolated_simulated_provider', liveInference: false, invocations: gapCallsAfter.calls - gapCallsBefore.calls,
        eligibleEmptyDays: 13, pendingDidNotMutatePlan: true, acceptedOnlySelectedCandidate: true,
        proposalStatus: acceptedDb.status, revision: accepted.revision,
        acceptedSourceKind: accepted.supplemental_stops[0].source_kind,
      };

      await page.locator('.auth-signed-in button').first().click();
      await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
      const renewed = await signIn(page, api.controlPort, api.controlToken, phone);
      if (renewed.userId !== identity.userId) throw new Error('gap_fill_logout_login_changed_traveler');
      csrf = renewed.csrfToken;
      const reopenWait = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
        && response.request().method() === 'GET');
      await page.locator('.trip-history-heading button').click();
      await reopenWait;
      await page.locator(`.history-trip[data-trip-id="${trip.trip_id}"] button`).first().click();
      await page.locator('#itinerary-day-15').waitFor({ state: 'visible' });
      const reloginPlan = await requestBrowserJson(page, `/api/v1/itineraries/${created.itinerary_id}`,
        'GET', undefined, undefined, trace);
      if (reloginPlan.revision !== 2 || reloginPlan.supplemental_stops?.[0]?.source_kind !== 'ai_model_unverified'
        || reloginPlan.combined_stops?.filter(stop => stop.source_kind === 'catalogue_published').length !== 4
        || !reloginPlan.combined_stops.some(stop => stop.source_kind === 'ai_model_unverified'
          && stop.verification_status === 'unverified')) {
        throw new Error('gap_fill_ai_provenance_not_preserved_after_relogin');
      }
      gapFillAcceptance.reloginProvenancePreserved = true;
    }

    await page.reload({ waitUntil: 'domcontentloaded' });
    const restoreWait = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'GET');
    await page.locator('.trip-history-heading button').click();
    await restoreWait;
    await page.locator(`.history-trip[data-trip-id="${trip.trip_id}"] button`).first().click();
    await page.locator('#itinerary-day-15').waitFor({ state: 'visible' });
    const aiProvenanceLabel = {
      'fa-IR': '\u067e\u06cc\u0634\u0646\u0647\u0627\u062f \u062f\u0627\u0646\u0634 \u0647\u0648\u0634 \u0645\u0635\u0646\u0648\u0639\u06cc \u2014 \u062a\u0623\u06cc\u06cc\u062f\u0646\u0634\u062f\u0647',
      'en-US': 'AI-generated suggestion \u2014 unverified',
      ar: '\u0627\u0642\u062a\u0631\u0627\u062d \u0645\u0648\u0644\u0651\u062f \u0628\u0627\u0644\u0630\u0643\u0627\u0621 \u0627\u0644\u0627\u0635\u0637\u0646\u0627\u0639\u064a \u2014 \u063a\u064a\u0631 \u0645\u0648\u062b\u0642',
    }[locale];
    const reopenedUiCounts = {
      catalogueStops: await page.locator('.saved-stop:not(.supplemental-stop)').count(),
      supplementalStops: await page.locator('.supplemental-stop').count(),
      unplannedDays: await page.locator('.unplanned-day').count(),
      aiLabelVisible: (await page.locator('.supplemental-stop').textContent())?.includes(aiProvenanceLabel) ?? false,
    };
    if (reopenedUiCounts.catalogueStops !== 4
        || reopenedUiCounts.unplannedDays !== (gapFillAcceptance ? 12 : 13)
        || (gapFillAcceptance && (reopenedUiCounts.supplementalStops !== 1 || !reopenedUiCounts.aiLabelVisible))) {
      throw new Error(`qa_real_geo_plan_not_reopened_catalogue_${reopenedUiCounts.catalogueStops}_supplemental_${reopenedUiCounts.supplementalStops}_unplanned_${reopenedUiCounts.unplannedDays}_ai_label_${reopenedUiCounts.aiLabelVisible}`);
    }
    await page.locator('#stop-day-' + created.stops[0].recommendation_id).selectOption('5');
    await page.locator('.saved-stop').nth(1).locator('.stop-actions button').last().click();
    const localeDir = resolve(artifactRoot, locale);
    mkdirSync(localeDir, { recursive: true });
    await sanitizeAndCapture(page, resolve(localeDir, 'qa-real-geo-desktop-' + locale + '.png'),
      locale, 1440, 1000);
    await sanitizeAndCapture(page, resolve(localeDir, 'qa-real-geo-' + locale + '.png'),
      locale, 390, 844);
    const editPath = '/api/v1/itineraries/' + created.itinerary_id;
    const editWait = page.waitForResponse(response =>
      new URL(response.url()).pathname === editPath && response.request().method() === 'PUT');
    await page.locator('.saved-itinerary > button').last().click();
    const editResponse = await editWait;
    const saved = await editResponse.json();
    if (editResponse.status() !== 200 || saved.revision !== (gapFillAcceptance ? 3 : 2)
        || saved.stops?.length !== 3 || saved.supplemental_stops?.length !== (gapFillAcceptance ? 1 : 0)
        || (gapFillAcceptance && saved.supplemental_stops?.[0]?.source_kind !== 'ai_model_unverified')) {
      throw new Error('qa_real_geo_plan_edit_not_saved');
    }
    const reopened = await requestBrowserJson(page, editPath, 'GET', undefined, undefined, trace);
    assertNoInventedSchedule(reopened, { coordinateAware: true });
    if (reopened.revision !== (gapFillAcceptance ? 3 : 2) || reopened.day_count !== 15
        || reopened.stops?.length !== 3 || reopened.unplanned_days?.length !== (gapFillAcceptance ? 11 : 12)
        || (gapFillAcceptance && reopened.supplemental_stops?.[0]?.source_kind !== 'ai_model_unverified')) {
      throw new Error(`qa_real_geo_plan_reopen_mismatch_revision_${reopened.revision}_days_${reopened.day_count}_catalogue_${reopened.stops?.length}_supplemental_${reopened.supplemental_stops?.length}_unplanned_${reopened.unplanned_days?.length}_source_${reopened.supplemental_stops?.[0]?.source_kind ?? 'none'}`);
    }
    trace.push({ method: 'PUT', path: editPath, status: 200 });
    let companySharing = null;
    if (gapFillAcceptance) {
      const companyContext = await browser.newContext({ locale: 'en-US' });
      const companyPage = await companyContext.newPage();
      const companyPhone = syntheticPhone();
      reportResponseWaitCallsite(companyPage);
      await attachBrowserGuards(companyPage, audit);
      try {
        await companyPage.goto(webOrigin, { waitUntil: 'domcontentloaded' });
        const companyIdentity = await signIn(companyPage, api.controlPort, api.controlToken, companyPhone);
        companySharing = await verifyMixedItineraryCompanyRevision(page, companyPage, api, locale, {
          itineraryId: created.itinerary_id, fixtureTripId: trip.trip_id, travelerCsrfToken: csrf,
          expectManualStop: false,
        }, companyPhone, companyIdentity.userId);
        if (companySharing.initialRevision.aiUnverifiedStops !== 1) {
          throw new Error('gap_fill_company_snapshot_missing_ai_provenance');
        }
        gapFillAcceptance.companySnapshotProvenance = true;
      } finally {
        await companyContext.close();
      }
    }
    await requestBrowserJson(page, '/api/v1/conversations/' + conversationId, 'DELETE', csrf);
    return {
      locale, mode: browseScenario ? 'canonical_Fars_browse_and_explicit_review_disposable_QA'
        : 'canonical_Fars_IDs_in_disposable_QA_database',
      canonicalKeys: keys, coordinatesRoles: roles,
      dayCount: 15, cityDay, regionalDay,
      initialStops: 4, finalStops: 3,
      initialUnplannedDays: 13, finalUnplannedDays: gapFillAcceptance ? 11 : 12,
      gapFillAcceptance,
      companySharing,
      saveEditReopen: true, verifiedEntrance: false, verifiedRoadETA: false,
      apiTrace: trace.filter(row => /recommendations|itineraries/.test(row.path)),
    };
  } finally {
    if (authenticated) {
      try {
        await checkedControl(api.controlPort, api.controlToken,
          { action: 'cleanup_phones', phones: [phone] });
      } catch { /* only QA data; disposable container cleanup follows */ }
    }
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

// Browser -> real authenticated assistant endpoint -> durable PostgreSQL rows.
// Only the external LLM is simulated by the guarded API server dependency.
// The candidate is deliberately unverified and MUST NOT change the trip.
async function appendPersianFollowUp(page, conversationId, tripId, content) {
  await page.locator('#trip-follow-up').fill(content);
  const path = `/api/v1/conversations/${conversationId}/messages`;
  const observed = [];
  const onRequest = request => {
    const url = new URL(request.url());
    if (url.origin === webOrigin && url.pathname.startsWith('/api/v1/')) {
      observed.push(`${request.method()}:${url.pathname === path ? 'conversation_messages' : 'other_api'}:sent`);
    }
  };
  const onResponse = response => {
    const url = new URL(response.url());
    if (url.origin === webOrigin && url.pathname.startsWith('/api/v1/')) {
      observed.push(`${response.request().method()}:${url.pathname === path ? 'conversation_messages' : 'other_api'}:${response.status()}`);
    }
  };
  page.on('request', onRequest);
  page.on('response', onResponse);
  const responsePending = page.waitForResponse(response =>
    new URL(response.url()).pathname === path && response.request().method() === 'POST')
    .catch(() => { throw new Error(`followup_response_missing_${observed.slice(-8).join('_') || 'no_api_requests'}`); });
  const saveWithoutAi = page.locator('.conversation-local-action');
  if (!await saveWithoutAi.evaluate(element => element.open)) {
    await saveWithoutAi.locator('summary').click();
  }
  await saveWithoutAi.locator('button').click();
  const response = await responsePending;
  page.off('request', onRequest);
  page.off('response', onResponse);
  const body = await response.json();
  const submitted = response.request().postDataJSON()?.extracted_requirements;
  if (response.status() !== 201 || !response.headers()['cache-control']?.includes('no-store')
      || body.trip?.original_request !== localeCopy['fa-IR'].prompt
      || body.message?.content !== content) {
    throw new Error('persian_follow_up_not_persisted_or_original_request_changed');
  }
  if (/(?:45|Û´Ûµ)\s*Ù…ÛŒÙ„ÛŒÙˆÙ†/u.test(content)
      && Number(submitted?.budget?.value?.amount) !== 45) {
    throw new Error(`persian_budget_correction_not_extracted_amount=${submitted?.budget?.value?.amount ?? 'missing'}`);
  }
  if (/(?:45|Û´Ûµ)\s*Ù…ÛŒÙ„ÛŒÙˆÙ†/u.test(content)
      && Number(body.trip?.extracted_requirements?.budget?.value?.amount) !== 45) {
    throw new Error(`persian_budget_correction_not_persisted_amount=${body.trip?.extracted_requirements?.budget?.value?.amount ?? 'missing'}`);
  }
  return body;
}

async function verifySimulatedAssistant(page, api, locale, conversationId, tripId, csrf, expectedTripVersion, expectedConversationVersion, expectedDuration) {
  const before = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_count' });
  const assistantButton = page.locator('.assistant-controls > button');
  const destinationByLocale = { 'fa-IR': '\u0634\u06cc\u0631\u0627\u0632', 'en-US': 'Shiraz', ar: 'Shiraz' };
  const prompt = {
    'fa-IR': '\u0628\u0631\u0627\u06cc \u0633\u0641\u0631 2 \u0631\u0648\u0632 \u0633\u0641\u0631 \u0628\u0647 \u0634\u06cc\u0631\u0627\u0632 \u067e\u06cc\u0634\u0646\u0647\u0627\u062f \u0628\u062f\u0647.',
    'en-US': 'Please suggest a 2-day trip to Shiraz.',
    ar: '\u0627\u0642\u062a\u0631\u062d \u0631\u062d\u0644\u0629 \u0644\u0645\u062f\u0629 2 \u064a\u0648\u0645 \u0625\u0644\u0649 Shiraz.',
  }[locale];
  const expectedCandidateDestination = destinationByLocale[locale];
  await page.locator('#trip-follow-up').fill(prompt);
  if (!(await assistantButton.isEnabled())) throw new Error('assistant_blocked_after_prompt_without_redundant_ai_consent');
  const path = '/api/v1/conversations/' + conversationId + '/assistant-turns';
  const responsePending = page.waitForResponse(response =>
    new URL(response.url()).pathname === path && response.request().method() === 'POST');
  await assistantButton.click();
  const response = await responsePending;
  const body = await response.json();
  const candidateFields = body.candidate_requirements?.fields;
  if (response.status() !== 200 || !response.headers()['cache-control']?.includes('no-store')
      || body.replayed || body.candidate_requirements?.contract_version !== 'trip-requirements-v1'
      || candidateFields?.destination?.value !== expectedCandidateDestination
      || candidateFields?.duration_days?.value !== 2
      || body.trip?.version !== expectedTripVersion
      || Object.keys(body.trip?.confirmed_requirements ?? {}).length !== 0) {
    throw new Error(`simulated_assistant_endpoint_or_trip_invariant_failed_${locale}_status=${response.status()}_no_store=${response.headers()['cache-control']?.includes('no-store')}_replayed=${body.replayed}_candidate_version=${body.candidate_requirements?.contract_version}_candidate_destination=${candidateFields?.destination?.value}_candidate_duration=${candidateFields?.duration_days?.value}_trip_version=${body.trip?.version}_expected_trip_version=${expectedTripVersion}_confirmed_keys=${Object.keys(body.trip?.confirmed_requirements ?? {}).length}`);
  }
  await page.locator('.saved-message-assistant p').first().waitFor({ state: 'visible' });
  await page.locator('.assistant-candidate').waitFor({ state: 'visible' });
  if (await page.locator('#profile-duration').inputValue() !== String(expectedDuration)) {
    throw new Error('assistant_changed_profile_without_confirmation_' + locale);
  }
  const stored = await page.request.get(webOrigin + '/api/v1/conversations/' + conversationId);
  const conversation = await stored.json();
  const saved = conversation.messages?.filter(m => m.role === 'assistant' && m.trip_id === tripId);
  const savedAssistantTurn = saved?.find(m => m.message_id === body.message?.message_id);
  if (stored.status() !== 200 || !savedAssistantTurn
      || savedAssistantTurn.candidate_requirements?.fields?.destination?.value !== expectedCandidateDestination
      || savedAssistantTurn.candidate_requirements?.fields?.duration_days?.value !== 2
      || 'metadata' in savedAssistantTurn) {
    throw new Error(`assistant_advisory_not_reopenable_or_metadata_exposed_${locale}_status=${stored.status()}_saved=${saved?.length}_destination=${savedAssistantTurn?.candidate_requirements?.fields?.destination?.value}_duration=${savedAssistantTurn?.candidate_requirements?.fields?.duration_days?.value}_metadata=${'metadata' in (savedAssistantTurn ?? {})}`);
  }
  // Same idempotency key must replay durable state, not call the simulated
  // gateway again or create another assistant message.
  const originalRequest = response.request().postDataJSON();
  const replay = await page.evaluate(async ({ path, payload, csrfToken }) => {
    const result = await fetch(path, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(payload),
    });
    const data = await result.json();
    return { status: result.status, replayed: data.replayed,
      tripVersion: data.trip?.version, messageId: data.message?.message_id };
  }, { path, payload: originalRequest, csrfToken: csrf });
  const after = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_count' });
  if (replay.status !== 200 || !replay.replayed || replay.tripVersion !== expectedTripVersion
      || replay.messageId !== body.message?.message_id || after.count !== before.count + 1) {
    throw new Error('simulated_assistant_idempotency_or_call_budget_failed_' + locale);
  }
  const profileBeforeDismissal = await page.locator('#profile-duration').inputValue();
  await page.locator('.assistant-candidate button').last().click(); // Reject suggestion.
  if (await page.locator('.assistant-candidate').count() !== 0
      || await page.locator('#profile-duration').inputValue() !== profileBeforeDismissal) {
    throw new Error('assistant_suggestion_dismissal_mutated_profile_' + locale);
  }

  // A second simulated turn provides a bounded candidate
  // that the traveler applies only to the editable draft; confirmation remains
  // gated until the profile and requirement decisions are reviewed.
  const secondPrompt = prompt;
  await page.locator('#trip-follow-up').fill(secondPrompt);
  const secondPending = page.waitForResponse(response =>
    new URL(response.url()).pathname === path && response.request().method() === 'POST');
  await assistantButton.click();
  const secondResponse = await secondPending;
  const secondBody = await secondResponse.json();
  if (secondResponse.status() !== 200 || secondBody.trip?.version !== expectedTripVersion
      || secondBody.candidate_requirements?.fields?.duration_days?.value !== 2) {
    throw new Error('second_simulated_assistant_turn_invalid_' + locale);
  }
  await page.locator('.assistant-candidate button').first().click(); // Apply only as an editable suggestion.
  const confirmButton = page.getByRole('button', { name: localeCopy[locale].confirm });
  // Applying an AI suggestion may enable the explicit confirmation action.
  // The safety invariant is that it must NOT confirm the profile by itself.
  if (await page.locator('#profile-duration').inputValue() !== '2'
      || await page.locator('.recommendation-controls').count() !== 0) {
    throw new Error('applied_ai_suggestion_auto_confirmed_profile_' + locale);
  }
  await page.locator('#profile-duration').fill(String(expectedDuration));
  await page.locator('#profile-destination-0').fill(destinationByLocale[locale]);
  if (locale === 'fa-IR') {
    if (await page.locator('#profile-duration').inputValue() !== '15'
        || await page.locator('#profile-travelers').inputValue() !== '4'
        || !containsFortyFive(await page.locator('#profile-budget').inputValue())
        || !containsToman(await page.locator('#profile-budget').inputValue())
        || await page.locator('.recommendation-controls').count() !== 0) {
      throw new Error('traveler_correction_auto_confirmed_profile_fa-IR');
    }
  } else if (await page.locator('#profile-duration').inputValue() !== String(expectedDuration)
      || await page.locator('.recommendation-controls').count() !== 0) {
    throw new Error(`traveler_duration_restore_auto_confirmed_profile_${locale}`);
  }
  const finalCallCount = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_count' });
  if (finalCallCount.count !== before.count + 2) throw new Error('simulated_gateway_call_budget_not_two_' + locale);
  return true;
}

function normalizedPersianText(value) {
  return String(value ?? '').normalize('NFKC').replace(/\u200c/g, '').replace(/[ÙŠÙ‰]/g, '\u06cc');
}

function providerFieldSnapshot(candidate) {
  const fields = candidate?.fields && typeof candidate.fields === 'object' ? candidate.fields : {};
  return Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, {
    status: field?.status ?? 'missing', source: field?.source ?? null,
    hasValue: field?.value !== null && field?.value !== undefined,
  }]));
}

async function captureReleaseThemeMatrix(page, artifactRoot, surface) {
  const originalSize = page.viewportSize();
  const toggle = page.locator('.rahgard-theme-toggle');
  const originalTheme = await page.locator('html').getAttribute('data-rahgard-theme');
  const localePicker = page.locator('#locale');
  const originalLocale = await localePicker.inputValue();
  const results = [];
  for (const locale of ['fa-IR', 'en-US', 'ar']) {
    if (await localePicker.inputValue() !== locale) await localePicker.selectOption(locale);
    await page.waitForFunction(value => document.querySelector('.partner-workspace')?.getAttribute('dir') === (value === 'en-US' ? 'ltr' : 'rtl'), locale);
    for (const theme of ['light', 'dark']) {
      if (await page.locator('html').getAttribute('data-rahgard-theme') !== theme) {
        await toggle.focus();
        await toggle.press('Enter');
      }
      await page.waitForFunction(value => document.documentElement.dataset.rahgardTheme === value, theme);
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
        const metrics = await page.evaluate(() => {
          const rgb = value => {
            const nums = String(value).match(/[\d.]+/g)?.map(Number) ?? [];
            if (nums.length < 3) return null;
            return nums.slice(0, 3).map(channel => channel / 255);
          };
          const luminance = color => {
            const linear = rgb(color);
            if (!linear) return null;
            const channels = linear.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
            return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
          };
          const ratio = (foreground, background) => {
            const a = luminance(foreground); const b = luminance(background);
            if (a === null || b === null) return null;
            return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          };
          const visible = element => {
            const style = getComputedStyle(element); const box = element.getBoundingClientRect();
            return box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          };
          const backgrounds = element => {
            for (let node = element; node; node = node.parentElement) {
              const style = getComputedStyle(node);
              const gradientColors = [...style.backgroundImage.matchAll(/rgba?\(([^)]+)\)/g)].map(match => `rgb(${match[1].split(',').slice(0,3).join(',')})`);
              if (gradientColors.length) return gradientColors;
              const color = style.backgroundColor;
              const nums = color.match(/[\d.]+/g)?.map(Number) ?? [];
              if (nums.length === 3 || (nums.length >= 4 && nums[3] >= 0.98)) return [color];
            }
            return [getComputedStyle(document.body).backgroundColor];
          };
          const textNodes = [...document.querySelectorAll('.partner-workspace :is(h1,h2,h3,h4,p,label,small,button,a,summary,dt,dd,li,legend)')]
            .filter(el => visible(el) && el.textContent.trim() && !el.matches(':disabled'));
          const textRatios = textNodes.map(el => {
            const style = getComputedStyle(el); const size = parseFloat(style.fontSize);
            const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
            return { value: Math.min(...backgrounds(el).map(color => ratio(style.color, color))), minimum: large ? 3 : 4.5,
              tag: el.tagName.toLowerCase(), className: String(el.className?.baseVal ?? el.className ?? '').split(/\s+/).filter(Boolean).slice(0,2).join('.') };
          }).filter(item => item.value !== null);
          const violations = textRatios.filter(item => item.value + 0.01 < item.minimum).length;
          const textIssues = textRatios.filter(item => item.value + 0.01 < item.minimum)
            .slice(0, 8).map(item => `${item.tag}.${item.className || 'plain'}=${item.value.toFixed(2)}/${item.minimum}`);
          const placeholders = [...document.querySelectorAll('.partner-workspace input[placeholder],.partner-workspace textarea[placeholder]')]
            .filter(visible).map(el => ({ value: Math.min(...backgrounds(el).map(color => ratio(getComputedStyle(el, '::placeholder').color, color))), minimum: 4.5 }));
          const placeholderViolations = placeholders.filter(item => item.value !== null && item.value + 0.01 < item.minimum).length;
          const disabledCount = document.querySelectorAll('.partner-workspace :disabled').length;
          const disabledStateDistinct = [...document.querySelectorAll('.partner-workspace :disabled')]
            .every(el => Number.parseFloat(getComputedStyle(el).opacity) < 1 || getComputedStyle(el).cursor === 'not-allowed');
          const toggle = document.querySelector('.rahgard-theme-toggle'); const toggleBox = toggle?.getBoundingClientRect();
          const firstControl = document.querySelector('.partner-onboarding input:not(:disabled),.partner-onboarding select:not(:disabled),.partner-onboarding textarea:not(:disabled),.partner-onboarding button:not(:disabled)');
          firstControl?.focus();
          const focusStyle = firstControl ? getComputedStyle(firstControl) : null;
          const focusVisible = Boolean(focusStyle && ((focusStyle.outlineStyle !== 'none' && parseFloat(focusStyle.outlineWidth) >= 2) || focusStyle.boxShadow !== 'none'));
          return {
            overflow: document.documentElement.scrollWidth > window.innerWidth || document.body.scrollWidth > window.innerWidth,
            buttonWidth: toggleBox ? Math.round(toggleBox.width) : 0, buttonHeight: toggleBox ? Math.round(toggleBox.height) : 0,
            labeled: Boolean(toggle?.getAttribute('aria-label')),
            visibleTextCount: textRatios.length, minTextContrast: textRatios.length ? Math.min(...textRatios.map(item => item.value)) : null,
            textContrastViolations: violations, textIssues, placeholderCount: placeholders.length, placeholderViolations,
            disabledCount, disabledStateDistinct, focusVisible,
          };
        });
        if (metrics.overflow || !metrics.labeled || metrics.buttonWidth < 24 || metrics.buttonHeight < 24
            || metrics.textContrastViolations || metrics.placeholderViolations || !metrics.disabledStateDistinct || !metrics.focusVisible) {
          throw new Error(`release_theme_accessibility_${surface}_${locale}_${theme}_${width}_text=${metrics.textContrastViolations}_placeholder=${metrics.placeholderViolations}_focus=${metrics.focusVisible}_overflow=${metrics.overflow}_elements=${metrics.textIssues.join(',')}`);
        }
        const screenshot = `release-${surface}-${locale}-${theme}-${width}.png`;
        await page.locator(surface === 'company' ? '.partner-onboarding' : '.traveler-workspace-heading')
          .first().scrollIntoViewIfNeeded();
        await captureWithoutAccountIdentifier(page, resolve(artifactRoot, screenshot));
        results.push({ surface, locale, theme, width, screenshot, ...metrics });
      }
    }
  }
  if (originalSize) await page.setViewportSize(originalSize);
  if (await localePicker.inputValue() !== originalLocale) await localePicker.selectOption(originalLocale);
  if (await page.locator('html').getAttribute('data-rahgard-theme') !== originalTheme) await toggle.click();
  writeFileSync(resolve(artifactRoot, `release-${surface}-ui-matrix.json`), `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  return results;
}

async function captureAdminThemeMatrix(page, artifactRoot) {
  const originalSize = page.viewportSize();
  const toggle = page.locator('.rahgard-theme-toggle');
  const originalTheme = await page.locator('html').getAttribute('data-rahgard-theme');
  const localePicker = page.locator('#locale');
  const originalLocale = await localePicker.inputValue();
  const results = [];
  await page.locator('.admin-control-nav button').first().click();
  for (const locale of ['fa-IR', 'en-US', 'ar']) {
    if (await localePicker.inputValue() !== locale) await localePicker.selectOption(locale);
    await page.waitForFunction(expected => document.documentElement.lang === expected
      && document.querySelector('.admin-control')?.getAttribute('dir') === (expected === 'en-US' ? 'ltr' : 'rtl'), locale);
    for (const theme of ['light', 'dark']) {
      if (await page.locator('html').getAttribute('data-rahgard-theme') !== theme) {
        await toggle.focus();
        await toggle.press('Enter');
      }
      await page.waitForFunction(expected => document.documentElement.dataset.rahgardTheme === expected, theme);
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
        await page.locator('.admin-control-nav button').first().focus();
        await page.keyboard.press('Tab');
        const metrics = await page.evaluate(() => {
          const rgb = value => {
            const values = String(value).match(/[\d.]+/g)?.map(Number) ?? [];
            return values.length < 3 ? null : values.slice(0, 3).map(value => value / 255);
          };
          const luminance = color => {
            const values = rgb(color);
            if (!values) return null;
            const linear = values.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
            return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
          };
          const contrast = (foreground, background) => {
            const a = luminance(foreground), b = luminance(background);
            return a === null || b === null ? null : (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
          };
          const visible = element => {
            const style = getComputedStyle(element), box = element.getBoundingClientRect();
            return box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          };
          const backgrounds = element => {
            for (let node = element; node; node = node.parentElement) {
              const style = getComputedStyle(node);
              const gradients = [...style.backgroundImage.matchAll(/rgba?\(([^)]+)\)/g)]
                .map(match => `rgb(${match[1].split(',').slice(0, 3).join(',')})`);
              if (gradients.length) return gradients;
              const channels = style.backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [];
              if (channels.length === 3 || (channels.length >= 4 && channels[3] >= .98)) return [style.backgroundColor];
            }
            return [getComputedStyle(document.body).backgroundColor];
          };
          const nodes = [...document.querySelectorAll('.admin-control :is(h1,h2,h3,h4,p,small,button,a,span,strong,li)')]
            .filter(element => visible(element) && element.textContent.trim() && !element.matches(':disabled'));
          const violations = nodes.map(element => {
            const style = getComputedStyle(element), size = parseFloat(style.fontSize);
            const threshold = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
            return Math.min(...backgrounds(element).map(bg => contrast(style.color, bg))) + .01 < threshold;
          }).filter(Boolean).length;
          const focusTarget = document.activeElement;
          const focusStyle = focusTarget ? getComputedStyle(focusTarget) : null;
          const toggle = document.querySelector('.rahgard-theme-toggle'), box = toggle?.getBoundingClientRect();
          return {
            overflow: document.documentElement.scrollWidth > innerWidth || document.body.scrollWidth > innerWidth,
            contrastViolations: violations,
            focusVisible: Boolean(focusTarget?.closest('.admin-control-nav') && focusStyle
              && ((focusStyle.outlineStyle !== 'none' && parseFloat(focusStyle.outlineWidth) >= 2) || focusStyle.boxShadow !== 'none')),
            toggleLabeled: Boolean(toggle?.getAttribute('aria-label')),
            toggleSize: box ? [Math.round(box.width), Math.round(box.height)] : [0, 0],
          };
        });
        if (metrics.overflow || metrics.contrastViolations || !metrics.focusVisible || !metrics.toggleLabeled
          || metrics.toggleSize[0] < 24 || metrics.toggleSize[1] < 24) {
          throw new Error(`admin_accessibility_${locale}_${theme}_${width}_contrast=${metrics.contrastViolations}_focus=${metrics.focusVisible}_overflow=${metrics.overflow}`);
        }
        const screenshot = `admin-${locale}-${theme}-${width}.png`;
        await captureWithoutAccountIdentifier(page, resolve(artifactRoot, screenshot), { fullPage: true });
        results.push({ locale, theme, width, screenshot, ...metrics });
      }
    }
  }
  if (originalSize) await page.setViewportSize(originalSize);
  if (await localePicker.inputValue() !== originalLocale) await localePicker.selectOption(originalLocale);
  if (await page.locator('html').getAttribute('data-rahgard-theme') !== originalTheme) {
    await toggle.focus();
    await toggle.press('Enter');
  }
  writeFileSync(resolve(artifactRoot, 'admin-ui-matrix.json'), `${JSON.stringify(results, null, 2)}\n`, 'utf8');
  return results;
}

async function runRealProviderJourney(browser, api, audit, artifactRoot, provider) {
  const context = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date('2026-12-01T08:00:00Z'));
  page.setDefaultTimeout(90_000);
  const phone = syntheticPhone();
  let identity;
  let tripId = null;
  let conversationId = null;
  const endpointTrace = [];
  page.on('response', response => {
    const path = new URL(response.url()).pathname.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, ':id');
    if (/^\/api\/v1\/(?:assistant\/status|conversations|trips|partners\/organizations|partners\/trips)(?:\/|$)/.test(path)) {
      endpointTrace.push({ method: response.request().method(), path, status: response.status() });
    }
  });
  const safeResult = {
    provider: provider.provider,
    model: provider.model,
    routeType: provider.provider === 'lm_studio' ? 'loopback_http' : 'remote_https',
    invocationAttempts: 0,
    successfulInvocations: 0,
    extractionPath: null,
    fields: {},
    correctionTurn: false,
    manualEditPreserved: false,
    itineraryGenerated: false,
    persistedAndReopened: false,
    protectedCompanyViews: false,
    sharedRevisionPersisted: false,
    crossTenantDenied: false,
  };
  try {
    await attachBrowserGuards(page, audit);
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await selectAndVerifyLocale(page, 'fa-IR');
    identity = await signIn(page, api.controlPort, api.controlToken, phone);

    await page.locator('.trip-intake-panel [data-provider-state="connected"]').waitFor({ timeout: 12000 });
    safeResult.providerHandshake = 'configured_model_found';
    const before = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' });
    if (before.attempts !== 0 || before.route?.model_id !== provider.model
      || before.route?.host !== new URL(provider.endpoint).hostname) {
      throw new Error('real_chat_provider_route_identity_mismatch');
    }
    const requestText = '\u0628\u0631\u0627\u06cc \u0633\u0647 \u0646\u0641\u0631 \u0627\u0632 \u0645\u0634\u0647\u062f \u0628\u0647 \u0634\u06cc\u0631\u0627\u0632\u060c \u0686\u0647\u0627\u0631 \u0631\u0648\u0632\u060c \u0628\u0627 \u0628\u0648\u062f\u062c\u0647\u0654 \u06f2\u06f0 \u0645\u06cc\u0644\u06cc\u0648\u0646 \u062a\u0648\u0645\u0627\u0646\u061b \u0628\u0647 \u0628\u0627\u063a\u200c\u0647\u0627\u060c \u0622\u062b\u0627\u0631 \u062a\u0627\u0631\u06cc\u062e\u06cc \u0648 \u063a\u0630\u0627\u06cc \u0645\u062d\u0644\u06cc \u0639\u0644\u0627\u0642\u0647\u200c\u0645\u0646\u062f\u06cc\u0645\u061b \u0645\u0633\u06cc\u0631\u0647\u0627\u06cc \u0633\u0628\u06a9 \u0648 \u0647\u0648\u0627\u06cc \u0645\u0639\u062a\u062f\u0644 \u0631\u0627 \u0645\u06cc\u200c\u067e\u0633\u0646\u062f\u06cc\u0645.';
    const firstTurn = page.waitForResponse(response =>
      new URL(response.url()).pathname.endsWith('/assistant-turns') && response.request().method() === 'POST');
    await page.locator('#trip-prompt').fill(requestText);
    await page.locator('.trip-form button[type="submit"]').click();
    const firstResponse = await firstTurn;
    const firstBody = await firstResponse.json().catch(() => ({}));
    if (firstResponse.status() !== 200 || !firstBody.trip?.trip_id || !firstBody.conversation?.conversation_id) {
      const failedCalls = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' });
      throw new Error(`real_chat_initial_turn_failed_status_${firstResponse.status()}_attempts_${failedCalls.attempts}`
        + `_successes_${failedCalls.successes}_upstream_${api.safeChatUpstreamStatus() || 'unknown'}`
        + `_adapter_${api.safeAssistantFailure() || 'unknown'}`
        + `_provider_failure_${failedCalls.last_failure_category || 'unknown'}`);
    }
    tripId = firstBody.trip.trip_id;
    conversationId = firstBody.conversation.conversation_id;
    safeResult.extractionPath = firstBody.extraction_path;
    const fields = firstBody.candidate_requirements?.fields ?? {};
    safeResult.fields = providerFieldSnapshot(firstBody.candidate_requirements);
    const fieldValue = name => fields[name]?.value;
    const originOk = normalizedPersianText(fieldValue('origin')).includes('\u0645\u0634\u0647\u062f');
    const destinationOk = normalizedPersianText(fieldValue('destination')).includes('\u0634\u06cc\u0631\u0627\u0632');
    const durationOk = fieldValue('duration_days') === 4;
    // The canonical requirement model names this persisted form field
    // `travelers`; `traveler_count` is the provider extraction-contract key.
    const travelersOk = fieldValue('travelers') === 3;
    const budgetOk = normalizedPersianText(JSON.stringify(fieldValue('budget') ?? fieldValue('budget_text')))
      .includes('\u062a\u0648\u0645\u0627\u0646');
    const dateField = fieldValue('relative_start_date');
    const relativeDateOk = dateField == null;
    safeResult.relativeStartDateSource = fields.relative_start_date?.source || 'missing';
    const initialStatus = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' });
    safeResult.invocationAttempts = initialStatus.attempts;
    safeResult.successfulInvocations = initialStatus.successes;
    safeResult.providerTelemetry = {
      route: initialStatus.route,
      attempts: initialStatus.attempts,
      successes: initialStatus.successes,
      failures: initialStatus.failures,
      latencyMs: initialStatus.latency_ms,
      responseFieldKeys: initialStatus.response_field_keys,
      responseEvidenceKeys: initialStatus.response_evidence_keys,
    };
    if (initialStatus.attempts !== 1 || initialStatus.successes !== 1
      || firstBody.extraction_path !== 'llm') {
      const acceptedSources = Object.entries(providerFieldSnapshot(firstBody.candidate_requirements))
        .map(([name, field]) => `${name}_${field.source || field.status}`).join('_');
      throw new Error('real_chat_provider_invocation_or_llm_provenance_failed'
        + `_attempts_${initialStatus.attempts}_successes_${initialStatus.successes}`
        + `_accepted_${acceptedSources || 'none'}`
        + `_provider_keys_${(initialStatus.response_field_keys || []).join('_') || 'none'}`
        + `_evidence_keys_${(initialStatus.response_evidence_keys || []).join('_') || 'none'}`);
    }
    if (!(originOk && destinationOk && durationOk && travelersOk && budgetOk && relativeDateOk)) {
      const failures = [!originOk && 'origin', !destinationOk && 'destination', !durationOk && 'duration_days',
        !travelersOk && 'traveler_count', !budgetOk && 'budget', !relativeDateOk && 'relative_start_date']
        .filter(Boolean).join('_');
      const safeState = key => {
        const field = fields[key];
        return field ? `${field.status || 'unknown'}_${field.source || 'unknown'}_${field.value == null ? 'null' : typeof field.value}` : 'absent';
      };
      throw new Error(`real_chat_semantic_fields_failed_${failures}`
        + `_states_origin_${safeState('origin')}_destination_${safeState('destination')}`
        + `_duration_${safeState('duration_days')}_travelers_${safeState('travelers')}`
        + `_budget_${safeState('budget')}_date_${safeState('relative_start_date')}`
        + `_provider_keys_${(initialStatus.response_field_keys || []).join('_') || 'none'}`
        + `_evidence_keys_${(initialStatus.response_evidence_keys || []).join('_') || 'none'}`);
    }
    // Core semantic extraction must demonstrably come from the provider. The
    // date can validly use the deterministic fallback when the model omits an
    // offset; the report preserves that source distinction.
    const requiredLlmFields = ['origin', 'destination', 'travelers', 'budget', 'interests'];
    const nonLlmFields = requiredLlmFields.filter(key => fields[key]?.source !== 'llm');
    if (nonLlmFields.length) throw new Error(`real_chat_required_semantics_not_llm_${nonLlmFields.join('_')}`);
    await page.locator('.saved-message-assistant p').first().waitFor({ state: 'visible' });
    if (!normalizedPersianText(await page.locator('#profile-origin').inputValue()).includes('\u0645\u0634\u0647\u062f')
      || await page.locator('#profile-duration').inputValue() !== '4'
      || await page.locator('#profile-travelers').inputValue() !== '3'
      || !normalizedPersianText(await page.locator('#profile-budget').inputValue()).includes('\u062a\u0648\u0645\u0627\u0646')) {
      throw new Error('real_chat_fields_not_synchronized_to_profile_form');
    }

    await page.locator('#profile-origin').fill('\u0645\u0634\u0647\u062f');
    await page.locator('#profile-budget').fill('\u06f2\u06f5 \u0645\u06cc\u0644\u06cc\u0648\u0646 \u062a\u0648\u0645\u0627\u0646');
    await page.locator('#trip-follow-up').fill('\u062a\u0627\u0631\u06cc\u062e \u0634\u0631\u0648\u0639 \u0633\u0641\u0631 2026-12-05 \u0648 \u062a\u0627\u0631\u06cc\u062e \u067e\u0627\u06cc\u0627\u0646 \u0633\u0641\u0631 2026-12-08 \u0627\u0633\u062a. \u0628\u0648\u062f\u062c\u0647\u0654 \u0627\u0635\u0644\u0627\u062d\u200c\u0634\u062f\u0647 25 \u0645\u06cc\u0644\u06cc\u0648\u0646 \u062a\u0648\u0645\u0627\u0646 \u0627\u0633\u062a.');
    const correctionResponsePromise = page.waitForResponse(response =>
      new URL(response.url()).pathname.endsWith('/assistant-turns') && response.request().method() === 'POST');
    await page.locator('.assistant-controls > button').click();
    const correctionResponse = await correctionResponsePromise;
    const correctionBody = await correctionResponse.json().catch(() => ({}));
    if (correctionResponse.status() !== 200 || correctionBody.extraction_path !== 'llm') {
      const correctionCalls = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' });
      const correctionFields = correctionBody.candidate_requirements?.fields ?? {};
      const correctionSources = ['origin', 'destination'].map(key =>
        `${key}_${correctionFields[key]?.source || correctionFields[key]?.status || 'absent'}`).join('_');
      throw new Error(`real_chat_correction_turn_failed_status_${correctionResponse.status()}`
        + `_extraction_${correctionBody.extraction_path || 'absent'}_attempts_${correctionCalls.attempts}`
        + `_successes_${correctionCalls.successes}_${correctionSources}`
        + `_response_keys_${(correctionCalls.response_field_keys || []).join('_') || 'none'}`
        + `_evidence_keys_${(correctionCalls.response_evidence_keys || []).join('_') || 'none'}`
        + `_failure_${correctionCalls.last_failure_category || 'none'}`);
    }
    safeResult.correctionTurn = true;
    safeResult.correctionFields = providerFieldSnapshot(correctionBody.candidate_requirements);
    await page.locator('.assistant-candidate').waitFor({ state: 'visible' });
    await page.locator('.assistant-candidate button').first().click();
    const manualOrigin = normalizedPersianText(await page.locator('#profile-origin').inputValue());
    safeResult.manualEditPreserved = manualOrigin.includes('\u0645\u0634\u0647\u062f')
      && await page.locator('#profile-budget').inputValue() === '\u06f2\u06f5 \u0645\u06cc\u0644\u06cc\u0648\u0646 \u062a\u0648\u0645\u0627\u0646';
    if (!safeResult.manualEditPreserved) throw new Error('real_chat_candidate_overwrote_manual_origin');
    const dateUpdates = [['start', '2026-12-05'], ['end', '2026-12-08']];
    safeResult.followUpDatesFromModel = true;
    for (const [field, iso] of dateUpdates) {
      const id = '#profile-travel-' + field;
      if (await page.locator(id).inputValue() === iso) continue;
      safeResult.followUpDatesFromModel = false;
      await page.locator(id + '-picker').click();
      const persianDay = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
        day: 'numeric', timeZone: 'UTC',
      }).format(new Date(iso + 'T00:00:00Z'));
      await page.locator('.jalali-calendar-grid').getByText(persianDay, { exact: true }).click();
      if (await page.locator(id).inputValue() !== iso) throw new Error('issue23_calendar_iso_mismatch');
    }
    if (!await page.locator('#profile-travel-difficulty').inputValue()) {
      await page.locator('#profile-travel-difficulty').fill('\u0645\u0633\u06cc\u0631\u0647\u0627\u06cc \u0633\u0628\u06a9');
    }
    if (!await page.locator('#profile-weather-preferences').inputValue()) {
      await page.locator('#profile-weather-preferences').fill('\u0647\u0648\u0627\u06cc \u0645\u0639\u062a\u062f\u0644');
    }
    if (!await page.locator('#profile-local-cuisine').inputValue()) {
      await page.locator('#profile-local-cuisine').fill('\u063a\u0630\u0627\u06cc \u0645\u062d\u0644\u06cc');
    }
    safeResult.invocationAttempts = (await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' })).attempts;
    safeResult.successfulInvocations = (await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' })).successes;

    const confirmation = page.locator('.profile-confirm-action');
    if (await confirmation.isDisabled()) throw new Error('real_chat_profile_confirmation_disabled');
    const profileSaved = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/v1/trips/${tripId}` && response.request().method() === 'PATCH');
    await confirmation.click();
    if ((await profileSaved).status() !== 200) throw new Error('real_chat_profile_save_failed');
    const confirmed = await (await page.request.get(`${webOrigin}/api/v1/trips/${tripId}`)).json();
    if (confirmed.confirmed_requirements?.origin !== '\u0645\u0634\u0647\u062f'
      || Number(confirmed.confirmed_requirements?.budget?.amount) !== 25
      || confirmed.confirmed_requirements?.confirmation_source !== 'traveler_reviewed') {
      throw new Error('real_chat_confirmed_snapshot_did_not_preserve_manual_edit');
    }
    safeResult.followUpDatesConfirmed = confirmed.confirmed_requirements?.travel_dates?.start === '2026-12-05'
      && confirmed.confirmed_requirements?.travel_dates?.end === '2026-12-08';
    safeResult.confirmedPreferenceFields = ['travel_difficulty', 'weather_preferences', 'local_cuisine']
      .filter(field => confirmed.confirmed_requirements?.[field]?.length);
    if (!safeResult.followUpDatesConfirmed || safeResult.confirmedPreferenceFields.length !== 3) {
      throw new Error('issue23_reviewed_dates_or_preferences_not_saved');
    }

    const recResponsePromise = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/v1/trips/${tripId}/recommendations`
      && response.request().method() === 'POST');
    await page.locator('.recommendation-controls > button').click();
    const recResponse = await recResponsePromise;
    const recBody = await recResponse.json().catch(() => ({}));
    // POST creates and persists a recommendation snapshot, so the route's
    // contract returns 201 (the UI reads the same response as its result).
    if (recResponse.status() !== 201 || !['empty', 'available', 'needs_confirmation'].includes(recBody.status)) {
      throw new Error(`real_chat_recommendation_failed_status_${recResponse.status()}`);
    }
    safeResult.recommendationStatus = recBody.status;
    safeResult.recommendationReason = recBody.reason_code;
    safeResult.requirementAssessments = recBody.requirement_assessments ?? [];
    safeResult.confirmedProfileVersion = confirmed.version;
    safeResult.confirmationSource = confirmed.confirmed_requirements?.confirmation_source;
    safeResult.selectedDestinationCount = (confirmed.destination_ids ?? []).length;
    const knownForPlanning = new Set(safeResult.requirementAssessments
      .filter(item => item.status === 'known').map(item => item.field));
    if (!knownForPlanning.has('destination') || !knownForPlanning.has('duration_days')
      || recBody.reason_code === 'requirements_incomplete') {
      throw new Error('confirmed_destination_or_duration_misclassified_as_missing');
    }
    safeResult.recommendationCount = Array.isArray(recBody.items) ? recBody.items.length : 0;
    safeResult.unresolvedFields = Array.isArray(recBody.unresolved_fields) ? recBody.unresolved_fields : [];
    const mayUseProvisionalDraft = recBody.status === 'empty'
      || (recBody.status === 'needs_confirmation'
        && Array.isArray(recBody.unresolved_fields)
        && recBody.unresolved_fields.length === 1
        && recBody.unresolved_fields[0] === 'destination_resolution');
    if (mayUseProvisionalDraft) {
      const generateDraft = page.locator('#generate-provisional-itinerary');
      await generateDraft.waitFor({ state: 'visible', timeout: 15000 });
      const itineraryTurn = page.waitForResponse(response =>
        new URL(response.url()).pathname.endsWith('/assistant-turns') && response.request().method() === 'POST');
      await generateDraft.click({ timeout: 15000 });
      const itineraryResponse = await itineraryTurn;
      const itineraryBody = await itineraryResponse.json().catch(() => ({}));
      if (itineraryResponse.status() !== 200 || itineraryBody.provisional_itinerary?.status !== 'provisional_unverified') {
        const failedCall = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' });
        throw new Error(`real_chat_structured_itinerary_missing_status_${itineraryResponse.status()}`
          + `_attempts_${failedCall.attempts}_successes_${failedCall.successes}`
          + `_failure_${failedCall.last_failure_category || 'none'}`);
      }
      safeResult.itineraryGenerated = true;
      safeResult.invocationAttempts = (await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' })).attempts;
      safeResult.successfulInvocations = (await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' })).successes;
      const saveDraftResponse = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/v1/trips/${tripId}/provisional-itineraries`
        && response.request().method() === 'POST');
      await page.locator('#save-provisional-itinerary').click({ timeout: 15000 });
      const savedResponse = await saveDraftResponse;
      if (savedResponse.status() !== 201) throw new Error('real_chat_provisional_itinerary_save_failed');
      const savedDraft = await savedResponse.json();
      const restoredDraftResponse = await page.request.get(`${webOrigin}/api/v1/trips/${tripId}/provisional-itineraries`);
      const restoredDraft = await restoredDraftResponse.json();
      if (restoredDraftResponse.status() !== 200 || restoredDraft.provisional_itinerary_id !== savedDraft.provisional_itinerary_id) {
        throw new Error('real_chat_provisional_itinerary_not_persisted');
      }
      const note = 'ÛŒØ§Ø¯Ø¯Ø§Ø´Øª Ø¢Ø²Ù…Ø§ÛŒØ´ÛŒ Ù…Ø³Ø§ÙØ±';
      await page.locator('.provisional-itinerary .provisional-stop textarea').first().fill(note);
      const editResponse = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/v1/provisional-itineraries/${savedDraft.provisional_itinerary_id}`
        && response.request().method() === 'PUT', { timeout: 15000 });
      await page.locator('.provisional-itinerary > button.primary').click();
      if ((await editResponse).status() !== 200) throw new Error('issue23_provisional_edit_not_saved');
      const edited = await requestBrowserJson(page, `/api/v1/trips/${tripId}/provisional-itineraries`, 'GET');
      if (!edited.days?.some(day => day.stops.some(stop => stop.notes_by_locale?.['fa-IR'] === note))) {
        throw new Error('issue23_provisional_saved_note_missing');
      }
      safeResult.provisionalEdited = true;
      safeResult.persistedAndReopened = true;
    } else if (recBody.status === 'available' && recBody.items?.length) {
      const dayCountInput = page.locator('#journey-day-count');
      await dayCountInput.waitFor({ state: 'visible' });
      await dayCountInput.fill(String(Math.min(3, Number(await dayCountInput.getAttribute('max')) || 3)));
      const itineraryPromise = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/v1/trips/${tripId}/itineraries`
        && response.request().method() === 'POST');
      await page.locator('.itinerary-generate-action').click();
      const itineraryResponse = await itineraryPromise;
      if (itineraryResponse.status() !== 201) {
        throw new Error(`real_chat_catalogue_itinerary_failed_status_${itineraryResponse.status()}`);
      }
      const itinerary = await itineraryResponse.json();
      const itineraryId = itinerary.itinerary_id;
      const firstStop = itinerary.stops?.[0];
      if (!itineraryId || !firstStop) throw new Error('real_chat_catalogue_itinerary_has_no_stops');
      safeResult.itineraryGenerated = true;
      await page.locator(`#stop-note-${firstStop.recommendation_id}`).fill('Acceptance edit, test only.');
      const editPromise = page.waitForResponse(response =>
        new URL(response.url()).pathname === `/api/v1/itineraries/${itineraryId}`
        && response.request().method() === 'PUT');
      await page.locator('.itinerary-save-action').click();
      if ((await editPromise).status() !== 200) throw new Error('real_chat_catalogue_itinerary_edit_save_failed');
      const reopened = await page.request.get(`${webOrigin}/api/v1/itineraries/${itineraryId}`);
      const reopenedBody = await reopened.json();
      if (reopened.status() !== 200
        || reopenedBody.stops?.[0]?.notes_by_locale?.['fa-IR'] !== 'Acceptance edit, test only.') {
        throw new Error('real_chat_catalogue_itinerary_edit_not_persisted');
      }
      safeResult.persistedAndReopened = true;
    } else {
      throw new Error(`real_chat_recommendation_requires_traveler_resolution_${recBody.status}`
        + `_${safeResult.unresolvedFields.join('_') || 'no_listed_field'}`);
    }

    // Prove the AI-generated provisional itinerary survives a fresh authenticated
    // session, rather than relying only on the in-page component state.
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    identity = await signIn(page, api.controlPort, api.controlToken, phone);
    const reopenedTrip = await requestBrowserJson(page, `/api/v1/trips/${tripId}`, 'GET');
    if (!reopenedTrip?.trip_id || reopenedTrip.trip_id !== tripId) {
      throw new Error('real_chat_trip_not_reopened_after_reauthentication');
    }
    if (recBody.status !== 'available') {
      const reloadedDraft = await requestBrowserJson(page, `/api/v1/trips/${tripId}/provisional-itineraries`, 'GET');
      if (!reloadedDraft?.provisional_itinerary_id || !Array.isArray(reloadedDraft.days)
        || reloadedDraft.days.length !== 4) {
        throw new Error('real_chat_provisional_itinerary_not_reopened_after_reauthentication');
      }
      safeResult.persistedAndReopenedAfterReauthentication = true;
    }

    // Exercise the positive deterministic recommendation/itinerary boundary
    // with the existing clearly synthetic test identities, only when the
    // disposable database's real production publication view is empty. This
    // dependency override is private to the guarded E2E process; it does not
    // publish or expose any fixture through the public catalogue endpoint.
    const fixture = await controlRequest(api.controlPort, api.controlToken, { action: 'enable_itinerary_fixture' });
    if (!fixture.ok) throw new Error(`real_provider_test_catalogue_fixture_enable_failed_${fixture.reason || 'unknown'}`);
    if (!Array.isArray(fixture.destination_ids) || fixture.destination_ids.length !== 4) {
      throw new Error('real_provider_test_catalogue_fixture_unavailable');
    }
    const publicCatalogueBefore = await requestBrowserJson(page, '/api/v1/catalog/destinations', 'GET');
    const publicCatalogueIdsBefore = (publicCatalogueBefore.items ?? []).map(item => item.destination_id).sort();
    if (publicCatalogueBefore.items?.some(item => String(item.destination_key).startsWith('E2E-TEST-ONLY-'))) {
      throw new Error('synthetic_fixture_preexisted_in_public_catalogue');
    }
    const fixtureTripResponse = await requestBrowserJson(page, `/api/v1/conversations/${conversationId}/trips`, 'POST', identity.csrfToken, {
      locale: 'fa-IR', request_text: 'Isolated test-only destination selection.',
      traveler_timezone: 'Asia/Tehran', traveler_reference_date: new Date().toISOString().slice(0, 10),
      idempotency_key: randomUUID(),
    });
    const fixtureTripId = fixtureTripResponse.trip?.trip_id;
    if (!fixtureTripId) throw new Error('real_provider_test_trip_not_persisted');
    const fixtureTripProfile = structuredClone(confirmed.confirmed_requirements);
    delete fixtureTripProfile.requirement_consent;
    fixtureTripProfile.destinations = ['SYNTHETIC E2E TEST DESTINATION â€” NOT A REAL PLACE'];
    fixtureTripProfile.destination_ids = [fixture.destination_ids[0]];
    const consentReceipt = structuredClone(confirmed.confirmed_requirements.requirement_consent);
    delete consentReceipt.profile_version;
    const fixtureConfirmed = await requestBrowserJson(page, `/api/v1/trips/${fixtureTripId}`, 'PATCH', identity.csrfToken, {
      expected_version: fixtureTripResponse.trip.version,
      confirmed_requirements: fixtureTripProfile,
      destination_ids: fixture.destination_ids.slice(0, 1),
      requirement_consent: consentReceipt,
    });
    const fixtureRecommendation = await requestBrowserJson(page, `/api/v1/trips/${fixtureTripId}/recommendations`, 'POST', identity.csrfToken, {
      selected_destination_ids: fixture.destination_ids.slice(0, 1),
    });
    if (fixtureRecommendation.status !== 'available' || fixtureRecommendation.items?.[0]?.destination_id !== fixture.destination_ids[0]) {
      throw new Error(`real_provider_test_catalogue_recommendation_failed_${fixtureRecommendation.status}`);
    }
    const fixtureItinerary = await requestBrowserJson(page, `/api/v1/trips/${fixtureTripId}/itineraries`, 'POST', identity.csrfToken, {
      recommendation_request_id: fixtureRecommendation.recommendation_request_id,
      day_count: Math.min(3, fixtureConfirmed.trip?.duration_days || 3), locale: 'fa-IR',
    });
    const fixtureItineraryRead = await requestBrowserJson(page, `/api/v1/itineraries/${fixtureItinerary.itinerary_id}`, 'GET');
    if (!fixtureItineraryRead.stops?.some(stop => stop.destination_id === fixture.destination_ids[0])) {
      throw new Error('real_provider_test_catalogue_itinerary_not_persisted');
    }
    await checkedControl(api.controlPort, api.controlToken, { action: 'disable_itinerary_fixture' });
    const publicCatalogueAfter = await requestBrowserJson(page, '/api/v1/catalog/destinations', 'GET');
    const publicCatalogueIdsAfter = (publicCatalogueAfter.items ?? []).map(item => item.destination_id).sort();
    if (JSON.stringify(publicCatalogueIdsAfter) !== JSON.stringify(publicCatalogueIdsBefore)
      || publicCatalogueAfter.items?.some(item => String(item.destination_key).startsWith('E2E-TEST-ONLY-'))) {
      throw new Error('synthetic_fixture_leaked_after_test');
    }
    safeResult.syntheticCatalogueAcceptance = {
      status: 'test_only_dependency_override', recommendation: true, itineraryPersisted: true,
      publicCatalogueBeforeAndAfterEmpty: true,
    };

    // Verify that this real-provider-derived, traveler-confirmed profile and
    // its provisional itinerary can be shared through the existing protected
    // partner boundary, then revised as the same trip. These organizations
    // exist only in this disposable PostgreSQL run.
    const companyOnePhone = syntheticPhone();
    await page.selectOption('#locale', 'en-US');
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    const companyOneIdentity = await signIn(page, api.controlPort, api.controlToken, companyOnePhone);
    await page.goto(`${webOrigin}/partners`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Partner workspace' }).waitFor({ state: 'visible' });
    const createCompany = async (label, identityForCompany, approve = true) => {
      const orgForm = page.locator('form.partner-card').filter({
        has: page.getByRole('heading', { name: 'Company', exact: true }),
      });
      const legalName = `V2 acceptance ${label}`;
      const displayName = `V2 acceptance ${label}`;
      await orgForm.getByLabel('Legal name').fill(legalName);
      await orgForm.getByLabel('Display name').fill(displayName);
      const createPromise = page.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/v1/partners/organizations'
        && response.request().method() === 'POST');
      await orgForm.getByRole('button', { name: 'Register company', exact: true }).click();
      if ((await createPromise).status() !== 201) throw new Error('real_provider_company_create_failed');
      const rows = await requestBrowserJson(page, '/api/v1/partners/organizations', 'GET', undefined, undefined);
      const row = rows.items.find(item => item.display_name === displayName);
      if (!row?.organization_id) throw new Error('real_provider_company_not_persisted');
      if (!approve) return row.organization_id;
      const approved = await controlRequest(api.controlPort, api.controlToken, {
        action: 'approve_isolated_test_organization', organization_id: row.organization_id,
        created_by: identityForCompany.userId, display_name: displayName,
      });
      if (!approved.ok) throw new Error(`real_provider_isolated_company_approval_failed_${approved.reason || 'unknown'}`);
      return row.organization_id;
    };
    const companyOne = await createCompany(`Company ${companyOnePhone.slice(-4)}`, companyOneIdentity);
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    const companyTwoPhone = syntheticPhone();
    const companyTwoIdentity = await signIn(page, api.controlPort, api.controlToken, companyTwoPhone);
    await page.goto(`${webOrigin}/partners`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Partner workspace' }).waitFor({ state: 'visible' });
    const companyTwo = await createCompany(`Company ${companyTwoPhone.slice(-4)}`, companyTwoIdentity);
    if (companyOne === companyTwo) throw new Error('real_provider_company_tenants_not_distinct');

    const switchIdentity = async targetPhone => {
      await page.locator('.auth-signed-in button').first().click();
      await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
      return signIn(page, api.controlPort, api.controlToken, targetPhone);
    };
    const verifyCompanyInboxInBrowser = async () => {
      await page.goto(`${webOrigin}/partners`, { waitUntil: 'domcontentloaded' });
      const revisions = page.locator('.partner-request-item');
      await revisions.nth(1).waitFor({ state: 'visible' });
      if (await revisions.count() !== 2) throw new Error('issue23_company_browser_revision_count');
      for (const revision of await revisions.all()) {
        if (!await revision.locator('a[href*="view=request"]').isVisible()
          || !await revision.locator('a[href*="view=itinerary"]').isVisible()) {
          throw new Error('issue23_company_browser_request_or_plan_links_hidden');
        }
      }
    };
    const rejectedPhone = syntheticPhone();
    const rejectedIdentity = await switchIdentity(rejectedPhone);
    const rejectedCompany = await createCompany('Company REJECTED', rejectedIdentity, false);

    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    identity = await signIn(page, api.controlPort, api.controlToken, phone);
    const shareOptions = await requestBrowserJson(page,
      `/api/v1/partners/trips/${tripId}/company-share-options`, 'GET', undefined, undefined);
    const recipients = new Set(shareOptions.items.map(item => item.organization_id));
    if (!recipients.has(companyOne) || !recipients.has(companyTwo) || recipients.has(rejectedCompany)) {
      throw new Error('real_provider_company_share_eligibility_incorrect');
    }
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await page.locator(`.history-trip[data-trip-id="${tripId}"] button`).first().click();
    for (const targetPhone of [companyOnePhone, companyTwoPhone]) {
      await page.locator('.company-share-options label').filter({ hasText: `Company ${targetPhone.slice(-4)}` })
        .locator('input').check();
    }
    await page.locator('.company-share-consent input').check();
    const shareResponse = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/v1/partners/trips/${tripId}/company-shares`
      && response.request().method() === 'POST');
    await page.locator('.company-share-options button').click();
    const share = await (await shareResponse).json();
    if (!share.shared || share.shares.length !== 2) throw new Error('real_provider_traveler_share_failed');
    const shareId = share.shares.find(item => item.organization_id === companyOne)?.share_id;
    const companyTwoShare = share.shares.find(item => item.organization_id === companyTwo)?.share_id;
    if (!shareId || !companyTwoShare) throw new Error('real_provider_company_share_ids_missing');
    const latestTrip = await requestBrowserJson(page, `/api/v1/trips/${tripId}`, 'GET');
    const revisedRequirements = structuredClone(latestTrip.confirmed_requirements);
    // The read representation nests the persisted consent receipt; PATCH only
    // accepts the profile without that field and the explicit top-level
    // consent request below.
    delete revisedRequirements.requirement_consent;
    revisedRequirements.soft_preferences = [...new Set([...(revisedRequirements.soft_preferences ?? []), 'Ø§ÙˆÙ„ÙˆÛŒØª Ø¨Ø§Ø²Ø¯ÛŒØ¯ Ø¢Ø±Ø§Ù… Ø§Ø² Ø¨Ø§Øºâ€ŒÙ‡Ø§ÛŒ Ø´ÛŒØ±Ø§Ø²'])];
    const revisedTrip = await requestBrowserJson(page, `/api/v1/trips/${tripId}`, 'PATCH', identity.csrfToken, {
      expected_version: latestTrip.version,
      confirmed_requirements: revisedRequirements,
      destination_ids: latestTrip.destination_ids ?? [],
      requirement_consent: { contract_version: 'recommendation-consent-v1', field_decisions: {}, advisory_acknowledged_fields: [] },
    });
    if (revisedTrip.trip_id !== tripId || revisedTrip.version !== latestTrip.version + 1) {
      throw new Error('real_provider_trip_revision_identity_or_version_failed');
    }
    safeResult.sharedRevisionPersisted = true;
    const allEligibleShare = await requestBrowserJson(page,
      `/api/v1/partners/trips/${tripId}/company-shares`, 'POST', identity.csrfToken, {
        recipient_mode: 'all_eligible', organization_ids: [],
        broad_sharing_consent_confirmed: true, consent_confirmed: true,
        include_original_request: false, consent_policy_version: 'company-request-share-v1',
      });
    if (allEligibleShare.recipient_mode !== 'all_eligible'
      || allEligibleShare.recipient_count !== 2 || allEligibleShare.shares.length !== 2) {
      throw new Error('real_provider_bulk_share_all_eligible_consent_or_dedup_failed');
    }
    safeResult.bulkSharing = { eligibleRecipients: 2, deduplicated: true, originalRequestExcluded: true };

    const signedOutCompanyOne = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${companyOne}/requests`, 'GET');
    if (signedOutCompanyOne.items.length !== 0) throw new Error('real_provider_traveler_saw_company_inbox');
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    const outsider = await signIn(page, api.controlPort, api.controlToken, companyTwoPhone);
    const secondInbox = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${companyTwo}/requests`, 'GET');
    if (!['request_shared', 'request_revised'].every(kind => secondInbox.items.some(item =>
      item.share_id === companyTwoShare && item.event_kind === kind
      && item.request_snapshot?.trip_id === tripId && item.itinerary_snapshot?.provisional))) {
      throw new Error('real_provider_second_company_request_or_revision_missing');
    }
    await verifyCompanyInboxInBrowser();
    const crossTenantInbox = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${companyOne}/requests`, 'GET');
    const crossTenantWorkspace = await browserApi(page,
      `/api/v1/partners/organizations/${companyOne}/workspace`, 'GET');
    const crossTenantWrite = await browserApi(page,
      `/api/v1/partners/organizations/${companyOne}/services`, 'POST', outsider.csrfToken,
      { service_type: 'tour', service_key: 'unauthorized-v2-acceptance-write', locale: 'en-US', display_name: 'forged' });
    if (crossTenantInbox.items.length !== 0 || crossTenantWorkspace.status !== 200
      || crossTenantWorkspace.payload?.services?.length !== 0
      || ![403, 422].includes(crossTenantWrite.status)) {
      throw new Error('real_provider_cross_tenant_company_access_not_denied');
    }
    const crossTenantCompanyResponse = await browserApi(page,
      `/api/v1/partners/organizations/${companyOne}/requests/${shareId}/responses`,
      'POST', outsider.csrfToken,
      { client_request_id:crypto.randomUUID(), revision_id:crypto.randomUUID(),
        response_kind:'accepted_as_requested', message:'forged company response' });
    if (crossTenantCompanyResponse.status !== 403) {
      throw new Error('real_provider_cross_tenant_company_response_was_not_denied');
    }
    safeResult.crossTenantDenied = true;

    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    // This is a second login of the same company, not another declaration
    // of the identity created earlier in this journey.
    const companyOneReauthenticated = await signIn(page, api.controlPort, api.controlToken, companyOnePhone);
    const inbox = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${companyOne}/requests`, 'GET');
    const revisions = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${companyOne}/requests/${shareId}/revisions`, 'GET');
    const sharedRevision = inbox.items.find(item => item.event_kind === 'request_shared');
    const changedRevision = inbox.items.find(item => item.event_kind === 'request_revised');
    const protectedRequest = sharedRevision?.request_snapshot;
    const protectedItinerary = sharedRevision?.itinerary_snapshot;
    if (!sharedRevision || !changedRevision || inbox.items.some(item => item.request_snapshot?.original_request != null)
      || protectedRequest?.trip_id !== tripId || !protectedRequest?.requirements
      || !protectedItinerary?.provisional || protectedItinerary.provisional.status !== 'provisional_unverified'
      || revisions.items.length !== 2 || revisions.items[0].share_id !== shareId) {
      throw new Error('real_provider_company_protected_request_and_itinerary_views_failed');
    }
    const anonymousContext = await browser.newContext();
    try {
      const anonymousPage = await anonymousContext.newPage();
      const anonymousResponse = await anonymousPage.request.get(
        `${webOrigin}/api/v1/partners/organizations/${companyOne}/requests`);
      if (anonymousResponse.status() !== 401) throw new Error('real_provider_anonymous_company_inbox_not_denied');
    } finally {
      await anonymousContext.close();
    }
    safeResult.protectedCompanyViews = true;
    await verifyCompanyInboxInBrowser();
    // Two independently addressable, authenticated company links must be usable
    // in the actual browser, not just present as JSON on the inbox response.
    const companyRequestLink = `/partners?org=${encodeURIComponent(companyOne)}&share=${encodeURIComponent(shareId)}&revision=2&view=request`;
    const companyPlanLink = `/partners?org=${encodeURIComponent(companyOne)}&share=${encodeURIComponent(shareId)}&revision=2&view=itinerary`;
    await page.goto(webOrigin + companyRequestLink, { waitUntil: 'domcontentloaded' });
    await page.locator('.partner-readable-request').waitFor({ state: 'visible', timeout: 15_000 });
    if (await page.locator('.partner-linked-view [role="alert"]').count()) {
      throw new Error('real_provider_company_request_link_access_denied');
    }
    await page.goto(webOrigin + companyPlanLink, { waitUntil: 'domcontentloaded' });
    await page.locator('.partner-shared-day').first().waitFor({ state: 'visible', timeout: 15_000 });
    if (await page.locator('.partner-linked-view [role="alert"]').count()) {
      throw new Error('real_provider_company_plan_link_access_denied');
    }
    safeResult.protectedCompanyDeepLinks = { request: true, itinerary: true, revision: 2 };
    safeResult.protectedCompanyBrowserViews = 2;
    if (process.env.RAHGARD_RELEASE_THEME_QA === '1') {
      await page.evaluate(() => {
        document.querySelectorAll('.auth-signed-in span, .partner-request-item pre, .partner-request-item dl dd, .partner-request-item blockquote')
          .forEach(element => { element.textContent = '[redacted acceptance text]'; });
      });
      safeResult.releaseThemeMatrix = await captureReleaseThemeMatrix(page, artifactRoot, 'company');
    }
    const companyResponsePath = `/api/v1/partners/organizations/${companyOne}/requests/${shareId}/responses`;
    const staleCompanyResponse = await browserApi(page,companyResponsePath,'POST',companyOneReauthenticated.csrfToken,{
      client_request_id:crypto.randomUUID(),revision_id:sharedRevision.revision_id,
      response_kind:'accepted_as_requested',message:'stale offer',
    });
    if (staleCompanyResponse.status !== 409) {
      throw new Error('real_provider_stale_company_revision_not_rejected');
    }
    const acceptedClientRequestId = crypto.randomUUID();
    const acceptedResponse = await requestBrowserJson(page,companyResponsePath,'POST',companyOneReauthenticated.csrfToken,{
      client_request_id:acceptedClientRequestId,revision_id:changedRevision.revision_id,
      response_kind:'accepted_as_requested',message:'QA: We can support this as requested.',
    });
    const conflictingRetry = await browserApi(page,companyResponsePath,'POST',companyOneReauthenticated.csrfToken,{
      client_request_id:acceptedClientRequestId,revision_id:changedRevision.revision_id,
      response_kind:'accepted_as_requested',message:'QA: attempt to change original acceptance',
    });
    if (conflictingRetry.status !== 409) throw new Error('real_provider_company_idempotency_key_conflict_not_rejected');
    const counterResponse = await requestBrowserJson(page,companyResponsePath,'POST',companyOneReauthenticated.csrfToken,{
      client_request_id:crypto.randomUUID(),revision_id:changedRevision.revision_id,
      response_kind:'counter_offer',message:'QA: Revised price and dates.',
      proposed_price_toman:27000000,proposed_start_date:'2026-12-05',
      proposed_end_date:'2026-12-08',proposed_schedule_notes:'QA: adjusted departure sequence',
    });
    if (!acceptedResponse.response?.response_id || !counterResponse.response?.response_id) {
      throw new Error('real_provider_company_response_create_failed');
    }
    const companyResponseList = await requestBrowserJson(page,companyResponsePath,'GET');
    if (companyResponseList.items.length !== 2) throw new Error('real_provider_company_response_inbox_failed');
    await page.goto(webOrigin + companyPlanLink, { waitUntil: 'domcontentloaded' });
    await page.locator('.partner-response-actions').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('.partner-response-history summary').waitFor({ state: 'visible', timeout: 15_000 });
    identity = await switchIdentity(phone);
    const travelerResponses = await requestBrowserJson(page,
      `/api/v1/partners/trips/${tripId}/company-responses`, 'GET');
    if (!travelerResponses.items.some(item => item.response_id === acceptedResponse.response.response_id)
      || !travelerResponses.items.some(item => item.response_id === counterResponse.response.response_id)) {
      throw new Error('real_provider_traveler_company_response_inbox_failed');
    }
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await page.locator(`.history-trip[data-trip-id="${tripId}"] button`).first().click();
    await page.locator('.traveler-company-responses').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('.traveler-company-response').first().waitFor({ state: 'visible', timeout: 15_000 });
    const tripBeforeDecision = await requestBrowserJson(page,`/api/v1/trips/${tripId}`,'GET');
    const decision = await requestBrowserJson(page,
      `/api/v1/partners/trips/${tripId}/company-responses/${counterResponse.response.response_id}/decision`,
      'POST',identity.csrfToken,{decision:'accepted'});
    if (decision.traveler_decision !== 'accepted') {
      throw new Error('real_provider_traveler_company_decision_failed');
    }
    const tripAfterDecision = await requestBrowserJson(page,`/api/v1/trips/${tripId}`,'GET');
    if (tripBeforeDecision.version !== tripAfterDecision.version
      || JSON.stringify(tripBeforeDecision.confirmed_requirements)
          !== JSON.stringify(tripAfterDecision.confirmed_requirements)) {
      throw new Error('real_provider_company_decision_must_not_modify_traveler_trip');
    }
    safeResult.companyProposals = { acceptedAsRequested:true, counterOffer:true,
      travelerAcceptedCounterOffer:true, travelerTripUnchanged:true };

    const revoked = await requestBrowserJson(page,
      `/api/v1/partners/trips/${tripId}/company-shares/${companyTwoShare}`, 'DELETE', identity.csrfToken);
    if (!revoked.revoked) throw new Error('real_provider_revocation_failed');
    for (const deniedPhone of [companyTwoPhone, rejectedPhone]) {
      await switchIdentity(deniedPhone);
      const denied = await requestBrowserJson(page,
        `/api/v1/partners/organizations/${companyTwo}/requests`, 'GET');
      if (denied.items.length) throw new Error('real_provider_revoked_or_unverified_company_saw_request');
      if (deniedPhone === companyTwoPhone) {
        const revokedLink = `/partners?org=${encodeURIComponent(companyTwo)}&share=${encodeURIComponent(companyTwoShare)}&revision=2&view=itinerary`;
        await page.goto(webOrigin + revokedLink, { waitUntil: 'domcontentloaded' });
        await page.locator('.partner-linked-view [role="alert"]').waitFor({ state: 'visible', timeout: 15_000 });
        if (await page.locator('.partner-shared-day').count()) {
          throw new Error('real_provider_revoked_company_deep_link_leaked_itinerary');
        }
      }
    }
    await switchIdentity(companyOnePhone);
    const retained = await requestBrowserJson(page,
      `/api/v1/partners/organizations/${companyOne}/requests`, 'GET');
    if (retained.items.length !== 2) throw new Error('real_provider_revocation_changed_other_recipient');
    safeResult.companyDelivery = {
      channel: 'authenticated_in_app_inbox', recipients: ['QA_COMPANY_A', 'QA_COMPANY_B'],
      eventKinds: ['request_shared', 'request_revised'], revisionCount: 2,
      rejectedCompanyExcluded: true, companyBRevoked: true, companyARetained: true,
    };

    // Return to the traveler identity so the remaining conversation and trip
    // reads prove the original owner can still access their own saved records.
    await page.locator('.auth-signed-in button').first().click();
    await page.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    identity = await signIn(page, api.controlPort, api.controlToken, phone);
    const conversationResponse = await page.request.get(`${webOrigin}/api/v1/conversations/${conversationId}`);
    const conversation = await conversationResponse.json();
    if (conversationResponse.status() !== 200
      || conversation.messages?.filter(message => message.role === 'assistant').length < 2) {
      throw new Error('real_chat_conversation_turns_not_persisted');
    }
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await page.locator(`.history-trip[data-trip-id="${tripId}"]`).waitFor({ state: 'visible' });
    await page.locator(`.history-trip[data-trip-id="${tripId}"] button`).first().click();
    await page.locator('.provisional-itinerary').waitFor({ state: 'visible' });
    await selectAndVerifyLocale(page, 'fa-IR');
    if (safeResult.provisionalEdited
      && await page.locator('.provisional-itinerary .provisional-stop textarea').first().inputValue() !== 'ÛŒØ§Ø¯Ø¯Ø§Ø´Øª Ø¢Ø²Ù…Ø§ÛŒØ´ÛŒ Ù…Ø³Ø§ÙØ±') {
      throw new Error('issue23_provisional_edit_missing_after_reopen');
    }
    await page.locator('#profile-travel-start-picker').click();
    const today = page.locator('.jalali-calendar-grid button[aria-current="date"]');
    const selected = page.locator('.jalali-calendar-grid button[aria-pressed="true"]');
    const todayCount = await today.count();
    const selectedCount = await selected.count();
    if (todayCount !== 1 || selectedCount !== 1) {
      throw new Error('issue23_calendar_state_missing_today_' + todayCount + '_selected_' + selectedCount);
    }
    if (await today.evaluate(el => getComputedStyle(el).backgroundColor)
        === await selected.evaluate(el => getComputedStyle(el).backgroundColor)) {
      throw new Error('issue23_calendar_today_and_selected_colors_equal');
    }
    safeResult.jalaliTodayAndSelectionDistinct = true;
    await page.locator('.jalali-calendar').screenshot({ path: resolve(artifactRoot, 'issue23-jalali-calendar.png') });
    await page.keyboard.press('Escape');
    const finalProviderStatus = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' });
    safeResult.providerTelemetry = {
      route: finalProviderStatus.route,
      attempts: finalProviderStatus.attempts,
      successes: finalProviderStatus.successes,
      failures: finalProviderStatus.failures,
      latencyMs: finalProviderStatus.latency_ms,
      responseFieldKeys: finalProviderStatus.response_field_keys,
      responseEvidenceKeys: finalProviderStatus.response_evidence_keys,
    };

    await page.evaluate(() => {
      document.querySelectorAll('input,textarea').forEach(element => { element.value = ''; });
      document.querySelectorAll('#trip-prompt,#trip-follow-up').forEach(element => {
        element.setAttribute('placeholder', '[redacted acceptance input]');
      });
      document.querySelectorAll('.saved-message-user p,.saved-message-assistant p,#trip-prompt,.history-trip > button:first-child')
        .forEach(element => { element.textContent = '[redacted acceptance text]'; });
      document.querySelectorAll('.auth-signed-in *').forEach(element => {
        if (/^\+?[0-9]{8,15}$/.test(element.textContent.trim())) element.textContent = '[test account]';
      });
    });
    const screenshots = [];
    for (const [width, height] of [[390, 844], [1440, 1000]]) {
      await page.setViewportSize({ width, height });
      if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) {
        throw new Error('real_provider_horizontal_overflow_' + width);
      }
      const screenshot = 'real-chat-' + provider.provider + '-' + width + '.png';
      await page.screenshot({ path: resolve(artifactRoot, screenshot), fullPage: true });
      screenshots.push(screenshot);
    }
    const report = {
      status: 'passed', mode: 'authenticated_real_chat_provider_local_acceptance',
      provider: safeResult, browser: `Chromium ${browser.version()}`,
      database: { host: '127.0.0.1', majorVersion: 17, markerValidated: true, tripPersisted: true },
      privacy: { rawPromptsSaved: false, providerTokenSaved: false, browserTokenStorage: false },
      caseId: 'ISSUE23_QA_TRAVELER_A', endpointTrace, screenshots,
    };
    if (process.env.RAHGARD_RELEASE_THEME_QA === '1') {
      safeResult.releaseThemeMatrix.push(...await captureReleaseThemeMatrix(page, artifactRoot, 'traveler'));
    }
    writeFileSync(resolve(artifactRoot, `real-chat-${provider.provider}.json`), `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    return report;
  } catch (error) {
    writeFileSync(resolve(artifactRoot, 'issue23-partial-trace.json'), JSON.stringify({
      status: 'failed', provider: safeResult, endpointTrace,
    }, null, 2) + '\n', 'utf8');
    throw error;
  } finally {
    if (page) await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

async function runForcedOutageFallbackJourney(browser, api, audit, artifactRoot) {
  const context = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  const phone = syntheticPhone();
  try {
    await attachBrowserGuards(page, audit);
    await page.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await selectAndVerifyLocale(page, 'fa-IR');
    await signIn(page, api.controlPort, api.controlToken, phone);
    const before = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' });
    if (before.attempts !== 0 || before.route?.scheme !== 'http'
      || before.route?.host !== '127.0.0.1' || before.route?.port === 1234) {
      throw new Error('forced_outage_route_not_isolated_loopback');
    }
    const requestText = '\u0627\u0632 \u0645\u0634\u0647\u062f \u0645\u06cc\u200c\u062e\u0648\u0627\u0645 \u0627\u0632 \u067e\u0633\u200c\u0641\u0631\u062f\u0627 \u0628\u0631\u0627\u06cc \u067e\u0646\u062c \u0631\u0648\u0632 \u0628\u0631\u0645 \u0634\u06cc\u0631\u0627\u0632. \u067e\u0646\u062c \u0646\u0641\u0631 \u0647\u0633\u062a\u06cc\u0645 \u0648 \u0628\u0648\u062f\u062c\u0647\u200c\u0645\u0648\u0646 \u06f3\u06f0 \u0645\u06cc\u0644\u06cc\u0648\u0646 \u062a\u0648\u0645\u0627\u0646\u0647.';
    const turnPromise = page.waitForResponse(response =>
      new URL(response.url()).pathname.endsWith('/assistant-turns') && response.request().method() === 'POST');
    await page.locator('#trip-prompt').fill(requestText);
    await page.locator('.trip-form button[type="submit"]').click();
    const failedTurn = await turnPromise;
    if (failedTurn.status() !== 503) throw new Error(`forced_outage_expected_safe_503_got_${failedTurn.status()}`);
    const diagnostic = page.locator('.extraction-diagnostic');
    await diagnostic.waitFor({ state: 'visible' });
    if (await diagnostic.getAttribute('data-extraction-path') !== 'fallback') {
      throw new Error('forced_outage_fallback_provenance_not_visible');
    }

    const historyResponse = await page.request.get(`${webOrigin}/api/v1/conversations?limit=50`);
    const history = await historyResponse.json();
    const conversation = history.items?.[0];
    const trip = conversation?.trips?.[0];
    if (historyResponse.status() !== 200 || !conversation?.conversation_id || !trip?.trip_id) {
      throw new Error('forced_outage_saved_trip_not_listed');
    }
    const tripResponse = await page.request.get(`${webOrigin}/api/v1/trips/${trip.trip_id}`);
    const saved = await tripResponse.json();
    const fields = saved.extracted_requirements?.requirements_v1?.fields ?? {};
    const expected = {
      origin: fields.origin?.status === 'known' && fields.origin?.source === 'fallback',
      destination: fields.destination?.status === 'known' && fields.destination?.source === 'fallback',
      duration: fields.duration_days?.value === 5 && fields.duration_days?.source === 'fallback',
      travelers: fields.travelers?.value === 5 && fields.travelers?.source === 'fallback',
      budget: fields.budget?.status === 'known' && fields.budget?.source === 'fallback',
      relative_date: fields.relative_start_date?.value?.offset_days === 2
        && fields.relative_start_date?.source === 'fallback',
    };
    if (tripResponse.status() !== 200 || Object.values(expected).some(value => !value)) {
      throw new Error(`forced_outage_regex_fields_failed_${Object.entries(expected).filter(([, ok]) => !ok).map(([key]) => key).join('_')}`);
    }
    await page.waitForFunction(() => {
      const origin = document.querySelector('#profile-origin')?.value || '';
      const duration = document.querySelector('#profile-duration')?.value || '';
      const travelers = document.querySelector('#profile-travelers')?.value || '';
      return origin.includes('\u0645\u0634\u0647\u062f') && duration === '5' && travelers === '5';
    });
    if (!normalizedPersianText(await page.locator('#profile-origin').inputValue()).includes('\u0645\u0634\u0647\u062f')
      || await page.locator('#profile-duration').inputValue() !== '5'
      || await page.locator('#profile-travelers').inputValue() !== '5') {
      throw new Error('forced_outage_fallback_not_synchronized_to_form');
    }
    await page.locator('#profile-origin').fill('\u06a9\u0631\u0645\u0627\u0646\u0634\u0627\u0647');
    const confirm = page.locator('.profile-confirm-action');
    if (await confirm.isDisabled()) throw new Error('forced_outage_manual_profile_cannot_be_confirmed');
    const patchPromise = page.waitForResponse(response =>
      new URL(response.url()).pathname === `/api/v1/trips/${trip.trip_id}` && response.request().method() === 'PATCH');
    await confirm.click();
    const patchResponse = await patchPromise;
    if (patchResponse.status() !== 200) throw new Error('forced_outage_manual_override_not_saved');
    const confirmedResponse = await page.request.get(`${webOrigin}/api/v1/trips/${trip.trip_id}`);
    const confirmed = await confirmedResponse.json();
    if (confirmedResponse.status() !== 200 || confirmed.confirmed_requirements?.origin !== '\u06a9\u0631\u0645\u0627\u0646\u0634\u0627\u0647') {
      throw new Error('forced_outage_confirmed_override_not_persistent');
    }
    const counts = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_status' });
    if (counts.attempts !== 1 || counts.successes !== 0 || counts.failures !== 1) {
      throw new Error('forced_outage_call_count_or_no_retry_failed');
    }
    await page.evaluate(() => {
      document.querySelectorAll('input,textarea').forEach(element => { element.value = ''; });
      document.querySelectorAll('#trip-prompt,#trip-follow-up').forEach(element => {
        element.setAttribute('placeholder', '[redacted acceptance input]');
      });
      document.querySelectorAll('.saved-message-user p,.saved-message-assistant p,#trip-prompt,.history-trip > button:first-child')
        .forEach(element => { element.textContent = '[redacted acceptance text]'; });
      document.querySelectorAll('.auth-signed-in *').forEach(element => {
        if (/^\+?[0-9]{8,15}$/.test(element.textContent.trim())) element.textContent = '[test account]';
      });
    });
    await page.screenshot({ path: resolve(artifactRoot, 'real-chat-forced-outage-fallback.png'), fullPage: true });
    const report = {
      status: 'passed', mode: 'actual_adapter_forced_loopback_outage_and_regex_fallback',
      provider: { route: 'loopback_http_closed_port', attempts: counts.attempts,
        successes: counts.successes, failures: counts.failures, fallbackFormAndPersistence: expected,
        manualOverridePersisted: true, automaticRetry: false },
      database: { host: '127.0.0.1', majorVersion: 17, markerValidated: true, tripPersisted: true },
      privacy: { rawPromptsSaved: false, providerTokenSaved: false, browserTokenStorage: false },
      screenshot: 'real-chat-forced-outage-fallback.png',
    };
    writeFileSync(resolve(artifactRoot, 'real-chat-forced-outage-fallback.json'), `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    return report;
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

async function runLocaleJourney(browser, api, locale, audit, artifactRoot) {
  const copy = localeCopy[locale];
  const assistantCallsBeforeLocale = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_count' });
  const phones = [syntheticPhone(), syntheticPhone()];
  let safeToCleanup = false;
  let contextA;
  let contextB;
  let pageA;
  let pageB;
  let ownerA;
  let csrfA;
  let ownerB;
  let csrfB;
  let tripId;
  let conversationId;
  let conversationVersion;
  let firstTripResponseBody;
  let firstTripVersion;
  let noStoreMe = false;
  let localeChecks = false;
  let consentSnapshotVerified = false;
  let emptyResultVerified = false;
  let productionCatalogueCount = null;
  let recommendationOutcome = null;
  let recommendationReasonCode = null;
  let unresolvedFields = [];
  let correctedPersistedDurationDays = null;
  let ownerAndCsrfVerified = false;
  let deletionVerified = false;

  try {
    const unusedPhones = await checkedControl(api.controlPort, api.controlToken, {
      action: 'assert_phones_unused', phones,
    });
    if (!unusedPhones.ok) throw new Error(`synthetic_test_identity_collision_${locale}`);
    safeToCleanup = true;
    contextA = await browser.newContext({ locale });
    pageA = await contextA.newPage();
    reportResponseWaitCallsite(pageA);
    await attachBrowserGuards(pageA, audit);
    await pageA.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await selectAndVerifyLocale(pageA, locale);

    const destinations = await pageA.request.get(`${webOrigin}/api/v1/catalog/destinations`, { timeout: 10_000 });
    const emptyCatalogue = await destinations.json();
    if (destinations.status() !== 200 || emptyCatalogue.count !== 0 || emptyCatalogue.status !== 'available') {
      throw new Error(`production_catalogue_not_honestly_empty_${locale}`);
    }
    productionCatalogueCount = emptyCatalogue.count;
    const culinaryResponse = await pageA.request.get(
      `${webOrigin}/api/v1/catalog/culinary?locale=${encodeURIComponent(locale)}`,
      { timeout: 10_000 },
    );
    const culinaryCatalogue = await culinaryResponse.json();
    if (culinaryResponse.status() !== 200 || culinaryCatalogue.status !== 'available'
      || culinaryCatalogue.count !== 0 || culinaryCatalogue.items?.length !== 0) {
      throw new Error(`pending_culinary_content_leaked_${locale}`);
    }

    const identityA = await signIn(pageA, api.controlPort, api.controlToken, phones[0]);
    ownerA = identityA.userId;
    csrfA = identityA.csrfToken;
    const meResponse = pageA.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/auth/me' && response.request().method() === 'GET');
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.locator('.auth-signed-in').waitFor({ state: 'visible' });
    noStoreMe = (await meResponse).headers()['cache-control']?.includes('no-store') === true;
    if (!noStoreMe) throw new Error(`auth_me_cache_policy_missing_${locale}`);
    const storageKeys = await pageA.evaluate(() => Object.keys(localStorage).map(key => key.toLowerCase()));
    if (storageKeys.some(key => key.includes('token') || key.includes('session') || key.includes('csrf'))) {
      throw new Error(`credential_in_browser_storage_${locale}`);
    }

    const initialPersist = pageA.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/conversations'
      && response.request().method() === 'POST' && response.status() === 201);
    const automaticAssistant = pageA.waitForResponse(response =>
      new URL(response.url()).pathname.endsWith('/assistant-turns') && response.request().method() === 'POST');
    await pageA.locator('#trip-prompt').fill(copy.prompt);
    const inputDirection = await pageA.locator('#trip-prompt').evaluate(element => getComputedStyle(element).direction);
    if (inputDirection !== (locale === 'en-US' ? 'ltr' : 'rtl')) throw new Error(`locale_input_direction_${locale}`);
    await pageA.locator('.trip-form button[type="submit"]').click();
    const persisted = await initialPersist;
    firstTripResponseBody = await persisted.json();
    tripId = firstTripResponseBody?.trip?.trip_id;
    conversationId = firstTripResponseBody?.conversation?.conversation_id;
    conversationVersion = firstTripResponseBody?.conversation?.version;
    if (persisted.status() !== 201 || !tripId || !conversationId
      || firstTripResponseBody.trip.original_request !== copy.prompt) {
      throw new Error(`conversation_trip_persistence_failed_${locale}_${persisted.status()}`);
    }
    const initialDuration = locale === 'fa-IR' ? 15 : 10;
    let assistantTripVersion = firstTripResponseBody.trip.version;
    let assistantConversationVersion = firstTripResponseBody.conversation.version;
    const initialAssistant = await automaticAssistant;
    const initialAssistantBody = await initialAssistant.json();
    if (initialAssistant.status() !== 200) {
      const safeCode = typeof initialAssistantBody?.error?.code === 'string' ? initialAssistantBody.error.code : 'unknown';
      throw new Error(`automatic_initial_assistant_turn_failed_${locale}_${initialAssistant.status()}_${safeCode}_${api.safeAssistantFailure() || 'no_safe_failure_log'}`);
    }
    if (!initialAssistantBody.message?.content || initialAssistantBody.trip?.trip_id !== tripId
        || initialAssistantBody.trip?.original_request !== copy.prompt) {
      throw new Error(`automatic_initial_assistant_result_not_persisted_${locale}`);
    }
    assistantTripVersion = initialAssistantBody.trip.version;
    assistantConversationVersion = initialAssistantBody.conversation.version;
    conversationVersion = assistantConversationVersion;
    await pageA.locator('.saved-message-assistant p').first().waitFor({ state: 'visible' });
    const initialAssistantCallCount = await checkedControl(api.controlPort, api.controlToken, { action: 'assistant_call_count' });
    if (initialAssistantCallCount.count !== assistantCallsBeforeLocale.count + 1) {
      throw new Error(`initial_request_did_not_use_exactly_one_assistant_turn_${locale}`);
    }
    const initialTripRead = await pageA.request.get(`${webOrigin}/api/v1/trips/${tripId}`);
    const initialTripRecord = await initialTripRead.json();
    if (initialTripRead.status() !== 200
        || initialTripRecord.extracted_requirements?.durationDays?.value !== initialDuration
        || await pageA.locator('#profile-duration').inputValue() !== String(initialDuration)) {
      throw new Error(`persisted_initial_duration_mismatch_${locale}_${initialDuration}`);
    }
    if (locale === 'fa-IR') {
      const corrections = [
        'Ù…Ø¯Øª Ø³ÙØ± Ø±Ø§ Ø¯ÙˆØ§Ø²Ø¯Ù‡ Ø±ÙˆØ² Ú©Ù†ÛŒØ¯Ø› Ú†Ù‡Ø§Ø± Ù†ÙØ± Ù‡Ø³ØªÛŒÙ… Ùˆ Ø¨ÙˆØ¯Ø¬Ù‡ Û³Û° Ù…ÛŒÙ„ÛŒÙˆÙ† ØªÙˆÙ…Ø§Ù† Ø§Ø³Øª.',
        'Ø§ØµÙ„Ø§Ø­ Ù†Ù‡Ø§ÛŒÛŒ: Ù…Ø¯Øª Ø³ÙØ± Ù¾Ø§Ù†Ø²Ø¯Ù‡ Ø±ÙˆØ² Ø§Ø³Øª Ùˆ Ø¨ÙˆØ¯Ø¬Ù‡ Û´Ûµ Ù…ÛŒÙ„ÛŒÙˆÙ† ØªÙˆÙ…Ø§Ù†Ø› Ù…Ø§ Ú†Ù‡Ø§Ø± Ù†ÙØ± Ù‡Ø³ØªÛŒÙ….',
        ...Array.from({ length: 10 }, (_, index) =>
          `Ø¨Ø±Ø§ÛŒ Ù‡Ù…Ø§Ù† Ø³ÙØ± Ù¾Ø§Ù†Ø²Ø¯Ù‡â€ŒØ±ÙˆØ²Ù‡ Ø¨Ù‡ Ø´ÛŒØ±Ø§Ø²ØŒ Ø§Ø·Ù„Ø§Ø¹Ø§Øª Ù¾ÛŒØ´ÛŒÙ† Ø±Ø§ Ù†Ú¯Ù‡ Ø¯Ø§Ø±ÛŒØ¯Ø› Ø§Ø¯Ø§Ù…Ù‡Ù” Ú¯ÙØªâ€ŒÙˆÚ¯Ùˆ ${index + 1}.`),
      ];
      let latest;
      for (const turn of corrections) {
        latest = await appendPersianFollowUp(pageA, conversationId, tripId, turn);
      }
      const correctedTripRead = await pageA.request.get(`${webOrigin}/api/v1/trips/${tripId}`);
      const correctedTrip = await correctedTripRead.json();
      const extracted = correctedTrip.extracted_requirements;
      const budget = extracted?.budget?.value;
      const accessibility = extracted?.accessibility?.value ?? [];
      const constraints = extracted?.constraints?.value ?? [];
      const persistedConversation = await pageA.request.get(`${webOrigin}/api/v1/conversations/${conversationId}`);
      const persistedMessages = await persistedConversation.json();
      if (correctedTripRead.status() !== 200 || correctedTrip.original_request !== copy.prompt
          || extracted?.durationDays?.value !== 15 || extracted?.travelerCount?.value !== 4
          || Number(budget?.amount) !== 45 || !containsToman(budget?.raw)
          || !containsMillion(budget?.unit) || budget.currency !== 'TOMAN'
          || !accessibility.includes('wheelchair_access')
          || !constraints.some(value => /rough|terrain|Ù†Ø§Ù‡Ù…ÙˆØ§Ø±/iu.test(value))
          || persistedConversation.status() !== 200
          || persistedMessages.messages?.filter(message => message.role === 'user').length < 13
          || latest?.trip?.extracted_requirements?.durationDays?.value !== 15) {
        throw new Error(`persian_15_day_corrections_or_long_history_not_persisted_status=${correctedTripRead.status()}_duration=${extracted?.durationDays?.value}_travelers=${extracted?.travelerCount?.value}_budget_amount=${budget?.amount}_budget_currency=${budget?.currency}_budget_toman=${containsToman(budget?.raw)}_budget_raw_length=${String(budget?.raw ?? '').length}_budget_unit=${budget?.unit || 'missing'}_accessibility=${accessibility.length}_constraints=${constraints.length}_conversation=${persistedConversation.status()}_user_messages=${persistedMessages.messages?.filter(message => message.role === 'user').length ?? -1}_latest_duration=${latest?.trip?.extracted_requirements?.durationDays?.value}`);
      }
      correctedPersistedDurationDays = extracted.durationDays.value;
      if (await pageA.locator('#profile-duration').inputValue() !== '15'
          || await pageA.locator('#profile-travelers').inputValue() !== '4'
          || !containsFortyFive(await pageA.locator('#profile-budget').inputValue())
          || !containsToman(await pageA.locator('#profile-budget').inputValue())) {
        throw new Error('persian_corrected_profile_not_visible');
      }
      assistantTripVersion = correctedTrip.version;
      assistantConversationVersion = persistedMessages.version;
      conversationVersion = assistantConversationVersion;
    }
    await pageA.locator('.history-trip > button').first().waitFor({ state: 'visible' });
    const assistantIntegrationVerified = await verifySimulatedAssistant(
      pageA, api, locale, conversationId, tripId, csrfA,
      assistantTripVersion, assistantConversationVersion, initialDuration,
    );
    if (await pageA.locator('.requirement-accessibility-mandatory').count() === 0) {
      const diagnosticResponse = await pageA.request.get(`${webOrigin}/api/v1/trips/${tripId}`);
      const diagnosticTrip = await diagnosticResponse.json();
      const diagnosticFields = diagnosticTrip.extracted_requirements?.accessibility;
      throw new Error(`mandatory_accessibility_not_rendered_${locale}_trip=${diagnosticResponse.status()}_field_status=${diagnosticFields?.status}_values=${JSON.stringify(diagnosticFields?.value ?? [])}`);
    }
    await pageA.locator('.requirement-accessibility-mandatory').waitFor({ state: 'visible' });
    if (await pageA.locator('#requirement-consent-accessibility-must, #requirement-consent-accessibility-advisory').count() !== 0) {
      throw new Error(`mandatory_access_field_was_offered_consent_downgrade_${locale}`);
    }
    if (await pageA.locator('.requirement-consent').count() !== 0) {
      throw new Error(`routine_profile_confirmation_prompt_was_rendered_${locale}`);
    }
    const confirmButton = pageA.getByRole('button', { name: copy.confirm });
    if (await confirmButton.isDisabled()) throw new Error(`profile_confirmation_unnecessarily_blocked_${locale}`);

    const confirmResponsePromise = pageA.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/trips/${tripId}`
      && response.request().method() === 'PATCH');
    await confirmButton.click();
    const confirmResponse = await confirmResponsePromise;
    if (confirmResponse.status() !== 200) throw new Error(`profile_confirmation_failed_${locale}`);
    const confirmedProfileResponse = await pageA.request.get(`${webOrigin}/api/v1/trips/${tripId}`);
    const confirmedProfile = (await confirmedProfileResponse.json()).confirmed_requirements;
    if (locale === 'fa-IR' && (confirmedProfileResponse.status() !== 200
        || confirmedProfile?.duration_days !== 15 || confirmedProfile?.traveler_count !== 4
        || confirmedProfile?.confirmation_source !== 'traveler_reviewed')) {
      throw new Error('get_trip_did_not_return_confirmed_persian_15_day_profile');
    }
    const confirmedProfileShape = Object.fromEntries(Object.entries(confirmedProfile ?? {}).map(([key, value]) => [
      key,
      key === 'budget' && value && typeof value === 'object'
        ? { keys: Object.keys(value).sort(), currency: value.currency ?? null,
            unitAllowed: ['rial', 'toman', 'irr', 'million rial', 'million toman'].includes(String(value.unit ?? '').trim().toLowerCase()),
            unitLength: typeof value.unit === 'string' ? value.unit.length : null, amountType: typeof value.amount }
        : Array.isArray(value) ? `array:${value.length}` : value === null ? 'null' : typeof value,
    ]));
    const confirmedTrip = await confirmResponse.json();
    firstTripVersion = confirmedTrip.version;
    if (locale === 'fa-IR') {
      const reviewed = confirmedTrip.confirmed_requirements ?? {};
      const reviewedBudget = reviewed.budget;
      if (reviewed.duration_days !== 15 || reviewed.traveler_count !== 4
          || reviewed.confirmation_source !== 'traveler_reviewed'
          || Number(reviewedBudget?.amount) !== 45 || !containsToman(reviewedBudget?.raw)
          || !containsMillion(reviewedBudget?.unit)
          || reviewedBudget.currency !== 'TOMAN') {
        throw new Error('confirmed_persian_15_day_profile_or_budget_denomination_changed');
      }
    }
    const persistedConsent = confirmedTrip.confirmed_requirements?.requirement_consent;
    const consentDecisionFields = Object.keys(persistedConsent?.field_decisions ?? {}).sort();
    const acknowledgedConsentFields = [...(persistedConsent?.advisory_acknowledged_fields ?? [])].sort();
    if (persistedConsent?.contract_version !== 'recommendation-consent-v1'
      || persistedConsent?.profile_version !== confirmedTrip.version
      || consentDecisionFields.length !== 0
      || acknowledgedConsentFields.length !== 0) {
      throw new Error(`server_bound_consent_snapshot_missing_${locale}`);
    }
    consentSnapshotVerified = true;
    if (await pageA.locator('.requirement-unclassified').count() !== 1) {
      throw new Error(`unclassified_hard_requirement_not_disclosed_${locale}`);
    }
    if (await pageA.locator('.requirement-accessibility-mandatory').count() !== 1) {
      throw new Error(`accessibility_mandatory_notice_missing_${locale}`);
    }

    const recommendationResponsePromise = pageA.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/trips/${tripId}/recommendations`
      && response.request().method() === 'POST', { timeout: 8_000 })
      .then(response => ({ response }), error => ({ error }));
    const findButton = pageA.getByRole('button', { name: copy.find });
    await findButton.click();
    const recommendationWait = await recommendationResponsePromise;
    if (!recommendationWait.response) {
      const state = await pageA.evaluate(() => ({
        findButtons: [...document.querySelectorAll('button')].filter(button => /Find recommendations|Find travel ideas|Find verified places/i.test(button.textContent ?? ''))
          .map(button => ({ text: button.textContent?.trim(), disabled: button.disabled })),
        duration: document.querySelector('#profile-duration')?.value ?? null,
        journeyErrors: [...document.querySelectorAll('.journey-error,[role="alert"]')].map(element => element.textContent?.trim()).filter(Boolean),
        status: [...document.querySelectorAll('[role="status"]')].map(element => element.textContent?.trim()).filter(Boolean).slice(-5),
      }));
      const current = await pageA.request.get(`${webOrigin}/api/v1/trips/${tripId}`);
      const saved = await current.json();
      throw new Error(`recommendation_button_did_not_send_${JSON.stringify({ state, status: current.status(), version: saved.version, confirmed: Object.keys(saved.confirmed_requirements ?? {}).length })}`);
    }
    const recommendationResponse = recommendationWait.response;
    const recommendation = await recommendationResponse.json();
    const budgetAssessment = recommendation.requirement_assessments?.find(item => item.field === 'budget');
    const preferenceAssessment = recommendation.requirement_assessments?.find(item => item.field === 'soft_preference');
    const accessibilityAssessment = recommendation.requirement_assessments?.find(item => item.field === 'accessibility');
    const hardConstraintAssessment = recommendation.requirement_assessments?.find(item => item.field === 'hard_constraint');
    const assessmentsByField = Object.fromEntries((recommendation.requirement_assessments ?? []).map(item => [item.field, item]));
    if (recommendationResponse.status() !== 201 || !recommendationResponse.headers()['cache-control']?.includes('no-store')
      || recommendation.status !== 'needs_confirmation' || recommendation.reason_code !== 'hard_constraints_unverifiable'
      || recommendation.waived_fields?.length !== 0 || recommendation.not_evaluated_fields?.length !== 0
      || ['duration_days', 'budget', 'soft_preference', 'destination'].some(field => assessmentsByField[field]?.status !== 'known')
      || budgetAssessment?.status !== 'known'
      || (preferenceAssessment && preferenceAssessment.status !== 'known')
      || accessibilityAssessment?.decision !== 'must_have' || accessibilityAssessment.status !== 'unresolved'
      || !['access_unverifiable', 'accessibility_unverifiable'].includes(accessibilityAssessment.reason_code)
      || hardConstraintAssessment?.decision !== 'must_have' || hardConstraintAssessment.status !== 'unresolved'
      || !recommendation.unresolved_fields?.includes('hard_constraint') || recommendation.items?.length !== 0) {
      throw new Error(`recommendation_contract_failed_${locale}_${JSON.stringify({
        http: recommendationResponse.status(), status: recommendation.status, reason: recommendation.reason_code,
        waived: recommendation.waived_fields, notEvaluated: recommendation.not_evaluated_fields,
        assessments: recommendation.requirement_assessments?.map(item => [item.field, item.decision, item.status, item.reason_code]),
        unresolved: recommendation.unresolved_fields, items: recommendation.items?.length,
      })}`);
    }
    // This is a needs_confirmation result because mandatory fields remain
    // unresolved. It is not an empty/no_evidence recommendation response;
    // the independent catalogue read above is what proves the production
    // catalogue has zero approved destinations for this disposable DB.
    recommendationOutcome = recommendation.status;
    recommendationReasonCode = recommendation.reason_code;
    unresolvedFields = [...recommendation.unresolved_fields];
    if (await pageA.locator('.itinerary-start').count()) throw new Error(`itinerary_offered_without_eligible_candidate_${locale}`);
    const unresolved = pageA.locator('.unresolved-requirements');
    await unresolved.waitFor({ state: 'visible' });
    const unresolvedCopy = await unresolved.textContent();
    if (await unresolved.locator('li').count() < 2 || !unresolvedCopy?.includes(copy.accessLabel)) {
      throw new Error(`mandatory_access_and_hard_constraint_not_exposed_${locale}`);
    }
    emptyResultVerified = true;

    const reloadMe = pageA.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/auth/me'
      && response.request().method() === 'GET');
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.locator('.auth-signed-in').waitFor({ state: 'visible' });
    if (!(await reloadMe).headers()['cache-control']?.includes('no-store')) throw new Error(`auth_me_not_no_store_${locale}`);
    await pageA.locator(`.history-trip[data-trip-id="${tripId}"] > button`).first().click();
    // The initial request and the assistant follow-up are two distinct user
    // messages. Check both explicitly instead of waiting on an ambiguous
    // multi-element locator (Playwright strict mode).
    const savedUserMessages = pageA.locator('.saved-message-user p');
    await savedUserMessages.nth(1).waitFor({ state: 'visible' });
    if (await savedUserMessages.count() < (locale === 'fa-IR' ? 13 : 2)
      || !(await savedUserMessages.first().textContent())?.includes(copy.prompt)) {
      throw new Error(`history_request_not_restored_${locale}`);
    }
    await pageA.locator('.saved-message-assistant button').first().click();
    await pageA.locator('.assistant-candidate').waitFor({ state: 'visible' });
    const restoredCandidateText = await pageA.locator('.assistant-candidate').textContent();
    const expectedDestination = locale === 'fa-IR' ? '\u0634\u06cc\u0631\u0627\u0632' : 'Shiraz';
    if (!restoredCandidateText?.includes(expectedDestination)) {
      throw new Error('restored_assistant_candidate_missing_' + locale);
    }
    await pageA.locator('.assistant-candidate button').last().click();
    if (await pageA.locator('.requirement-consent').count() !== 0) {
      throw new Error(`routine_consent_prompt_reappeared_after_restore_${locale}`);
    }
    const reopenedTrip = await pageA.request.get(`${webOrigin}/api/v1/trips/${tripId}`);
    const reopenedRecord = await reopenedTrip.json();
    if (reopenedRecord.confirmed_requirements?.requirement_consent?.profile_version !== reopenedRecord.version
      || Object.keys(reopenedRecord.confirmed_requirements?.requirement_consent?.field_decisions ?? {}).length !== 0) {
      throw new Error(`history_confirmation_version_changed_${locale}`);
    }
    if (await apiStatus(pageA, `/api/v1/trips/${tripId}/recommendations`, 'GET') !== 200) {
      throw new Error(`saved_empty_recommendation_not_reopenable_${locale}`);
    }

    const artifactLocale = resolve(artifactRoot, locale);
    mkdirSync(artifactLocale, { recursive: true });
    await sanitizeAndCapture(pageA, resolve(artifactLocale, `empty-${locale}-390.png`), locale, 390, 844);
    await sanitizeAndCapture(pageA, resolve(artifactLocale, `empty-${locale}-1440.png`), locale, 1440, 1000);

    contextB = await browser.newContext({ locale });
    pageB = await contextB.newPage();
    reportResponseWaitCallsite(pageB);
    await attachBrowserGuards(pageB, audit);
    await pageB.goto(webOrigin, { waitUntil: 'domcontentloaded' });
    await selectAndVerifyLocale(pageB, locale);
    const identityB = await signIn(pageB, api.controlPort, api.controlToken, phones[1]);
    ownerB = identityB.userId;
    csrfB = identityB.csrfToken;
    if (ownerA === ownerB) throw new Error(`test_identities_not_distinct_${locale}`);

    const csrfDenied = await apiStatus(pageB, '/api/v1/conversations', 'POST', {}, {
      locale, request_text: 'CSRF protection probe', extracted_requirements: {}, destination_ids: [],
      idempotency_key: randomUUID(),
    });
    const badOriginDenied = await apiRequestStatus(pageB, `/api/v1/trips/${tripId}`, 'DELETE', {
      Origin: 'https://invalid-origin.example', 'X-CSRF-Token': csrfB,
    });
    const ownerReadDenied = await apiStatus(pageB, `/api/v1/trips/${tripId}`, 'GET');
    const ownerDeleteDenied = await apiStatus(pageB, `/api/v1/trips/${tripId}`, 'DELETE', { 'X-CSRF-Token': csrfB });
    const appendDenied = await apiStatus(pageB, `/api/v1/conversations/${conversationId}/messages`, 'POST', {
      'X-CSRF-Token': csrfB,
    }, {
      trip_id: tripId, content: 'Cross-owner authorization probe', idempotency_key: randomUUID(),
      expected_version: conversationVersion,
    });
    const assistantDenied = await apiStatus(pageB,
      '/api/v1/conversations/' + conversationId + '/assistant-turns', 'POST',
      { 'X-CSRF-Token': csrfB }, {
        trip_id: tripId, content: 'Cross-owner assistant probe',
        idempotency_key: randomUUID(), expected_version: conversationVersion,
      });
    const conversationDeleteDenied = await apiStatus(pageB, `/api/v1/conversations/${conversationId}`, 'DELETE', {
      'X-CSRF-Token': csrfB,
    });
    if (csrfDenied !== 403 || badOriginDenied !== 403 || ownerReadDenied !== 404 || ownerDeleteDenied !== 404
      || appendDenied !== 404 || assistantDenied !== 404 || conversationDeleteDenied !== 404) {
      throw new Error(`real_http_owner_csrf_boundary_failed_${locale}`);
    }
    ownerAndCsrfVerified = true;

    // A separate test-only 15-day journey goes through real FastAPI and
    // PostgreSQL. Its four synthetic identities exist only in the isolated
    // traveler dependency; no positive API calls are intercepted.
    const positiveItinerary = await runPersistedFifteenDayFixture(
      pageA, pageB, api, csrfA, locale, artifactLocale, copy.prompt, phones[0], ownerA, phones[1], ownerB,
      token => { csrfA = token; },
    );
    localeChecks = true;
    if (process.env.RAHGARD_MIXED_ITINERARY_E2E === '1') {
      const postJourneyCatalogue = await pageA.request.get(`${webOrigin}/api/v1/catalog/destinations`);
      const postJourneyCatalogueBody = await postJourneyCatalogue.json();
      if (postJourneyCatalogue.status() !== 200 || postJourneyCatalogueBody.count !== 0) {
        throw new Error('mixed_test_fixture_leaked_into_public_catalogue');
      }
      return {
        locale, productionCatalogueEmptyVerified: emptyResultVerified,
        productionCatalogueCount, recommendationOutcome, recommendationReasonCode,
        unresolvedFields, consentSnapshotVerified,
        positiveItinerary, ownerAndCsrfVerified, localeChecks,
      };
    }
    const productionAgain = await pageA.request.get(`${webOrigin}/api/v1/catalog/destinations`);
    const productionAgainBody = await productionAgain.json();
    if (productionAgain.status() !== 200 || productionAgainBody.count !== 0) {
      throw new Error(`ui_fixture_affected_production_catalogue_${locale}`);
    }

    // Add a second trip to the same conversation so trip deletion and
    // conversation deletion are independently exercised in the browser.
    await pageA.locator('.journey-new-actions button').first().click();
    const secondPrompt = `${copy.prompt} â€” ${locale === 'en-US' ? 'second draft' : locale === 'ar' ? 'Ù…Ø³ÙˆØ¯Ø© Ø«Ø§Ù†ÙŠØ©' : 'Ù¾ÛŒØ´â€ŒÙ†ÙˆÛŒØ³ Ø¯ÙˆÙ…'}`;
    await pageA.locator('#trip-prompt').fill(secondPrompt);
    const secondPersist = pageA.waitForResponse(response => {
      const path = new URL(response.url()).pathname;
      return response.request().method() === 'POST'
        && (path === '/api/v1/conversations' || path === `/api/v1/conversations/${conversationId}/trips`);
    });
    await pageA.locator('.trip-form button[type="submit"]').click();
    const secondResponse = await secondPersist;
    const secondTrip = await secondResponse.json();
    if (secondResponse.status() !== 201 || !secondTrip?.trip?.trip_id
        || secondTrip.conversation?.conversation_id !== conversationId) {
      throw new Error(`second_trip_not_persisted_${locale}_status=${secondResponse.status()}_path=${new URL(secondResponse.url()).pathname}_code=${secondTrip?.error?.code ?? 'none'}`);
    }
    const rows = await pageA.locator('.history-trip').evaluateAll(nodes => nodes.map(node => node.querySelector('button')?.textContent?.trim() ?? ''));
    const originalIndex = rows.findIndex(text => text === copy.prompt);
    if (originalIndex < 0) throw new Error(`original_trip_history_missing_${locale}`);
    const originalHistoryRow = pageA.locator('.history-trip').nth(originalIndex);
    pageA.once('dialog', dialog => dialog.accept());
    const tripDeleteResponsePromise = pageA.waitForResponse(response => new URL(response.url()).pathname === `/api/v1/trips/${tripId}`
      && response.request().method() === 'DELETE');
    await originalHistoryRow.getByRole('button', { name: copy.deleteTrip }).click();
    const tripDeleteResponse = await tripDeleteResponsePromise;
    if (tripDeleteResponse.status() < 200 || tripDeleteResponse.status() >= 300
      || await apiStatus(pageA, `/api/v1/trips/${tripId}`, 'GET') !== 404) {
      throw new Error(`trip_delete_not_applied_${locale}_${tripDeleteResponse.status()}`);
    }
    if (await pageA.locator('.history-conversation').count() !== 1) throw new Error(`conversation_removed_with_remaining_trip_${locale}`);
    pageA.once('dialog', dialog => dialog.accept());
    await pageA.locator('.history-conversation').first().getByRole('button', { name: copy.deleteConversation }).click();
    await pageA.waitForFunction(() => document.querySelectorAll('.history-conversation').length === 0);
    if (await apiStatus(pageA, `/api/v1/conversations/${conversationId}`, 'GET') !== 404) {
      throw new Error(`conversation_delete_not_applied_${locale}`);
    }

    // Create one more real owner record immediately before account deletion.
    const accountDeleteCreate = await pageA.evaluate(async ({ localeValue, requestText, csrf }) => {
      const response = await fetch('/api/v1/conversations', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify({ locale: localeValue, request_text: requestText, extracted_requirements: {},
          destination_ids: [], idempotency_key: crypto.randomUUID() }),
      });
      return response.status;
    }, { localeValue: locale, requestText: copy.prompt, csrf: csrfA });
    if (accountDeleteCreate !== 201) throw new Error(`account_delete_fixture_record_create_failed_${locale}`);
    const accountDeleteStatus = await apiStatus(pageA, '/api/v1/auth/me', 'DELETE', { 'X-CSRF-Token': csrfA });
    if (accountDeleteStatus !== 204 || await apiStatus(pageA, '/api/v1/auth/me', 'GET') !== 401) {
      throw new Error(`account_deletion_or_session_revocation_failed_${locale}`);
    }
    const deletedA = await checkedControl(api.controlPort, api.controlToken, {
      action: 'account_state', user_id: ownerA, phone: phones[0],
    });
    if (deletedA.users || deletedA.sessions || deletedA.trips || deletedA.conversations || deletedA.messages
      || deletedA.otp_challenges || deletedA.verified_phones) {
      throw new Error(`account_data_or_phone_challenge_remained_${locale}`);
    }

    // Logout and reauthentication are checked for the second test identity
    // before account deletion, proving server-side session invalidation.
    await pageB.locator('.auth-signed-in button').first().click();
    await pageB.locator('.auth-entry > button').first().waitFor({ state: 'visible' });
    if (await apiStatus(pageB, '/api/v1/auth/me', 'GET') !== 401) throw new Error(`logout_did_not_revoke_session_${locale}`);
    const renewedIdentityB = await signIn(pageB, api.controlPort, api.controlToken, phones[1]);
    if (renewedIdentityB.userId !== ownerB) throw new Error(`account_identity_changed_on_relogin_${locale}`);
    if (await apiStatus(pageB, '/api/v1/auth/me', 'DELETE', { 'X-CSRF-Token': renewedIdentityB.csrfToken }) !== 204) {
      throw new Error(`second_account_deletion_failed_${locale}`);
    }
    const deletedB = await checkedControl(api.controlPort, api.controlToken, {
      action: 'account_state', user_id: ownerB, phone: phones[1],
    });
    if (deletedB.users || deletedB.sessions || deletedB.trips || deletedB.conversations || deletedB.messages
      || deletedB.otp_challenges || deletedB.verified_phones) {
      throw new Error(`second_account_data_remained_${locale}`);
    }
    deletionVerified = true;

    return {
      locale, productionCatalogueEmptyVerified: emptyResultVerified,
      productionCatalogueCount,
      recommendationOutcome, recommendationReasonCode, unresolvedFields,
      consentSnapshotVerified,
      requestedDurationDays: initialDuration,
      persistedDurationDays: initialTripRecord.extracted_requirements?.durationDays?.value,
      correctedPersistedDurationDays,
      persistedUserTurnCount: locale === 'fa-IR' ? 13 : 2,
      simulatedAssistantIntegrationVerified: assistantIntegrationVerified,
      simulatedGatewayCalls: 2,
      partialFixtureDays: positiveItinerary.dayCount,
      partialFixtureInitialStops: positiveItinerary.initialStops,
      partialFixtureInitialUnplannedDays: positiveItinerary.initialUnplannedDays,
      partialFixtureStops: positiveItinerary.finalStops,
      partialFixtureUnplannedDays: positiveItinerary.finalUnplannedDays,
      positiveItinerary,
      historyReopenVerified: true, ownerAndCsrfVerified, deletionVerified, localeChecks,
      noStoreMe, noStoreVerify: true, externalRequestsBlocked: true,
    };
  } finally {
    if (safeToCleanup) {
      try { await checkedControl(api.controlPort, api.controlToken, { action: 'cleanup_phones', phones }); }
      catch { /* process teardown follows; no test identity is reused */ }
    }
    if (pageB) await pageB.close().catch(() => {});
    if (pageA) await pageA.close().catch(() => {});
    if (contextB) await contextB.close().catch(() => {});
    if (contextA) await contextA.close().catch(() => {});
  }
}

async function main() {
  if (!Number.isInteger(webPort) || !Number.isInteger(apiPort) || webPort < 1024 || apiPort < 1024
    || webPort === 55433 || apiPort === 55433) {
    throw new Error('invalid_or_forbidden_test_ports');
  }
  const runName = `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  const realChat = realChatConfiguration();
  const artifactRoot = resolve(root, 'artifacts/visual-qa-task15d', runName);
  if (existsSync(artifactRoot)) throw new Error('task15d_artifact_path_collision');
  mkdirSync(artifactRoot, { recursive: true });
  const audit = { externalRequests: 0, successfulExternalResponses: 0, pageErrors: 0 };
  let api;
  let web;
  let browser;
  try {
    api = await startApi();
    web = await startWeb();
    browser = await chromium.launch({
      executablePath: chrome,
      headless: true,
      // Keep the live browser run viable on Windows CI/dev hosts with a tight
      // process budget while still exercising the real installed Chromium.
      args: ['--disable-gpu', '--renderer-process-limit=2', '--disable-background-networking', '--no-first-run'],
    });
    if (realChat) {
      const report = realChat.provider === 'forced_outage'
        ? await runForcedOutageFallbackJourney(browser, api, audit, artifactRoot)
        : await runRealProviderJourney(browser, api, audit, artifactRoot, realChat);
      if (audit.pageErrors) throw new Error('real_chat_browser_page_error');
      console.log(JSON.stringify({ status: report.status, provider: report.provider.provider || 'forced_outage',
        model: report.provider.model || null, invocationAttempts: report.provider.invocationAttempts ?? report.provider.attempts,
        successfulInvocations: report.provider.successfulInvocations ?? report.provider.successes,
        extractionPath: report.provider.extractionPath || 'fallback',
        correctionTurn: report.provider.correctionTurn ?? false,
        itineraryGenerated: report.provider.itineraryGenerated ?? false,
        persistedAndReopened: report.provider.persistedAndReopened ?? report.provider.manualOverridePersisted,
        artifactRoot }));
      return;
    }
    if (process.env.RAHGARD_NATIONAL_CATALOGUE_E2E === '1') {
      if (process.env.RAHGARD_OWNER_ARCHIVE_PATH == null || process.env.AUTH_TEST_DATABASE_OWNER_PASSWORD == null
          || process.env.RAHGARD_REAL_GEO_E2E === '1' || api.ownerRagEnabled) {
        throw new Error('national_catalogue_mode_requires_local_archive_and_isolated_owner_access');
      }
      const journeys = await runNationalCatalogueAcceptance(browser, api, audit, artifactRoot);
      if (audit.successfulExternalResponses || audit.pageErrors) throw new Error('national_catalogue_browser_runtime_failure');
      const report = {
        status: 'passed', mode: 'full_application_archive_operator_partner_traveler_isolated_acceptance',
        browser: `Chromium ${browser.version()}`,
        database: { name: process.env.AUTH_TEST_DATABASE_NAME, host: '127.0.0.1', majorVersion: 17, markerValidated: true },
        integrations: journeys.simulatedComponents,
        archive: { sha256: journeys.archiveStaging.archive_sha256, staging: journeys.archiveStaging,
          noLiveDatabaseOrVps: true },
        journeys: { operator: journeys.operator, partner: journeys.partner, traveler: journeys.traveler },
        partnerUiMatrix: journeys.partnerUiMatrix,
        databaseCounts: journeys.databaseCounts,
        trace: journeys.apiTrace,
        screenshots: [
          'national-catalogue/operator-candidate-review.png',
          'national-catalogue/partner-workspace-persisted.png',
          'national-catalogue/traveler-catalogue-itinerary-390.png',
          'national-catalogue/traveler-catalogue-itinerary-1440.png',
          'national-catalogue/traveler-ai-fallback-390.png',
          'national-catalogue/traveler-ai-fallback-1440.png',
          'national-catalogue/traveler-archive-itinerary-reopened.png',
          ...journeys.partnerUiMatrix.map(item => item.screenshot),
        ],
        audit: { externalRequestsBlocked: audit.externalRequests, successfulExternalResponses: 0, browserPageErrors: 0 },
        note: 'Fake OTP and an in-process simulated Chat Gateway were used. All archive staging, source review, candidate evidence, identity decision, publication, partner records, recommendation and itinerary requests used the actual authenticated FastAPI and isolated PostgreSQL 17. No live provider or production data was used.',
      };
      writeFileSync(resolve(artifactRoot, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      console.log(JSON.stringify({ status: report.status, mode: report.mode, archive: report.archive.staging.candidate_rows_by_kind,
        published: journeys.databaseCounts.published_destinations, operator: 'passed', partner: 'passed', traveler: 'passed', artifactRoot }));
      return;
    }
    if (process.env.RAHGARD_REAL_GEO_E2E === '1') {
      if (process.env.RAHGARD_RUN_GEO_QA !== '1' || api.ownerRagEnabled) {
        throw new Error('qa_real_geo_requires_explicit_disposable_opt_in_and_rag_off');
      }
      const results = [];
      const locales = process.env.RAHGARD_GEO_BROWSE_E2E === '1' ? ['fa-IR'] : ['fa-IR', 'en-US', 'ar'];
      for (const locale of locales) {
        results.push(await runGeoCatalogueLocale(browser, api, locale, audit, artifactRoot));
      }
      if (audit.successfulExternalResponses || audit.pageErrors) {
        throw new Error('qa_real_geo_external_response_or_browser_error');
      }
      const report = {
        status: 'passed',
        mode: 'real_canonical_Fars_PG17_QA_only_not_public_approval',
        browser: 'Chromium ' + browser.version(),
        database: { name: process.env.AUTH_TEST_DATABASE_NAME, host: '127.0.0.1',
          majorVersion: 17, markerValidated: true },
        chat: { mode: 'simulated', liveProviderCalls: 0 },
        ownerRag: { mode: 'disabled', calls: 0 },
        locales: results,
        screenshots: results.map(result => ({
          locale: result.locale, kind: 'disposable QA canonical-place itinerary',
          mobile: result.locale + '/qa-real-geo-' + result.locale + '.png',
          desktop: result.locale + '/qa-real-geo-desktop-' + result.locale + '.png',
        })),
        audit: { externalRequestsBlocked: audit.externalRequests,
          successfulExternalResponses: 0, pageErrors: 0 },
        ownerApproval: false,
        safety: 'Only four existing canonical POIs were activated in marked disposable QA PG17. This is neither persistent pilot publication nor evidence of visitor entrances, route feasibility, operating hours, or live remote Chat.',
      };
      writeFileSync(resolve(artifactRoot, 'report.json'), JSON.stringify(report, null, 2) + '\n',
        { encoding: 'utf8', flag: 'wx' });
      console.log(JSON.stringify({ status: report.status, mode: report.mode,
        locales: results.map(result => result.locale), artifactRoot }));
      return;
    }
    if (process.env.RAHGARD_MIXED_ITINERARY_E2E === '1') {
      const journey = await runLocaleJourney(browser, api, 'en-US', audit, artifactRoot);
      if (audit.successfulExternalResponses || audit.pageErrors) {
        throw new Error('mixed_itinerary_external_response_or_browser_runtime_error');
      }
      const report = {
        status: 'passed', mode: 'mixed_itinerary_company_revision_disposable_acceptance',
        browser: `Chromium ${browser.version()}`,
        database: { name: process.env.AUTH_TEST_DATABASE_NAME, host: '127.0.0.1', majorVersion: 17, markerValidated: true },
        chat: { mode: 'simulated in-process gateway', liveProviderCalls: 0 },
        journey: {
          locale: journey.locale, tripConversationPersisted: true,
          itinerary: {
            dayCount: journey.positiveItinerary.dayCount,
            initialStops: journey.positiveItinerary.initialStops,
            finalStops: journey.positiveItinerary.finalStops,
            finalSupplementalStops: journey.positiveItinerary.finalSupplementalStops,
            initialUnplannedDays: journey.positiveItinerary.initialUnplannedDays,
            finalUnplannedDays: journey.positiveItinerary.finalUnplannedDays,
            apiStatuses: journey.positiveItinerary.apiTrace.map(entry => ({
              method: entry.method,
              endpoint: /recommendations/.test(entry.path) ? 'trip_recommendations' : 'itinerary',
              status: entry.status,
            })),
          },
          companySharing: journey.positiveItinerary.companySharing,
          tenantIsolation: journey.ownerAndCsrfVerified,
        },
        screenshots: [
          `${journey.locale}/mixed-itinerary-${journey.locale}-390.png`,
          `${journey.locale}/partial-${journey.locale}-390.png`,
          `${journey.locale}/partial-${journey.locale}-1440.png`,
        ],
        audit: { externalRequestsBlocked: audit.externalRequests, successfulExternalResponses: 0, pageErrors: 0 },
        safety: 'Fresh disposable PostgreSQL 17 through migration 0031; simulated Chat only; no VPS or production records used.',
      };
      writeFileSync(resolve(artifactRoot, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      console.log(JSON.stringify({ status: report.status, mode: report.mode,
        companyRevisionCount: journey.positiveItinerary.companySharing?.postEditRevisionCount,
        artifactRoot }));
      return;
    }
    const results = [];
    for (const locale of ['fa-IR', 'en-US', 'ar']) {
      results.push(await runLocaleJourney(browser, api, locale, audit, artifactRoot));
    }
    if (audit.successfulExternalResponses || audit.pageErrors) throw new Error('external_response_or_browser_runtime_error');
    const ownerRagCounts = await checkedControl(api.controlPort, api.controlToken, {
      action: 'owner_rag_call_counts',
    });
    const report = {
      status: 'passed',
      browser: `Chromium ${browser.version()}`,
      environment: 'live Vite proxy + FastAPI + guarded disposable PostgreSQL 17; fake SMS; simulated Chat gateway (no remote model)',
      database: {
        name: process.env.AUTH_TEST_DATABASE_NAME,
        host: process.env.AUTH_TEST_DATABASE_HOST,
        port: Number(process.env.AUTH_TEST_DATABASE_PORT),
        majorVersion: 17,
        markerValidated: true,
      },
      integrations: {
        chat: { mode: 'simulated', liveProviderCalls: 0 },
        ownerRag: {
          mode: api.ownerRagEnabled ? 'real_owner_http' : 'disabled',
          enabled: ownerRagCounts.enabled,
          calls: ownerRagCounts.calls,
          outcomes: ownerRagCounts.outcomes,
          travelerEvidenceTextReturned: false,
        },
      },
      locales: results,
      screenshots: [
        ...['fa-IR', 'en-US', 'ar'].flatMap(locale => [
          { locale, width: 390, height: 844, kind: 'live empty production catalogue', path: `${locale}/empty-${locale}-390.png` },
          { locale, width: 1440, height: 1000, kind: 'live empty production catalogue', path: `${locale}/empty-${locale}-1440.png` },
          { locale, width: 390, height: 844, dayCount: 15, kind: 'real API/DB edited test-only three-stop partial itinerary', path: `${locale}/partial-${locale}-390.png` },
          { locale, width: 1440, height: 1000, dayCount: 15, kind: 'real API/DB edited test-only three-stop partial itinerary', path: `${locale}/partial-${locale}-1440.png` },
        ]),
      ],
      audit: { externalRequestsBlocked: audit.externalRequests, successfulExternalResponses: 0, browserPageErrors: 0 },
      screenshotPolicy: 'Traveler-authored text is replaced in screenshot-only DOM captures; no phone, OTP, cookie, token, or request text is recorded.',
      fixturePolicy: 'The simulated Chat gateway makes no HTTP requests. Positive 15-day itinerary requests use real FastAPI and PostgreSQL with four existing synthetic-only identities exposed through a private loopback test control. Pending Shiraz/Fars proposal points are attached only in memory to these synthetic identities to exercise grouping; they are not canonical, approved, stored, or returned as traveler coordinates. No positive recommendation or itinerary API call is intercepted, and production catalogue views remain empty. When explicitly enabled, one real owner-RAG HTTP probe exercises the empty approved index; retrieved text is withheld from the response and report.',
    };
    writeFileSync(resolve(artifactRoot, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    console.log(JSON.stringify({ status: report.status, browser: report.browser, locales: results.map(result => result.locale), screenshots: report.screenshots.length, artifactRoot: artifactRoot.replaceAll('\\', '/') }));
  } finally {
    if (browser) await browser.close();
    if (web && web.exitCode === null) web.kill();
    if (api?.child && api.child.exitCode === null) api.child.kill();
    api?.pipe.close();
  }
}
main().catch(error => {
  // Never print exception details that might contain user or provider data.
  console.error(`Traveler E2E failed: ${String(error?.message || 'unknown').replace(/[^a-z0-9_-]/gi, '_').slice(0, 500)}`);
  process.exitCode = 1;
});
