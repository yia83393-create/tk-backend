const express = require('express');
const cors = require('cors');
const { chromium } = require('playwright');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const TASKS = {};
const HEADLESS = process.env.HEADLESS !== '0';
const MANUAL_WAIT = +(process.env.MANUAL_WAIT || 120);
const PORT = +(process.env.PORT || 8000);

function newTask() {
 const tid = uuidv4().replace(/-/g, '');
  TASKS[tid] = { log: [], done: false, shot: Buffer.alloc(0), error: null, result: null };
  return tid;
}

function log(tid, msg, level = 'info') {
  if (TASKS[tid]) TASKS[tid].log.push({ msg: String(msg), level });
}

async function shot(tid, page) {
  try {
    TASKS[tid].shot = await page.screenshot();
  } catch (e) {}
}

app.get('/api/health', (req, res) => res.json({ ok: true, headless: HEADLESS }));

app.post('/api/run', (req, res) => {
  const tid = newTask();
  worker(tid, req.body || {}).catch((e) => {
    if (TASKS[tid]) {
      TASKS[tid].error = e.message;
      log(tid, '失败：' + e.message, 'err');
      TASKS[tid].done = true;
    }
  });
  res.json({ task_id: tid });
});

app.get('/api/log/:tid', (req, res) => {
 const t = TASKS[req.params.tid];
  if (!t) return res.json({ log: [], done: true, error: 'not found', result: null });
  res.json({ log: t.log, done: t.done, error: t.error, result: t.result });
});

app.get('/api/shot/:tid', (req, res) => {
  const t = TASKS[req.params.tid];
  res.set('Content-Type', 'image/png');
 res.send(t ? t.shot : Buffer.alloc(0));
});

async function makeContext(browser, body) {
  const fp = body.fingerprint || {};
  const opts = {
    userAgent:
      fp.ua ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    locale: fp.lang || 'en-US',
    viewport: { width: fp.w || 1366, height: fp.h || 768 },
  };
  if (fp.tz) opts.timezoneId = fp.tz;
  const p = body.proxy;
  if (p && p.host) {
    opts.proxy = {
      server: `${p.type || 'http'}://${p.host}:${p.port || ''}`,
      username: p.user || '',
      password: p.pass || '',
    };
 }
  return browser.newContext(opts);
}

async function applyCookie(ctx, cookieStr) {
  if (!cookieStr) return;
  try {
    const cs = JSON.parse(cookieStr);
    if (Array.isArray(cs)) await ctx.addCookies(cs);
  } catch (e) {}
}

async function dumpCookie(ctx) {
 try {
    return JSON.stringify(await ctx.cookies());
  } catch (e) {
    return '';
  }
}

async function doRegister(tid, browser, body) {
 const ctx = await makeContext(browser, body);
  const page = await ctx.newPage();
 await page.goto('https://www.tiktok.com/signup/phone-or-email/email', {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await shot(tid, page);
  log(tid, '已打开注册页');

  for (const sel of ['input[name="email"]', 'input[type="email"]']) {
    try {
      await page.fill(sel, body.email || '', { timeout: 6000 });
      break;
    } catch (e) {}
 }
  log(tid, '已填邮箱');

  try {
    await page.fill('input[type="password"]', body.password || '', { timeout: 6000 });
  } catch (e) {}
  log(tid, '已填密码');
  await shot(tid, page);

  for (const sel of ['button[type="submit"]', 'button:has-text("Sign up")', 'button:has-text("Next")']) {
    try {
      await page.click(sel, { timeout: 6000 });
      break;
    } catch (e) {}
  }
 log(tid, '已提交，等待滑块');
 await shot(tid, page);

  const end = Date.now() + MANUAL_WAIT * 1000;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 3000));
    await shot(tid, page);
    const cs = await ctx.cookies();
    if (cs.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss')) {
      log(tid, '检测到登录 cookie', 'ok');
      break;
    }
  }

  const cookie = await dumpCookie(ctx);
  await ctx.close();
  if (!cookie || cookie === '[]') throw new Error('未获取到 cookie，滑块未过');
 return { cookie };
}

