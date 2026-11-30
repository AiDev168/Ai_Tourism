import { useEffect, useState } from 'react';
import type { Locale } from '../i18n/messages';
import { CatalogueReviewPanel } from './catalogue/CatalogueReviewPanel';
import { CompanyReviewQueue } from '../partners/CompanyReviewQueue';
import { PlatformAdminMfaPanel } from './PlatformAdminMfaPanel';
import { AiProviderAdminPanel } from './aiProviders/AiProviderAdminPanel';
import './adminControlCenter.css';

type CapabilityReply = {
  sections: { companies: boolean; destinations: boolean; users: boolean; system: boolean; ai_providers?: boolean };
  company_capabilities: Record<string, boolean>;
  catalogue_capabilities: Record<string, boolean>;
  ai_admin: { authorized?: boolean; available: boolean; scope: string; mode?: string; state?: string; model_id?: string | null };
  privileged_writes_available?: boolean;
  privileged_step_up?: { available: boolean; required: boolean; enrolled: boolean; step_up_expires_at: string | null };
};
type Overview = {
  release?: { commit?: string };
  system?: { api?: string; database: string; postgres_major: number; migration_count: number | null; latest_migration: string | null; backup_evidence: string };
  users?: { account_count: number };
  access?: { grant_counts: Array<{ domain: string; capability: string; active_count: number }> };
  companies?: { organization_count: number; awaiting_application: number; awaiting_verification: number; share_eligible_count?: number };
  destinations?: { published_count: number };
  ai_admin?: { authorized?: boolean; available: boolean; scope: string; mode?: string; state?: string; model_id?: string | null };
};
type Section = 'home' | 'companies' | 'destinations' | 'users' | 'system' | 'providers';

