#!/usr/bin/env node
/**
 * ⚠ 备用执行器（1.2.0 起不推荐日常使用）
 *
 * 本脚本由 Playwright 自己拉起 Chrome、用 profile 副本。功能正常，但**登录态活不过第二天**：
 * 每次的 user-data-dir 都是新副本，指纹/扩展/缓存全变，京东把它当"没见过的设备"。
 *
 * 日常请用：
 *   ./scripts/start-chrome.sh                 # Chrome 自己启动，带调试端口
 *   node scripts/cdp-sign.mjs login / status / sign / all
 *
 * 本脚本只在需要"无头、不打扰桌面"的本机调试场景下使用。
 *
 * ---------------------------------------------------------------
 * jd-qiandao · 京东京豆签到
 *
 * 三个入口，同一份登录态：
 *   1. 首页京豆抽屉（www.jd.com 点右上角签到模块）—— 主路径
 *   2. 京豆频道 https://bean.jd.com/myJingBean/list —— 签到组件 #bean-sign-component
 *   3. 互动中心 https://interact.jd.com/ —— 同一签到组件
 *
 * 本版本只做签到，不碰「今日任务」。任务那条路已移除：实测到账不稳定、
 * 且计数复核容易被页面缓存误导，留着只会误报。需要查任务进度用 status 只读看。
 *
 * 用法：
 *   node sign.mjs status        只读：签到状态 / 京豆余额 / 任务进度（不点）
 *   node sign.mjs sign          签到（幂等，已签跳过）
 *   node sign.mjs interact      互动中心签到
 *   node sign.mjs all           首页签到 + 互动中心签到
 *   node sign.mjs login         弹窗口等你自己登录
 *
 * 选项：
 *   --dry               只读演练，不点击
 *   --retry=3           遇到降级/拥堵时的自动刷新重试次数
 *   --via=bean          强制走京豆频道的签到组件（兜底路径）
 *   --profile=<dir>     profile 目录（默认 $JD_PROFILE 或 ~/.jd/qiandao-profile）
 *   --headful           显示窗口（默认无头，不抢焦点）
 *   --wait=10           login 模式最多等几分钟
 *
 * 退出码：0 正常；1 前置条件不满足（未登录/入口缺失）；2 参数错误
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

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const cmd = argv.find((a) => !a.startsWith('--')) || 'status';
const opt = (name, def) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const flag = (n) => argv.includes(`--${n}`);

const RETRY = Number(opt('retry', '3'));
if (!Number.isInteger(RETRY) || RETRY < 0 || RETRY > 10) {
  console.error(`非法的 --retry 值：${opt('retry', '3')}（仅允许 0-10 整数）`);
  process.exit(2);
}
const DRY = flag('dry');
const PROFILE = path.resolve(
  opt('profile', process.env.JD_PROFILE || path.join(os.homedir(), '.jd', 'qiandao-profile'))
);

const log = (...a) => console.error(...a);
const out = (o) => console.log(JSON.stringify(o, null, 1));

if (!['status', 'sign', 'interact', 'all', 'login'].includes(cmd)) {
  console.error(`未知命令：${cmd}`);
  process.exit(2);
}

fs.mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
fs.chmodSync(PROFILE, 0o700);

// ---------- 浏览器 ----------
const ctx = await chromium.launchPersistentContext(PROFILE, {
  // login 模式必须弹窗口让用户自己登，其它模式默认无头不抢焦点
  headless: cmd === 'login' ? false : !flag('headful'),
  ...(process.env.JD_CHANNEL !== 'chromium' ? { channel: 'chrome' } : {}),
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  // 关键：Playwright 默认注入 --use-mock-keychain，会让继承来的 Cookie 全部解密失败
  ignoreDefaultArgs: ['--use-mock-keychain'],
  args: ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'],
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
page.setDefaultTimeout(20000);

// ---------- 接口旁听：状态以接口为准，DOM 只用来点 ----------
const api = {};
let apiAt = {};
page.on('response', async (res) => {
  const m = res.url().match(/functionId=([a-zA-Z_]+)/);
  if (!m) return;
  if (!/^pc_interact_|^BEAN_BALANCE/.test(m[1])) return;
  if (!/json/.test(res.headers()['content-type'] || '')) return;
  try {
    const j = JSON.parse(await res.text());
    if (j && j.success !== false) {
      api[m[1]] = j;
      apiAt[m[1]] = Date.now();
    }
  } catch {}
});

// 降级/拥堵信号：出现就自动刷新重试
const DEGRADE_RE = /前方拥堵|内容太火爆|服务器开小差|当前页面异常|请稍后再试|系统繁忙|网络异常|加载失败|稍后重试|请求失败/;

function snapshot() {
  const sign = api.pc_interact_querySignDetail?.data || null;
  const acct = api.pc_interact_queryMyAccountInfo?.data || null;
  const list = api.pc_interact_queryInteractiveInfo?.data?.assignmentDetailList || [];
  const signedDays = sign?.signInfoPeerDayList || [];
  const todayRec = signedDays.find((d) => d.signStatus === 1 && d.signDate);
  return {
    beans: acct?.jingDouTotalAmount ?? null,
    sign: {
      known: !!sign,
      signedToday: !!sign?.completionFlag,
      signedInDays: sign?.signedInDays ?? null,
      cycleDays: sign?.signCycleDays ?? null,
      todayReward: todayRec?.rewardInfo?.quantity ?? null,
      days: signedDays.map((d) => ({ date: d.signDate, signed: d.signStatus === 1, reward: d.rewardInfo?.quantity ?? null })),
    },
    tasks: list.map((t) => ({
      name: t.assignmentName,
      limit: t.assignmentTimesLimit,
      done: t.completionCnt,
      finished: t.completionFlag,
      urls: (t.taskList || []).filter((x) => x.status === 1).slice(0, 3).map((x) => x.url),
    })),
    degrade: null,
  };
}

/** 轮询等待某个条件成立，返回是否成立 */
async function waitFor(fn, timeout = 5000, step = 250) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    let v = false;
    try {
      v = await fn();
    } catch {
      v = false;
    }
    if (v) return true;
    await page.waitForTimeout(step);
  }
  return false;
}

