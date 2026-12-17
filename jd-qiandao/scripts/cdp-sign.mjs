#!/usr/bin/env node
/**
 * jd-qiandao · 纯原生 CDP 模式（零第三方依赖，默认路径）
 *
 * 与 sign.mjs 的区别（很重要，关系到登录态能不能活过第二天）：
 *
 *   sign.mjs   由 Playwright 拉起 Chrome、用 profile 副本
 *              → 每次都是一台"新设备"：指纹、扩展、GPU、缓存全变
 *              → 京东判定为异地/异设备登录，**第二天就把会话注销**
 *
 *   本脚本     直接通过 Node.js 内置 fetch + WebSocket 走 CDP（不依赖 Playwright）
 *              自动拉起（或复用）固定 `--user-data-dir` 的真实 Chrome 实例
 *              → 指纹、profile、缓存都是同一台机器上的稳定身份，会话能长期存活
 *
 * 用法：
 *   node scripts/cdp-sign.mjs login      # 打开 jd.com 停在登录页，等你登录（最多 --wait 分钟）
 *   node scripts/cdp-sign.mjs status     # 只读：签到状态 / 连签 / 京豆余额
 *   node scripts/cdp-sign.mjs sign       # 签到（幂等）
 *   node scripts/cdp-sign.mjs interact   # 互动中心签到
 *   node scripts/cdp-sign.mjs tasks      # 自动做今日浏览任务（随机停留+自动关新标签页）
 *   node scripts/cdp-sign.mjs all        # 首页签到 + 互动中心签到（加 --tasks 连带做浏览任务）
 *
 * 选项：
 *   --port=9222          CDP 端口（默认 $JD_CDP_PORT 或 9222）
 *   --profile=<dir>      固定 Chrome user-data-dir（默认 $JD_CHROME_PROFILE 或 ~/.jd/jd-chrome）
 *   --no-launch          仅连接已运行的调试端口，不自动拉起 Chrome
 *   --dry                只读演练，不点击
 *   --retry=3            降级自动刷新次数（0-10）
 *   --via=bean           强制走京豆频道的签到组件
 *   --wait=10            login 模式最多等几分钟（1-120）
 *   --tasks              在 all 模式下顺带执行今日浏览任务
 *   --task-wait=5-30     每个浏览任务随机停留秒数区间（默认 5-30，支持单值或 min-max）
 *   --task-max=15        单次最多执行任务点击次数（1-50，防止异常循环）
 *   --keep-tab           跑完不关自己开的标签页（方便人工核对）
 *
 * 退出码：0 正常；1 业务失败；2 参数错误；3 连不上或无法拉起调试端口
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';

if (typeof globalThis.WebSocket !== 'function' || typeof globalThis.fetch !== 'function') {
  console.error('需要 Node.js 22+（内置 fetch 与 WebSocket）');
  process.exit(2);
}

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const cmd = argv.find((a) => !a.startsWith('--')) || 'status';
const opt = (name, def) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : def;
};
const flag = (n) => argv.includes(`--${n}`);

const PORT_RAW = opt('port', process.env.JD_CDP_PORT || '9222');
const PORT_NUM = Number(PORT_RAW);
if (!/^\d+$/.test(PORT_RAW) || PORT_NUM < 1024 || PORT_NUM > 65535) {
  console.error(`非法端口：${PORT_RAW}（仅允许 1024-65535 整数）`);
  process.exit(2);
}
const PORT = String(PORT_NUM);

const RETRY = Number(opt('retry', '3'));
if (!Number.isInteger(RETRY) || RETRY < 0 || RETRY > 10) {
  console.error(`非法的 --retry 值：${opt('retry', '3')}（仅允许 0-10 整数）`);
  process.exit(2);
}

const WAIT_MIN = Number(opt('wait', '10'));
if (!Number.isInteger(WAIT_MIN) || WAIT_MIN < 1 || WAIT_MIN > 120) {
  console.error(`非法的 --wait 值：${opt('wait', '10')}（仅允许 1-120 整数）`);
  process.exit(2);
}

const PROFILE = path.resolve(
  opt('profile', process.env.JD_CHROME_PROFILE || path.join(os.homedir(), '.jd', 'jd-chrome'))
);
const DRY = flag('dry');
const KEEP_TAB = flag('keep-tab');
const NO_LAUNCH = flag('no-launch');
const WITH_TASKS = flag('tasks');

const TASK_WAIT_RAW = opt('task-wait', '5-30');
const taskWaitMatch = TASK_WAIT_RAW.match(/^(\d+)(?:-(\d+))?$/);
if (!taskWaitMatch) {
  console.error(`非法的 --task-wait 值：${TASK_WAIT_RAW}（示例：5-30 或 12）`);
  process.exit(2);
}
const TASK_WAIT_MIN = Number(taskWaitMatch[1]);
const TASK_WAIT_MAX = Number(taskWaitMatch[2] ?? taskWaitMatch[1]);
if (TASK_WAIT_MIN < 5 || TASK_WAIT_MAX > 120 || TASK_WAIT_MIN > TASK_WAIT_MAX) {
  console.error(`非法的 --task-wait 区间：${TASK_WAIT_RAW}（允许 5-120 秒且 min <= max）`);
  process.exit(2);
}

const TASK_MAX = Number(opt('task-max', '15'));
if (!Number.isInteger(TASK_MAX) || TASK_MAX < 1 || TASK_MAX > 50) {
  console.error(`非法的 --task-max 值：${opt('task-max', '15')}（仅允许 1-50 整数）`);
  process.exit(2);
}

const log = (...a) => console.error(...a);
const out = (o) => console.log(JSON.stringify(o, null, 1));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

if (!['status', 'sign', 'interact', 'all', 'tasks', 'login'].includes(cmd)) {
  console.error(`未知命令：${cmd}`);
  process.exit(2);
}

// ---------- 探测或自动拉起固定 --user-data-dir 的 Chrome ----------
const ENDPOINT = `http://127.0.0.1:${PORT}`;

async function getVersion() {
  try {
    const res = await fetch(`${ENDPOINT}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function launchChrome() {
  fs.mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
  fs.chmodSync(PROFILE, 0o700);

  if (process.platform !== 'darwin') {
    throw new Error(`非 macOS 环境暂不支持自动拉起，请手动启动 Chrome 并开放端口 ${PORT}（--user-data-dir=${PROFILE}）`);
  }

  return new Promise((resolve, reject) => {
    execFile(
      'open',
      [
        '-na',
        'Google Chrome',
        '--args',
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${PROFILE}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-features=Translate,MediaRouter',
        'about:blank',
      ],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

async function ensureChrome() {
  let ver = await getVersion();
  if (ver) return ver;

  if (NO_LAUNCH) {
    out({
      ok: false,
      error: 'CDP_UNREACHABLE',
      endpoint: ENDPOINT,
      hint: '调试端口未就绪且指定了 --no-launch；请先运行 scripts/start-chrome.sh 或去掉 --no-launch。',
    });
    process.exit(3);
  }

  log(`未检测到 CDP ${ENDPOINT}，自动启动固定 profile Chrome（${PROFILE}）…`);
  try {
    await launchChrome();
  } catch (e) {
    out({
      ok: false,
      error: 'CHROME_LAUNCH_FAILED',
      endpoint: ENDPOINT,
      profile: PROFILE,
      hint: String(e?.message || e).slice(0, 200),
    });
    process.exit(3);
  }

  for (let i = 1; i <= 30; i++) {
    ver = await getVersion();
    if (ver) return ver;
    await sleep(1000);
  }

  out({
    ok: false,
    error: 'CDP_UNREACHABLE',
    endpoint: ENDPOINT,
    profile: PROFILE,
    hint:
      '已尝试拉起 Chrome 但 30 秒内调试端口未就绪。' +
      '若系统策略禁止调试端口，可换端口重试：--port=9333。',
  });
  process.exit(3);
}

// ---------- 纯原生 CDP 页面封装 ----------
async function listPageTargets() {
  try {
    const listRes = await fetch(`${ENDPOINT}/json/list`, { signal: AbortSignal.timeout(3000) });
    if (!listRes.ok) return [];
    const targets = await listRes.json();
    return Array.isArray(targets) ? targets.filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl) : [];
  } catch {
    return [];
  }
}

async function acquireTab() {
  try {
    const pages = await listPageTargets();
    if (pages.length > 0) {
      const reused =
        pages.find((t) => /^https:\/\/(www\.)?jd\.com(\/|$)/i.test(t.url || '')) ||
        pages.find((t) => !t.url || t.url === 'about:blank' || t.url.startsWith('chrome://newtab')) ||
        pages.find((t) => !/^https:\/\/([^/]+\.)?interact\.jd\.com(\/|$)/i.test(t.url || '')) ||
        pages[0];
      if (reused) {
        await fetch(`${ENDPOINT}/json/activate/${reused.id}`, { signal: AbortSignal.timeout(2000) }).catch(() => {});
        return { target: reused, created: false };
      }
    }
  } catch {}

  let res = await fetch(`${ENDPOINT}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(5000) });
  if (res.status === 405) {
    res = await fetch(`${ENDPOINT}/json/new?about:blank`, { method: 'GET', signal: AbortSignal.timeout(5000) });
  }
  if (!res.ok) {
    throw new Error(`创建标签页失败：HTTP ${res.status}`);
  }
  const target = await res.json();
  if (!target?.webSocketDebuggerUrl) {
    throw new Error('CDP 未返回 webSocketDebuggerUrl');
  }
  return { target, created: true };
}

function connectTab(target) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    let nextId = 1;
    const inflight = new Map();
    const listeners = new Map();

    const on = (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    };

    const send = (method, params = {}, timeoutMs = 25000) =>
      new Promise((res, rej) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          inflight.delete(id);
          rej(new Error(`CDP 调用超时：${method}`));
        }, timeoutMs);
        inflight.set(id, { res, rej, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      } catch {
        return;
      }
      if (msg.id) {
        const p = inflight.get(msg.id);
        if (!p) return;
        inflight.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.res(msg.result);
      } else if (msg.method) {
        const set = listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(msg.params || {});
        }
      }
    });

    ws.addEventListener('close', () => {
      for (const [, p] of inflight) {
        clearTimeout(p.timer);
        p.rej(new Error('CDP WebSocket 已断开'));
      }
      inflight.clear();
    });

    ws.addEventListener('error', (err) => {
      reject(new Error(`CDP WebSocket 连接失败：${err?.message || 'unknown'}`));
    });

    ws.addEventListener('open', async () => {
      try {
        await send('Page.enable');
        await send('Runtime.enable');
        await send('Network.enable');
        await send('Page.bringToFront').catch(() => {});
        resolve({ targetId: target.id, ws, send, on });
      } catch (e) {
        reject(e);
      }
    });
  });
}

const versionInfo = await ensureChrome();
const { target, created: tabCreated } = await acquireTab();
const cdp = await connectTab(target);
log(`已连上 ${ENDPOINT}（${versionInfo.Browser || 'Chrome'}，${tabCreated ? '新建标签页' : '复用已有标签页'}）`);

// ---------- 页面操作原语 ----------
const page = {
  async goto(url, timeoutMs = 45000) {
    let off = () => {};
    const domReady = new Promise((resolve) => {
      off = cdp.on('Page.domContentEventFired', () => resolve(true));
    });
    const timer = sleep(timeoutMs).then(() => false);
    await cdp.send('Page.navigate', { url }).catch(() => {});
    await Promise.race([domReady, timer]);
    off();
  },

  async reload(timeoutMs = 30000) {
    let off = () => {};
    const domReady = new Promise((resolve) => {
      off = cdp.on('Page.domContentEventFired', () => resolve(true));
    });
    const timer = sleep(timeoutMs).then(() => false);
    await cdp.send('Page.reload', { ignoreCache: false }).catch(() => {});
    await Promise.race([domReady, timer]);
    off();
  },

  async evaluate(fn, arg) {
    const expr = arg === undefined ? `(${fn.toString()})()` : `(${fn.toString()})(${JSON.stringify(arg)})`;
    const r = await cdp.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r?.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate error');
    }
    return r?.result?.value;
  },

  async url() {
    return (await page.evaluate(() => location.href).catch(() => '')) || '';
  },

  async waitForSelector(selector, timeoutMs = 15000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const found = await page.evaluate((s) => !!document.querySelector(s), selector).catch(() => false);
      if (found) return true;
      await sleep(250);
    }
    return false;
  },

  async click(selector, timeoutMs = 10000) {
    const ok = await page.waitForSelector(selector, timeoutMs);
    if (!ok) return false;
    const box = await page
      .evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }, selector)
      .catch(() => null);
    if (!box) return false;

    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1,
    });
    return true;
  },

  async close() {
    await fetch(`${ENDPOINT}/json/close/${cdp.targetId}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
  },
};

// ---------- 接口旁听：状态以接口为准，DOM 只用来点 ----------
const api = {};
const pendingBodies = new Map();

cdp.on('Network.responseReceived', ({ requestId, response }) => {
  const url = response?.url || '';
  const m = url.match(/functionId=([a-zA-Z_]+)/);
  if (!m) return;
  if (!/^pc_interact_|^BEAN_BALANCE/.test(m[1])) return;
  const ct = (response?.headers?.['content-type'] || response?.headers?.['Content-Type'] || '').toLowerCase();
  if (!ct.includes('json')) return;
  pendingBodies.set(requestId, m[1]);
});

cdp.on('Network.loadingFinished', async ({ requestId }) => {
  const fnName = pendingBodies.get(requestId);
  if (!fnName) return;
  pendingBodies.delete(requestId);
  try {
    const res = await cdp.send('Network.getResponseBody', { requestId }, 5000);
    const text = res.base64Encoded ? Buffer.from(res.body, 'base64').toString('utf8') : res.body;
    const j = JSON.parse(text);
    if (j && j.success !== false) api[fnName] = j;
  } catch {}
});

cdp.on('Network.loadingFailed', ({ requestId }) => {
  pendingBodies.delete(requestId);
});

const DEGRADE_RE =
  /前方拥堵|内容太火爆|服务器开小差|当前页面异常|请稍后再试|系统繁忙|网络异常|加载失败|稍后重试|请求失败/;
const DRAWER = '.pc-component-drawer-open';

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
      days: signedDays.map((d) => ({
        date: d.signDate,
        signed: d.signStatus === 1,
        reward: d.rewardInfo?.quantity ?? null,
      })),
    },
    tasks: list.map((t) => ({
      name: t.assignmentName,
      limit: t.assignmentTimesLimit,
      done: t.completionCnt,
      finished: t.completionFlag,
    })),
    degrade: null,
  };
}

const bodyText = () => page.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');

const scopeText = (sel) =>
  page
    .evaluate((s) => {
      const el = s ? document.querySelector(s) : document.body;
      return el ? el.innerText : '';
    }, sel)
    .catch(() => '');

/**
 * 异常自愈：只看指定模块的文案，命中降级就点页面自带的「刷新」，
 * 没有就整页重载；最多 RETRY 次。
 */