const words: Record<Locale, Record<string, string>> = {
  'fa-IR': {
    title: 'مرکز راهبری رهگرد', intro: 'نمای کلی مجوزهای همین حساب. هر تصمیم فقط از مسیر API و مجوز مستقل همان بخش انجام می‌شود.', loading: 'در حال بررسی دسترسی…', denied: 'این حساب دسترسی مدیریتی ندارد.', expired: 'نشست شما پایان یافته است. دوباره با حساب مدیریتی موجود وارد شوید.', reauthenticate: 'ورود دوباره', failed: 'اطلاعات مرکز راهبری بارگیری نشد.', home: 'نمای کلی', companies: 'مدیریت شرکت‌ها', destinations: 'مدیریت مقصدها', users: 'کاربران و دسترسی', system: 'سلامت سامانه', review: 'صف بررسی شرکت‌ها', catalogue: 'بازبینی کاتالوگ', provider: 'مدیریت هوش مصنوعی', aiLocal: 'وضعیت مدیریت ارائه‌دهنده و مسیر استنتاج از تنظیمات فعلی سرور نمایش داده می‌شود.', accounts: 'حساب‌های کاربری', organizations: 'شرکت‌ها', awaitingApplication: 'در انتظار تصمیم درخواست', awaitingVerification: 'در انتظار بررسی مدارک', eligible: 'شرکت واجد شرایط اشتراک', destinationsCount: 'مقصد منتشرشده', database: 'پایگاه داده', pg: 'نسخه PostgreSQL', migrations: 'تعداد تغییرات ثبت‌شده', latest: 'آخرین تغییر', backup: 'وضعیت مدرک پشتیبان', unavailable: 'از برنامه قابل مشاهده نیست', release: 'نسخه برنامه', capabilities: 'مجوزهای فعال این حساب', noCapability: 'هیچ اختیار تغییردهنده‌ای از این صفحه اعطا نمی‌شود.', publicOnly: 'این نمایه فقط وضعیت‌های تجمیعی را نشان می‌دهد؛ اطلاعات هویتی کاربران و تنظیمات محرمانه نمایش داده نمی‌شوند.', back: 'بازگشت به سفر', companyHint: 'پرونده‌ها با بازبین مستقل بررسی می‌شوند. درخواست بررسی خود شخص ثبت‌کننده رد خواهد شد.', grants: 'تعداد مجوزهای فعال به تفکیک حوزه',
    api: "\u067e\u0627\u0633\u062e\u200c\u06af\u0648",
  },
  'en-US': {
    title: 'Rahgard owner control center', intro: 'Overview of this account’s explicit grants. Each decision continues through its existing API and independent capability check.', loading: 'Checking administrator access…', denied: 'This account has no administrative capability.', expired: 'Your session expired. Sign in again with your existing administrator account.', reauthenticate: 'Sign in again', failed: 'The control-center information could not be loaded.', home: 'Overview', companies: 'Company governance', destinations: 'Destination governance', users: 'Users and access', system: 'System health', review: 'Company review queue', catalogue: 'Catalogue review', provider: 'AI provider administration', aiLocal: 'Provider and inference status are reported from the current server configuration.', accounts: 'User accounts', organizations: 'Organizations', awaitingApplication: 'Applications awaiting decision', awaitingVerification: 'Evidence reviews pending', eligible: 'Share-eligible companies', destinationsCount: 'Published destinations', database: 'Database', pg: 'PostgreSQL major', migrations: 'Recorded migrations', latest: 'Latest migration', backup: 'Backup evidence', unavailable: 'Not available to the application', release: 'Application release', capabilities: 'This account’s active grants', noCapability: 'This page cannot grant or change privileges.', publicOnly: 'Only aggregate status is shown. User identities and confidential settings are not exposed.', back: 'Back to trip planning', companyHint: 'Cases remain independently reviewed. A submitter cannot review their own organization.', grants: 'Active grant counts by area',
    api: "Responding",
  },
  ar: {
    title: 'مركز إدارة رهگرد', intro: 'نظرة على الصلاحيات الصريحة لهذا الحساب. يظل كل قرار خاضعاً لواجهة برمجية وفحص صلاحيات مستقل.', loading: 'جارٍ التحقق من صلاحيات الإدارة…', denied: 'لا يملك هذا الحساب صلاحية إدارية.', expired: 'انتهت الجلسة. سجّل الدخول مجدداً بحساب الإدارة المعتمد الموجود.', reauthenticate: 'تسجيل الدخول مجدداً', failed: 'تعذر تحميل معلومات مركز الإدارة.', home: 'نظرة عامة', companies: 'حوكمة المؤسسات', destinations: 'حوكمة الوجهات', users: 'المستخدمون والصلاحيات', system: 'حالة النظام', review: 'قائمة مراجعة المؤسسات', catalogue: 'مراجعة الدليل', provider: 'إدارة مزودي الذكاء الاصطناعي', aiLocal: 'تُعرض حالة إدارة المزوّد ومسار الاستدلال وفق إعدادات الخادم الحالية.', accounts: 'حسابات المستخدمين', organizations: 'المؤسسات', awaitingApplication: 'طلبات بانتظار القرار', awaitingVerification: 'مراجعات أدلة معلقة', eligible: 'المؤسسات المؤهلة للمشاركة', destinationsCount: 'وجهات منشورة', database: 'قاعدة البيانات', pg: 'إصدار PostgreSQL الرئيسي', migrations: 'عمليات الترحيل المسجلة', latest: 'آخر ترحيل', backup: 'دليل النسخ الاحتياطي', unavailable: 'غير متاح للتطبيق', release: 'إصدار التطبيق', capabilities: 'صلاحيات الحساب النشطة', noCapability: 'لا يمكن منح الصلاحيات أو تغييرها من هذه الصفحة.', publicOnly: 'تعرض هذه الصفحة حالة إجمالية فقط ولا تكشف هويات المستخدمين أو الإعدادات السرية.', back: 'العودة إلى التخطيط', companyHint: 'تُراجع الحالات بصورة مستقلة، ولا يمكن لصاحب المؤسسة مراجعة ملف مؤسسته.', grants: 'أعداد الصلاحيات النشطة حسب المجال',
    api: "\u064a\u0633\u062a\u062c\u064a\u0628",
  },
};

