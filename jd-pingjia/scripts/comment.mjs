#!/usr/bin/env node
/**
 * 京东单笔评价提交器（Playwright，复用已登录 profile）
 *
 * 用法：
 *   node comment.mjs <订单号> <文案文件> [--star 5] [--dry]
 *
 * --dry  只填不提交，输出截图与填写结果，用于人工确认
 *
 * 设计要点：
 * - 星级按钮按「商品评分」文字定位，不按索引猜（页面上有 10 组 commstar，
 *   索引会随订单类型变化，猜错就点到物流维度上去了）
 * - 文案用 fill 触发 input 事件，否则页面字数计数不更新
 * - 提交前挂 dialog 监听，把 alert/confirm 的内容读出来再决定
 */

import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROFILE = path.join(__dirname, process.env.BROWSER_PROFILE || 'profile-jd');

const [, , ruleid, textFile, ...rest] = process.argv;
if (!ruleid || !textFile) {
  console.error('用法: node comment.mjs <订单号> <文案文件> [--star 5] [--dry]');
  process.exit(2);
}
if (!fs.existsSync(textFile)) {
  console.error('文案文件不存在:', textFile);
  process.exit(2);
}
const text = fs.readFileSync(textFile, 'utf8').trim();
const starIdx = (() => {
  const i = rest.indexOf('--star');
  return i >= 0 ? parseInt(rest[i + 1], 10) : 5;
})();
const dry = rest.includes('--dry');

// --img 可重复，收集所有图片路径
const imgs = [];
rest.forEach((a, i) => {
  if (a === '--img' && rest[i + 1]) imgs.push(path.resolve(rest[i + 1]));
});
for (const f of imgs) {
  if (!fs.existsSync(f)) {
    console.error('图片不存在:', f);
    process.exit(2);
  }
}
// --text2：多商品订单里第二件商品（多为附件/赠品）的独立文案。
// 不能复用第一件商品的文案——同一订单内两段文字雷同，直接撞「内容重复」折叠规则。
const t2i = rest.indexOf('--text2');
const text2 =
  t2i >= 0 && rest[t2i + 1] && fs.existsSync(rest[t2i + 1])
    ? fs.readFileSync(rest[t2i + 1], 'utf8').trim()
    : '';

const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + '\n');

const ctx = await chromium.launchPersistentContext(PROFILE, {
  headless: process.env.BROWSER_HEADLESS === '1',
  channel: process.env.BROWSER_CHANNEL || 'chrome',
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  viewport: { width: 1440, height: 1000 },
  ignoreDefaultArgs: ['--use-mock-keychain'],
  args: ['--no-first-run', '--no-default-browser-check'],
});

const page = ctx.pages()[0] ?? (await ctx.newPage());
page.setDefaultTimeout(25000);

const dialogs = [];
page.on('dialog', async (d) => {
  dialogs.push({ type: d.type(), message: d.message() });
  await d.accept().catch(() => {});
});

const result = { ruleid, dry, starIdx, textLen: text.length, steps: [] };