async function recover(sel = null, tries = RETRY) {
  for (let i = 1; i <= tries; i++) {
    const txt = sel ? await scopeText(sel) : await bodyText();
    const hit = txt.match(DEGRADE_RE);
    if (!hit) return true;
    log(`  ⟳ 检测到「${hit[0]}」，自动刷新（第 ${i}/${tries} 次）`);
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
    if (!clicked) await page.reload();
    await sleep(3000 + i * 1500);
  }
  const t = sel ? await scopeText(sel) : await bodyText();
  return !DEGRADE_RE.test(t);
}

/** 打开首页京豆抽屉。每次进页面先清接口缓存，URL 带时间戳绕缓存 */
async function openDrawer() {
  for (let attempt = 1; attempt <= RETRY + 1; attempt++) {
    delete api.pc_interact_queryInteractiveInfo;
    delete api.pc_interact_querySignDetail;
    delete api.pc_interact_queryMyAccountInfo;

    await page.goto(`https://www.jd.com/?t=${Date.now()}`, 45000);
    await sleep(2500 + attempt * 800);
    if (/passport\.jd\.com/.test(await page.url())) throw new Error('NOT_LOGGED_IN');

    const guest = await page.evaluate(() =>
      /你好[，,]?\s*请登录|免费注册/.test(
        (document.querySelector('.link-user, #ttbar-login, .header') || document.body).innerText
      )
    );
    if (guest) throw new Error('NOT_LOGGED_IN');

    const hasEntry = await page.waitForSelector('.checkin_entry, #checkin_entry', 15000);
    if (!hasEntry) {
      const txt = await bodyText();
      if (/当前页面异常|切换账号/.test(txt)) {
        log('  ⟳ 首页报「当前页面异常」，刷新');
        await recover(null);
        continue;
      }
      log(`  ⟳ 首页签到入口没加载出来，重试（${attempt}/${RETRY + 1}）`);
      continue;
    }

    const clicked = await page.click('.checkin_entry, #checkin_entry', 10000);
    let ok = clicked ? await page.waitForSelector('.task-row, .sign-in-panel', 3000) : false;
    if (!ok) {
      await page.evaluate(() => {
        const el = document.querySelector('.checkin_entry, #checkin_entry');
        if (el) el.click();
      });
      ok = await page.waitForSelector('.task-row, .sign-in-panel', 12000);
    }
    if (ok) {
      await sleep(1200);
      await recover(DRAWER);
      return;
    }
    log(`  ⟳ 抽屉没打开，重试（${attempt}/${RETRY + 1}）`);
  }
  throw new Error('DRAWER_NOT_OPEN');
}