function providerStatusText(locale: Locale, status?: CapabilityReply['ai_admin'] | Overview['ai_admin']): string {
  const copy = {
    'fa-IR': {
      unauthorized: 'این حساب مجوز مدیریت ارائه‌دهنده را ندارد', managementOff: 'مدیریت ارائه‌دهنده غیرفعال است', managementOn: 'مدیریت ارائه‌دهنده در سرور فعال است',
      server: 'مسیر فعلی سرور پاسخ‌گو است', managed: 'مسیر مدیریت‌شده برای استنتاج انتخاب شده', disabled: 'استنتاج غیرفعال است', configured: 'مسیر آماده است', unavailable: 'ارائه‌دهندهٔ فعال در دسترس نیست', not_configured: 'هنوز ارائه‌دهنده‌ای تنظیم نشده', not_validated: 'نمایه تنظیم شده اما اعتبارسنجی نشده', ready_to_activate: 'نسخهٔ اعتبارسنجی‌شده آماده فعال‌سازی است',
    },
    'en-US': {
      unauthorized: 'This account is not authorized to manage providers', managementOff: 'Provider management is disabled', managementOn: 'Server provider management is available',
      server: 'Existing server inference route selected', managed: 'Managed provider route selected for inference', disabled: 'Inference is disabled', configured: 'Route is ready', unavailable: 'Active provider is unavailable', not_configured: 'No provider is configured yet', not_validated: 'A provider profile is configured but not validated', ready_to_activate: 'A validated revision is ready to activate',
    },
    ar: {
      unauthorized: 'هذا الحساب غير مخوّل لإدارة المزوّدين', managementOff: 'إدارة المزوّد متوقفة', managementOn: 'إدارة مزوّد الخادم متاحة',
      server: 'مسار استدلال الخادم الحالي محدد', managed: 'مسار المزوّد المُدار محدد للاستدلال', disabled: 'الاستدلال متوقف', configured: 'المسار جاهز', unavailable: 'المزوّد النشط غير متاح', not_configured: 'لم تتم تهيئة مزوّد بعد', not_validated: 'تمت تهيئة ملف المزوّد دون التحقق منه', ready_to_activate: 'مراجعة معتمدة جاهزة للتفعيل',
    },
  }[locale];
  if (!status) return copy.managementOff;
  const management = status.authorized === false ? copy.unauthorized : status.available ? copy.managementOn : copy.managementOff;
  const mode = status.mode === 'managed' ? copy.managed : status.mode === 'server' ? copy.server : copy.disabled;
  const route = status.state === 'fallback_configured'
    ? locale === 'fa-IR'
      ? '\u0645\u0633\u06cc\u0631 \u062c\u0627\u06cc\u06af\u0632\u06cc\u0646 \u062a\u0623\u06cc\u06cc\u062f\u0634\u062f\u0647 \u062f\u0631 \u062d\u0627\u0644 \u062e\u062f\u0645\u062a \u0627\u0633\u062a'
      : locale === 'ar'
        ? '\u064a\u062e\u062f\u0645 \u0627\u0644\u0645\u0633\u0627\u0631 \u0627\u0644\u0628\u062f\u064a\u0644 \u0627\u0644\u0645\u0639\u062a\u0645\u062f \u0627\u0644\u0637\u0644\u0628\u0627\u062a'
        : 'The explicitly approved fallback route is serving requests'
    : copy[status.state as keyof typeof copy] ?? copy.unavailable;
  return [management, mode, route, status.model_id ?? ''].filter(Boolean).join(' · ');
}

