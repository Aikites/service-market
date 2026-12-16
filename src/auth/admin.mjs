// src/auth/admin.mjs —— 管理员引导。
// 只从环境变量 ADMIN_EMAIL / ADMIN_PASSWORD 引导：库里没有该邮箱才创建 ADMIN；
// 已存在同名用户不改角色/密码；不提供默认管理员密码，示例值只放 .env.example。
//
// 2026-12-10 线上事故后补的一道闸（重要）：
//   早先只按「ADMIN_EMAIL 这个邮箱在不在库里」判断，不看库里有没有 ADMIN。
//   于是把管理员邮箱改绑（admin@example.com → admin@qq.com）却没同步环境变量时，
//   任何一次注册都会凭空多建一个「旧邮箱 + 配置文件明文口令」的 ADMIN —— 公网可被利用。
//   现在只要库里已有 ADMIN，无论 ADMIN_EMAIL 写着什么，一律不补建。

import { randomBytes } from 'node:crypto';
import { checkPasswordPolicy, hashPassword } from './password.mjs';
import { mutateStore, readStore } from './store.mjs';

export function adminCredentials() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (!email || !password) return null;
  return { email, password };
}

export async function ensureAdminUser() {
  const creds = adminCredentials();
  if (!creds) return null;

  const users = readStore().users;
  const existing = users.find((user) => user.email === creds.email);
  if (existing) return existing;

  // 已有管理员就不再补建：环境变量与库里的管理员邮箱一旦不一致（改绑后忘记同步最常见），
  // 这里放过去就等于给公网开了一个「注册即得管理员」的后门。
  const currentAdmin = users.find((user) => user.role === 'ADMIN');
  if (currentAdmin) return currentAdmin;

  const problem = checkPasswordPolicy(creds.password, creds.email);
  if (problem) {
    // 只提示策略问题，绝不回显密码本身。
    console.warn(`[auth] ADMIN_PASSWORD 不符合口令策略（${problem}），已跳过管理员引导`);
    return null;
  }

  const passwordHash = await hashPassword(creds.password);
  const now = new Date().toISOString();

  return mutateStore((data) => {
    const again = data.users.find((user) => user.email === creds.email);
    if (again) return again;
    // 并发下的二次确认：两个请求同时走到这里时，只允许建一个。
    const alreadyAdmin = data.users.find((user) => user.role === 'ADMIN');
    if (alreadyAdmin) return alreadyAdmin;

    const user = {
      id: `usr_${randomBytes(9).toString('base64url')}`,
      email: creds.email,
      name: '管理员',
      passwordHash,
      role: 'ADMIN',
      createdAt: now,
      updatedAt: now,
    };
    data.users.push(user);
    return user;
  });
}
