#!/usr/bin/env node
/**
 * 迷你浏览器驱动（Playwright 持久化 profile）
 *
 * 用途：给 jd-pingjia 提供 P0-① 要求的五项能力——导航 / 读页面正文 DOM /
 * 点击 / 输入文本 / 上传本地文件。每次调用复用同一个 profile 目录，
 * 登录态可在多次调用之间保持。
 *
 * 用法：
 *   node browser.mjs goto <url>            导航并输出标题、URL、正文
 *   node browser.mjs text                  输出当前页正文 innerText
 *   node browser.mjs click <selector>      点击
 *   node browser.mjs fill <selector> <txt> 填写文本
 *   node browser.mjs upload <selector> <f> 上传本地文件
 *   node browser.mjs links                 列出可点击链接
 *   node browser.mjs eval "<js>"           在页面执行表达式
 *   node browser.mjs shot <path.png>       截图
 *
 * 输出统一为 JSON：{ ok, url, title, text?, error? }
 */

import { chromium } from 'playwright';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 环境变量：
//   BROWSER_PROFILE   指定 profile 目录名（默认 profile）
//   BROWSER_CHANNEL   设为 chrome 时使用系统已装 Chrome（Cookie 解密走同一 Keychain 授权）
//   BROWSER_HEADLESS  设为 1 时不显示窗口，不抢焦点
const PROFILE = path.join(__dirname, process.env.BROWSER_PROFILE || 'profile');
const LAST_URL_FILE = path.join(__dirname, '.last-url');

const [, , cmd, ...args] = process.argv;

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function fail(msg) {
  out({ ok: false, error: msg });
  process.exit(1);
}

const COMMANDS = new Set(['goto', 'text', 'click', 'fill', 'upload', 'links', 'eval', 'shot', 'state', 'login', 'shots']);
if (!cmd || !COMMANDS.has(cmd)) {
  fail(`未知命令：${cmd ?? '(空)'}。可用：${[...COMMANDS].join(' / ')}`);
}

fs.mkdirSync(PROFILE, { recursive: true });

const context = await chromium.launchPersistentContext(PROFILE, {
  headless: process.env.BROWSER_HEADLESS === '1',
  ...(process.env.BROWSER_CHANNEL === 'chrome' ? { channel: 'chrome' } : {}),
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  // Playwright 默认注入 --use-mock-keychain，会让继承来的 Cookie 全部解密失败并被清除
  ignoreDefaultArgs: ['--use-mock-keychain'],
  args: [
    '--disable-blink-features=AutomationControlled',
    '--no-first-run',
    '--no-default-browser-check',
  ],
});

const page = context.pages()[0] ?? (await context.newPage());
page.setDefaultTimeout(20000);

// 非 goto 命令：恢复到上次访问的页面，否则读到的只是 about:blank
if (cmd !== 'goto' && fs.existsSync(LAST_URL_FILE)) {
  const last = fs.readFileSync(LAST_URL_FILE, 'utf8').trim();
  if (last && last !== 'about:blank') {
    await page.goto(last, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1500);
  }
}

async function readBody() {
  return page.evaluate(() => {
    const t = document.body ? document.body.innerText : '';
    return t.replace(/\n{3,}/g, '\n\n').trim();
  });
}

async function snapshot() {
  return {
    ok: true,
    url: page.url(),
    title: await page.title(),
    text: await readBody(),
  };
}