export function AdminControlCenter({ locale, csrfToken, onSessionExpired }: { locale: Locale; csrfToken: string; onSessionExpired?: () => void }) {
  const t = words[locale];
  const [capabilities, setCapabilities] = useState<CapabilityReply | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [section, setSection] = useState<Section>('home');
  const [state, setState] = useState<'loading' | 'ready' | 'denied' | 'expired' | 'error'>('loading');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const response = await fetch('/api/v1/admin/capabilities', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
        if (response.status === 401) { if (active) { setState('expired'); onSessionExpired?.(); } return; }
        if (response.status === 403) { if (active) setState('denied'); return; }
        if (!response.ok) throw new Error();
        const access = await response.json() as CapabilityReply;
        const summaryResponse = await fetch('/api/v1/admin/overview', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
        if (summaryResponse.status === 401) { if (active) { setState('expired'); onSessionExpired?.(); } return; }
        if (summaryResponse.status === 403) { if (active) setState('denied'); return; }
        if (!summaryResponse.ok) throw new Error();
        const summary = await summaryResponse.json() as Overview;
        if (active) { setCapabilities(access); setOverview(summary); setState('ready'); }
      } catch { if (active) setState('error'); }
    })();
    return () => { active = false; };
  }, [csrfToken, refresh, onSessionExpired]);

  const nav: Array<[Section, string, boolean]> = [
    ['home', t.home, true], ['companies', t.companies, !!capabilities?.sections.companies],
    ['destinations', t.destinations, !!capabilities?.sections.destinations], ['users', t.users, !!capabilities?.sections.users],
    ['system', t.system, !!capabilities?.sections.system],
    ['providers', t.provider, !!capabilities?.sections.ai_providers],
  ];
  const metric = (label: string, value: string | number | null | undefined, onClick?: () => void) => onClick
    ? <button type="button" className="admin-metric admin-metric-button" key={label} onClick={onClick} aria-label={`${label}: ${value ?? '—'}`}><span>{label}</span><strong>{value ?? '—'}</strong></button>
    : <article className="admin-metric" key={label}><span>{label}</span><strong>{value ?? '—'}</strong></article>;

  if (state === 'loading') return <main className="admin-control" dir={locale === 'en-US' ? 'ltr' : 'rtl'}><p role="status">{t.loading}</p></main>;
  if (state === 'expired') return <main className="admin-control" dir={locale === 'en-US' ? 'ltr' : 'rtl'}><h1>{t.title}</h1><p role="alert">{t.expired}</p><button type="button" className="secondary" onClick={() => onSessionExpired?.()}>{t.reauthenticate}</button></main>;
  if (state === 'denied') return <main className="admin-control" dir={locale === 'en-US' ? 'ltr' : 'rtl'}><h1>{t.title}</h1><p role="alert">{t.denied}</p><a className="admin-back" href="/">{t.back}</a></main>;
  if (state === 'error' || !capabilities || !overview) return <main className="admin-control" dir={locale === 'en-US' ? 'ltr' : 'rtl'}><h1>{t.title}</h1><p role="alert">{t.failed}</p><button type="button" className="secondary" onClick={() => setRefresh(value => value + 1)}>{locale === 'fa-IR' ? 'تلاش دوباره' : locale === 'ar' ? 'إعادة المحاولة' : 'Retry'}</button></main>;

  return <main className="admin-control" dir={locale === 'en-US' ? 'ltr' : 'rtl'}>
    <header className="admin-control-header"><div><p className="eyebrow">Rahgard · Admin</p><h1>{t.title}</h1><p>{t.intro}</p></div><a className="admin-back" href="/">{t.back}</a></header>
    {capabilities.privileged_step_up?.required && <PlatformAdminMfaPanel
      locale={locale} csrfToken={csrfToken} status={capabilities.privileged_step_up}
      onChanged={() => setRefresh(value => value + 1)}
    />}
    <nav className="admin-control-nav" aria-label={t.title}>{nav.filter(([, , visible]) => visible).map(([key, label]) => <button key={key} type="button" className={section === key ? 'active' : ''} aria-current={section === key ? 'page' : undefined} onClick={() => setSection(key)}>{label}</button>)}</nav>
    {section === 'home' && <>
      <section className="admin-control-cards" aria-label={t.home}>
        {capabilities.sections.companies && <button type="button" className="admin-control-card" onClick={() => setSection('companies')}><span>{t.companies}</span><strong>{overview.companies?.organization_count ?? '—'}</strong><small>{t.awaitingApplication}: {overview.companies?.awaiting_application ?? '—'}</small></button>}
        {capabilities.sections.destinations && <button type="button" className="admin-control-card" onClick={() => setSection('destinations')}><span>{t.destinations}</span><strong>{overview.destinations?.published_count ?? '—'}</strong><small>{t.destinationsCount}</small></button>}
        {capabilities.sections.users && <button type="button" className="admin-control-card" onClick={() => setSection('users')}><span>{t.users}</span><strong>{overview.users?.account_count ?? '—'}</strong><small>{t.publicOnly}</small></button>}
        {capabilities.sections.system && <button type="button" className="admin-control-card" onClick={() => setSection('system')}><span>{t.system}</span><strong>{overview.system?.database ?? '—'}</strong><small>{t.release}: {overview.release?.commit ?? '—'}</small></button>}
        {capabilities.sections.ai_providers && <button type="button" className="admin-control-card" onClick={() => setSection('providers')}><span>{t.provider}</span><strong>{overview.ai_admin?.available ? t.api : t.unavailable}</strong><small>{providerStatusText(locale, overview.ai_admin ?? capabilities.ai_admin)}</small></button>}
      </section>
      <section className="admin-capability-summary"><h2>{t.capabilities}</h2><ul>
        {Object.entries({ ...capabilities.company_capabilities, ...capabilities.catalogue_capabilities }).map(([key, allowed]) => <li key={key} data-enabled={allowed}>{key.replaceAll('_', ' ')} · {allowed ? '✓' : '—'}</li>)}
        <li data-enabled={capabilities.ai_admin.available}>{t.provider} · {providerStatusText(locale, overview.ai_admin ?? capabilities.ai_admin)}</li>
      </ul><p>{t.noCapability}</p></section>
    </>}
    {section === 'companies' && capabilities.sections.companies && <section className="admin-control-section"><h2>{t.companies}</h2><p>{t.companyHint}</p>
      <div className="admin-metrics">{metric(t.organizations, overview.companies?.organization_count, () => { const directory = document.getElementById('admin-company-directory'); directory?.scrollIntoView({ behavior: 'smooth', block: 'start' }); directory?.focus({ preventScroll: true }); })}{metric(t.awaitingApplication, overview.companies?.awaiting_application)}{metric(t.awaitingVerification, overview.companies?.awaiting_verification)}{metric(t.eligible, overview.companies?.share_eligible_count)}</div>
      {capabilities.company_capabilities.organization_review ? <CompanyReviewQueue locale={locale} csrfToken={csrfToken} allowDecisions={capabilities.privileged_writes_available === true} /> : <p>{t.noCapability}</p>}
    </section>}
    {section === 'destinations' && capabilities.sections.destinations && <section className="admin-control-section"><h2>{t.destinations}</h2><p>{t.destinationsCount}: {overview.destinations?.published_count ?? '—'}</p><CatalogueReviewPanel locale={locale} csrfToken={csrfToken} readOnly={capabilities.privileged_writes_available !== true} /></section>}
    {section === 'users' && capabilities.sections.users && <section className="admin-control-section"><h2>{t.users}</h2><p>{t.publicOnly}</p><div className="admin-metrics">{metric(t.accounts, overview.users?.account_count)}</div><h3>{t.grants}</h3><ul className="admin-grant-counts">{(overview.access?.grant_counts ?? []).map(grant => <li key={`${grant.domain}:${grant.capability}`}><span>{grant.domain} · {grant.capability.replaceAll('_', ' ')}</span><strong>{grant.active_count}</strong></li>)}</ul><p>{t.noCapability}</p></section>}
    {section === 'system' && capabilities.sections.system && <section className="admin-control-section"><h2>{t.system}</h2><div className="admin-metrics">
      {metric(t.api, overview.system?.api)}{metric(t.database, overview.system?.database)}{metric(t.pg, overview.system?.postgres_major)}{metric(t.migrations, overview.system?.migration_count ?? t.unavailable)}{metric(t.latest, overview.system?.latest_migration ?? t.unavailable)}{metric(t.backup, t.unavailable)}{metric(t.release, overview.release?.commit)}
    </div><p>{providerStatusText(locale, overview.ai_admin ?? capabilities.ai_admin)}</p></section>}
    {section === 'providers' && capabilities.sections.ai_providers && (capabilities.ai_admin.available
      ? <AiProviderAdminPanel locale={locale} csrfToken={csrfToken} />
      : <section className="admin-control-section"><h2>{t.provider}</h2><p role="status">{providerStatusText(locale, overview.ai_admin ?? capabilities.ai_admin)}</p></section>)}
  </main>;
}