/** 京豆频道兜底签到（证据较弱：只认余额变化） */
async function signViaBeanPage() {
  await page.goto('https://bean.jd.com/myJingBean/list', 45000);
  await sleep(4500);

  const read = () =>
    page.evaluate(() => {
      const c = document.querySelector('#bean-sign-component');
      return {
        found: !!c,
        text: c ? c.innerText.replace(/\n+/g, '|') : '',
        btn: !!c?.querySelector('.btn'),
        beans:
          Number((document.querySelector('.my-card-bean-num')?.textContent || '').replace(/[^\d]/g, '')) || null,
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
  await page.click('#bean-sign-component .btn', 10000);
  await sleep(4000);
  const after = await read();
  const ok = beforeBeans !== null && after.beans !== null && after.beans > beforeBeans;
  return {
    ok,
    via: 'bean',
    verified: ok ? 'balance' : 'none',
    reason: ok ? null : '京豆余额未变化，无法确认到账（请人工看一眼）',
    beforeBeans,
    afterBeans: after.beans,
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

  const label = await page.evaluate(() => {
    const b = document.querySelector('.sign-in-panel__action');
    return b ? b.textContent.trim() : null;
  });
  if (/已领取|已签到|已完成/.test(label || '')) {
    return { ok: true, skipped: true, reason: `按钮已是「${label}」` };
  }

  const clicked = await page.click('.sign-in-panel__action', 10000);
  if (!clicked) {
    log('  ⟳ 抽屉签到按钮缺失，改走京豆频道组件');
    return await signViaBeanPage();
  }
  await sleep(3500);
  await recover(DRAWER);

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

/** 真实随机点击：在目标矩形内随机落点，带人类移动与按压间隔（isTrusted: true） */
async function dispatchRandomClick(tabCdp, box) {
  const x = Math.round(box.left + box.width * (0.25 + Math.random() * 0.5));
  const y = Math.round(box.top + box.height * (0.3 + Math.random() * 0.4));
  await tabCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await sleep(randInt(70, 190));
  await tabCdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await sleep(randInt(50, 140));
  await tabCdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  return { x, y };
}

/** 模拟人类浏览：总滚动时间严格小于 totalMs，随机下上/下下上上等节奏 */
async function humanBrowseTab(tabCdp, totalMs) {
  const deadline = Date.now() + totalMs;
  const patterns = [
    ['down', 'up'],
    ['down', 'down', 'up'],
    ['down', 'down', 'up', 'up'],
    ['down', 'up', 'down', 'up'],
    ['down', 'up', 'down'],
  ];
  const pattern = patterns[randInt(0, patterns.length - 1)];
  const tailMs = Math.min(randInt(900, 2200), Math.floor(totalMs * 0.3));

  const introMs = Math.min(randInt(1000, 1800), Math.max(0, deadline - tailMs - Date.now()));
  if (introMs > 0) await sleep(introMs);

  for (const dir of pattern) {
    const budget = deadline - tailMs - Date.now();
    if (budget < 700) break;
    const delta = dir === 'down' ? randInt(180, 480) : -randInt(140, 380);
    await tabCdp
      .send('Runtime.evaluate', {
        expression: `window.scrollBy({ top: ${delta}, behavior: 'smooth' })`,
      })
      .catch(() => {});
    const stepPause = Math.min(randInt(1200, 3400), Math.max(0, deadline - tailMs - Date.now()));
    if (stepPause > 0) await sleep(stepPause);
  }

  const remain = deadline - Date.now();
  if (remain > 0) await sleep(remain);
}

/** 互动中心签到（保持 jd.com 与 interact.jd.com 两个标签页常开，绝不覆盖 jd.com 主页） */
async function doInteract() {
  const pages = await listPageTargets();
  const existingInteract = pages.find(
    (t) => t.id !== cdp.targetId && /^https:\/\/([^/]+\.)?interact\.jd\.com(\/|$)/i.test(t.url || '')
  );

  let interactTarget = existingInteract || null;
  let interactCreated = false;
  if (!interactTarget) {
    log('  → 未检测到 interact.jd.com 标签页，新建常驻标签页打开');
    let res = await fetch(`${ENDPOINT}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(5000) });
    if (res.status === 405) {
      res = await fetch(`${ENDPOINT}/json/new?about:blank`, { method: 'GET', signal: AbortSignal.timeout(5000) });
    }
    if (!res.ok) throw new Error(`创建互动中心标签页失败：HTTP ${res.status}`);
    interactTarget = await res.json();
    interactCreated = true;
  } else {
    log('  → 检测到已打开的 interact.jd.com 标签页，直接切过去操作');
  }

  await fetch(`${ENDPOINT}/json/activate/${interactTarget.id}`, { signal: AbortSignal.timeout(2000) }).catch(() => {});
  const tempCdp = await connectTab(interactTarget);
  const targetCdp = tempCdp;

  const evalOn = async (fn, arg) => {
    const expr = arg === undefined ? `(${fn.toString()})()` : `(${fn.toString()})(${JSON.stringify(arg)})`;
    const r = await targetCdp.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r?.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate error');
    }
    return r?.result?.value;
  };

  const gotoTarget = async (url, timeoutMs = 45000) => {
    let off = () => {};
    const domReady = new Promise((resolve) => {
      off = targetCdp.on('Page.domContentEventFired', () => resolve(true));
    });
    const timer = sleep(timeoutMs).then(() => false);
    await targetCdp.send('Page.navigate', { url }).catch(() => {});
    await Promise.race([domReady, timer]);
    off();
  };

  const reloadTarget = async (timeoutMs = 30000) => {
    let off = () => {};
    const domReady = new Promise((resolve) => {
      off = targetCdp.on('Page.domContentEventFired', () => resolve(true));
    });
    const timer = sleep(timeoutMs).then(() => false);
    await targetCdp.send('Page.reload', { ignoreCache: false }).catch(() => {});
    await Promise.race([domReady, timer]);
    off();
  };

  try {
    if (interactCreated) {
      await gotoTarget('https://interact.jd.com/', 45000);
      await sleep(4500);
    } else {
      await reloadTarget(30000);
      await sleep(2500);
    }

    const dismissInteractModal = async () => {
      const action = await evalOn(() => {
        const confirmBtn = [...document.querySelectorAll('button, [role="button"], a, div, span')].find((el) => {
          if (el.offsetParent === null) return false;
          const t = (el.innerText || '').trim();
          if (!/^(开心收下|收下|知道了|确定|好的)$/.test(t)) return false;
          const hasSameChild = [...el.children].some((c) => (c.innerText || '').trim() === t);
          if (hasSameChild) return false;
          const r = el.getBoundingClientRect();
          return r.width > 30 && r.height > 20;
        });
        if (confirmBtn) {
          const r = confirmBtn.getBoundingClientRect();
          return {
            type: 'confirm',
            text: (confirmBtn.innerText || '').trim(),
            box: { left: r.left, top: r.top, width: r.width, height: r.height },
          };
        }

        const txt = document.body?.innerText || '';
        if (!/赚更多京豆，下单可抵现金|打开京东APP或者手机浏览器扫一扫|签到成功|恭喜获得京豆|恭喜中奖/.test(txt)) {
          return null;
        }
        const closeCandidates = [...document.querySelectorAll('button, [role="button"], a, div, span, i, svg')].filter(
          (el) => {
            if (el.offsetParent === null) return false;
            const t = (el.innerText || el.textContent || '').trim();
            const cls = String(el.className || '');
            const r = el.getBoundingClientRect();
            if (r.width < 12 || r.width > 64 || r.height < 12 || r.height > 64) return false;
            if (/^[×✕✖xX]$/.test(t)) return true;
            if (/close/i.test(cls) && r.top > 100 && r.top < window.innerHeight - 100) return true;
            return false;
          }
        );
        if (closeCandidates.length > 0) {
          const r = closeCandidates[0].getBoundingClientRect();
          return { type: 'close', box: { left: r.left, top: r.top, width: r.width, height: r.height } };
        }
        return { type: 'escape' };
      }).catch(() => null);

      if (!action) return null;
      if (action.box) {
        await dispatchRandomClick(targetCdp, action.box);
        await sleep(randInt(700, 1400));
        return action.text || action.type;
      }
      if (action.type === 'escape') {
        await targetCdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' }).catch(() => {});
        await targetCdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' }).catch(() => {});
        await sleep(randInt(600, 1200));
        return 'escape';
      }
      return null;
    };

    await dismissInteractModal();

    const read = () =>
      evalOn(() => {
        const c = document.querySelector('#bean-sign-component');
        const t = document.body.innerText;
        const btnEl = c?.querySelector('.btn');
        const btnText = (btnEl?.innerText || '').trim();
        const cur = c?.querySelector('.node.current .text')?.textContent?.trim() || null;
        const alreadySigned =
          /赚更多京豆|已签|已领|明日再来/.test(btnText) ||
          cur === '已签' ||
          /连签\d+天/.test(cur || '') ||
          !!c?.querySelector('.node.current.sign-in');
        return {
          found: !!c,
          congest: /前方拥堵/.test(t),
          prev: c?.querySelector('.node.prev .text')?.textContent?.trim() || null,
          cur,
          btn: !!btnEl,
          btnText,
          alreadySigned,
          beans: document.querySelector('.num-unit')?.textContent?.trim() || null,
        };
      });

    let s = await read();
    for (let i = 0; i < RETRY && s.congest && !s.btn; i++) {
      log(`  ⟳ 互动中心签到组件降级，刷新（${i + 1}/${RETRY}）`);
      const clickedRefresh = await evalOn(() => {
        const b = [...document.querySelectorAll('#bean-sign-component button, #bean-sign-component a, #bean-sign-component div, #bean-sign-component span')].find(
          (e) => (e.textContent || '').trim() === '刷新' && e.offsetParent !== null
        );
        if (!b) return false;
        b.click();
        return true;
      }).catch(() => false);
      if (!clickedRefresh) await reloadTarget(30000);
      await sleep(3000 + i * 1500);
      s = await read();
    }

    if (!s.found) return { ok: false, reusedTab: !!existingInteract, reason: '互动中心未找到签到组件' };
    if (s.congest) {
      return {
        ok: false,
        reusedTab: !!existingInteract,
        reason: '签到组件降级（前方拥堵），刷新与重载均无效',
        beans: s.beans,
      };
    }
    if (DRY) return { dry: true, reusedTab: !!existingInteract, state: s };

    let res;
    if (s.alreadySigned) {
      log(`  ✓ 互动中心今日已签到（${s.btnText || s.cur || '已签'}），跳过点击签到按钮`);
      res = {
        ok: true,
        skipped: true,
        reason: '互动中心今日已签到',
        reusedTab: !!existingInteract,
        state: s,
      };
    } else {
      const box = await evalOn(() => {
        const el = document.querySelector('#bean-sign-component .btn');
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      }).catch(() => null);

      let signModalDismissed = null;
      if (box) {
        await dispatchRandomClick(targetCdp, box);
        await sleep(randInt(2200, 3800));
        signModalDismissed = await dismissInteractModal();
        if (signModalDismissed) {
          log(`  ✓ 已关闭签到弹窗（${signModalDismissed}）`);
        }
        await sleep(1200);
      }

      const after = await read();
      res = {
        ok: after.alreadySigned || after.cur === '已签' || !after.btn,
        reusedTab: !!existingInteract,
        signModalDismissed,
        state: s,
        after,
      };
    }

    if (!WITH_TASKS) return res;

    // ---- 互动中心：1. 先做非关注类任务拿满抽奖次数 ----
    await dismissInteractModal();
    const interactTabId = interactTarget.id;
    const scanInteractTasks = () =>
      evalOn(() => {
        const SKIP_RE = /关注|加购|下单|购买|支付|充值|开通|绑卡|实名|借钱|白条|金融/;
        const candidates = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter((el) => {
          const t = (el.innerText || '').trim();
          if (!/^(去浏览|去领取|立即领取)$/.test(t)) return false;
          if (el.offsetParent === null) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 10 || r.height <= 10) return false;
          // 只取最内层按钮元素
          const hasSameChild = [...el.children].some((c) => /^(去浏览|去领取|立即领取)$/.test((c.innerText || '').trim()));
          return !hasSameChild;
        });

        const tasks = [];
        const seen = new Set();
        for (const btn of candidates) {
          let boxEl = btn.parentElement;
          let rowText = '';
          for (let up = 0; up < 4 && boxEl; up++) {
            const txt = (boxEl.innerText || '').trim();
            if (txt.length > 8 && /抽奖次数|浏览|领取/.test(txt)) {
              const innerBtns = [...boxEl.querySelectorAll('button, [role="button"], a, div, span')].filter((c) =>
                /^(去浏览|去领取|立即领取|去关注|已完成)$/.test((c.innerText || '').trim())
              );
              if (innerBtns.length <= 2) {
                rowText = txt;
                break;
              }
            }
            boxEl = boxEl.parentElement;
          }
          if (!rowText || SKIP_RE.test(rowText)) continue;
          const lines = rowText
            .split(/\n+/)
            .map((x) => x.trim())
            .filter(Boolean);
          const title = (lines[0] || '互动任务').replace(/[（(]\s*\d+\s*\/\s*\d+\s*[)）]/g, '').trim();
          if (seen.has(title)) continue;
          seen.add(title);

          const btnText = (btn.innerText || '').trim();
          const secMatch = rowText.match(/(\d+)\s*[sS秒]/);
          const reqSec = secMatch ? Number(secMatch[1]) : btnText === '去浏览' ? 6 : 0;
          const progMatch = rowText.match(/[（(](\d+)\s*\/\s*(\d+)[)）]/);
          const done = progMatch ? Number(progMatch[1]) : 0;
          const limit = progMatch ? Number(progMatch[2]) : 1;
          tasks.push({
            title,
            btnText,
            reqSec,
            done,
            limit,
            remaining: Math.max(1, limit - done),
          });
        }
        return tasks;
      });

    const getBtnBoxByTitle = (title, btnText) =>
      evalOn(
        ({ title: tName, btnText: bText }) => {
          const norm = (s) => (s || '').replace(/[（(]\s*\d+\s*\/\s*\d+\s*[)）]/g, '');
          const candidates = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter((el) => {
            const t = (el.innerText || '').trim();
            if (t !== bText || el.offsetParent === null) return false;
            const hasSameChild = [...el.children].some((c) => (c.innerText || '').trim() === bText);
            return !hasSameChild;
          });
          for (const btn of candidates) {
            let p = btn.parentElement;
            for (let up = 0; up < 4 && p; up++) {
              if (norm(p.innerText).includes(tName)) {
                btn.scrollIntoView({ block: 'center', inline: 'center' });
                const r = btn.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return null;
                return { left: r.left, top: r.top, width: r.width, height: r.height };
              }
              p = p.parentElement;
            }
          }
          return null;
        },
        { title, btnText }
      ).catch(() => null);

    const plannedTasks = await scanInteractTasks();
    const taskRuns = [];
    let interactClicks = 0;

    for (const t of plannedTasks) {
      for (let round = 1; round <= t.remaining; round++) {
        if (interactClicks >= TASK_MAX) break;
        const box = await getBtnBoxByTitle(t.title, t.btnText);
        if (!box) {
          taskRuns.push({ title: t.title, round, skipped: true, reason: 'done_or_missing' });
          break;
        }

        const beforeIds = new Set((await listPageTargets()).map((p) => p.id));
        await dispatchRandomClick(targetCdp, box);
        interactClicks++;

        if (/领取/.test(t.btnText)) {
          log(`  → 互动任务「${t.title}」点击领取`);
          await sleep(randInt(1500, 2800));
          taskRuns.push({ title: t.title, round, mode: 'claim' });
          continue;
        }

        const waitInteractNav = async (polls = 10) => {
          for (let w = 0; w < polls; w++) {
            await sleep(300);
            const curPages = await listPageTargets();
            const hit = curPages.find((p) => !beforeIds.has(p.id) && p.id !== interactTabId) || null;
            if (hit) return { newTab: hit, navigated: false };
            const curUrl = await evalOn(() => location.href).catch(() => '');
            if (curUrl && !/^https:\/\/([^/]+\.)?interact\.jd\.com\/?(\?|$)/i.test(curUrl)) {
              return { newTab: null, navigated: true };
            }
          }
          return { newTab: null, navigated: false };
        };

        let { newTab, navigated } = await waitInteractNav(10);
        if (!newTab && !navigated) {
          await evalOn(
            ({ title: tName, btnText: bText }) => {
              const norm = (s) => (s || '').replace(/[（(]\s*\d+\s*\/\s*\d+\s*[)）]/g, '');
              const candidates = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter(
                (el) => {
                  const t = (el.innerText || '').trim();
                  if (t !== bText || el.offsetParent === null) return false;
                  const hasSameChild = [...el.children].some((c) => (c.innerText || '').trim() === bText);
                  return !hasSameChild;
                }
              );
              for (const btn of candidates) {
                let p = btn.parentElement;
                for (let up = 0; up < 4 && p; up++) {
                  if (norm(p.innerText).includes(tName)) {
                    btn.click();
                    return true;
                  }
                  p = p.parentElement;
                }
              }
              return false;
            },
            { title: t.title, btnText: t.btnText }
          ).catch(() => false);
          ({ newTab, navigated } = await waitInteractNav(10));
        }

        const minSec = Math.max(TASK_WAIT_MIN, t.reqSec > 0 ? t.reqSec + 2 : TASK_WAIT_MIN);
        const maxSec = Math.max(TASK_WAIT_MAX, minSec);
        const staySec = randInt(minSec, maxSec);

        if (newTab) {
          log(`  → 互动任务「${t.title}」(${round}/${t.remaining}) 打开新标签页，随机停留 ${staySec}s（要求≥${t.reqSec}s）`);
          await fetch(`${ENDPOINT}/json/activate/${newTab.id}`, { signal: AbortSignal.timeout(2000) }).catch(() => {});
          let subCdp = null;
          try {
            subCdp = await connectTab(newTab);
            await humanBrowseTab(subCdp, staySec * 1000);
          } catch {
            await sleep(staySec * 1000);
          } finally {
            try {
              subCdp?.ws?.close();
            } catch {}
            await fetch(`${ENDPOINT}/json/close/${newTab.id}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
          }
          await fetch(`${ENDPOINT}/json/activate/${interactTabId}`, { signal: AbortSignal.timeout(2000) }).catch(() => {});
          await targetCdp.send('Page.bringToFront').catch(() => {});
          taskRuns.push({ title: t.title, round, mode: 'new_tab', reqSec: t.reqSec, waitedSec: staySec });
        } else if (navigated) {
          log(`  → 互动任务「${t.title}」(${round}/${t.remaining}) 当前页跳转，随机停留 ${staySec}s（要求≥${t.reqSec}s）`);
          await humanBrowseTab(targetCdp, staySec * 1000);
          await gotoTarget('https://interact.jd.com/', 45000);
          await sleep(2500);
          await dismissInteractModal();
          taskRuns.push({ title: t.title, round, mode: 'same_tab', reqSec: t.reqSec, waitedSec: staySec });
        } else {
          log(`  ⟳ 互动任务「${t.title}」未弹出新标签页也未跳转，跳过后续重试`);
          taskRuns.push({ title: t.title, round, ok: false, reason: 'no_new_tab' });
          break;
        }

        await sleep(randInt(1500, 3200));
      }
      if (interactClicks >= TASK_MAX) break;
    }

    // ---- 互动中心：2. 拿完次数后，慢慢抽奖（含动画与随机延迟） ----
    await dismissInteractModal();
    await sleep(randInt(1500, 2500));
    const readDrawState = () =>
      evalOn(() => {
        const isVisible = (el) => {
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 15;
        };

        // 1) 优先按文本匹配「立即开奖」（剥离嵌套的「剩余N次」角标文案）
        const textMatches = [...document.querySelectorAll('*')].filter((el) => {
          if (!isVisible(el)) return false;
          const raw = (el.innerText || el.textContent || '').replace(/剩余\s*\d+\s*次/g, '').replace(/\s+/g, '');
          if (raw !== '立即开奖') return false;
          const r = el.getBoundingClientRect();
          return r.width <= 420 && r.height <= 120;
        });

        let drawBtn =
          textMatches.find((el) => {
            const r = el.getBoundingClientRect();
            return r.width >= 80 && r.height >= 28;
          }) ||
          textMatches[0] ||
          null;

        // 2) 若「立即开奖」是图片/背景图按钮（无文本），则以「剩余N次」角标为锚点找其正下方按钮
        if (!drawBtn) {
          const badge = [...document.querySelectorAll('*')].find((el) => {
            if (!isVisible(el)) return false;
            const t = (el.innerText || el.textContent || '').replace(/\s+/g, '');
            if (!/^剩余\d+次$/.test(t)) return false;
            return el.children.length === 0 || [...el.children].every((c) => !/^剩余\d+次$/.test((c.innerText || '').replace(/\s+/g, '')));
          });
          if (badge) {
            const br = badge.getBoundingClientRect();
            const near = [...document.querySelectorAll('button, [role="button"], a, div, img')].filter((el) => {
              if (el === badge || el.contains(badge) && el.getBoundingClientRect().height > 120) return false;
              if (!isVisible(el)) return false;
              const r = el.getBoundingClientRect();
              if (r.width < 90 || r.width > 360 || r.height < 28 || r.height > 90) return false;
              return r.top >= br.top - 20 && r.top <= br.bottom + 70 && r.right >= br.left - 40 && r.left <= br.right + 30;
            });
            near.sort((a, b) => {
              const ra = a.getBoundingClientRect();
              const rb = b.getBoundingClientRect();
              return rb.width * rb.height - ra.width * ra.height;
            });
            drawBtn = near[0] || null;
          }
        }

        let box = null;
        let occluded = false;
        if (drawBtn) {
          drawBtn.scrollIntoView({ block: 'center', inline: 'center' });
          const r = drawBtn.getBoundingClientRect();
          if (r.width > 20 && r.height > 15) {
            box = { left: r.left, top: r.top, width: r.width, height: r.height };
            const cx = r.left + r.width * 0.45;
            const cy = r.top + r.height * 0.55;
            const topEl = document.elementFromPoint(cx, cy);
            if (topEl && topEl !== drawBtn && !drawBtn.contains(topEl) && !topEl.contains(drawBtn)) {
              occluded = true;
            }
          }
        }

        let remainText = '';
        let p = drawBtn?.parentElement;
        for (let up = 0; up < 4 && p; up++) {
          const txt = p.innerText || '';
          if (/剩余\s*\d+\s*次/.test(txt)) {
            remainText = txt;
            break;
          }
          p = p.parentElement;
        }
        if (!remainText) remainText = document.body.innerText || '';
        const m = remainText.match(/剩余\s*(\d+)\s*次/);
        return { box, hasDrawBtn: !!box, occluded, remainingDraws: m ? Number(m[1]) : 0 };
      });

    const dismissDrawModal = async () => {
      const modalBox = await evalOn(() => {
        const btns = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter((el) => {
          if (el.offsetParent === null) return false;
          const t = (el.innerText || '').trim();
          if (!/^(继续抽|继续抽奖|再抽一次|开心收下|收下|知道了|确定|好的|关闭)$/.test(t)) return false;
          const hasSameChild = [...el.children].some((c) => (c.innerText || '').trim() === t);
          if (hasSameChild) return false;
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 15;
        });
        const target = btns[0];
        if (target) {
          const r = target.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height, text: (target.innerText || '').trim() };
        }

        // 兜底：匹配开奖弹窗上的 × 图标关闭按钮
        const closeIcons = [...document.querySelectorAll('button, [role="button"], a, div, span, i, svg')].filter(
          (el) => {
            if (el.offsetParent === null) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 12 || r.width > 64 || r.height < 12 || r.height > 64) return false;
            const t = (el.innerText || el.textContent || '').trim();
            const cls = String(el.className || '');
            if (/^[×✕✖xX]$/.test(t)) return true;
            if (/close/i.test(cls) && r.top > 80 && r.top < window.innerHeight - 80) return true;
            return false;
          }
        );
        if (closeIcons.length > 0) {
          const r = closeIcons[0].getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height, text: 'close_icon' };
        }
        return null;
      }).catch(() => null);

      if (modalBox) {
        await dispatchRandomClick(targetCdp, modalBox);
        await sleep(randInt(800, 1600));
        return modalBox.text;
      }
      return null;
    };

    const drawRuns = [];
    let lastRemaining = null;
    let stagnantCount = 0;
    let stoppedReason = null;
    for (let drawIdx = 1; drawIdx <= 20; drawIdx++) {
      let ds = await readDrawState();
      if (!ds.box || ds.remainingDraws <= 0) break;

      if (ds.occluded) {
        log(`  ⟳ 第 ${drawIdx} 次抽奖前检测到「立即开奖」被弹窗遮挡，尝试关闭弹窗`);
        const cleared = (await dismissDrawModal()) || (await dismissInteractModal());
        if (cleared) {
          await sleep(randInt(600, 1200));
          ds = await readDrawState();
        }
        if (!ds.box || ds.remainingDraws <= 0) break;
        if (ds.occluded) {
          log(`  ⚠ 弹窗仍遮挡「立即开奖」（未能关闭），熔断停止抽奖`);
          stoppedReason = 'draw_button_occluded';
          break;
        }
      }

      if (lastRemaining !== null && ds.remainingDraws >= lastRemaining) {
        stagnantCount++;
        if (stagnantCount >= 2) {
          log(`  ⚠ 连续 ${stagnantCount} 轮抽奖剩余次数未下降（保持 ${ds.remainingDraws} 次），熔断停止抽奖`);
          stoppedReason = 'remaining_stagnant';
          break;
        }
      } else {
        stagnantCount = 0;
      }
      lastRemaining = ds.remainingDraws;

      log(`  → 天天抽奖 第 ${drawIdx} 次（当前剩余 ${ds.remainingDraws} 次），真实随机点击「立即开奖」`);
      await dispatchRandomClick(targetCdp, ds.box);

      // 等开奖动画完成（5~9 秒随机）
      const animWaitSec = randInt(5, 9);
      await sleep(animWaitSec * 1000);
      const dismissed = (await dismissDrawModal()) || (await dismissInteractModal());
      drawRuns.push({ drawIdx, remainingBefore: ds.remainingDraws, animWaitSec, dismissed });

      // 两次抽奖之间的随机间隔（2~5 秒）
      await sleep(randInt(2000, 5000));
    }

    const finalDrawState = await readDrawState();
    res.interactTasks = { planned: plannedTasks, clicks: interactClicks, runs: taskRuns };
    res.lottery = {
      hasDrawBtn: finalDrawState.hasDrawBtn,
      drawsDone: drawRuns.length,
      remainingAfter: finalDrawState.remainingDraws,
      ...(stoppedReason ? { stoppedReason } : {}),
      runs: drawRuns,
    };
    return res;
  } finally {
    if (tempCdp) {
      try {
        tempCdp.ws.close();
      } catch {}
      await fetch(`${ENDPOINT}/json/activate/${cdp.targetId}`, { signal: AbortSignal.timeout(2000) }).catch(() => {});
      await cdp.send('Page.bringToFront').catch(() => {});
    }
  }
}

