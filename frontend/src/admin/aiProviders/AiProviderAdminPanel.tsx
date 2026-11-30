import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type { Locale } from '../../i18n/messages';
import {
  providerAdminApi, ProviderAdminApiError, type ActiveRoute, type AdminAuditEvent, type AdminMe,
  type AdminUsage, type ConnectionTest, type ModelDiscovery, type ProviderCapability, type ProviderProfile,
  type ProviderRevision, type FallbackPolicy,
} from './api';
import './aiProviderAdmin.css';

const capabilities: ProviderCapability[] = ['chat', 'vision', 'embedding', 'reranking'];
const words = {
  'fa-IR': { title: 'مدیریت ارائه‌دهندگان هوش مصنوعی', intro: 'تنظیمات این بخش فقط برای مدیر مجاز است و در مسیرهای مسافر نمایش داده نمی‌شود.', loading: 'در حال دریافت…', forbidden: 'این حساب مجوز مدیریت ارائه‌دهندگان را ندارد.', failed: 'ارتباط با پنل مدیریت برقرار نشد.', stepUp: 'برای عملیات حساس، کد یک‌بارمصرف برنامه احراز هویت را وارد کنید.', code: 'کد تأیید', verify: 'تأیید و ادامه', enroll: 'راه‌اندازی احراز هویت دومرحله‌ای', confirmEnroll: 'ثبت کد و فعال‌سازی', noProfiles: 'هنوز نمایه‌ای ثبت نشده است.', profiles: 'نمایه‌ها', add: 'افزودن نمایه', edit: 'ویرایش', name: 'نام نمایه', kind: 'نوع اتصال', local: 'LM Studio محلی', compatible: 'GapGPT', endpoint: 'نشانی پایه API', auth: 'شیوه احراز هویت', none: 'بدون کلید', bearer: 'Bearer', secret: 'کلید API (فقط یک‌بار وارد می‌شود)', keyConfigured: 'کلید در خزانه سرور ثبت شده است', timeout: 'مهلت (ثانیه)', concurrency: 'درخواست هم‌زمان', enabled: 'فعال', caps: 'قابلیت‌ها و مدل‌ها', model: 'شناسه مدل', maxTokens: 'حداکثر توکن', save: 'ذخیره', cancel: 'لغو', discover: 'یافتن مدل‌ها', test: 'آزمون اتصال بدون تولید متن', activate: 'فعال‌سازی', deactivate: 'غیرفعال‌سازی', archive: 'بایگانی', activeRoutes: 'مسیرهای فعال', revisions: 'نسخه‌های تأییدشده', rollback: 'بازگشت به نسخه', audit: 'رویدادهای ممیزی', usage: 'مصرف و زمان پاسخ', fallback: 'مسیر جایگزین به‌صورت پیش‌فرض خاموش است.', unsupported: 'پشتیبانی‌نشده', inactive: 'غیرفعال', noRoute: 'مسیر فعالی تنظیم نشده است.', success: 'عملیات با موفقیت انجام شد.', recovery: 'کدهای بازیابی را اکنون نگه دارید؛ دوباره نمایش داده نمی‌شوند.', closeRecovery: 'متوجه شدم', lmOffline: 'سرور محلی در دسترس نیست یا مدلی بارگذاری نشده است.', status: 'وضعیت', latency: 'زمان پاسخ', revision: 'نسخه', profile: 'نمایه', selectProfile: 'انتخاب نمایه', errorCode: 'خطا', back: 'بازگشت', selectModel: 'مدل را انتخاب کنید', emptyModels: 'مدلی پیدا نشد.', }
  , 'en-US': { title: 'AI provider administration', intro: 'Restricted to authorized administrators. Provider settings are never shown in traveler routes.', loading: 'Loading…', forbidden: 'This account is not authorized to manage providers.', failed: 'The administration service could not be reached.', stepUp: 'Enter your authenticator code for sensitive operations.', code: 'Verification code', verify: 'Verify and continue', enroll: 'Set up two-factor authentication', confirmEnroll: 'Verify and enable', noProfiles: 'No profiles have been added.', profiles: 'Profiles', add: 'Add profile', edit: 'Edit', name: 'Profile name', kind: 'Connection type', local: 'Local LM Studio', compatible: 'GapGPT', endpoint: 'API base URL', auth: 'Authentication', none: 'No key', bearer: 'Bearer', secret: 'API key (entered once)', keyConfigured: 'A key is stored in the server vault', timeout: 'Timeout (seconds)', concurrency: 'Concurrent requests', enabled: 'Enabled', caps: 'Capabilities and models', model: 'Model ID', maxTokens: 'Maximum tokens', save: 'Save', cancel: 'Cancel', discover: 'Discover models', test: 'Test connection (non-generative)', activate: 'Activate', deactivate: 'Deactivate', archive: 'Archive', activeRoutes: 'Active routes', revisions: 'Validated revisions', rollback: 'Roll back to revision', audit: 'Audit events', usage: 'Usage and latency', fallback: 'Fallback is off by default.', unsupported: 'Unsupported', inactive: 'Inactive', noRoute: 'No active route is configured.', success: 'Operation completed.', recovery: 'Save these recovery codes now. They will not be shown again.', closeRecovery: 'Done', lmOffline: 'The local server is unavailable or no model is loaded.', status: 'Status', latency: 'Latency', revision: 'Revision', profile: 'Profile', selectProfile: 'Choose a profile', errorCode: 'Error', back: 'Back', selectModel: 'Select a model', emptyModels: 'No models were found.' }
  , ar: { title: 'إدارة مزوّدي الذكاء الاصطناعي', intro: 'هذه الصفحة للمدير المخوّل فقط، ولا تعرض إعدادات المزوّد للمسافرين.', loading: 'جارٍ التحميل…', forbidden: 'هذا الحساب غير مخوّل لإدارة المزوّدين.', failed: 'تعذّر الوصول إلى خدمة الإدارة.', stepUp: 'أدخل رمز تطبيق المصادقة للعمليات الحساسة.', code: 'رمز التحقق', verify: 'تحقق وتابع', enroll: 'إعداد المصادقة الثنائية', confirmEnroll: 'تحقق وفعّل', noProfiles: 'لا توجد ملفات إعداد بعد.', profiles: 'الملفات', add: 'إضافة ملف', edit: 'تعديل', name: 'اسم الملف', kind: 'نوع الاتصال', local: 'LM Studio محلي', compatible: 'GapGPT', endpoint: 'عنوان API الأساسي', auth: 'المصادقة', none: 'بلا مفتاح', bearer: 'Bearer', secret: 'مفتاح API (يدخل مرة واحدة)', keyConfigured: 'المفتاح محفوظ في خزنة الخادم', timeout: 'المهلة (ثانية)', concurrency: 'الطلبات المتزامنة', enabled: 'مفعّل', caps: 'القدرات والنماذج', model: 'معرّف النموذج', maxTokens: 'الحد الأقصى للرموز', save: 'حفظ', cancel: 'إلغاء', discover: 'اكتشاف النماذج', test: 'اختبار الاتصال دون توليد', activate: 'تفعيل', deactivate: 'إلغاء التفعيل', archive: 'أرشفة', activeRoutes: 'المسارات النشطة', revisions: 'المراجعات المعتمدة', rollback: 'استعادة المراجعة', audit: 'أحداث التدقيق', usage: 'الاستخدام والكمون', fallback: 'التحويل الاحتياطي متوقف افتراضياً.', unsupported: 'غير مدعوم', inactive: 'غير نشط', noRoute: 'لا يوجد مسار نشط.', success: 'اكتملت العملية.', recovery: 'احفظ رموز الاسترداد الآن؛ لن تظهر مرة أخرى.', closeRecovery: 'تم', lmOffline: 'الخادم المحلي غير متاح أو لم يتم تحميل نموذج.', status: 'الحالة', latency: 'الكمون', revision: 'المراجعة', profile: 'الملف', selectProfile: 'اختر ملفاً', back: 'رجوع', selectModel: 'اختر نموذجاً', emptyModels: 'لم يتم العثور على نماذج.' }
} as const;

