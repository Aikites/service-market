// scripts/site-check.mjs —— 全站巡检：在临时目录 + 随机端口起一个真实实例，跑端到端断言。
//
// 为什么要有它：单元测试覆盖的是模块边界，`npm run verify` 覆盖的是仓库闸门，
// 两者都不会真的"打开页面点一遍"。这个脚本用真实 HTTP 走完关键链路，
// 并且**不碰仓库 data/**（所有数据文件指向 mkdtemp 目录）。
//
// 用法：
//   node scripts/site-check.mjs             # 跑全部检查
//   node scripts/site-check.mjs --verbose   # 失败时打印响应体
//
// 退出码：0 全部通过；1 有失败项（会列出名字与原因）。

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIdNumber } from './lib/uniq-id.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VERBOSE = process.argv.includes('--verbose');

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// SOI + APP1(Exif，含 GPS 明文) + EOI
function jpegWithExif() {
  const exif = Buffer.from('Exif\0\0GPSLatitude=31.23N;Make=SecretPhone;', 'ascii');
  const segment = Buffer.alloc(4 + exif.length);
  segment[0] = 0xff;
  segment[1] = 0xe1;
  segment.writeUInt16BE(exif.length + 2, 2);
  exif.copy(segment, 4);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), segment, Buffer.from([0xff, 0xd9])]);
}

