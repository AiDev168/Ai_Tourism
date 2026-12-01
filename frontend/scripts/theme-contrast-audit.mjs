import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const vite = resolve(root, 'frontend/node_modules/vite/bin/vite.js');
const executablePath = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const server = spawn(process.execPath, [vite, 'preview', '--host', '127.0.0.1', '--port', '4181', '--strictPort'], {
  cwd: resolve(root, 'frontend'), stdio: 'ignore',
});
let browser;

try {
  let ready = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    try { ready = (await fetch('http://127.0.0.1:4181')).ok; } catch {}
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  if (!ready) throw new Error('Vite preview did not start; run npm run build first.');
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  await page.goto('http://127.0.0.1:4181', { waitUntil: 'networkidle' });
  await page.evaluate(() => {
    document.body.innerHTML = `
      <header class="topbar"><span class="brand"><small>Rahgard</small></span><button class="rahgard-theme-toggle">Theme</button></header>
      <main class="traveler-app"><section class="unified-trip-experience">
        <header class="traveler-workspace-heading"><h2>برنامه‌ریزی سفر</h2><p class="privacy-notice">پیام‌ها برای برنامه‌ریزی استفاده می‌شوند.</p></header>
        <div class="journey-columns">
          <section class="journey-panel conversation-panel"><h3 class="panel-title">گفت‌وگو</h3>
            <label>شرح سفر<textarea placeholder="شرح سفر"></textarea></label>
            <div class="conversation-transcript"><article class="saved-message saved-message-user"><p>درخواست سفر</p><small>شما</small></article>
              <article class="saved-message saved-message-assistant"><p>لطفاً مقصد را تأیید کنید.</p><small>دستیار</small></article></div>
            <button class="primary">ارسال پیام</button><button>پرسش پیشنهادی</button>
            <div class="assistant-provider-state" data-provider-state="connected">مدل متصل است</div>
            <div class="assistant-provider-state" data-provider-state="configured">در حال آماده‌سازی</div>
          </section>
          <section class="journey-panel recommend-panel"><h3 class="panel-title">مشخصات سفر</h3>
            <form class="profile-editor"><fieldset><legend>اطلاعات سفر</legend><label>مقصد <input value="شیراز"></label>
              <label>مبدا <input placeholder="اختیاری"></label><small class="trip-field-optional">اختیاری</small></fieldset></form>
            <div class="journey-alert">اطلاعات را بررسی کنید</div><div class="journey-error">خطا در دریافت برنامه</div><div class="journey-status">ذخیره شد</div>
            <div class="recommendation-controls">پیشنهادها</div>
            <section class="provisional-plan-card"><span class="provisional-plan-badge">پیش‌نویس تأییدنشده</span>
              <h4>برنامهٔ پیشنهادی</h4><p class="provisional-warning">این مکان‌ها تأیید نشده‌اند.</p>
              <div class="provisional-plan-preview"><div><strong>روز اول</strong><small>پیشنهاد مدل</small></div></div></section>
            <div class="rahgard-progress"><div class="rahgard-progress-header"><h3>مراحل سفر</h3><p>مشخصات را تکمیل کنید</p></div>
              <ol class="rahgard-progress-steps"><li class="is-current">مشخصات</li></ol><span class="rahgard-progress-count">۱ از ۳</span></div>
            <div class="company-request-sharing"><h3>اشتراک با شرکت‌ها</h3><a href="#">جزئیات</a></div>
          </section>
        </div></section></main>`;
  });

  const report = [];
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.rahgardTheme = theme; }, theme);
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const result = await page.evaluate(() => {
        const parse = color => {
          const parts = color.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
          return { rgb: parts.slice(0, 3), alpha: parts.length > 3 ? parts[3] : 1 };
        };
        const composite = (front, back) => front.rgb.map((v, i) => v * front.alpha + back[i] * (1 - front.alpha));
        const backgroundOf = element => {
          const ancestors = [];
          let current = element;
          while (current && current !== document.documentElement) { ancestors.push(current); current = current.parentElement; }
          let color = [255, 255, 255];
          for (const ancestor of ancestors.reverse()) {
            const bg = parse(getComputedStyle(ancestor).backgroundColor);
            if (bg.alpha > 0) color = composite(bg, color);
          }
          return color;
        };
        const luminance = rgb => {
          const channels = rgb.map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
          return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
        };
        const ratio = (a, b) => { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
        const nodes = [...document.querySelectorAll('.traveler-app :where(h2,h3,h4,label,legend,p,li,small,span,strong,button,a,textarea,input,div)')];
        return nodes.flatMap(node => {
          const style = getComputedStyle(node);
          if (!node.textContent?.trim() && !['INPUT', 'TEXTAREA'].includes(node.tagName)) return [];
          if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return [];
          const bg = backgroundOf(node);
          const text = parse(style.color).rgb;
          const contrast = ratio(text, bg);
          const size = parseFloat(style.fontSize);
          const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
          if (contrast >= (large ? 3 : 4.5)) return [];
          return [{ selector: node.tagName.toLowerCase() + (node.className && typeof node.className === 'string' ? `.${node.className.trim().replaceAll(' ', '.')}` : ''),
            text: node.textContent.trim().slice(0, 32), color: style.color, background: `rgb(${bg.map(Math.round).join(', ')})`, contrast: Number(contrast.toFixed(2)) }];
        });
      });
      report.push({ theme, width, failures: result });
    }
  }
  console.log(JSON.stringify({ cases: report.length, failures: report.reduce((sum, item) => sum + item.failures.length, 0), report }, null, 2));
  if (report.some(item => item.failures.length)) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  server.kill();
}