try {
  await page.goto(`https://club.jd.com/myJdcomments/orderVoucher.action?ruleid=${ruleid}`, {
    waitUntil: 'domcontentloaded',
    timeout: 40000,
  });
  await page.waitForTimeout(2500);
  result.url = page.url();
  result.title = await page.title();

  // 商品的 SKU 名称（确认打开的是哪一单）
  result.goods = await page
    .evaluate(() => {
      const el = [...document.querySelectorAll('div,td,p')].find(
        (e) => (e.innerText || '').includes('商品评分') && (e.innerText || '').length < 300
      );
      return (el?.innerText || '').replace(/\s+/g, ' ').slice(0, 160);
    })
    .catch(() => '');

  // 1) 星级：一律按 `.commstar` 分组逐个定位。
  //    不能用「从文字元素向上找容器」的写法——物流三兄弟同处一个 .fop-item，
  //    从「送货速度」向上找会拿到包含 15 颗星的大盒子，结果把别的维度点亮了（实测踩过）。
  const starTargets = [
    '商品评分',
    ...(rest.includes('--logistics') ? ['快递包装', '送货速度', '配送员服务'] : []),
  ];
  const starReport = [];
  for (const name of starTargets) {
    const r = await page
      .evaluate(
        ({ name, n }) => {
          const groups = [...document.querySelectorAll('.commstar')].map((cs) => {
            let p = cs.parentElement,
              label = '';
            for (let k = 0; k < 5 && p; k++) {
              const t = (p.innerText || '').trim().replace(/\s+/g, ' ');
              if (t && t.length < 40) {
                label = t;
                break;
              }
              p = p.parentElement;
            }
            return { cs, label };
          });
          const hits = groups.filter((g) => g.label.startsWith(name));
          // 「商品评分」这组的标签只有分值本身（如「0分」「5分」），没有维度名可锚。
          // 多商品订单会有**多组**商品评分，每组都要打分，否则另一件商品没评上。
          let list = hits;
          if (!hits.length && name === '商品评分') {
            list = groups.filter((x) => /^\d+分$/.test(x.label));
          }
          list = list.filter((x) => x.cs.querySelectorAll('.star').length);
          if (!list.length)
            return { target: name, ok: false, why: '未找到分组', seen: groups.map((x) => x.label) };
          const done = [];
          for (const g of list) {
            const stars = g.cs.querySelectorAll('.star');
            const t = stars[Math.min(n, stars.length) - 1];
            t.click();
            done.push({ group: g.label, cls: t.className });
          }
          return { target: name, ok: true, count: done.length, groups: done };
        },
        { name, n: starIdx }
      )
      .catch((e) => ({ target: name, ok: false, why: String(e).slice(0, 150) }));
    starReport.push(r);
    await page.waitForTimeout(400);
  }
  result.stars = starReport;
  result.steps.push({ step: 'star', ok: starReport.every((x) => x.ok) });
  await page.waitForTimeout(500);

  // 回读各维度实际得分，确认点的是「商品评分」而不是物流维度
  result.groups = await page
    .evaluate(() =>
      [...document.querySelectorAll('.commstar')].map((cs) => {
        let p = cs.parentElement,
          label = '';
        for (let k = 0; k < 5 && p; k++) {
          const t = (p.innerText || '').trim().replace(/\s+/g, ' ');
          if (t && t.length < 40) {
            label = t;
            break;
          }
          p = p.parentElement;
        }
        return {
          label: label.slice(0, 24),
          score: cs.querySelectorAll('.star.active').length,
        };
      })
    )
    .catch(() => []);

  // 2) 文案：多商品订单会有多个可见 textarea，逐个填
  const tas = page.locator('textarea[placeholder*="分享体验心得"]');
  const taCount = await tas.count();
  if (taCount === 0) {
    result.steps.push({ step: 'text', ok: false, why: '未找到评价输入框' });
    throw new Error('未找到评价输入框');
  }
  const bodies = [text, ...(text2 ? [text2] : [])];
  const filled = [];
  for (let i = 0; i < taCount; i++) {
    const body = bodies[i];
    if (!body) break;
    const ta = tas.nth(i);
    if (!(await ta.isVisible().catch(() => false))) continue;
    // JD 的字数计数器绑在真实键盘事件上，fill 不会触发，必须逐字符输入
    await ta.click();
    await page.keyboard.type(body, { delay: 3 });
    await page.waitForTimeout(400);
    filled.push({ index: i, len: (await ta.inputValue().catch(() => '')).length });
  }
  result.steps.push({ step: 'text', ok: filled.length > 0, taCount, filled });
  if (!filled.length || filled.some((f) => f.len === 0)) {
    result.steps.push({ step: 'text-warn', note: '有文案未写入，提交前需人工核对' });
  }

  // 3) 匿名：默认不勾，保持账号原设置
  result.anonymous = await page.locator('#check1').isChecked().catch(() => null);

  // 4) 晒图：上传控件 id 随机，只能用 input[type=file]
  if (imgs.length) {
    result.upload = { requested: imgs.length, files: imgs.map((f) => path.basename(f)) };
    try {
      await page.locator('input[type=file]').first().setInputFiles(imgs, { timeout: 30000 });
      await page.waitForTimeout(4000);
      result.upload.countText = await page
        .evaluate(() => {
          const m = (document.body.innerText || '').match(/共\s*(\d+)\s*张[，,]?\s*还能上传\s*(\d+)\s*张/);
          return m ? { uploaded: m[1], remain: m[2] } : null;
        })
        .catch(() => null);
      result.upload.ok = !!result.upload.countText && Number(result.upload.countText.uploaded) >= imgs.length;
    } catch (e) {
      result.upload.ok = false;
      result.upload.error = String(e).slice(0, 300);
    }
  }

  if (dry) {
    const shot = path.join(__dirname, `dry-${ruleid}.png`);
    await page.screenshot({ path: shot, fullPage: false });
    result.screenshot = shot;
    result.dialogs = dialogs;
    out({ ok: true, ...result, submitted: false });
  } else {
    await page.locator('a.btn-submit').first().click();
    await page.waitForTimeout(3500);
    await page.waitForTimeout(2000);
    result.afterUrl = page.url();
    result.dialogs = dialogs;
    result.afterText = (await page.evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ')).catch(() => '')).slice(0, 400);
    out({ ok: true, ...result, submitted: true });
  }
} catch (e) {
  out({ ok: false, error: String(e).slice(0, 500), ...result, dialogs });
  await ctx.close();
  process.exit(1);
}

await ctx.close();