const supplementalWords: Record<Locale, { useRecovery: string; recoveryCode: string; unsupportedCapability: string; fallbackOrder: string; fallbackEnable: string; fallbackOn: string; fallbackOff: string; revisionPending: string; revisionValid: string; revisionInvalid: string; revisionUnavailable: string }> = {
  'fa-IR': { useRecovery: 'استفاده از کد بازیابی', recoveryCode: 'کد بازیابی یک‌بارمصرف', unsupportedCapability: 'این قابلیت در درگاه فعلی پشتیبانی نمی‌شود.', fallbackOrder: 'ترتیب مسیرهای جایگزین چت (حداکثر ۳ نسخه تأییدشده)', fallbackEnable: 'فعال‌کردن مسیر جایگزین چت؛ انتقال داده فقط پس از انتخاب صریح مدیر', fallbackOn: 'جایگزین چت فعال است', fallbackOff: 'جایگزین چت خاموش است', revisionPending: 'در انتظار اعتبارسنجی', revisionValid: 'اعتبارسنجی‌شده', revisionInvalid: 'نامعتبر', revisionUnavailable: 'آزمون نامتاح' },
  'en-US': { useRecovery: 'Use a recovery code', recoveryCode: 'One-time recovery code', unsupportedCapability: 'This capability is not implemented by the current gateway.', fallbackOrder: 'Fallback policies by capability', fallbackEnable: 'Enable fallback for this capability; data transfer occurs only after explicit administrator configuration', fallbackOn: 'Fallback is enabled', fallbackOff: 'Fallback is disabled', revisionPending: 'Pending validation', revisionValid: 'Validated', revisionInvalid: 'Invalid', revisionUnavailable: 'Unavailable' },
  ar: { useRecovery: 'استخدم رمز استرداد', recoveryCode: 'رمز استرداد يُستخدم مرة واحدة', unsupportedCapability: 'هذه القدرة غير مدعومة في البوابة الحالية.', fallbackOrder: 'ترتيب البدائل للمحادثة (حتى ٣ مراجعات معتمدة)', fallbackEnable: 'تفعيل البديل للمحادثة؛ لا يتم التحويل إلا بإعداد صريح من المدير', fallbackOn: 'البديل للمحادثة مفعّل', fallbackOff: 'البديل للمحادثة متوقف', revisionPending: 'بانتظار التحقق', revisionValid: 'تم التحقق', revisionInvalid: 'غير صالح', revisionUnavailable: 'غير متاح' },
};