/** 从抽屉 DOM 直接解析任务行（接口没重新请求时的兜底） */
async function bodyText() {
  return page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
}

/** 只读某个容器里的文字：降级要按模块判断，不能拿整页判断
 *  （首页信息流常年挂着「内容太火爆了，请稍后再试」，那不是签到模块的问题） */
async function scopeText(sel) {
  return page
    .evaluate((s) => {
      const el = s ? document.querySelector(s) : document.body;
      return el ? el.innerText : '';
    }, sel)
    .catch(() => '');
}

/**
 * 异常自愈：检测降级文案 → 点「刷新」→ 不行就整页重载。
 * sel 限定判断范围，避免被首页信息流的噪声文案误伤。
 */
async function recover(sel = null, tries = RETRY) {
  for (let i = 1; i <= tries; i++) {
    const txt = await scopeText(sel);
    const hit = txt.match(DEGRADE_RE);
    if (!hit) return true;
    log(`  ⟳ 检测到「${hit[0]}」，自动刷新（第 ${i}/${tries} 次）`);
    // 优先点页面自带的「刷新」按钮，它只重拉模块，不重建整页
    const clicked = await page
      .evaluate(() => {
        const b = [...document.querySelectorAll('button,a,div,span')].find(
          (e) => (e.textContent || '').trim() === '刷新' && e.offsetParent !== null
        );
        if (!b) return false;
        b.click();
        return true;
      })
      .catch(() => false);
    if (!clicked) await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    await page.waitForTimeout(3000 + i * 1500);
  }
  return !DEGRADE_RE.test(await scopeText(sel));
}

const DRAWER = '.pc-component-drawer-open';

