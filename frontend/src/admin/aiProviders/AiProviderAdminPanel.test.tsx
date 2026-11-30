// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiProviderAdminPanel } from './AiProviderAdminPanel';

let root: Root;
let host: HTMLDivElement;
function json(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }); }
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }

beforeEach(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('AI provider admin panel', () => {
  it('switches an active validated route atomically through the activation API', async () => {
    const profileA = { id: 'p1', name: 'Qwen profile', provider_kind: 'lm_studio', base_url: 'http://127.0.0.1:1234/v1', auth_mode: 'none', enabled: true, capabilities: { chat: { model_id: 'qwen' } }, timeout_seconds: 20, concurrency_limit: 1, version: 1, secret_configured: false };
    const profileB = { ...profileA, id: 'p2', name: 'Second approved route', capabilities: { chat: { model_id: 'second-model' } } };
    const revisions = [
      { revision: 'r1', profile_id: 'p1', profile_name: 'Qwen profile', capability: 'chat', model_id: 'qwen', validation_status: 'valid', validated_at: '2026-11-29T00:00:00Z', active: true },
      { revision: 'r2', profile_id: 'p2', profile_name: 'Second approved route', capability: 'chat', model_id: 'second-model', validation_status: 'valid', validated_at: '2026-11-29T00:00:00Z', active: false },
    ];
    let route = { capability: 'chat', profile_id: 'p1', profile_name: 'Qwen profile', revision: 'r1', model_id: 'qwen', active: true, version: 5 };
    let activationBody: Record<string, unknown> | null = null;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/me')) return Promise.resolve(json({ admin: true, mfa_enrolled: true, step_up_expires_at: '2099-01-01T00:00:00Z', provisioned: true }));
      if (url.endsWith('/profiles')) return Promise.resolve(json({ profiles: [profileA, profileB] }));
      if (url.endsWith('/routes/chat/activate')) {
        activationBody = JSON.parse(String(init?.body));
        route = { ...route, profile_id: 'p2', profile_name: 'Second approved route', revision: 'r2', model_id: 'second-model', version: 6 };
        return Promise.resolve(json(route));
      }
      if (url.endsWith('/routes')) return Promise.resolve(json({ routes: [route] }));
      if (url.endsWith('/revisions')) return Promise.resolve(json({ revisions }));
      if (url.endsWith('/audit')) return Promise.resolve(json({ events: [] }));
      if (url.endsWith('/fallback')) return Promise.resolve(json({ policies: [] }));
      if (url.endsWith('/usage')) return Promise.resolve(json({ usage: [] }));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="en-US" csrfToken="csrf" />); }); await settle();
    const routeCard = host.querySelector<HTMLElement>('#activate-chat')?.closest('.provider-admin-route');
    expect(routeCard?.textContent).toContain('Qwen profile');
    const selector = host.querySelector<HTMLSelectElement>('#activate-chat')!;
    await act(async () => { selector.value = 'r2'; selector.dispatchEvent(new Event('change', { bubbles: true })); });
    const switchButton = [...routeCard!.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Switch active route')!;
    expect(switchButton.disabled).toBe(false);
    await act(async () => { switchButton.click(); }); await settle();
    expect(activationBody).toEqual({ revision: 'r2', expected_version: 5 });
    expect(routeCard?.textContent).toContain('second-model');
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/routes/chat/deactivate'))).toBe(false);
  });

  it('distinguishes an unauthenticated request from an unavailable admin service', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ error: { code: 'unauthenticated' } }, 401));
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="en-US" csrfToken="csrf" />); }); await settle();
    expect(host.textContent).toContain('Sign in with your approved Rahgard account to continue.');
    expect(host.textContent).not.toContain('The administration service could not be reached.');
  });

  it('shows a real localized authorization denial and does not load profile data', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json({ admin: false, mfa_enrolled: false, step_up_expires_at: null, provisioned: true })); vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="fa-IR" csrfToken="csrf" />); }); await settle();
    expect(host.textContent).toContain('مدیریت ارائه‌دهندگان هوش مصنوعی');
    expect(host.textContent).toContain('این حساب مجوز مدیریت ارائه‌دهندگان را ندارد.');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('renders English step-up and empty-profile states from backend data', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith('/me')) return Promise.resolve(json({ admin: true, mfa_enrolled: true, step_up_expires_at: null, provisioned: true }));
      if (url.endsWith('/fallback')) return Promise.resolve(json({ policies: [] }));
      return Promise.resolve(json({ profiles: [], routes: [], revisions: [], events: [], usage: [] }));
    }); vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="en-US" csrfToken="csrf" />); }); await settle();
    expect(host.textContent).toContain('Enter your authenticator code');
    expect(host.querySelector('input[autocomplete="one-time-code"]')).not.toBeNull();
  });

  it('attributes protected usage evidence to the active profile, model, and revision', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith('/me')) return Promise.resolve(json({ admin: true, mfa_enrolled: true, step_up_expires_at: '2099-01-01T00:00:00Z', provisioned: true }));
      if (url.endsWith('/profiles')) return Promise.resolve(json({ profiles: [] }));
      if (url.endsWith('/routes')) return Promise.resolve(json({ routes: [] }));
      if (url.endsWith('/revisions')) return Promise.resolve(json({ revisions: [] }));
      if (url.endsWith('/audit')) return Promise.resolve(json({ events: [] }));
      if (url.endsWith('/fallback')) return Promise.resolve(json({ policies: [] }));
      if (url.endsWith('/usage')) return Promise.resolve(json({ usage: [{
        capability: 'chat', revision_id: '12345678abcd', profile_name: 'Local test route',
        model_id: 'loaded-chat-model', calls: 2, successes: 2, failures: 0,
        latency_ms_avg: 42, period_start: '2026-11-27T10:00:00Z',
      }] }));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="en-US" csrfToken="csrf" />); }); await settle();
    expect(host.textContent).toContain('Local test route');
    expect(host.textContent).toContain('loaded-chat-model');
    expect(host.textContent).toContain('12345678');
    expect(host.textContent).toContain('2/2');
  });

  it('keeps the granted admin and enrollment UI when an optional usage read fails', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith('/me')) return Promise.resolve(json({ admin: true, mfa_enrolled: false, step_up_expires_at: null, provisioned: true }));
      if (url.endsWith('/usage')) return Promise.resolve(json({ error: { code: 'request_failed' } }, 503));
      if (url.endsWith('/fallback')) return Promise.resolve(json({ policies: [] }));
      return Promise.resolve(json({ profiles: [], routes: [], revisions: [], events: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="en-US" csrfToken="csrf" />); }); await settle();
    expect(host.textContent).toContain('Set up two-factor authentication');
    expect(host.textContent).toContain('Some settings could not be loaded. Other sections remain available; please retry.');
    expect(host.textContent).not.toContain('Sign in with the local owner account');
    expect(host.querySelector('button')).not.toBeNull();
  });

  it('renders Arabic RTL admin copy and no configured profile empty state after step-up', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith('/me')) return Promise.resolve(json({ admin: true, mfa_enrolled: true, step_up_expires_at: '2099-01-01T00:00:00Z', provisioned: true }));
      if (url.endsWith('/profiles')) return Promise.resolve(json({ profiles: [] }));
      if (url.endsWith('/routes')) return Promise.resolve(json({ routes: [] }));
      if (url.endsWith('/revisions')) return Promise.resolve(json({ revisions: [] }));
      if (url.endsWith('/audit')) return Promise.resolve(json({ events: [] }));
      if (url.endsWith('/fallback')) return Promise.resolve(json({ policies: [] }));
      return Promise.resolve(json({ usage: [] }));
    }); vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="ar" csrfToken="csrf" />); }); await settle();
    expect(host.querySelector('main')?.getAttribute('dir')).toBe('rtl');
    expect(host.textContent).toContain('لا توجد ملفات إعداد بعد.');
    expect(host.textContent).toContain('المسارات النشطة');
    expect(host.textContent).toContain('البديل متوقف');
    await act(async () => { host.querySelector<HTMLButtonElement>('.provider-admin-heading button')?.click(); });
    const capabilityToggles = [...host.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]')];
    expect(capabilityToggles).toHaveLength(4);
    expect(capabilityToggles[0].disabled).toBe(false);
    expect(capabilityToggles.slice(1).every(toggle => toggle.disabled)).toBe(true);
  });

  it('offers only approved provider endpoints and does not call a provider when selected', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith('/me')) return Promise.resolve(json({ admin: true, mfa_enrolled: true, step_up_expires_at: '2099-01-01T00:00:00Z', provisioned: true }));
      if (url.endsWith('/profiles')) return Promise.resolve(json({ profiles: [] }));
      if (url.endsWith('/routes')) return Promise.resolve(json({ routes: [] }));
      if (url.endsWith('/revisions')) return Promise.resolve(json({ revisions: [] }));
      if (url.endsWith('/audit')) return Promise.resolve(json({ events: [] }));
      if (url.endsWith('/fallback')) return Promise.resolve(json({ policies: [] }));
      return Promise.resolve(json({ usage: [] }));
    }); vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="en-US" csrfToken="csrf" />); }); await settle();
    await act(async () => { host.querySelector<HTMLButtonElement>('.provider-admin-heading button')?.click(); });
    const selects = host.querySelectorAll<HTMLSelectElement>('.provider-admin-form select');
    expect([...selects[0]!.options].map(option => option.value)).toEqual(['hinaa_server', 'gapgpt', 'lm_studio']);
    await act(async () => { selects[0]!.value = 'hinaa_server'; selects[0]!.dispatchEvent(new Event('change', { bubbles: true })); });
    expect((host.querySelector('input[type="url"]') as HTMLInputElement).value).toBe('https://llm.hinaa.ir/v1');
    expect(host.textContent).toContain('Save the profile first');
    expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/test'))).toBe(false);
  });

  it('saves an explicit ordered Chat fallback policy through the protected API', async () => {
    const profile = { id: 'p1', name: 'Local test profile', provider_kind: 'lm_studio', base_url: 'http://127.0.0.1:1234/v1', auth_mode: 'none', enabled: true, capabilities: { chat: { model_id: 'loaded-model' } }, timeout_seconds: 10, concurrency_limit: 1, version: 2, secret_configured: false };
    const revision = { revision: 'rev-chat-1', profile_id: 'p1', profile_name: 'Local test profile', capability: 'chat', model_id: 'loaded-model', validation_status: 'valid', validated_at: '2026-11-11T00:00:00Z', active: false };
    const unavailableRevision = { ...revision, revision: 'rev-chat-pending', validation_status: 'unavailable', validated_at: null };
    let revisionLoads = 0;
    let fallbackPolicy = { capability: 'chat', enabled: false, ordered_revision_ids: [] as string[] };
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/me')) return Promise.resolve(json({ admin: true, mfa_enrolled: true, step_up_expires_at: '2099-01-01T00:00:00Z', provisioned: true }));
      if (url.endsWith('/profiles')) return Promise.resolve(json({ profiles: [profile] }));
      if (url.endsWith('/routes')) return Promise.resolve(json({ routes: [] }));
      if (url.endsWith('/revisions')) { revisionLoads += 1; return Promise.resolve(json({ revisions: [revision, unavailableRevision] })); }
      if (url.endsWith('/audit')) return Promise.resolve(json({ events: [] }));
      if (url.endsWith('/usage')) return Promise.resolve(json({ usage: [] }));
      if (url.endsWith('/test')) return Promise.resolve(json({ success: true, status: 'models_catalog_reachable', latency_ms: 15, capability: 'chat', model_id: 'loaded-model', test_kind: 'discovery', models_catalog_reachable: true, model_selected: true, capability_verified: false, actual_inference_passed: false }));
      if (url.includes('/fallback/') && init?.method === 'PUT') { fallbackPolicy = { ...JSON.parse(String(init.body)), capability: url.split('/').at(-1)! }; return Promise.resolve(json(fallbackPolicy)); }
      if (url.endsWith('/fallback')) return Promise.resolve(json({ policies: [fallbackPolicy] }));
      return Promise.resolve(json({}));
    }); vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="en-US" csrfToken="csrf" />); }); await settle();
    const testButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Check model and capability inventory (non-generative)')!;
    await act(async () => { testButton.click(); }); await settle();
    expect(revisionLoads).toBe(1);
    const fallbackCard = [...host.querySelectorAll<HTMLElement>('.provider-admin-fallback-capability')].find(card => card.textContent?.includes(' chat'))!;
    const switches = fallbackCard.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(switches).toHaveLength(2);
    expect(host.textContent).toContain('Unavailable');
    await act(async () => { switches[0].click(); switches[1].click(); });
    const save = [...fallbackCard.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Save')!;
    await act(async () => { save.click(); }); await settle();
    const putCall = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/fallback/chat') && (call[1] as RequestInit).method === 'PUT')!;
    expect(JSON.parse(String((putCall[1] as RequestInit).body))).toEqual({ enabled: true, ordered_revision_ids: ['rev-chat-1'] });
    expect(((putCall[1] as RequestInit).headers as Record<string, string>)['X-CSRF-Token']).toBe('csrf');

    const refreshedFallbackCard = [...host.querySelectorAll<HTMLElement>('.provider-admin-fallback-capability')].find(card => card.textContent?.includes(' chat'))!;
    const fallbackEnabled = refreshedFallbackCard.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => { fallbackEnabled.click(); });
    const disableSave = [...refreshedFallbackCard.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Save')!;
    await act(async () => { disableSave.click(); }); await settle();
    const putCalls = fetchMock.mock.calls.filter(call => String(call[0]).includes('/fallback/') && (call[1] as RequestInit).method === 'PUT');
    expect(putCalls).toHaveLength(2);
    expect(JSON.parse(String((putCalls[1]![1] as RequestInit).body))).toEqual({ enabled: false, ordered_revision_ids: [] });
  });

  it('separates model discovery from explicit bounded inference and reports green only on real inference success', async () => {
    const profile = { id: 'p-vision', name: 'Local multimodal', provider_kind: 'lm_studio', base_url: 'http://127.0.0.1:1234/v1', auth_mode: 'none', enabled: true, capabilities: { vision: { model_id: 'vision-model' } }, timeout_seconds: 10, concurrency_limit: 1, version: 1, secret_configured: false };
    const support = { chat: 'unknown', vision: 'unknown', embedding: 'unsupported', reranking: 'unknown' };
    let inferenceRuns = 0;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/me')) return Promise.resolve(json({ admin: true, mfa_enrolled: true, step_up_expires_at: '2099-01-01T00:00:00Z', provisioned: true }));
      if (url.endsWith('/profiles')) return Promise.resolve(json({ profiles: [profile] }));
      if (url.endsWith('/routes')) return Promise.resolve(json({ routes: [] }));
      if (url.endsWith('/revisions')) return Promise.resolve(json({ revisions: [] }));
      if (url.endsWith('/audit')) return Promise.resolve(json({ events: [] }));
      if (url.endsWith('/usage')) return Promise.resolve(json({ usage: [] }));
      if (url.endsWith('/fallback')) return Promise.resolve(json({ policies: [] }));
      if (url.endsWith('/discover-models')) return Promise.resolve(json({ models: ['vision-model'], status: 'reachable', capability_support: support }));
      if (url.endsWith('/test')) {
        const body = JSON.parse(String(init?.body));
        const passed = body.test_kind === 'inference' && ++inferenceRuns > 1;
        return Promise.resolve(json({ success: passed, status: body.test_kind === 'inference' ? 'inference_passed' : 'models_catalog_reachable', latency_ms: 30, capability: body.capability, model_id: body.model_id, test_kind: body.test_kind, models_catalog_reachable: true, model_selected: true, capability_verified: passed, actual_inference_passed: passed }));
      }
      return Promise.resolve(json({}));
    }); vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<AiProviderAdminPanel locale="en-US" csrfToken="csrf" />); }); await settle();
    expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/test'))).toBe(false);
    const discoverButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Discover models')!;
    await act(async () => { discoverButton.click(); }); await settle();
    expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/test'))).toBe(false);
    expect(host.textContent).toContain('Run real inference test (max 32 tokens)');
    expect(host.textContent).toContain('No traveler text is sent');
    const inference = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Run real inference test (max 32 tokens)')!;
    await act(async () => { inference.click(); }); await settle();
    const post = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/test'))!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ capability: 'vision', model_id: 'vision-model', test_kind: 'inference', max_output_tokens: 32 });
    expect(host.textContent).toContain('The inference test did not pass.');
    expect(host.querySelector('.provider-admin-inference-ok')).toBeNull();
    expect(fetchMock.mock.calls.filter(call => String(call[0]).endsWith('/profiles')).length).toBeGreaterThan(1);
    await act(async () => { inference.click(); }); await settle();
    expect(host.textContent).toContain('Real inference passed for this model.');
    expect(host.textContent).toContain('Capability verified');
    expect(host.querySelector('.provider-admin-inference-ok')).not.toBeNull();
  });
});