const capabilityCopy = {
  'fa-IR': {
    discoverBeforeConfig: 'ابتدا نمایه را ذخیره کنید، سپس فهرست مدل‌ها و قابلیت‌های واقعی سرویس را بررسی کنید.',
    inferenceWarning: 'این آزمون یک درخواست واقعی و محدود با داده آزمایشی ثابت می‌فرستد؛ هیچ متن مسافر ارسال نمی‌شود. حداکثر خروجی ۳۲ توکن است.',
    runInference: 'آزمون واقعی استنتاج (حداکثر ۳۲ توکن)',
    modelsReachable: 'فهرست مدل‌ها در دسترس است؛ این به معنی موفقیت استنتاج نیست.',
    inferencePassed: 'استنتاج واقعی با این مدل موفق بود.',
    modelNotFound: 'مدل انتخاب‌شده در فهرست سرویس پیدا نشد.',
    capabilityVerified: 'قابلیت تأیید شد',
    unsupported: 'سرویس این قابلیت را پشتیبانی نمی‌کند.',
    unknown: 'قابلیت هنوز بررسی نشده است.',
    supported: 'قابلیت پشتیبانی می‌شود',
    unavailable: 'سرویس در دسترس نیست.',
    authenticationFailed: 'احراز هویت سرویس رد شد.',
    inferenceFailed: 'آزمون استنتاج موفق نبود.',
    modelInventoryTest: 'بررسی فهرست مدل و قابلیت (بدون تولید)',
    fallbackTitle: 'ترتیب جایگزین برای قابلیت',
    fallbackDisabled: 'جایگزینی خاموش است',
  },
  'en-US': {
    discoverBeforeConfig: 'Save the profile first, then inspect the provider’s actual model inventory and capability report.',
    inferenceWarning: 'This sends a real, bounded request with a fixed test input. No traveler text is sent; output is limited to 32 tokens.',
    runInference: 'Run real inference test (max 32 tokens)',
    modelsReachable: 'Model inventory is reachable; this does not prove inference works.',
    inferencePassed: 'Real inference passed for this model.',
    modelNotFound: 'The selected model was not found in the provider inventory.',
    capabilityVerified: 'Capability verified',
    unsupported: 'The provider does not support this capability.',
    unknown: 'This capability has not been checked.',
    supported: 'Supported by provider',
    unavailable: 'Provider is unavailable.',
    authenticationFailed: 'Provider authentication was rejected.',
    inferenceFailed: 'The inference test did not pass.',
    modelInventoryTest: 'Check model and capability inventory (non-generative)',
    fallbackTitle: 'Fallback order for capability',
    fallbackDisabled: 'Fallback is disabled',
  },
  ar: {
    discoverBeforeConfig: 'احفظ الملف أولاً، ثم افحص قائمة النماذج والقدرات الفعلية للمزوّد.',
    inferenceWarning: 'يرسل هذا الاختبار طلباً حقيقياً محدوداً بمدخل ثابت للاختبار. لا يُرسل نص المسافر، ويقتصر الخرج على ٣٢ رمزاً.',
    runInference: 'اختبار استدلال حقيقي (حد أقصى ٣٢ رمزاً)',
    modelsReachable: 'قائمة النماذج متاحة؛ وهذا لا يثبت نجاح الاستدلال.',
    inferencePassed: 'نجح الاستدلال الحقيقي لهذا النموذج.',
    modelNotFound: 'لم يُعثر على النموذج المحدد في قائمة المزوّد.',
    capabilityVerified: 'تم التحقق من القدرة',
    unsupported: 'المزوّد لا يدعم هذه القدرة.',
    unknown: 'لم يتم فحص هذه القدرة بعد.',
    supported: 'مدعوم من المزوّد',
    unavailable: 'المزوّد غير متاح.',
    authenticationFailed: 'رفض المزوّد بيانات المصادقة.',
    inferenceFailed: 'لم ينجح اختبار الاستدلال.',
    modelInventoryTest: 'فحص قائمة النماذج والقدرة (دون توليد)',
    fallbackTitle: 'ترتيب البدائل للقدرة',
    fallbackDisabled: 'البديل متوقف',
  },
} as const;

type Props = { locale: Locale; csrfToken: string };
type PanelState = { profiles: ProviderProfile[]; routes: ActiveRoute[]; revisions: ProviderRevision[]; audit: AdminAuditEvent[]; usage: AdminUsage[]; fallbacks: Record<ProviderCapability, FallbackPolicy> };
type ProviderPreset = 'hinaa_server' | 'gapgpt' | 'lm_studio';
type FormState = { id?: string; version?: number; name: string; preset: ProviderPreset; original_base_url?: string; provider_kind: ProviderProfile['provider_kind']; base_url: string; auth_mode: ProviderProfile['auth_mode']; enabled: boolean; timeout_seconds: number; concurrency_limit: number; capabilities: Partial<Record<ProviderCapability, { model_id: string; max_tokens: number }>>; api_key: string };
const emptyFallback = (capability: ProviderCapability): FallbackPolicy => ({ capability, enabled: false, ordered_revision_ids: [] });
const emptyFallbacks = (): Record<ProviderCapability, FallbackPolicy> => Object.fromEntries(capabilities.map(capability => [capability, emptyFallback(capability)])) as Record<ProviderCapability, FallbackPolicy>;
const freshForm = (): FormState => ({ name: '', preset: 'lm_studio', provider_kind: 'lm_studio', base_url: 'http://127.0.0.1:1234/v1', auth_mode: 'none', enabled: true, timeout_seconds: 30, concurrency_limit: 2, capabilities: { chat: { model_id: '', max_tokens: 800 } }, api_key: '' });
const emptyPanel: PanelState = { profiles: [], routes: [], revisions: [], audit: [], usage: [], fallbacks: emptyFallbacks() };