/** 打开首页京豆抽屉 */
async function openDrawer() {
  for (let attempt = 1; attempt <= RETRY + 1; attempt++) {
    // 关键：清掉上一次进页面抓到的接口结果，否则会读到点击前的旧计数
    delete api.pc_interact_queryInteractiveInfo;
    delete api.pc_interact_querySignDetail;
    delete api.pc_interact_queryMyAccountInfo;

    // 加时间戳绕过页面缓存，逼抽屉模块重新拉一次
    await page
      .goto(`https://www.jd.com/?t=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 45000 })
      .catch(() => {});
    await page.waitForTimeout(2500 + attempt * 800);
    if (/passport\.jd\.com/.test(page.url())) throw new Error('NOT_LOGGED_IN');

    // 未登录时首页不跳 passport，但头部会写「你好，请登录」——签到模块根本不会渲染
    const guest = await page.evaluate(() =>
      /你好[，,]?\s*请登录|免费注册/.test((document.querySelector('.link-user, #ttbar-login, .header') || document.body).innerText)
    );
    if (guest) throw new Error('NOT_LOGGED_IN');

    const entry = await page.waitForSelector('.checkin_entry, #checkin_entry', { timeout: 15000 }).catch(() => null);
    if (!entry) {
      const txt = await bodyText();
      if (/当前页面异常|切换账号/.test(txt)) {
        log('  ⟳ 首页报「当前页面异常」，刷新');
        await recover(null);
        continue;
      }
      log(`  ⟳ 首页签到入口没加载出来，重试（${attempt}/${RETRY + 1}）`);
      continue;
    }
    await page.evaluate(() => {
      const el = document.querySelector('.checkin_entry') || document.querySelector('#checkin_entry');
      if (el) el.click();
    });
    const ok = await page.waitForSelector('.task-row, .sign-in-panel', { timeout: 15000 }).catch(() => null);
    if (ok) {
      await page.waitForTimeout(1200);
      // 等这次页面自己发的新接口；等不到就解析 DOM（模块走缓存时的兜底）
      await waitFor(() => !!api.pc_interact_queryInteractiveInfo, 6000);
      if (await recover(DRAWER)) return;
    }
    log(`  ⟳ 抽屉没打开，重试（${attempt}/${RETRY + 1}）`);
  }
  throw new Error('DRAWER_NOT_OPEN');
}

/** 页面内派发点击：风控降级遮罩（z-index 2000 铺满全屏）会吃掉真实鼠标 */
async function clickInPage(sel, index = 0) {
  return page.evaluate(
    ({ s, i }) => {
      const el = [...document.querySelectorAll(s)][i];
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    },
    { s: sel, i: index }
  );
}

/**
 * 真实鼠标点击（CDP 派发，事件 isTrusted=true）。
 *
 * 为什么需要它：`el.click()` 产生的事件 isTrusted=false，页面能打开，
 * 但京东的任务上报会返回空奖励、计数不涨。实测对照——
 * 用户手动点（真实鼠标）每次都到账；脚本 el.click() 22 秒内一次都没到账。
 *
 * 点击前先摘掉 z-index:2000 的风控遮罩，否则真实点击会被它吃掉。
 * 返回 null 表示元素不存在/不可见，交给调用方兜底。
 */
async function signViaBeanPage() {
  await page.goto('https://bean.jd.com/myJingBean/list', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(4500);

  const read = () =>
    page.evaluate(() => {
      const c = document.querySelector('#bean-sign-component');
      return {
        found: !!c,
        text: c ? c.innerText.replace(/\n+/g, '|') : '',
        prevHasSignIn: !!c?.querySelector('.node.prev.sign-in'),
        btn: !!c?.querySelector('.btn'),
        beans: Number((document.querySelector('.my-card-bean-num')?.textContent || '').replace(/[^\d]/g, '')) || null,
      };
    });

  let s = await read();
  if (!s.found) return { ok: false, reason: '京豆页没有签到组件' };
  if (DEGRADE_RE.test(s.text)) {
    await recover('#bean-sign-component');
    s = await read();
    if (DEGRADE_RE.test(s.text)) return { ok: false, reason: '京豆页签到组件同样降级' };
  }
  if (!s.btn) return { ok: false, reason: '签到组件没有可点的按钮（可能今天已签）', state: s };
  if (DRY) return { dry: true, via: 'bean', state: s };

  const beforeBeans = s.beans;
  await clickInPage('#bean-sign-component .btn');
  await page.waitForTimeout(4000);
  const after = await read();
  // 只认余额变化：`.node.prev.sign-in` 这类类名在未签时也可能存在，不能当证据
  const ok = beforeBeans !== null && after.beans !== null && after.beans > beforeBeans;
  return {
    ok,
    via: 'bean',
    verified: ok ? 'balance' : 'none',
    reason: ok ? null : '京豆余额未变化，无法确认到账（组件文案不作为强证据，请人工看一眼）',
    beforeBeans,
    afterBeans: after.beans,
    evidence: { before: s.text, after: after.text },
  };
}

/** 签到（幂等） */
async function doSign() {
  const forceBean = opt('via', '') === 'bean';
  const st = snapshot();
  if (st.sign.signedToday && !forceBean) {
    return { ok: true, skipped: true, reason: '今日已签到', reward: st.sign.todayReward };
  }
  if (forceBean) return await signViaBeanPage();
  if (DRY) return { dry: true, via: 'drawer', action: '点击签到按钮' };

  // 抽屉里的签到按钮与「已领取」共用 .sign-in-panel__action
  const label = await page.evaluate(() => {
    const b = document.querySelector('.sign-in-panel__action');
    return b ? b.textContent.trim() : null;
  });
  if (/已领取|已签到|已完成/.test(label || '')) {
    return { ok: true, skipped: true, reason: `按钮已是「${label}」` };
  }

  const clicked = await clickInPage('.sign-in-panel__action');
  if (!clicked || opt('via', '') === 'bean') {
    // 抽屉按钮没找到（或被 --via=bean 强制指定）：换京豆频道的组件试一次，别直接放弃
    log('  ⟳ 走京豆频道签到组件');
    return await signViaBeanPage();
  }
  await page.waitForTimeout(3500);
  await recover(DRAWER);

  // 回读：只认接口，不认动画
  await openDrawer();
  const after = snapshot();
  return {
    ok: after.sign.signedToday,
    label,
    reward: after.sign.todayReward,
    signedInDays: after.sign.signedInDays,
    beans: after.beans,
  };
}

/** 做一次浏览任务：点按钮 → 等落地页真的加载完 → 停留够 → 关窗口
 *
 *  停留时间从「页面 load 完」才开始算，不从 domcontentloaded 算。
 *  落地页（pro.jd.com / joycenter）资源很多，domcontentloaded 之后埋点脚本还在排队，
 *  这时候开始倒计时、5 秒就关，等于白点。 */
async function doInteract() {
  const target = 'https://interact.jd.com/';
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(4500);

  const read = () =>
    page.evaluate(() => {
      const c = document.querySelector('#bean-sign-component');
      const t = document.body.innerText;
      return {
        found: !!c,
        congest: /前方拥堵/.test(t),
        prev: c?.querySelector('.node.prev .text')?.textContent?.trim() || null,
        cur: c?.querySelector('.node.current .text')?.textContent?.trim() || null,
        btn: !!c?.querySelector('.btn'),
        beans: document.querySelector('.num-unit')?.textContent?.trim() || null,
      };
    });

  let s = await read();
  // 组件降级时先自动刷新；刷不动就如实说不可用
  for (let i = 0; i < RETRY && s.congest && !s.btn; i++) {
    log(`  ⟳ 互动中心签到组件降级，刷新（${i + 1}/${RETRY}）`);
    await recover('#bean-sign-component');
    await page.waitForTimeout(2500);
    s = await read();
  }

  if (!s.found) return { ok: false, reason: '互动中心未找到签到组件' };
  if (s.congest) {
    return {
      ok: false,
      reason: '签到组件降级（前方拥堵），接口 pc_interact_querySignDetail 未返回，刷新与重载均无效',
      beans: s.beans,
    };
  }
  if (DRY) return { dry: true, state: s };

  await clickInPage('#bean-sign-component .btn');
  await page.waitForTimeout(4000);
  const after = await read();
  return { ok: after.cur === '已签' || !after.btn, state: s, after };
}

/** 打开窗口等用户登录（Agent 不代登录，只负责把窗口摆出来并检测状态） */
async function waitLogin() {
  const timeoutMin = Number(opt('wait', '10'));
  log(`  已打开浏览器窗口，请在里面登录京东（验证码/滑块你自己操作）。最多等 ${timeoutMin} 分钟。`);
  await page.goto('https://www.jd.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  const until = Date.now() + timeoutMin * 60000;
  let last = '';
  while (Date.now() < until) {
    const st = await page
      .evaluate(() => {
        const t = (document.body || {}).innerText || '';
        return { guest: /你好[，,]?\s*请登录|免费注册/.test(t), entry: !!document.querySelector('.checkin_entry, #checkin_entry') };
      })
      .catch(() => ({ guest: true, entry: false }));
    if (!st.guest && st.entry) {
      log('  ✓ 检测到已登录');
      return { ok: true, url: page.url() };
    }
    const now = st.guest ? 'still-guest' : 'entry-missing';
    if (now !== last) {
      log(`  … 等待登录（${now}）`);
      last = now;
    }
    await page.waitForTimeout(3000);
  }
  return { ok: false, reason: `等了 ${timeoutMin} 分钟仍未检测到登录` };
}

// ---------- 主流程 ----------
let code = 0;
try {
  const report = { cmd, profile: PROFILE, dry: DRY, at: new Date().toLocaleString('zh-CN') };

  if (cmd === 'login') {
    report.login = await waitLogin();
  } else if (cmd === 'interact') {
    report.interact = await doInteract();
  } else {
    await openDrawer();
    const st = snapshot();
    report.before = st;
    if (!st.sign.known) report.warning = '签到接口未返回状态，页面可能已降级';

    if (cmd === 'sign' || cmd === 'all') report.sign = await doSign();
    if (cmd === 'all') report.interact = await doInteract();

    if (cmd === 'status') report.status = st;
  }
  out(report);
} catch (e) {
  const msg = String(e.message || e);
  if (/NOT_LOGGED_IN/.test(msg)) {
    out({
      ok: false,
      error: 'NOT_LOGGED_IN',
      hint:
        '这个 profile 里没有可用的京东登录态。两种可能：①从来没在这个 profile 登录过；②日常 Chrome 里的会话已被京东注销（Cookie 还在但服务端不认）。' +
        '处理：先确认日常 Chrome 打开 jd.com 仍显示昵称；如果它自己也要重新登录，说明会话被平台那边清了，请重新登录后跑 scripts/profile.sh 再拷一次。',
    });
  } else if (/DRAWER_NOT_OPEN/.test(msg)) {
    out({ ok: false, error: 'DRAWER_NOT_OPEN', hint: '首页签到抽屉没打开，多半是降级或被风控；稍后重试或改走京豆频道' });
  } else {
    out({ ok: false, error: msg.slice(0, 400), url: page.url() });
  }
  code = 1;
} finally {
  await ctx.close().catch(() => {});
}
process.exit(code);
