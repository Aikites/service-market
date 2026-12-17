// scripts/ensure-demo-admin.mjs —— 为演示/巡检准备一个专用管理员账号。
// 不改动原有管理员账号的密码与数据；不需要时用 --remove 删除本账号。
//   DEMO_ADMIN_PASSWORD='<强口令>' node scripts/ensure-demo-admin.mjs           # 创建（已存在则跳过）
//   DEMO_ADMIN_PASSWORD='<强口令>' node scripts/ensure-demo-admin.mjs --reset   # 重置该账号口令并踢下线（不存在则创建）
//   node scripts/ensure-demo-admin.mjs --remove                                 # 删除
// 账号：demo-admin@example.com；口令只从环境变量读取，不写入脚本、文档或版本库。
// 退出码：0 成功 / 1 失败 / 2 用法错误。
import { readStore, writeStore } from '../src/auth/store.mjs';
import { hashPassword } from '../src/auth/password.mjs';

const EMAIL = 'demo-admin@example.com';
const USER_ID = 'usr_demo_admin_01';
const remove = process.argv.includes('--remove');
const reset = process.argv.includes('--reset');
const PASSWORD = process.env.DEMO_ADMIN_PASSWORD || '';

function requirePassword() {
  if (PASSWORD.length < 12) {
    console.error('[ensure-demo-admin] 需要环境变量 DEMO_ADMIN_PASSWORD（至少 12 位）；口令不会写入脚本或版本库');
    process.exit(2);
  }
}

const data = readStore();
const index = data.users.findIndex((user) => user.email === EMAIL);

if (remove) {
  if (index >= 0) {
    data.users.splice(index, 1);
    data.sessions = data.sessions.filter((item) => item.userId !== USER_ID);
    writeStore(data);
    console.log('已删除演示管理员账号');
  } else {
    console.log('没有找到演示管理员账号');
  }
} else if (index >= 0 && !reset) {
  console.log('演示管理员已存在:', EMAIL);
} else if (index >= 0) {
  requirePassword();
  const now = new Date().toISOString();
  const user = data.users[index];
  user.passwordHash = await hashPassword(PASSWORD);
  user.updatedAt = now;
  // 重置口令时踢掉已有会话，避免旧会话继续可用。
  data.sessions = data.sessions.filter((item) => item.userId !== user.id);
  writeStore(data);
  console.log('已重置演示管理员口令并清理会话:', EMAIL);
} else {
  requirePassword();
  const now = new Date().toISOString();
  data.users.push({
    id: USER_ID,
    email: EMAIL,
    name: '站点管理员',
    passwordHash: await hashPassword(PASSWORD),
    role: 'ADMIN',
    status: 'ACTIVE',
    createdAt: now,
    updatedAt: now,
    lastIp: '127.0.0.1',
    lastSeenAt: now,
    emailVerified: true,
    emailVerifiedAt: now,
    realname: { status: 'APPROVED', name: '值守', idMasked: '110***********0011', reviewedAt: now },
  });
  writeStore(data);
  console.log('已创建演示管理员:', EMAIL);
}