export function AiProviderAdminPanel({ locale, csrfToken }: Props) {
  const copy = { ...words[locale], ...supplementalWords[locale] };
  const capabilityLabels = capabilityCopy[locale];
  const revisionStatusText = (status: ProviderRevision['validation_status']) => status === 'valid' ? copy.revisionValid : status === 'invalid' ? copy.revisionInvalid : status === 'unavailable' ? copy.revisionUnavailable : copy.revisionPending;
  const [me, setMe] = useState<AdminMe | null>(null);
  const [data, setData] = useState<PanelState>(emptyPanel);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [code, setCode] = useState('');
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [enrollment, setEnrollment] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [discovered, setDiscovered] = useState<Record<string, ModelDiscovery>>({});
  const [tests, setTests] = useState<Record<string, ConnectionTest>>({});
  const [fallbackDrafts, setFallbackDrafts] = useState<Record<ProviderCapability, FallbackPolicy>>(emptyFallbacks());

  const reload = useCallback(async () => {
    setBusy(true); setError('');
    try {
      const identity = await providerAdminApi.me(csrfToken);
      setMe(identity);
      if (!identity.admin) { setData(emptyPanel); return; }
      const [profiles, routes, revisions, audit, usage, fallbackResponse] = await Promise.allSettled([
        providerAdminApi.profiles(csrfToken), providerAdminApi.routes(csrfToken), providerAdminApi.revisions(csrfToken), providerAdminApi.audit(csrfToken), providerAdminApi.usage(csrfToken), providerAdminApi.fallbacks(csrfToken),
      ]);
      const fallbacks = emptyFallbacks();
      const fallbackLoaded = fallbackResponse.status === 'fulfilled' && Array.isArray(fallbackResponse.value.policies);
      if (fallbackLoaded) {
        for (const policy of fallbackResponse.value.policies) fallbacks[policy.capability] = policy;
        setFallbackDrafts(fallbacks);
      }
      setData(current => ({
        profiles: profiles.status === 'fulfilled' && Array.isArray(profiles.value.profiles) ? profiles.value.profiles : current.profiles,
        routes: routes.status === 'fulfilled' && Array.isArray(routes.value.routes) ? routes.value.routes : current.routes,
        revisions: revisions.status === 'fulfilled' && Array.isArray(revisions.value.revisions) ? revisions.value.revisions : current.revisions,
        audit: audit.status === 'fulfilled' && Array.isArray(audit.value.events) ? audit.value.events : current.audit,
        usage: usage.status === 'fulfilled' && Array.isArray(usage.value.usage) ? usage.value.usage : current.usage,
        fallbacks: fallbackLoaded ? fallbacks : current.fallbacks,
      }));
      if (profiles.status === 'rejected' || !Array.isArray(profiles.value.profiles)
          || routes.status === 'rejected' || !Array.isArray(routes.value.routes)
          || revisions.status === 'rejected' || !Array.isArray(revisions.value.revisions)
          || audit.status === 'rejected' || !Array.isArray(audit.value.events)
          || usage.status === 'rejected' || !Array.isArray(usage.value.usage) || !fallbackLoaded) {
        setError('partial');
      }
    } catch (caught) {
      setMe(null); setData(emptyPanel);
      setError(caught instanceof ProviderAdminApiError && caught.status === 403 ? 'forbidden' : caught instanceof ProviderAdminApiError && caught.status === 401 ? 'unauthenticated' : 'failed');
    } finally { setBusy(false); }
  }, [csrfToken]);

  useEffect(() => { void reload(); }, [reload]);

  const submitStepUp = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('');
    try { await (recoveryMode ? providerAdminApi.recoveryStepUp(csrfToken, code) : providerAdminApi.stepUp(csrfToken, code)); setCode(''); setRecoveryMode(false); setNotice(copy.success); await reload(); }
    catch { setError(copy.failed); } finally { setBusy(false); }
  };
  const submitEnrollment = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('');
    try {
      const result = await providerAdminApi.verifyMfa(csrfToken, code);
      setRecoveryCodes(result.recovery_codes ?? []); setEnrollment(null); setCode(''); setNotice(copy.success); await reload();
    } catch { setError(copy.failed); } finally { setBusy(false); }
  };
  const saveProfile = async (event: FormEvent) => {
    event.preventDefault(); if (!form) return; setBusy(true); setError(''); setNotice('');
    try {
      const { id, version, api_key } = form;
      const profileInput = {
        name: form.name, provider_kind: form.provider_kind, base_url: form.base_url,
        auth_mode: form.auth_mode, enabled: form.enabled, timeout_seconds: form.timeout_seconds,
        concurrency_limit: form.concurrency_limit, capabilities: form.capabilities,
      };
      if (id && version !== undefined) await providerAdminApi.updateProfile(csrfToken, id, { ...profileInput, ...(api_key ? { api_key } : {}), expected_version: version });
      else await providerAdminApi.createProfile(csrfToken, { ...profileInput, ...(api_key ? { api_key } : {}) });
      if (id) {
        setDiscovered(current => { const next = { ...current }; delete next[id]; return next; });
        // Tests belong to an immutable revision; editing a profile invalidates cached UI results.
        setTests(current => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(`${id}:`))));
      }
      setForm(null); setNotice(copy.success); await reload();
    } catch { setError(copy.failed); } finally { setBusy(false); }
  };
  const formCapabilitySupport = (capability: ProviderCapability): 'supported' | 'unsupported' | 'unknown' => {
    if (!form?.id) return capability === 'chat' ? 'supported' : 'unknown';
    return discovered[form.id]?.capability_support[capability] ?? 'unknown';
  };
  const changeCapability = (capability: ProviderCapability, checked: boolean) => {
    if (formCapabilitySupport(capability) !== 'supported' && !form?.capabilities[capability]) return;
    setForm(current => {
    if (!current) return current;
    const next = { ...current.capabilities };
    if (checked) next[capability] ??= { model_id: '', max_tokens: 800 };
    else delete next[capability];
    return { ...current, capabilities: next };
    });
  };
  const patchBinding = (capability: ProviderCapability, field: 'model_id' | 'max_tokens', value: string) => setForm(current => current ? ({ ...current, capabilities: { ...current.capabilities, [capability]: { ...current.capabilities[capability], model_id: current.capabilities[capability]?.model_id ?? '', max_tokens: current.capabilities[capability]?.max_tokens ?? 800, [field]: field === 'max_tokens' ? Number(value) : value } } }) : current);
  const presetFor = (profile: ProviderProfile): ProviderPreset => profile.provider_kind === 'lm_studio' ? 'lm_studio' : profile.base_url === 'https://llm.hinaa.ir/v1' ? 'hinaa_server' : 'gapgpt';
  const startEdit = (profile: ProviderProfile) => setForm({ id: profile.id, version: profile.version, name: profile.name, preset: presetFor(profile), original_base_url: profile.base_url, provider_kind: profile.provider_kind, base_url: profile.base_url, auth_mode: profile.auth_mode, enabled: profile.enabled, timeout_seconds: profile.timeout_seconds, concurrency_limit: profile.concurrency_limit, capabilities: Object.fromEntries(Object.entries(profile.capabilities).map(([key, binding]) => [key, { model_id: binding?.model_id ?? '', max_tokens: binding?.max_tokens ?? 800 }])) as FormState['capabilities'], api_key: '' });
  const mutate = async (action: () => Promise<unknown>) => { setBusy(true); setError(''); setNotice(''); try { await action(); setNotice(copy.success); await reload(); } catch { setError(copy.failed); } finally { setBusy(false); } };
  const toggleFallbackRevision = (capability: ProviderCapability, revisionId: string, checked: boolean) => setFallbackDrafts(current => {
    const currentPolicy = current[capability];
    const selected = currentPolicy.ordered_revision_ids.filter(value => value !== revisionId);
    if (checked && selected.length < 3) selected.push(revisionId);
    return { ...current, [capability]: { capability, enabled: currentPolicy.enabled && selected.length > 0, ordered_revision_ids: selected } };
  });
  const moveFallbackRevision = (capability: ProviderCapability, revisionId: string, offset: -1 | 1) => setFallbackDrafts(current => {
    const currentPolicy = current[capability];
    const order = [...currentPolicy.ordered_revision_ids]; const index = order.indexOf(revisionId); const target = index + offset;
    if (index < 0 || target < 0 || target >= order.length) return current;
    [order[index], order[target]] = [order[target], order[index]];
    return { ...current, [capability]: { ...currentPolicy, ordered_revision_ids: order } };
  });
  const saveFallback = async (capability: ProviderCapability) => {
    setBusy(true); setError(''); setNotice('');
    try { const saved = await providerAdminApi.saveFallback(csrfToken, { ...fallbackDrafts[capability], ordered_revision_ids: fallbackDrafts[capability].enabled ? fallbackDrafts[capability].ordered_revision_ids.slice(0, 3) : [] }); setFallbackDrafts(current => ({ ...current, [capability]: saved })); setNotice(copy.success); await reload(); }
    catch { setError(copy.failed); } finally { setBusy(false); }
  };
  const routeByCapability = useMemo(() => Object.fromEntries(data.routes.map(route => [route.capability, route])) as Partial<Record<ProviderCapability, ActiveRoute>>, [data.routes]);
  const validatedRevisions = (capability: ProviderCapability) => data.revisions.filter(revision => revision.capability === capability && revision.validation_status === 'valid' && data.profiles.some(profile => profile.id === revision.profile_id && profile.enabled));
  const capabilityTestStatus = (result: ConnectionTest) => result.actual_inference_passed ? capabilityLabels.inferencePassed : result.status === 'model_not_found' ? capabilityLabels.modelNotFound : result.status === 'unsupported' ? capabilityLabels.unsupported : result.status === 'authentication_failed' ? capabilityLabels.authenticationFailed : result.status === 'unavailable' ? capabilityLabels.unavailable : result.test_kind === 'inference' ? capabilityLabels.inferenceFailed : capabilityLabels.modelsReachable;
  const routeStatusText = (state?: AdminMe['chat_route_state']) => {
    if (state === 'fallback_configured') {
      return locale === 'fa-IR'
        ? '\u0645\u0633\u06cc\u0631 \u062c\u0627\u06cc\u06af\u0632\u06cc\u0646 \u062a\u0623\u06cc\u06cc\u062f\u0634\u062f\u0647 \u062f\u0631 \u062d\u0627\u0644 \u062e\u062f\u0645\u062a \u0627\u0633\u062a'
        : locale === 'ar'
          ? '\u064a\u062e\u062f\u0645 \u0627\u0644\u0645\u0633\u0627\u0631 \u0627\u0644\u0628\u062f\u064a\u0644 \u0627\u0644\u0645\u0639\u062a\u0645\u062f \u0627\u0644\u0637\u0644\u0628\u0627\u062a'
          : 'An explicitly approved fallback route is serving requests';
    }
    const labels = {
      'fa-IR': { configured: 'مسیر انتخاب‌شده آماده است', unavailable: 'ارائه‌دهندهٔ فعال در دسترس نیست', disabled: 'استنتاج غیرفعال است', not_configured: 'هنوز ارائه‌دهنده‌ای تنظیم نشده', not_validated: 'نمایه ثبت شده اما اعتبارسنجی نشده', ready_to_activate: 'نسخهٔ اعتبارسنجی‌شده آماده فعال‌سازی است' },
      'en-US': { configured: 'The selected route is ready', fallback_configured: 'An explicitly approved fallback route is serving requests', unavailable: 'The active provider is unavailable', disabled: 'Inference is disabled', not_configured: 'No provider is configured yet', not_validated: 'A profile exists but is not validated', ready_to_activate: 'A validated revision is ready to activate' },
      ar: { configured: 'المسار المحدد جاهز', unavailable: 'المزوّد النشط غير متاح', disabled: 'الاستدلال متوقف', not_configured: 'لم تتم تهيئة مزوّد بعد', not_validated: 'يوجد ملف إعداد لكنه غير معتمد', ready_to_activate: 'مراجعة معتمدة جاهزة للتفعيل' },
    }[locale];
    return labels[state ?? 'disabled'];
  };
  const modeText = me?.inference_mode === 'managed'
    ? (locale === 'fa-IR' ? 'مسیر مدیریت‌شدهٔ سرور' : locale === 'ar' ? 'مسار الخادم المُدار' : 'Managed server provider')
    : me?.inference_mode === 'server'
      ? (locale === 'fa-IR' ? 'مسیر فعلی سرور' : locale === 'ar' ? 'مسار الخادم الحالي' : 'Existing server route')
      : (locale === 'fa-IR' ? 'بدون مسیر استنتاج' : locale === 'ar' ? 'لا يوجد مسار استدلال' : 'No inference route');
  const discover = async (profileId: string) => {
    setBusy(true); setError('');
    try { const result = await providerAdminApi.discoverModels(csrfToken, profileId); setDiscovered(current => ({ ...current, [profileId]: result })); }
    catch { setDiscovered(current => ({ ...current, [profileId]: { models: [], status: 'unavailable', capability_support: { chat: 'unknown', vision: 'unknown', embedding: 'unknown', reranking: 'unknown' } } })); setError(copy.failed); }
    finally { setBusy(false); }
  };
  const runCapabilityTest = async (profile: ProviderProfile, capability: ProviderCapability, testKind: 'discovery' | 'inference') => {
    const modelId = profile.capabilities[capability]?.model_id;
    if (!modelId) return;
    setBusy(true); setError('');
    try {
      const result = testKind === 'inference'
        ? await providerAdminApi.testInference(csrfToken, profile.id, capability, modelId, 32)
        : await providerAdminApi.testConnection(csrfToken, profile.id, capability, modelId);
      setTests(current => ({ ...current, [`${profile.id}:${capability}:${testKind}`]: result }));
      if (testKind === 'inference') await reload();
    } catch {
      setTests(current => ({ ...current, [`${profile.id}:${capability}:${testKind}`]: {
        success: false, status: 'unavailable', latency_ms: null, capability, model_id: modelId,
        test_kind: testKind, models_catalog_reachable: false, model_selected: false,
        capability_verified: false, actual_inference_passed: false,
      } }));
      setError(copy.failed);
    } finally { setBusy(false); }
  };

  if (busy && !me) return <main className="provider-admin" dir={locale === 'en-US' ? 'ltr' : 'rtl'}><p role="status">{copy.loading}</p></main>;
  if (error === 'unauthenticated') return <main className="provider-admin" dir={locale === 'en-US' ? 'ltr' : 'rtl'}><h1>{copy.title}</h1><p role="status">{locale === 'en-US' ? 'Sign in with your approved Rahgard account to continue.' : locale === 'fa-IR' ? '\u0628\u0627 \u062d\u0633\u0627\u0628 \u062a\u0623\u06cc\u06cc\u062f\u0634\u062f\u0647\u200c\u06cc \u0631\u0647\u06af\u0631\u062f \u0648\u0627\u0631\u062f \u0634\u0648\u06cc\u062f.' : '\u0633\u062c\u0651\u0644 \u0627\u0644\u062f\u062e\u0648\u0644 \u0628\u062d\u0633\u0627\u0628 \u0631\u0647\u06af\u0631\u062f \u0627\u0644\u0645\u0639\u062a\u0645\u062f \u0644\u0644\u0645\u062a\u0627\u0628\u0639\u0629.'}</p></main>;
  if (error === 'forbidden' || (me && !me.admin)) return <main className="provider-admin" dir={locale === 'en-US' ? 'ltr' : 'rtl'}><h1>{copy.title}</h1><p role="alert">{copy.forbidden}</p></main>;
  return <main className="provider-admin" dir={locale === 'en-US' ? 'ltr' : 'rtl'}>
      <header><h1>{copy.title}</h1><p>{copy.intro}</p></header>
      {me && <section className="provider-admin-card" aria-live="polite"><h2>{copy.status}</h2><p>{modeText} · {routeStatusText(me.chat_route_state)}{me.active_chat_model ? ` · ${me.active_chat_model}` : ''}</p></section>}
    {error && <p className="provider-admin-error" role="alert">{error === 'forbidden' ? copy.forbidden : error === 'partial' ? (locale === 'fa-IR' ? 'بخشی از تنظیمات دریافت نشد؛ بخش‌های دیگر در دسترس‌اند. دوباره تلاش کنید.' : locale === 'ar' ? 'تعذّر تحميل بعض الإعدادات؛ الأقسام الأخرى متاحة. حاول مرة أخرى.' : 'Some settings could not be loaded. Other sections remain available; please retry.') : copy.failed}</p>}
    {notice && <p className="provider-admin-notice" role="status">{notice}</p>}
    {recoveryCodes.length > 0 && <section className="provider-admin-card" role="alert"><h2>{copy.recovery}</h2><ul>{recoveryCodes.map(value => <li key={value}><code>{value}</code></li>)}</ul><button type="button" onClick={() => setRecoveryCodes([])}>{copy.closeRecovery}</button></section>}
    {me && !me.mfa_enrolled && <section className="provider-admin-card"><h2>{copy.enroll}</h2>{!enrollment ? <button type="button" disabled={busy} onClick={() => void providerAdminApi.enrollMfa(csrfToken).then(setEnrollment).catch(() => setError(copy.failed))}>{copy.enroll}</button> : <><p><code>{enrollment.secret}</code></p><p><a href={enrollment.otpauth_uri}>{enrollment.otpauth_uri}</a></p><form onSubmit={event => void submitEnrollment(event)}><label>{copy.code}<input autoComplete="one-time-code" inputMode="numeric" value={code} onChange={event => setCode(event.target.value)} required /></label><button disabled={busy}>{copy.confirmEnroll}</button></form></>}</section>}
    {me?.mfa_enrolled && !me.step_up_expires_at && <section className="provider-admin-card"><form onSubmit={event => void submitStepUp(event)}><p>{copy.stepUp}</p><button type="button" onClick={() => { setRecoveryMode(value => !value); setCode(''); }}>{recoveryMode ? copy.verify : copy.useRecovery}</button><label>{recoveryMode ? copy.recoveryCode : copy.code}<input autoComplete={recoveryMode ? 'off' : 'one-time-code'} inputMode={recoveryMode ? 'text' : 'numeric'} value={code} onChange={event => setCode(event.target.value)} required /></label><button disabled={busy}>{copy.verify}</button></form></section>}
    {me?.step_up_expires_at && <>
      <section className="provider-admin-card"><div className="provider-admin-heading"><h2>{copy.profiles}</h2><button type="button" onClick={() => setForm(freshForm())}>{copy.add}</button></div>
        {data.profiles.length === 0 ? <p>{copy.noProfiles}</p> : data.profiles.map(profile => <article className="provider-admin-profile" key={profile.id}>
          <div><strong>{profile.name}</strong><span>{profile.provider_kind} · v{profile.version}</span><span>{profile.secret_configured ? copy.keyConfigured : copy.none}</span></div>
          <div className="provider-admin-actions"><button type="button" onClick={() => startEdit(profile)}>{copy.edit}</button><button type="button" disabled={busy} onClick={() => void mutate(() => providerAdminApi.archiveProfile(csrfToken, profile.id))}>{copy.archive}</button><button type="button" disabled={busy} onClick={() => void discover(profile.id)}>{copy.discover}</button></div>
          {discovered[profile.id] && <section className="provider-admin-discovery" aria-live="polite"><p>{discovered[profile.id].status === 'reachable' ? capabilityLabels.modelsReachable : capabilityLabels.unknown}</p><p>{discovered[profile.id].models.length ? discovered[profile.id].models.join(', ') : copy.emptyModels}</p><ul>{capabilities.map(capability => <li key={capability}>{capability}: {capabilityLabels[discovered[profile.id].capability_support[capability]]}</li>)}</ul></section>}
          {capabilities.filter(capability => profile.capabilities[capability]).map(capability => {
            const discoveryResult = tests[profile.id + ':' + capability + ':discovery'];
            const inferenceResult = tests[profile.id + ':' + capability + ':inference'];
            const support = discovered[profile.id]?.capability_support[capability] ?? 'unknown';
            // Inventory support is advisory. A successful bounded inference on the current
            // immutable revision provides stronger evidence than the catalog's 'unknown'.
            const latestRevisionId = data.revisions.find(revision => revision.profile_id === profile.id)?.revision;
            const validatedCurrent = data.revisions.find(revision =>
              revision.revision === latestRevisionId && revision.capability === capability
              && revision.model_id === profile.capabilities[capability]?.model_id
            )?.validation_status === 'valid';
            const verified = inferenceResult?.actual_inference_passed === true || validatedCurrent;
            return <div className="provider-admin-test" key={capability}>
              <strong>{capability}: {profile.capabilities[capability]?.model_id}</strong><span>{verified ? capabilityLabels.capabilityVerified : capabilityLabels[support]}</span>
              <button type="button" disabled={busy} onClick={() => void runCapabilityTest(profile, capability, 'discovery')}>{capabilityLabels.modelInventoryTest}</button>
              {discoveryResult && <span role="status">{capabilityTestStatus(discoveryResult)}{discoveryResult.latency_ms !== null && ' · ' + discoveryResult.latency_ms + ' ms'}</span>}
              {support !== 'unsupported' && <div className="provider-admin-inference"><p>{capabilityLabels.inferenceWarning}</p><button type="button" disabled={busy} onClick={() => void runCapabilityTest(profile, capability, 'inference')}>{capabilityLabels.runInference}</button>{inferenceResult && <span role="status" className={inferenceResult.actual_inference_passed ? 'provider-admin-inference-ok' : undefined}>{capabilityTestStatus(inferenceResult)}{inferenceResult.latency_ms !== null && ' · ' + inferenceResult.latency_ms + ' ms'}</span>}</div>}
            </div>;
          })}
        </article>)}
        {form && <form className="provider-admin-form" onSubmit={event => void saveProfile(event)}>
          <h3>{form.id ? copy.edit : copy.add}</h3>
          <label>{copy.name}<input required maxLength={80} value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></label>
          <label>{copy.kind}<select value={form.preset} onChange={event => { const preset = event.target.value as ProviderPreset; const remote = preset !== 'lm_studio'; setForm({ ...form, preset, provider_kind: remote ? 'openai_compatible' : 'lm_studio', base_url: preset === 'hinaa_server' ? 'https://llm.hinaa.ir/v1' : preset === 'gapgpt' ? 'https://api.gapgpt.app/v1' : 'http://127.0.0.1:1234/v1', auth_mode: remote ? 'bearer' : 'none', api_key: '' }); }}><option value="hinaa_server">{locale === 'fa-IR' ? 'مدل سرور هینا' : locale === 'ar' ? 'مزود خادم هينا' : 'Hinaa server provider'}</option><option value="gapgpt">GapGPT</option><option value="lm_studio">{copy.local}</option></select></label>
          <label>{copy.endpoint}<input type="url" required readOnly value={form.base_url} /></label>
          {form.preset === 'lm_studio' && <p>{locale === 'fa-IR' ? 'نشانی loopback به ماشینی اشاره دارد که API رهگرد روی آن اجرا می‌شود؛ این نشانی به لپ‌تاپ شما اشاره نمی‌کند.' : locale === 'ar' ? 'يشير عنوان loopback إلى الجهاز الذي يعمل عليه API رهگرد، وليس إلى حاسوبك المحمول تلقائياً.' : 'Loopback addresses refer to the machine running the Rahgard API, not automatically to your laptop.'}</p>}
          {form.auth_mode === 'bearer' && <label>{copy.secret}<input type="password" autoComplete="new-password" required={!form.id || form.base_url !== form.original_base_url} value={form.api_key} onChange={event => setForm({ ...form, api_key: event.target.value })} /></label>}
          <label>{copy.timeout}<input type="number" min={1} max={60} value={form.timeout_seconds} onChange={event => setForm({ ...form, timeout_seconds: Number(event.target.value) })} /></label>
          <label>{copy.concurrency}<input type="number" min={1} max={10} value={form.concurrency_limit} onChange={event => setForm({ ...form, concurrency_limit: Number(event.target.value) })} /></label>
          <p>{capabilityLabels.discoverBeforeConfig}</p>
          <fieldset><legend>{copy.caps}</legend>{capabilities.map(capability => {
            const support = formCapabilitySupport(capability); const configured = Boolean(form.capabilities[capability]); const canSelect = support === 'supported' || configured;
            const models = form.id ? discovered[form.id]?.models ?? [] : []; const modelListId = 'models-' + (form.id ?? 'new') + '-' + capability;
            return <div className="provider-admin-capability-row" key={capability}>
              <label><input type="checkbox" checked={configured} disabled={!canSelect} onChange={event => changeCapability(capability, event.target.checked)} />{capability}<small>{capabilityLabels[support]}</small></label>
              {configured && <><input aria-label={capability + ' ' + copy.model} required maxLength={160} list={modelListId} placeholder={copy.model} value={form.capabilities[capability]?.model_id ?? ''} onChange={event => patchBinding(capability, 'model_id', event.target.value)} /><datalist id={modelListId}>{models.map(model => <option key={model} value={model} />)}</datalist>{(capability === 'chat' || capability === 'vision') && <input aria-label={capability + ' ' + copy.maxTokens} type="number" min={1} max={4096} value={form.capabilities[capability]?.max_tokens ?? 800} onChange={event => patchBinding(capability, 'max_tokens', event.target.value)} />}</>}
            </div>;
          })}</fieldset>
          <div className="provider-admin-actions"><button disabled={busy}>{copy.save}</button><button type="button" onClick={() => setForm(null)}>{copy.cancel}</button></div>
        </form>}
      </section>
      <section className="provider-admin-card"><h2>{copy.activeRoutes}</h2>{capabilities.map(capability => {
        const route = routeByCapability[capability]; const selectable = data.revisions.filter(item => item.capability === capability && item.validation_status === 'valid' && data.profiles.some(profile => profile.id === item.profile_id && profile.enabled));
        return <div className="provider-admin-route" key={capability}><strong>{capability}</strong>{route?.active ? <span>{route.profile_name} · {route.model_id} · {copy.revision} {route.revision}</span> : <span>{capabilityLabels.unknown} · {copy.noRoute}</span>}
          <select disabled={!selectable.some(item => item.revision !== route?.revision)} aria-label={capability + ' ' + copy.selectProfile} id={'activate-' + capability} defaultValue=""><option value="">{copy.selectProfile}</option>{selectable.map(revision => <option key={revision.revision} value={revision.revision} disabled={revision.revision === route?.revision}>{revision.profile_name} · {revision.model_id}</option>)}</select><button type="button" disabled={busy || !selectable.some(item => item.revision !== route?.revision)} onClick={() => { const select = document.getElementById('activate-' + capability) as HTMLSelectElement; const revision = selectable.find(item => item.revision === select.value); if (revision && revision.revision !== route?.revision) void mutate(() => providerAdminApi.activate(csrfToken, capability, revision.revision, route?.version ?? 0)); else setError(copy.failed); }}>{route?.active ? (locale === 'fa-IR' ? 'تغییر مسیر فعال' : locale === 'ar' ? 'تغيير المسار النشط' : 'Switch active route') : copy.activate}</button>{route?.active && <button type="button" disabled={busy} onClick={() => void mutate(() => providerAdminApi.deactivate(csrfToken, capability, route.version))}>{copy.deactivate}</button>}
        </div>;
      })}</section>
      <section className="provider-admin-card"><h2>{copy.fallbackOrder}</h2>{capabilities.map(capability => {
        const policy = fallbackDrafts[capability]; const candidates = validatedRevisions(capability);
        return <div className="provider-admin-fallback-capability" key={capability}><h3>{capabilityLabels.fallbackTitle} {capability}</h3><p>{policy.enabled ? copy.fallbackOn : capabilityLabels.fallbackDisabled}</p>
          <label><input type="checkbox" checked={policy.enabled} disabled={busy || candidates.length === 0} onChange={event => setFallbackDrafts(current => ({ ...current, [capability]: { ...current[capability], enabled: event.target.checked, ordered_revision_ids: event.target.checked ? current[capability].ordered_revision_ids : [] } }))} />{copy.fallbackEnable}</label>
          {candidates.map(revision => <label className="provider-admin-fallback-choice" key={revision.revision}><input type="checkbox" checked={policy.ordered_revision_ids.includes(revision.revision)} disabled={busy || (!policy.ordered_revision_ids.includes(revision.revision) && policy.ordered_revision_ids.length >= 3)} onChange={event => toggleFallbackRevision(capability, revision.revision, event.target.checked)} /><span>{revision.profile_name} · {revision.model_id} · {revision.revision}</span>
            {policy.ordered_revision_ids.includes(revision.revision) && <span className="provider-admin-order-controls"><span>{policy.ordered_revision_ids.indexOf(revision.revision) + 1}</span><button type="button" disabled={busy || policy.ordered_revision_ids.indexOf(revision.revision) === 0} onClick={() => moveFallbackRevision(capability, revision.revision, -1)} aria-label={'Move ' + revision.profile_name + ' fallback earlier'}>↑</button><button type="button" disabled={busy || policy.ordered_revision_ids.indexOf(revision.revision) === policy.ordered_revision_ids.length - 1} onClick={() => moveFallbackRevision(capability, revision.revision, 1)} aria-label={'Move ' + revision.profile_name + ' fallback later'}>↓</button></span>}
          </label>)}
          <button type="button" disabled={busy || (policy.enabled && policy.ordered_revision_ids.length === 0)} onClick={() => void saveFallback(capability)}>{copy.save}</button>
        </div>;
      })}</section>
      <section className="provider-admin-card"><h2>{copy.revisions}</h2>{data.revisions.map(revision => <div className="provider-admin-row" key={revision.revision}><span>{revision.profile_name} · {revision.capability} · {revision.model_id} · {revision.revision} · {revisionStatusText(revision.validation_status)}</span>{!revision.active && revision.validation_status === 'valid' && <button type="button" disabled={busy} onClick={() => { const route = routeByCapability[revision.capability]; void mutate(() => providerAdminApi.rollback(csrfToken, revision.capability, revision.revision, route?.version ?? 0)); }}>{copy.rollback}</button>}</div>)}</section>
      <section className="provider-admin-card"><h2>{copy.usage}</h2>{data.usage.length === 0 ? <p>—</p> : data.usage.map((item, index) => <p key={`${item.capability}-${item.revision_id ?? 'unattributed'}-${index}`}><strong>{item.capability}</strong>{item.profile_name && ` · ${item.profile_name}`}{item.model_id && ` · ${item.model_id}`}{item.revision_id && ` · ${item.revision_id.slice(0, 8)}`}: {item.successes}/{item.calls} · {item.latency_ms_avg ?? '—'} ms</p>)}</section>
      <section className="provider-admin-card"><h2>{copy.audit}</h2>{data.audit.length === 0 ? <p>—</p> : data.audit.map((event, index) => <p key={`${event.created_at}-${index}`}>{event.created_at} · {event.action} · {event.result}</p>)}</section>
    </>}
  </main>;
}