async function doCheck(tid, browser, body) {
  const ctx = await makeContext(browser, body);
 await applyCookie(ctx, body.cookie);
  const page = await ctx.newPage();
  await page.goto(`https://www.tiktok.com/@${body.username || ''}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await new Promise((r) => setTimeout(r, 2000));
  await shot(tid, page);
  const html = await page.content();
  const banned = html.includes("Couldn't find this account") || html.includes('找不到');
 log(tid, banned ? '不存在' : '存在');
  await ctx.close();
  return { alive: !banned };
}

async function doWarmup(tid, browser, body) {
  const ctx = await makeContext(browser, body);
  await applyCookie(ctx, body.cookie);
  const page = await ctx.newPage();
  await page.goto('https://www.tiktok.com/foryou', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await shot(tid, page);
 const minutes = +(body.minutes || 5);
  log(tid, `养号 ${minutes} 分钟`);
  const end = Date.now() + minutes * 60 * 1000;
 while (Date.now() < end) {
    await page.mouse.wheel(0, 900);
    await new Promise((r) => setTimeout(r, 3000));
    if (Math.random() < 0.3) {
      try {
        await page.click('button[data-e2e="like-icon"]', { timeout: 2000 });
        log(tid, '点赞');
      } catch (e) {}
    }
    await shot(tid, page);
    await new Promise((r) => setTimeout(r, 2000 + Math.random() * 3000));
  }
  await ctx.close();
  return { ok: true };
}

async function doProfile(tid, browser, body) {
  const ctx = await makeContext(browser, body);
  await applyCookie(ctx, body.cookie);
  const page = await ctx.newPage();
  await page.goto('https://www.tiktok.com/profile', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await new Promise((r) => setTimeout(r, 2000));
  await shot(tid, page);

  for (const sel of ['button:has-text("Edit profile")', 'button:has-text("编辑资料")', '[data-e2e="edit-profile-button"]']) {
    try {
      await page.click(sel, { timeout: 6000 });
      break;
    } catch (e) {}
  }
  await new Promise((r) => setTimeout(r, 2000));
  await shot(tid, page);

 if (body.name) {
    for (const sel of ['input[name="nickname"]', 'input[placeholder*="Name"]']) {
      try {
        await page.fill(sel, body.name, { timeout: 5000 });
        break;
      } catch (e) {}
    }
  }
  if (body.bio) {
    for (const sel of ['textarea[name="signature"]', 'textarea[placeholder*="Bio"]']) {
      try {
        await page.fill(sel, body.bio, { timeout: 5000 });
        break;
      } catch (e) {}
    }
  }

  const av = body.avatar || '';
  if (av.startsWith('data:image')) {
    try {
      const data = av.split(',')[1];
      const tmp = path.join(os.tmpdir(), `av_${Date.now()}.jpg`);
      fs.writeFileSync(tmp, Buffer.from(data, 'base64'));
      await page.setInputFiles('input[type="file"]', tmp);
      await new Promise((r) => setTimeout(r, 2000));
      fs.unlinkSync(tmp);
    } catch (e) {
      log(tid, '头像上传失败：' + e.message, 'warn');
    }
  }

  await shot(tid, page);
  for (const sel of ['button:has-text("Save")', 'button:has-text("保存")']) {
    try {
      await page.click(sel, { timeout: 6000 });
      break;
    } catch (e) {}
  }
  await new Promise((r) => setTimeout(r, 2000));
  await shot(tid, page);
 await ctx.close();
  return { ok: true };
}

async function doCollect(tid, browser, body) {
  const ctx = await makeContext(browser, body);
  await applyCookie(ctx, body.cookie);
  const page = await ctx.newPage();
  const kw = body.keyword;
 const count = +(body.count || 20);

  if (kw) {
    await page.goto(`https://www.tiktok.com/search/user?q=${encodeURIComponent(kw)}`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
  } else {
    await page.goto('https://www.tiktok.com/foryou', { waitUntil: 'domcontentloaded', timeout: 60000 });
  }
  await new Promise((r) => setTimeout(r, 3000));
  await shot(tid, page);

  const users = [];
  const seen = new Set();
  for (let i = 0; i < 5; i++) {
    try {
      const hrefs = await page.$$eval('a[href^="/@"]', (els) => els.map((e) => e.getAttribute('href')));
      for (const h of hrefs) {
        const u = h.replace('/@', '').split('/')[0].split('?')[0];
        if (u && !seen.has(u)) {
          seen.add(u);
          users.push({ username: u, uid: '', region: '' });
        }
        if (users.length >= count) break;
      }
    } catch (e) {}
    if (users.length >= count) break;
    await page.mouse.wheel(0, 1200);
    await new Promise((r) => setTimeout(r, 2000));
    await shot(tid, page);
  }

  log(tid, `抓到 ${users.length} 个`);
  await ctx.close();
  return { users };
}

async function doDm(tid, browser, body) {
  const ctx = await makeContext(browser, body);
  await applyCookie(ctx, body.cookie);
  const page = await ctx.newPage();
  await page.goto(`https://www.tiktok.com/@${body.target || ''}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await new Promise((r) => setTimeout(r, 2000));
  await shot(tid, page);

  let clicked = false;
  for (const sel of ['button:has-text("Message")', 'button:has-text("消息")', 'a[href*="/messages"]']) {
    try {
      await page.click(sel, { timeout: 6000 });
      clicked = true;
      break;
    } catch (e) {}
  }
  if (!clicked) {
    await ctx.close();
    throw new Error('未找到消息按钮');
  }
  await new Promise((r) => setTimeout(r, 3000));
  await shot(tid, page);

 try {
    await page.fill('div[contenteditable="true"]', body.text || '', { timeout: 8000 });
    await page.keyboard.press('Enter');
    log(tid, '已发送');
  } catch (e) {
    await ctx.close();
    throw new Error('发送失败：' + e.message);
  }

  await new Promise((r) => setTimeout(r, 2000));
 await shot(tid, page);
  await ctx.close();
  return { ok: true };
}

async function worker(tid, body) {
 let browser;
  try {
    browser = await chromium.launch({
      headless: HEADLESS,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
      ],
    });
    log(tid, '浏览器已启动');
    const fn = {
      register: doRegister,
      check: doCheck,
      warmup: doWarmup,
      profile: doProfile,
      collect: doCollect,
      dm: doDm,
    }[body.action];
    if (!fn) throw new Error('未知 action: ' + body.action);
    TASKS[tid].result = await fn(tid, browser, body);
    log(tid, '完成', 'ok');
  } catch (e) {
    TASKS[tid].error = e.message;
    log(tid, '失败：' + e.message, 'err');
  } finally {
    if (browser) await browser.close().catch(() => {});
    TASKS[tid].done = true;
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server on ${PORT}, headless=${HEADLESS}`);
});
