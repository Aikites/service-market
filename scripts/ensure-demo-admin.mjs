// scripts/ensure-demo-admin.mjs —— 为演示/巡检准备一个专用管理员账号。
// 不改动原有 admin@qq.com 的密码与数据；不需要时用 --remove 删除本账号。
//   node scripts/ensure-demo-admin.mjs            # 创建（已存在则跳过）
//   node scripts/ensure-demo-admin.mjs --remove   # 删除
// 账号：demo-admin@example.com / Demo-admin-2026（仅本地与演示环境使用）。
import { readStore, writeStore } from '../src/auth/store.mjs';
import { hashPassword } from '../src/auth/password.mjs';

const EMAIL = 'demo-admin@example.com';
const PASSWORD = 'Demo-admin-2026';
const USER_ID = 'usr_demo_admin_01';
const remove = process.argv.includes('--remove');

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
} else if (index >= 0) {
  console.log('演示管理员已存在:', EMAIL);
} else {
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
  console.log('已创建演示管理员:', EMAIL, '/', PASSWORD);
}