/** 打开 jd.com 等你登录。不代填、不点验证码 */
async function waitLogin() {
  await page.goto('https://www.jd.com/', 45000);
  log(`  标签页已打开，请在**这个 Chrome 窗口**里登录京东。最多等 ${WAIT_MIN} 分钟。`);
  const until = Date.now() + WAIT_MIN * 60000;
  let last = '';
  while (Date.now() < until) {
    const st = await page
      .evaluate(() => {
        const t = (document.body || {}).innerText || '';
        return {
          guest: /你好[，,]?\s*请登录|免费注册/.test(t),
          entry: !!document.querySelector('.checkin_entry, #checkin_entry'),
        };
      })
      .catch(() => ({ guest: true, entry: false }));
    if (!st.guest && st.entry) {
      log('  ✓ 检测到已登录');
      return { ok: true, url: (await page.url()).split('?')[0] };
    }
    const now = st.guest ? 'still-guest' : 'entry-missing';
    if (now !== last) {
      log(`  … 等待登录（${now}）`);
      last = now;
    }
    await sleep(3000);
  }
  return { ok: false, reason: `等了 ${WAIT_MIN} 分钟仍未检测到登录` };
}

/** 今日浏览任务：随机停留 + 模拟滚动 + 自动关闭新标签页并回到主页 */
async function doTasks() {
  const initialSnap = snapshot();
  const beforeBeans = initialSnap.beans;
  const domRows = await page.evaluate(() => {
    return [...document.querySelectorAll('.task-row')].map((row, idx) => {
      const name = (row.querySelector('.task-row__name')?.textContent || '').trim();
      const desc = (row.querySelector('.task-row__desc')?.textContent || '').trim();
      const btn = row.querySelector('.task-row__btn');
      const btnText = (btn?.textContent || '').trim();
      const done = !btn || btn.classList.contains('task-row__btn--done') || /已完成|已领取/.test(btnText);
      return { idx, name, desc, btnText, done };
    });
  });

  const SKIP_RE = /下单|购买|支付|充值|开通|绑卡|实名|借钱|白条|金融/;
  const BROWSE_RE = /浏览|逛|看|会场|频道|商品|抽奖|娱乐/;

  const eligible = [];
  for (const row of domRows) {
    if (row.done || row.btnText !== '去完成') continue;
    const text = `${row.name} ${row.desc}`;
    if (SKIP_RE.test(text) || !BROWSE_RE.test(text)) continue;
    const apiTask = initialSnap.tasks[row.idx] || initialSnap.tasks.find((t) => row.name.includes(t.name));
    const limit = Number(apiTask?.limit) || 1;
    const done = Number(apiTask?.done) || 0;
    if (apiTask && (apiTask.finished || (limit > 0 && done >= limit))) continue;
    const remaining = Math.max(1, limit - done);
    eligible.push({ ...row, matchName: apiTask?.name || row.name, limit, done, remaining });
  }

  if (DRY) {
    return {
      dry: true,
      waitRangeSec: [TASK_WAIT_MIN, TASK_WAIT_MAX],
      maxClicks: TASK_MAX,
      planned: eligible,
    };
  }

  if (eligible.length === 0) {
    return { ok: true, skipped: true, reason: '当前没有可执行的浏览任务', beforeBeans, afterBeans: beforeBeans };
  }

  const runs = [];
  let clicksDone = 0;

  for (const task of eligible) {
    for (let round = 1; round <= task.remaining; round++) {
      if (clicksDone >= TASK_MAX) break;

      const hasDrawer = await page.waitForSelector('.task-row', 1500);
      if (!hasDrawer) {
        const clickedEntry = await page.evaluate(() => {
          const el = document.querySelector('.checkin_entry, #checkin_entry');
          if (!el) return false;
          el.click();
          return true;
        });
        if (!clickedEntry || !(await page.waitForSelector('.task-row', 4000))) {
          await openDrawer();
        }
      }

      const rowState = await page.evaluate(
        ({ matchName, fallbackIdx }) => {
          const rows = [...document.querySelectorAll('.task-row')];
          const row =
            rows.find((r) => (r.querySelector('.task-row__name')?.textContent || '').trim().includes(matchName)) ||
            rows[fallbackIdx];
          const btn = row?.querySelector('.task-row__btn');
          if (!btn) return { ready: false, reason: 'missing' };
          const txt = (btn.textContent || '').trim();
          if (btn.classList.contains('task-row__btn--done') || /已完成|已领取/.test(txt)) {
            return { ready: false, reason: 'already_done' };
          }
          return { ready: true, txt };
        },
        { matchName: task.matchName, fallbackIdx: task.idx }
      );

      if (!rowState.ready) {
        runs.push({ name: task.name, round, skipped: true, reason: rowState.reason });
        break;
      }

      const beforeIds = new Set((await listPageTargets()).map((t) => t.id));
      const box = await page
        .evaluate(
          ({ matchName, fallbackIdx }) => {
            const rows = [...document.querySelectorAll('.task-row')];
            const row =
              rows.find((r) => (r.querySelector('.task-row__name')?.textContent || '').trim().includes(matchName)) ||
              rows[fallbackIdx];
            const btn = row?.querySelector('.task-row__btn');
            if (!btn) return null;
            btn.scrollIntoView({ block: 'center', inline: 'center' });
            const r = btn.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return null;
            return { left: r.left, top: r.top, width: r.width, height: r.height };
          },
          { matchName: task.matchName, fallbackIdx: task.idx }
        )
        .catch(() => null);

      if (!box) {
        runs.push({ name: task.name, round, ok: false, reason: 'click_failed' });
        break;
      }

      // 优先派发 CDP 真实随机鼠标事件（isTrusted: true），再按需回退到 DOM btn.click()
      await dispatchRandomClick(cdp, box);

      clicksDone++;
      const waitNavOrTab = async (polls = 9) => {
        for (let w = 0; w < polls; w++) {
          await sleep(300);
          const pages = await listPageTargets();
          const hit = pages.find((t) => !beforeIds.has(t.id) && t.id !== cdp.targetId) || null;
          if (hit) return { newTab: hit, navigated: false };
          const u = await page.url();
          if (!/^https:\/\/www\.jd\.com\/?(\?|$)/i.test(u)) return { newTab: null, navigated: true };
        }
        return { newTab: null, navigated: false };
      };

      let { newTab, navigated } = await waitNavOrTab(9);
      if (!newTab && !navigated) {
        await page
          .evaluate(
            ({ matchName, fallbackIdx }) => {
              const rows = [...document.querySelectorAll('.task-row')];
              const row =
                rows.find((r) => (r.querySelector('.task-row__name')?.textContent || '').trim().includes(matchName)) ||
                rows[fallbackIdx];
              const btn = row?.querySelector('.task-row__btn');
              if (btn) btn.click();
            },
            { matchName: task.matchName, fallbackIdx: task.idx }
          )
          .catch(() => {});
        ({ newTab, navigated } = await waitNavOrTab(9));
      }

      const staySec = randInt(TASK_WAIT_MIN, TASK_WAIT_MAX);

      if (newTab) {
        log(`  → 任务「${task.name}」(${round}/${task.remaining}) 打开新标签页，随机停留 ${staySec}s`);
        await fetch(`${ENDPOINT}/json/activate/${newTab.id}`, { signal: AbortSignal.timeout(2000) }).catch(() => {});

        let subCdp = null;
        try {
          subCdp = await connectTab(newTab);
          await humanBrowseTab(subCdp, staySec * 1000);
        } catch {
          await sleep(staySec * 1000);
        } finally {
          try {
            subCdp?.ws?.close();
          } catch {}
          await fetch(`${ENDPOINT}/json/close/${newTab.id}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
        }

        await fetch(`${ENDPOINT}/json/activate/${cdp.targetId}`, { signal: AbortSignal.timeout(2000) }).catch(() => {});
        await cdp.send('Page.bringToFront').catch(() => {});
        runs.push({ name: task.name, round, mode: 'new_tab', waitedSec: staySec, closedNewTab: true });
      } else {
        const curUrl = await page.url();
        if (!/^https:\/\/www\.jd\.com\/?(\?|$)/i.test(curUrl)) {
          log(`  → 任务「${task.name}」(${round}/${task.remaining}) 当前页跳转，随机停留 ${staySec}s 后返回`);
          await humanBrowseTab(cdp, staySec * 1000);
          await openDrawer();
          runs.push({ name: task.name, round, mode: 'same_tab', waitedSec: staySec, returned: true });
        } else {
          log(`  ⟳ 任务「${task.name}」点击后未打开新页也未跳转，跳过后续重试`);
          runs.push({ name: task.name, round, ok: false, reason: 'no_navigation' });
          break;
        }
      }

      await sleep(randInt(1500, 3500));
    }
    if (clicksDone >= TASK_MAX) break;
  }

  // 不整页刷新 jd.com，直接等抽屉自身回传更新后读取最新 DOM 与接口快照
  await sleep(1500);
  const afterDomTasks = await page
    .evaluate(() =>
      [...document.querySelectorAll('.task-row')].map((row) => ({
        name: (row.querySelector('.task-row__name')?.textContent || '').trim(),
        btnText: (row.querySelector('.task-row__btn')?.textContent || '').trim(),
      }))
    )
    .catch(() => []);
  const after = snapshot();
  return {
    ok: true,
    waitRangeSec: [TASK_WAIT_MIN, TASK_WAIT_MAX],
    clicksDone,
    beforeBeans,
    afterBeans: after.beans,
    beanDelta: beforeBeans !== null && after.beans !== null ? after.beans - beforeBeans : null,
    runs,
    afterTasks: after.tasks,
    afterDomTasks,
  };
}

// ---------- 主流程 ----------
let code = 0;
try {
  const report = {
    cmd,
    via: 'cdp-native',
    endpoint: ENDPOINT,
    profile: PROFILE,
    dry: DRY,
    at: new Date().toLocaleString('zh-CN'),
  };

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
    if (cmd === 'tasks' || (cmd === 'all' && WITH_TASKS)) report.tasks = await doTasks();
    if (cmd === 'all') report.interact = await doInteract();
    if (cmd === 'status') report.status = st;
  }

  const notifyMac = async (bodyText) => {
    if (process.platform !== 'darwin' || DRY || !['sign', 'tasks', 'interact', 'all'].includes(cmd)) return;
    const safe = String(bodyText || `命令 ${cmd} 执行完成`).replace(/["\\]/g, ' ').slice(0, 180);
    await new Promise((resolve) => {
      execFile(
        'osascript',
        ['-e', `display notification "${safe}" with title "京东京豆自动任务"`],
        { timeout: 3000 },
        (err) => {
          if (err) log(`  ⚠ macOS 提醒发送失败：${err.message}`);
          resolve();
        }
      );
    });
  };

  out(report);
  if (process.platform === 'darwin' && !DRY && ['sign', 'tasks', 'interact', 'all'].includes(cmd)) {
    const parts = [];
    if (report.sign) {
      if (report.sign.skipped) parts.push('首页已签');
      else parts.push(report.sign.ok ? `首页签到+${report.sign.reward ?? '?'}` : '首页签到失败');
    }
    if (report.tasks) {
      const okRuns = (report.tasks.runs || []).filter((r) => r.mode).length;
      parts.push(`浏览${okRuns}次`);
    }
    if (report.interact) {
      const i = report.interact;
      parts.push(i.skipped ? '互动已签' : i.ok ? '互动已签' : '互动失败');
      if (i.interactTasks) {
        const itOk = (i.interactTasks.runs || []).filter((r) => r.mode).length;
        parts.push(`互动任务${itOk}次`);
      }
      if (i.lottery) {
        parts.push(`抽奖${i.lottery.drawsDone}次(余${i.lottery.remainingAfter})`);
      }
    }
    const beans =
      report.tasks?.afterBeans ??
      report.sign?.beans ??
      report.before?.beans ??
      report.interact?.after?.beans ??
      report.interact?.state?.beans;
    if (beans !== null && beans !== undefined) parts.push(`京豆${beans}`);
    await notifyMac(parts.join('｜') || `命令 ${cmd} 执行完成`);
  }
} catch (e) {
  const msg = String(e?.message || e);
  const safeUrl = (await page.url()).split('?')[0];
  let errSummary = `执行异常：${msg.slice(0, 80)}`;
  if (/NOT_LOGGED_IN/.test(msg)) {
    errSummary = '登录态失效，请运行 login 手动登录';
    out({
      ok: false,
      error: 'NOT_LOGGED_IN',
      profile: PROFILE,
      hint:
        '这个 Chrome profile 里没有有效登录态。请跑 `node scripts/cdp-sign.mjs login`，' +
        '在弹出的标签页里手动登录（验证码/滑块你自己操作），登录完再跑签到。',
    });
  } else if (/DRAWER_NOT_OPEN/.test(msg)) {
    errSummary = '首页签到抽屉未打开（可能降级或风控）';
    out({ ok: false, error: 'DRAWER_NOT_OPEN', hint: '首页签到抽屉没打开，多半是降级或被风控；稍后重试' });
  } else {
    out({ ok: false, error: msg.slice(0, 400), url: safeUrl });
  }
  if (process.platform === 'darwin' && !DRY && ['sign', 'tasks', 'interact', 'all'].includes(cmd)) {
    const safe = errSummary.replace(/["\\]/g, ' ').slice(0, 180);
    await new Promise((resolve) => {
      execFile(
        'osascript',
        ['-e', `display notification "${safe}" with title "京东京豆自动任务（异常）"`],
        { timeout: 3000 },
        () => resolve()
      );
    });
  }
  code = 1;
} finally {
  // 保持 jd.com 与 interact.jd.com 常开，绝不关闭主标签页或 Chrome 实例本身
  try {
    cdp.ws.close();
  } catch {}
}
process.exit(code);
