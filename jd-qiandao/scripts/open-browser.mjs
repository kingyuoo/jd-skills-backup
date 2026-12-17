#!/usr/bin/env node
/**
 * 手动模式：开一个可见的 Chrome，停在京东首页（并把京豆抽屉点开），
 * 之后由用户自己操作，脚本只保持窗口不关。
 *
 * 用法：
 *   node scripts/open-browser.mjs                  # 首页 + 打开京豆抽屉
 *   node scripts/open-browser.mjs --no-drawer      # 只开首页
 *   node scripts/open-browser.mjs --url=<url>      # 开指定页面
 *
 * 关闭窗口或 Ctrl-C 即结束。登录态留在 profile 里。
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const PW = process.env.PLAYWRIGHT_MODULE || 'playwright';
if (!['playwright', 'playwright-core'].includes(PW) && !path.isAbsolute(PW)) {
  console.error(`非法的 PLAYWRIGHT_MODULE：${PW}（仅允许 playwright / playwright-core 或本机绝对路径）`);
  process.exit(2);
}
const { chromium } = await import(PW);

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const hit = argv.find((a) => a.startsWith(`--${n}=`));
  return hit ? hit.slice(n.length + 3) : d;
};
const flag = (n) => argv.includes(`--${n}`);

const PROFILE = path.resolve(
  opt('profile', process.env.JD_PROFILE || path.join(os.homedir(), '.jd', 'qiandao-profile'))
);
const URL = opt('url', 'https://www.jd.com/');
const OPEN_DRAWER = !flag('no-drawer');

let parsedUrl;
try {
  parsedUrl = new globalThis.URL(URL);
} catch {
  console.error(`非法 URL：${URL}`);
  process.exit(2);
}
if (parsedUrl.protocol !== 'https:' || (parsedUrl.hostname !== 'jd.com' && !parsedUrl.hostname.endsWith('.jd.com'))) {
  console.error(`拒绝打开非京东 HTTPS 链接：${URL}`);
  process.exit(2);
}

fs.mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
fs.chmodSync(PROFILE, 0o700);

const ctx = await chromium.launchPersistentContext(PROFILE, {
  headless: false,
  ...(process.env.JD_CHANNEL !== 'chromium' ? { channel: 'chrome' } : {}),
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  ignoreDefaultArgs: ['--use-mock-keychain'],
  args: ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check', '--start-maximized'],
});

const page = ctx.pages()[0] ?? (await ctx.newPage());
page.setDefaultTimeout(20000);

await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
await page.waitForTimeout(3000);

// 页面是不是登录态、抽屉能不能开，都打一行出来，方便对照
const info = await page
  .evaluate(() => ({
    guest: /你好[，,]?\s*请登录|免费注册/.test(document.body.innerText || ''),
    entry: !!document.querySelector('.checkin_entry, #checkin_entry'),
    docked: !!document.querySelector('.jd-main-risk-fallback'),
    blocked: /当前页面异常/.test(document.body.innerText || ''),
  }))
  .catch(() => ({}));

console.log(
  JSON.stringify(
    { url: page.url(), profile: PROFILE, loggedIn: !info.guest, checkinEntry: info.entry, riskOverlay: info.docked, pageBlocked: info.blocked },
    null,
    1
  )
);

if (OPEN_DRAWER && info.entry) {
  await page.evaluate(() => document.querySelector('.checkin_entry')?.click());
  await page.waitForTimeout(2500);
  const opened = await page.evaluate(() => !!document.querySelector('.task-row'));
  console.log(opened ? '京豆抽屉已打开，可以直接点「去完成」' : '抽屉没打开，请手动点右上角京豆模块');
}

console.log('窗口保持打开。你要关掉它，直接关窗口或按 Ctrl-C。');

// 保持进程存活；窗口被用户关掉就退出
await new Promise((resolve) => {
  ctx.on('close', resolve);
  setInterval(async () => {
    if (ctx.pages().length === 0) resolve();
  }, 2000);
});
await ctx.close().catch(() => {});
process.exit(0);