try {
  if (cmd === 'goto') {
    const url = args[0];
    if (!url) fail('goto 需要 URL');
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => {
      // 京东整点/高峰常出现导航超时但页面已切入，继续读页面
      if (!/Timeout/i.test(String(e))) throw e;
    });
    await page.waitForTimeout(2500);
    fs.writeFileSync(LAST_URL_FILE, page.url(), 'utf8');
    out(await snapshot());
  } else if (cmd === 'shots') {
    // 取某 SKU 的商品评价页买家晒图。必须走浏览器：curl 直连返回 444 Forbidden。
    // 用法: node browser.mjs shots <sku> [需要张数]
    const sku = args[0];
    const want = parseInt(args[1] || '6', 10);
    if (!sku) fail('shots 需要 SKU');
    const api =
      `https://club.jd.com/comment/productPageComments.action?productId=${sku}` +
      `&score=0&sortType=5&page=0&pageSize=30`;
    await page.goto(api, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(1200);
    const raw = await page.evaluate(() => document.body.innerText);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      fail(`接口未返回 JSON，实际内容：${String(raw).slice(0, 200)}`);
    }
    const urls = [];
    for (const c of data.comments || []) {
      for (const it of c.images || []) {
        const u = it.imgUrl || it.imageUrl;
        if (!u) continue;
        // 京东 CDN 有两条路：
        //   /n0/s800x800_jfs/...  → 被裁成正方形并加工的版本（带水印）
        //   /imgzone/jfs/...      → 原始文件，尺寸/比例都没动
        // 要干净图就走 imgzone。
        const abs = u.replace(/^\/\//, 'https://');
        const m = abs.match(/^(https:\/\/[^/]+)\/n\d+\/(?:s\d+x\d+_)?(jfs\/.+)$/);
        urls.push(m ? `${m[1]}/imgzone/${m[2]}` : abs);
      }
      if (urls.length >= want) break;
    }
    out({
      ok: urls.length > 0,
      url: page.url(),
      sku,
      total: urls.length,
      images: urls.slice(0, want),
    });
  } else if (cmd === 'text') {
    out(await snapshot());
  } else if (cmd === 'click') {
    const sel = args[0];
    if (!sel) fail('click 需要选择器');
    await page.locator(sel).first().click({ timeout: 15000 });
    await page.waitForTimeout(1500);
    out(await snapshot());
  } else if (cmd === 'fill') {
    const [sel, ...rest] = args;
    if (!sel) fail('fill 需要选择器和文本');
    await page.locator(sel).first().fill(rest.join(' '), { timeout: 15000 });
    await page.waitForTimeout(300);
    out({ ok: true, url: page.url(), title: await page.title(), filled: rest.join(' ') });
  } else if (cmd === 'upload') {
    const [sel, file] = args;
    if (!sel || !file) fail('upload 需要选择器和文件路径');
    if (!fs.existsSync(file)) fail(`文件不存在：${file}`);
    await page.locator(sel).first().setInputFiles(file, { timeout: 30000 });
    await page.waitForTimeout(2000);
    out({ ok: true, url: page.url(), uploaded: path.basename(file) });
  } else if (cmd === 'links') {
    const links = await page.evaluate(() =>
      [...document.querySelectorAll('a[href]')]
        .slice(0, 300)
        .map((a) => ({ text: (a.innerText || '').trim().slice(0, 60), href: a.href }))
        .filter((l) => l.text || l.href)
    );
    out({ ok: true, url: page.url(), title: await page.title(), links });
  } else if (cmd === 'eval') {
    const js = args.join(' ');
    if (!js) fail('eval 需要表达式');
    const value = await page.evaluate(js);
    out({ ok: true, url: page.url(), title: await page.title(), value });
  } else if (cmd === 'shot') {
    const target = args[0] ?? path.join(__dirname, 'shot.png');
    await page.screenshot({ path: target, fullPage: false });
    out({ ok: true, url: page.url(), title: await page.title(), path: target });
  } else if (cmd === 'state') {
    out({
      ok: true,
      url: page.url(),
      title: await page.title(),
      profile: PROFILE,
      pages: context.pages().length,
    });
  }
} catch (e) {
  out({
    ok: false,
    url: page.url(),
    title: await page.title().catch(() => ''),
    error: String(e).slice(0, 600),
  });
  await context.close();
  process.exit(1);
}

await context.close();