const results = [];
function pass(name, detail = '') {
  results.push({ name, ok: true, detail });
  console.log(`  PASS  ${name}${detail ? `（${detail}）` : ''}`);
}
function fail(name, error) {
  results.push({ name, ok: false, detail: String(error && error.message ? error.message : error) });
  console.log(`  FAIL  ${name} —— ${error && error.message ? error.message : error}`);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail || '');
  } catch (error) {
    fail(name, error);
  }
}

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'sm-check-'));
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: '0',
    NODE_ENV: 'test',
    AUTH_DATA_FILE: join(dir, 'auth.json'),
    FORUM_DATA_FILE: join(dir, 'forum.json'),
    ORDERS_DATA_FILE: join(dir, 'orders.json'),
    MESSAGES_DATA_FILE: join(dir, 'messages.json'),
    REVIEWS_DATA_FILE: join(dir, 'reviews.json'),
    REPORTS_DATA_FILE: join(dir, 'reports.json'),
    RISK_DATA_FILE: join(dir, 'risk.json'),
    NOTIFICATIONS_DATA_FILE: join(dir, 'notifications.json'),
    SOCIAL_DATA_FILE: join(dir, 'social.json'),
    SHARES_DATA_FILE: join(dir, 'shares.json'),
    PROFILES_DATA_FILE: join(dir, 'profiles.json'),
    FAVORITES_DATA_FILE: join(dir, 'favorites.json'),
    PAYMENTS_DATA_FILE: join(dir, 'payments.json'),
    // 巡检主流程仍是「发单→接单→完成」，保证金单独用 --deposit 打开更清晰；
    // 这里默认关掉，保证 26 项老检查语义不变。
    DEPOSIT_REQUIRED: '0',
    UPLOAD_DIR: join(dir, 'uploads'),
    UPLOAD_INDEX_FILE: join(dir, 'uploads.json'),
    MAIL_OUTBOX_DIR: join(dir, 'outbox'),
    ADMIN_EMAIL: 'admin@example.com',
    ADMIN_PASSWORD: 'Admin-pass-123',
  };

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`启动超时：${output}`)), 20000);
    const onData = (chunk) => {
      output += chunk.toString('utf8');
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => {
      output += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`实例退出 ${code}：${output}`));
    });
  });

  return {
    base,
    dir,
    async stop() {
      await new Promise((resolve) => {
        child.once('exit', () => resolve());
        child.kill();
      });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function client(base) {
  async function request(pathname, { method = 'GET', body, cookie, headers = {}, raw = false } = {}) {
    const init = { method, headers: { accept: 'application/json', ...headers } };
    if (cookie) init.headers.cookie = cookie;
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(base + pathname, init);
    if (raw) return response;
    const payload = await response.json().catch(() => ({}));
    return { status: response.status, payload, headers: response.headers };
  }

  return {
    base,
    get: (pathname, cookie) => request(pathname, { cookie }),
    getRaw: (pathname, headers) => request(pathname, { headers, raw: true }),
    post: (pathname, body, cookie, headers) => request(pathname, { method: 'POST', body, cookie, headers }),
    patch: (pathname, body, cookie) => request(pathname, { method: 'PATCH', body, cookie }),
    put: (pathname, body, cookie) => request(pathname, { method: 'PUT', body, cookie }),
    del: (pathname, cookie) => request(pathname, { method: 'DELETE', cookie }),
    delBody: (pathname, body, cookie) => request(pathname, { method: 'DELETE', body, cookie }),
  };
}

const PASSWORD = 'correct-horse-9';
let emailSeq = 0;
async function register(api, name) {
  emailSeq += 1;
  const email = `check${emailSeq}@example.com`;
  const response = await fetch(`${api.base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ name, email, password: PASSWORD, acceptTerms: true, ageConfirmed: true }),
  });
  const payload = await response.json().catch(() => ({}));
  if (response.status !== 201) throw new Error(`注册失败 ${response.status}: ${JSON.stringify(payload)}`);
  return {
    id: payload.user.id,
    email,
    cookie: (response.headers.get('set-cookie') || '').split(';')[0],
    verificationSent: payload.verificationSent === true,
  };
}

function latestMail(server, needle) {
  const dir = join(server.dir, 'outbox');
  if (!existsSync(dir)) return null;
  const rows = readdirSync(dir)
    .filter((name) => name.endsWith('.eml'))
    .map((name) => {
      const file = join(dir, name);
      return { file, mtime: statSync(file).mtimeMs, text: readFileSync(file, 'utf8') };
    })
    .filter((row) => row.text.includes(needle))
    .sort((a, b) => b.mtime - a.mtime);
  return rows[0] || null;
}

async function login(api, email, password) {
  const response = await fetch(`${api.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const payload = await response.json().catch(() => ({}));
  if (response.status !== 200) throw new Error(`登录失败 ${response.status}: ${JSON.stringify(payload)}`);
  return (response.headers.get('set-cookie') || '').split(';')[0];
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function orderBody(overrides = {}) {
  return {
    title: '帮我搬一个书架到五楼',
    description: '书架已经拆好，需要两个人搬到五楼，楼梯很窄，注意别刮到墙。',
    location: '东区 3 号楼 502',
    category: 'ERRAND',
    priceCents: 4500,
    ...overrides,
  };
}

async function main() {
  console.log('全站巡检（临时实例，不碰仓库 data/）\n');
  const server = await start();
  const api = client(server.base);

  const state = {};

  try {
    await check('健康检查 200', async () => {
      const { status, payload } = await api.get('/api/health');
      expect(status === 200, `状态 ${status}`);
      expect(payload.ok === true, 'ok 不为 true');
      return `data=${payload.data ? 'ok' : 'unknown'}`;
    });

    await check('页面路由全部 200', async () => {
      const pages = [
        '/', '/hall', '/forum', '/forum/new', '/orders', '/orders/new', '/my-orders',
        '/messages', '/profile', '/login', '/register', '/forgot-password', '/feed',
        '/terms', '/privacy',
        '/assets/share.js', '/assets/notify.js', '/assets/nav.js', '/assets/nav.css',
        '/assets/legal.css', '/assets/dialog.js',
      ];
      const bad = [];
      for (const page of pages) {
        const response = await api.getRaw(page);
        if (response.status !== 200) bad.push(`${page}=${response.status}`);
      }
      expect(bad.length === 0, bad.join(', '));
      return `${pages.length} 个页面`;
    });

    await check('用户协议 / 隐私政策可访问，注册页有同意勾选', async () => {
      const terms = await api.getRaw('/terms');
      const privacy = await api.getRaw('/privacy');
      expect(terms.status === 200, `用户协议 ${terms.status}`);
      expect(privacy.status === 200, `隐私政策 ${privacy.status}`);

      const t = await terms.text();
      const p = await privacy.text();
      expect(t.includes('用户协议') && t.includes('生效日期'), '用户协议正文缺版本或标题');
      expect(p.includes('隐私政策') && p.includes('保存期限'), '隐私政策正文缺版本或章节');

      // 注册页必须能勾选同意，并且真的把 acceptTerms 发给后端。
      const reg = await (await api.getRaw('/register')).text();
      expect(reg.includes('id="agree"'), '注册页没有同意勾选');
      expect(reg.includes('href="/terms"') && reg.includes('href="/privacy"'), '注册页没链到两份文本');
      expect(reg.includes('acceptTerms'), '注册页没有提交同意标记');
      expect(reg.includes('id="age"') && reg.includes('ageConfirmed'), '注册页没有 18 周岁确认');
      return '两份文本 + 协议/年龄勾选齐全';
    });

    await check('页内弹窗组件提供输入框与确认框', async () => {
      const source = await (await api.getRaw('/assets/dialog.js')).text();
      expect(source.includes('window.askText'), '缺 askText');
      expect(source.includes('window.askConfirm'), '缺 askConfirm');
      return 'askText + askConfirm';
    });

    await check('静态资源与源码不泄露', async () => {
      for (const path of ['/data/auth.json', '/server.js', '/.env', '/package.json']) {
        const response = await api.getRaw(path);
        expect(response.status === 404, `${path} 返回 ${response.status}`);
      }
      return '4 个敏感路径 404';
    });

    await check('注册 / 登录 / 当前用户', async () => {
      state.buyer = await register(api, '巡检发单方');
      state.provider = await register(api, '巡检接单人');
      state.stranger = await register(api, '巡检路人');
      const me = await api.get('/api/auth/me', state.buyer.cookie);
      expect(me.status === 200 && me.payload.user.id === state.buyer.id, 'auth/me 不一致');
      expect(me.payload.user.emailVerified === false, '新注册账号不应默认已验证');
      return '3 个账号';
    });

    await check('实名认证：未实名被拦，审核通过后放行', async () => {
      const blocked = await api.post('/api/orders', orderBody(), state.buyer.cookie);
      expect(blocked.status === 403, `未实名发单 ${blocked.status}`);
      expect(String(blocked.payload.error || '').includes('实名'), '错误文案没提实名');

      const submitBuyer = await api.post(
        '/api/auth/realname',
        { name: '巡检甲', idNumber: makeIdNumber({ birth: '19900101', seq: '701' }) },
        state.buyer.cookie
      );
      expect(submitBuyer.status === 200, `发单方提交实名 ${submitBuyer.status}: ${JSON.stringify(submitBuyer.payload)}`);
      const submitProvider = await api.post(
        '/api/auth/realname',
        { name: '巡检乙', idNumber: makeIdNumber({ birth: '19900101', seq: '702' }) },
        state.provider.cookie
      );
      expect(submitProvider.status === 200, `接单人提交实名 ${submitProvider.status}`);

      const pendingBlocked = await api.post('/api/orders', orderBody({ title: '审核中发单' }), state.buyer.cookie);
      expect(pendingBlocked.status === 403, `审核中发单 ${pendingBlocked.status}`);

      const adminCookie = await login(api, 'admin@example.com', 'Admin-pass-123');
      const pending = await api.get('/api/admin/realnames?status=PENDING', adminCookie);
      expect(pending.status === 200, `待审列表 ${pending.status}`);
      expect(pending.payload.total >= 2, `待审数量 ${pending.payload.total}`);

      for (const user of [state.buyer, state.provider]) {
        const approve = await api.post(
          `/api/admin/realnames/${user.id}`,
          { action: 'APPROVE', note: '巡检通过' },
          adminCookie
        );
        expect(approve.status === 200, `审核 ${user.id} → ${approve.status}: ${JSON.stringify(approve.payload)}`);
      }

      const me = await api.get('/api/auth/me', state.buyer.cookie);
      expect(me.payload.user.realnameStatus === 'APPROVED', '通过后 realnameStatus 不是 APPROVED');
      return '2 个账号通过审核';
    });

    await check('邮箱验证：邮件可达且令牌一次性', async () => {
      const user = await register(api, '巡检邮箱验证');
      expect(user.verificationSent === true, '注册没有发出验证邮件');
      const mail = latestMail(server, user.email);
      expect(mail, 'outbox 里没有该用户的验证邮件');
      expect(mail.text.includes('验证你的邮箱'), '邮件主题不对');
      const token = /\/verify-email\?token=([A-Za-z0-9_-]+)/.exec(mail.text);
      expect(token, '邮件里没有可用令牌');

      const verified = await api.post('/api/auth/verify-email', { token: token[1] });
      expect(verified.status === 200, `验证 ${verified.status}: ${JSON.stringify(verified.payload)}`);
      expect(verified.payload.user.emailVerified === true, '验证后 emailVerified 不为 true');

      const replay = await api.post('/api/auth/verify-email', { token: token[1] });
      expect(replay.status === 400, `令牌重放 ${replay.status}`);
      return 'outbox → 验证 → 重放 400';
    });

    await check('匿名资料不返回 role，登录用户字段一致', async () => {
      const anonymous = await api.get(`/api/users/${state.provider.id}/profile`);
      expect(anonymous.status === 200, `状态 ${anonymous.status}`);
      expect(!('role' in anonymous.payload.profile), '匿名资料仍含 role');
      const self = await api.get(`/api/users/${state.buyer.id}/profile`, state.buyer.cookie);
      expect(!('role' in self.payload.profile), '登录资料仍含 role');
      expect(Boolean(self.payload.profile.creditTier), '缺少 creditTier');
      return 'role 已移除';
    });

    await check('主页装扮：默认主题、保存与公开可见', async () => {
      const initial = await api.get('/api/profile/appearance', state.buyer.cookie);
      expect(initial.status === 200, `读取外观 ${initial.status}`);
      expect(initial.payload.appearance.customized === false, '新账号不该是已装扮');
      const themes = initial.payload.themes || [];
      expect(themes.length >= 6, `主题只有 ${themes.length} 套`);

      const upload = await api.post('/api/uploads/image', { data: PNG_BASE64 }, state.buyer.cookie);
      expect(upload.status === 201, `背景图上传 ${upload.status}`);
      const cover = upload.payload.url;

      const stolen = await api.put('/api/profile/appearance', { theme: 'CUSTOM', coverUrl: cover }, state.stranger.cookie);
      expect(stolen.status === 400, `别人拿同一张图当背景 ${stolen.status}`);

      const saved = await api.put(
        '/api/profile/appearance',
        { theme: 'CUSTOM', coverUrl: cover, accent: '#ff8800', bio: '巡检签名', overlay: 0.3 },
        state.buyer.cookie
      );
      expect(saved.status === 200, `保存外观 ${saved.status}: ${JSON.stringify(saved.payload)}`);
      expect(saved.payload.appearance.bio === '巡检签名', '签名没保存');

      const profile = await api.get(`/api/users/${state.buyer.id}/profile`);
      expect(profile.payload.profile.appearance.coverUrl === cover, '公开主页没带背景图');
      expect(profile.payload.profile.bio === '巡检签名', '公开主页没带签名');

      const reset = await api.del('/api/profile/appearance', state.buyer.cookie);
      expect(reset.status === 200 && reset.payload.appearance.customized === false, '恢复默认失败');
      return `${themes.length} 套主题，自定义背景可用`;
    });

    await check('上传 PNG 并取回（nosniff）', async () => {
      const upload = await api.post('/api/uploads/image', { data: PNG_BASE64 }, state.buyer.cookie);
      expect(upload.status === 201, `状态 ${upload.status}: ${JSON.stringify(upload.payload)}`);
      expect(upload.payload.mime === 'image/png', 'mime 不对');
      const fetched = await api.getRaw(upload.payload.url);
      expect(fetched.status === 200, `取回 ${fetched.status}`);
      expect(fetched.headers.get('content-type') === 'image/png', 'content-type 不对');
      expect(fetched.headers.get('x-content-type-options') === 'nosniff', '缺少 nosniff');
      state.image = upload.payload.url;
      return `${upload.payload.bytes} 字节`;
    });

    await check('EXIF 在服务端被剥离', async () => {
      const jpeg = jpegWithExif();
      const upload = await api.post('/api/uploads/image', { data: jpeg.toString('base64') }, state.buyer.cookie);
      expect(upload.status === 201, `状态 ${upload.status}: ${JSON.stringify(upload.payload)}`);
      expect(upload.payload.stripped === true, 'stripped 不为 true');
      expect(upload.payload.bytes < jpeg.length, '字节数没有减少');
      const bytes = Buffer.from(await (await api.getRaw(upload.payload.url)).arrayBuffer());
      const text = bytes.toString('latin1');
      expect(!text.includes('GPSLatitude'), '落盘文件仍含 GPS');
      expect(!text.includes('SecretPhone'), '落盘文件仍含设备型号');
      return `${jpeg.length} → ${upload.payload.bytes} 字节`;
    });

    await check('伪造 / 越界上传参数被拒', async () => {
      const fake = await api.post('/api/uploads/image', { data: Buffer.from('not an image').toString('base64') }, state.buyer.cookie);
      expect(fake.status === 400, `文本冒充图片 ${fake.status}`);
      const huge = Buffer.alloc(8 * 1024 * 1024 + 8, 0xff);
      huge[0] = 0xff;
      huge[1] = 0xd8;
      huge[2] = 0xff;
      const oversize = await api.post('/api/uploads/image', { data: huge.toString('base64') }, state.buyer.cookie);
      expect(oversize.status === 413, `8MB+ 图片 ${oversize.status}`);
      const traversal = await api.getRaw('/uploads/..%2Fauth.json');
      expect([400, 404].includes(traversal.status), `穿越路径 ${traversal.status}`);
      return '3 项拒绝';
    });

    await check('发单带图，详情返回 images', async () => {
      const created = await api.post('/api/orders', orderBody({ images: [state.image] }), state.buyer.cookie);
      expect(created.status === 201, `状态 ${created.status}: ${JSON.stringify(created.payload)}`);
      expect(created.payload.order.images.length === 1, 'images 没有落库');
      state.orderId = created.payload.order.id;
      const detail = await api.get(`/api/orders/${state.orderId}`);
      expect(detail.payload.order.images[0] === state.image, '匿名详情看不到图');
      return state.orderId;
    });

    await check('收藏订单：加、查、删', async () => {
      const added = await api.post('/api/favorites', { kind: 'ORDER', targetId: state.orderId }, state.buyer.cookie);
      expect(added.status === 201, `收藏 ${added.status}`);
      const list = await api.get('/api/favorites', state.buyer.cookie);
      expect(list.payload.items.some((item) => item.targetId === state.orderId), '收藏列表没命中');
      const removed = await api.del(`/api/favorites/ORDER/${state.orderId}`, state.buyer.cookie);
      expect(removed.status === 200, `取消收藏 ${removed.status}`);
      return '加/查/删 3 步';
    });

    await check('转发：计数、去重与 404', async () => {
      const first = await api.post(`/api/orders/${state.orderId}/share`, { channel: 'COPY' });
      expect(first.status === 200, `转发 ${first.status}`);
      expect(first.payload.count === 1, `首次计数 ${first.payload.count}`);
      const again = await api.post(`/api/orders/${state.orderId}/share`, { channel: 'COPY' });
      expect(again.payload.deduped === true && again.payload.count === 1, '同账号重复转发没去重');
      const counts = await api.get(`/api/share/counts?type=ORDER&ids=${state.orderId}`);
      expect(counts.payload.counts[state.orderId] === 1, '计数接口不一致');
      const missing = await api.post('/api/orders/ord_not_exist/share', {});
      expect(missing.status === 404, `不存在订单 ${missing.status}`);
      return '1 次转发（去重生效）';
    });

    await check('订单图片数量与来源校验', async () => {
      const fake = await api.post('/api/orders', orderBody({ images: ['/uploads/aaaaaaaaaaaaaaaa.png'] }), state.buyer.cookie);
      expect(fake.status === 400, `伪造地址 ${fake.status}`);
      return '伪造地址 400';
    });

    await check('接单 → 上传服务凭证 → 开始 → 完成', async () => {
      const claim = await api.post(`/api/orders/${state.orderId}/claim`, {}, state.provider.cookie);
      expect(claim.status === 200, `接单 ${claim.status}`);

      // 凭证必须是接单人自己上传的图：拿发单方的图会被归属校验拦下。
      const proofUpload = await api.post('/api/uploads/image', { data: PNG_BASE64 }, state.provider.cookie);
      expect(proofUpload.status === 201, `凭证图上传 ${proofUpload.status}`);
      const proofUrl = proofUpload.payload.url;

      const borrowed = await api.post(`/api/orders/${state.orderId}/proofs`, { images: [state.image] }, state.provider.cookie);
      expect(borrowed.status === 400, `引用发单方的图 ${borrowed.status}`);

      const proof = await api.post(`/api/orders/${state.orderId}/proofs`, { images: [proofUrl] }, state.provider.cookie);
      expect(proof.status === 200, `凭证 ${proof.status}: ${JSON.stringify(proof.payload)}`);
      expect(proof.payload.order.proofs.length === 1, '凭证没有落库');
      expect(proof.payload.order.proofs[0].byName === '巡检接单人', '凭证上传者昵称不对');

      const stranger = await api.post(`/api/orders/${state.orderId}/proofs`, { images: [proofUrl] }, state.stranger.cookie);
      expect(stranger.status === 403, `路人传凭证 ${stranger.status}`);
      const duplicate = await api.post(`/api/orders/${state.orderId}/proofs`, { images: [proofUrl] }, state.provider.cookie);
      expect(duplicate.status === 409, `重复凭证 ${duplicate.status}`);

      const start = await api.post(`/api/orders/${state.orderId}/start`, {}, state.provider.cookie);
      expect(start.status === 200, `开始 ${start.status}`);
      const complete = await api.post(`/api/orders/${state.orderId}/complete`, {}, state.buyer.cookie);
      expect(complete.status === 200, `完成 ${complete.status}`);

      const after = await api.post(`/api/orders/${state.orderId}/proofs`, { images: [proofUrl] }, state.provider.cookie);
      expect(after.status === 409, `完成后仍可传凭证 ${after.status}`);

      // 凭证只给双方看：匿名与无关用户只能看到张数。
      const anonymous = await api.get(`/api/orders/${state.orderId}`);
      expect(anonymous.payload.order.proofs.length === 0, '匿名能看到凭证 URL');
      expect(anonymous.payload.order.proofCount === 1, '匿名看不到凭证张数');
      const asParty = await api.get(`/api/orders/${state.orderId}`, state.buyer.cookie);
      expect(asParty.payload.order.proofs.length === 1, '发单方看不到凭证');
      const adminCookie = await login(api, 'admin@example.com', 'Admin-pass-123');
      const asAdmin = await api.get(`/api/orders/${state.orderId}`, adminCookie);
      expect(asAdmin.payload.order.proofs.length === 1, '管理员看不到凭证');
      return '状态机、归属与可见性正确';
    });

    await check('服务凭证可删除且立即回收文件', async () => {
      const created = await api.post('/api/orders', orderBody({ title: '巡检凭证删除订单' }), state.buyer.cookie);
      expect(created.status === 201, `建单 ${created.status}`);
      const id = created.payload.order.id;
      const claim = await api.post(`/api/orders/${id}/claim`, {}, state.provider.cookie);
      expect(claim.status === 200, `接单 ${claim.status}`);

      const upload = await api.post('/api/uploads/image', { data: PNG_BASE64 }, state.provider.cookie);
      expect(upload.status === 201, `上传 ${upload.status}`);
      const url = upload.payload.url;
      const proof = await api.post(`/api/orders/${id}/proofs`, { images: [url] }, state.provider.cookie);
      expect(proof.status === 200, `传凭证 ${proof.status}`);

      const byBuyer = await api.delBody(`/api/orders/${id}/proofs`, { url }, state.buyer.cookie);
      expect(byBuyer.status === 403, `发单方删凭证 ${byBuyer.status}`);
      const removed = await api.delBody(`/api/orders/${id}/proofs`, { url }, state.provider.cookie);
      expect(removed.status === 200, `接单人删凭证 ${removed.status}`);
      expect(removed.payload.order.proofs.length === 0, '凭证没有删掉');
      expect((await api.getRaw(url)).status === 404, '凭证文件没有被回收');
      return '细节权限与回收正确';
    });

    await check('论坛发帖 / 回复 / 点赞', async () => {
      const thread = await api.post(
        '/api/forum/threads',
        { boardSlug: 'chat', title: '巡检用帖子标题', content: '这是一段足够长的正文，用于全站巡检确认发帖链路可用。' },
        state.buyer.cookie
      );
      expect(thread.status === 201, `发帖 ${thread.status}: ${JSON.stringify(thread.payload)}`);
      state.threadId = thread.payload.thread.id;
      const reply = await api.post(`/api/forum/threads/${state.threadId}/replies`, { content: '巡检回复一条' }, state.provider.cookie);
      expect(reply.status === 201, `回复 ${reply.status}`);
      const like = await api.post(`/api/forum/threads/${state.threadId}/like`, {}, state.provider.cookie);
      expect(like.status === 200, `点赞 ${like.status}`);
      return state.threadId;
    });

    await check('删帖同时回收附图', async () => {
      const upload = await api.post('/api/uploads/image', { data: PNG_BASE64 }, state.buyer.cookie);
      expect(upload.status === 201, `上传 ${upload.status}`);
      const url = upload.payload.url;
      const thread = await api.post(
        '/api/forum/threads',
        { boardSlug: 'chat', title: '巡检待删帖附图', content: '这条帖子带一张图，删除后图片也应该一起回收。', images: [url] },
        state.buyer.cookie
      );
      expect(thread.status === 201, `发帖 ${thread.status}: ${JSON.stringify(thread.payload)}`);
      const id = thread.payload.thread.id;
      const del = await api.del(`/api/forum/threads/${id}`, state.buyer.cookie);
      expect(del.status === 200, `删帖 ${del.status}`);
      expect((await api.getRaw(url)).status === 404, '删帖后图片仍可访问');
      return '文件已回收';
    });

    await check('后台置顶入口生效并能取消', async () => {
      const adminCookie = await login(api, 'admin@example.com', 'Admin-pass-123');
      const pinned = await api.post(`/api/admin/threads/${state.threadId}/pin`, { pinned: true }, adminCookie);
      expect(pinned.status === 200, `置顶 ${pinned.status}: ${JSON.stringify(pinned.payload)}`);
      const list = await api.get('/api/forum/threads?board=chat');
      expect(list.payload.items[0].id === state.threadId, '置顶帖不在第一位');
      expect(list.payload.items[0].pinned === true, 'pinned 没有下发');
      const wrong = await api.post(`/api/admin/threads/${state.threadId}/pin`, { pinned: 'false' }, adminCookie);
      expect(wrong.status === 400, `非布尔 pinned ${wrong.status}`);
      const denied = await api.post(`/api/admin/threads/${state.threadId}/pin`, { pinned: false }, state.buyer.cookie);
      expect(denied.status === 403, `普通用户置顶 ${denied.status}`);
      const unpin = await api.post(`/api/admin/threads/${state.threadId}/pin`, { pinned: false }, adminCookie);
      expect(unpin.status === 200, `取消置顶 ${unpin.status}`);
      const after = await api.get('/api/forum/threads?board=chat');
      expect(after.payload.items[0].pinned === false, '取消后 still pinned');
      return '置顶 / 取消 / 权限';
    });

    await check('后台接口权限三态', async () => {
      for (const path of ['/api/admin/overview', '/api/admin/users', '/api/admin/orders']) {
        const anonymous = await api.get(path);
        expect(anonymous.status === 401, `匿名 ${path} ${anonymous.status}`);
        const user = await api.get(path, state.buyer.cookie);
        expect(user.status === 403, `普通用户 ${path} ${user.status}`);
      }
      return '401 / 403';
    });

    await check('通知：接单送达发单方，完成送达接单人', async () => {
      const buyerList = await api.get('/api/notifications?limit=50', state.buyer.cookie);
      expect(buyerList.status === 200, `发单方通知 ${buyerList.status}`);
      const buyerTypes = new Set(buyerList.payload.items.map((item) => item.type));
      expect(buyerTypes.has('ORDER_CLAIMED'), '发单方缺少接单通知');

      const providerList = await api.get('/api/notifications?limit=50', state.provider.cookie);
      expect(providerList.status === 200, `接单人通知 ${providerList.status}`);
      const providerTypes = new Set(providerList.payload.items.map((item) => item.type));
      expect(providerTypes.has('ORDER_COMPLETED'), '接单人缺少完成通知');
      // 系统动作不打扰操作者本人：发单方自己确认完成，不该收到"订单已完成"。
      expect(!buyerTypes.has('ORDER_COMPLETED'), '发单方收到了自己触发的完成通知');
      return `发单方 ${buyerTypes.size} 类 / 接单人 ${providerTypes.size} 类`;
    });

    await check('跨站写请求被拒（CSRF）', async () => {
      const response = await api.post('/api/orders', orderBody(), state.buyer.cookie, { origin: 'https://evil.example.com' });
      expect(response.status === 403, `跨站 POST ${response.status}`);
      return '403';
    });

    await check('敏感词与昵称规则仍然生效', async () => {
      const badName = await api.post(
        '/api/auth/register',
        { name: '平台管理员', email: `check${++emailSeq}@example.com`, password: PASSWORD, acceptTerms: true, ageConfirmed: true },
        ''
      );
      expect(badName.status === 400, `保留昵称 ${badName.status}`);
      const zeroWidth = await api.post(
        '/api/forum/threads',
        { boardSlug: 'chat', title: '巡检敏感词帖子', content: '这是一段足够长的正文，用于验证赌\u200b博会被拦下。' },
        state.buyer.cookie
      );
      expect(zeroWidth.status === 400, `零宽敏感词 ${zeroWidth.status}`);
      return '昵称 / 零宽';
    });

    await check('订单删除后匿名 404，附图回收且不影响论坛', async () => {
      const upload = await api.post('/api/uploads/image', { data: PNG_BASE64 }, state.buyer.cookie);
      expect(upload.status === 201, `上传 ${upload.status}`);
      const url = upload.payload.url;
      const created = await api.post('/api/orders', orderBody({ title: '巡检待删除订单', images: [url] }), state.buyer.cookie);
      expect(created.status === 201, `建单 ${created.status}`);
      const id = created.payload.order.id;
      const removed = await api.del(`/api/orders/${id}`, state.buyer.cookie);
      expect(removed.status === 200, `删单 ${removed.status}`);
      const gone = await api.get(`/api/orders/${id}`);
      expect(gone.status === 404, `删单后详情 ${gone.status}`);
      expect((await api.getRaw(url)).status === 404, '删单后附图仍可访问');
      const thread = await api.get(`/api/forum/threads/${state.threadId}`);
      expect(thread.status === 200, '论坛帖子被订单操作影响');
      return '软删除 + 附图回收 + 解耦';
    });
  } finally {
    await server.stop();
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    console.log('失败项：');
    for (const item of failed) console.log(`  · ${item.name}：${item.detail}`);
    process.exitCode = 1;
  } else {
    console.log('全站巡检通过。');
  }

  if (VERBOSE && failed.length) {
    console.log('\n提示：加 --verbose 时会在断言内打印完整响应；本次失败详情见上。');
  }
}

main().catch((error) => {
  console.error('巡检无法完成:', error && error.message ? error.message : error);
  process.exitCode = 1;
});
