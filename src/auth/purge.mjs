// src/auth/purge.mjs —— 注销冷静期届满后的账号匿名化清理。
//
// 口径（对应《隐私政策》第七、九条）：
//   - 用户自助提交注销后有 30 天冷静期，期间可撤销；
//   - 冷静期届满（deletionScheduledAt <= now）由管理员在后台「用户」里点「完成注销清理」，
//     或批量执行 scripts/purge-accounts.mjs；
//   - 清理采用「匿名化」而非物理删除：邮箱、称呼、密码、实名记录、主页装扮、关注与收藏一并清除，
//     订单、评价、帖子、保证金等业务记录保留（用于交易留痕与纠纷举证），但不再关联可识别身份；
//   - 管理员账号、自己、冷静期未届满、没有注销申请的账号一律拒绝。

import { HttpError } from './http.mjs';
import { mutateStore, readStore } from './store.mjs';
import { revokeUserSessions } from './session.mjs';
import { cancelOrdersOfUser } from '../orders/service.mjs';
import { resetAppearance } from '../profile/service.mjs';
import { mutateStore as mutateSocialStore } from '../social/store.mjs';
import { mutateStore as mutateFavoritesStore } from '../favorites/store.mjs';

export const PURGED_NAME = '已注销用户';
export const PURGED_EMAIL_DOMAIN = 'deleted.invalid';

export function purgedEmailOf(userId) {
  return `deleted-${userId}@${PURGED_EMAIL_DOMAIN}`;
}

// 只清理「已到期的注销申请」：返回 false 表示该账号不满足条件（供批量脚本预筛）。
export function isPurgeDue(user, now = Date.now()) {
  if (!user || user.status === 'DELETED') return false;
  if (!user.deletionScheduledAt) return false;
  const due = Date.parse(user.deletionScheduledAt);
  return Number.isFinite(due) && due <= now;
}

export async function purgeAccount({ userId, actorId = null } = {}) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(400, '缺少用户');
  if (actorId && actorId === userId) throw new HttpError(400, '不能清理自己的账号');

  const target = readStore().users.find((item) => item.id === userId);
  if (!target) throw new HttpError(404, '用户不存在');
  if (target.role === 'ADMIN') throw new HttpError(400, '管理员账号不能直接清理，请先降为普通用户');
  if (target.status === 'DELETED') throw new HttpError(409, '该账号已完成注销清理');
  if (!target.deletionScheduledAt) throw new HttpError(409, '该账号没有待处理的注销申请');
  const due = Date.parse(target.deletionScheduledAt);
  if (!Number.isFinite(due) || due > Date.now()) {
    throw new HttpError(409, '注销冷静期尚未届满，暂不能清理');
  }

  const now = new Date().toISOString();

  // 1) 在途订单按封禁清理口径收尾（关闭 / 释放 / 中止），保证金按规则退回或没收。
  let orders = null;
  try {
    orders = await cancelOrdersOfUser({ userId, reason: '账号已注销' });
  } catch (error) {
    console.error('[purge] 清理在途订单失败:', error && error.message ? error.message : error);
  }

  // 2) 主页装扮（头像、背景图、签名）重置并回收图片；关注关系、收藏一并移除。
  try {
    await resetAppearance({ userId });
  } catch (error) {
    console.error('[purge] 重置主页装扮失败:', error && error.message ? error.message : error);
  }
  try {
    await mutateSocialStore((store) => {
      store.follows = store.follows.filter(
        (row) => row.followerId !== userId && row.followeeId !== userId
      );
      return true;
    });
  } catch (error) {
    console.error('[purge] 清理关注关系失败:', error && error.message ? error.message : error);
  }
  try {
    await mutateFavoritesStore((store) => {
      store.items = store.items.filter((row) => row.userId !== userId);
      return true;
    });
  } catch (error) {
    console.error('[purge] 清理收藏失败:', error && error.message ? error.message : error);
  }

  // 3) 退出所有会话（放在最后：前面步骤出错时用户还能重新登录确认状态）。
  await revokeUserSessions(userId).catch(() => {});

  // 4) 账号本体匿名化：邮箱换成不可投递占位地址，原邮箱可用于重新注册。
  const email = purgedEmailOf(userId);
  const updated = await mutateStore((data) => {
    const user = data.users.find((item) => item.id === userId);
    if (!user) throw new HttpError(404, '用户不存在');
    data.emailTokens = (data.emailTokens || []).filter((token) => token.userId !== userId);
    user.email = email;
    user.name = PURGED_NAME;
    user.passwordHash = '!purged';
    user.status = 'DELETED';
    user.emailVerified = false;
    user.emailVerifiedAt = null;
    user.realname = null;
    user.lastIp = null;
    user.bannedAt = null;
    user.bannedBy = null;
    user.banReason = null;
    user.deletionReason = '';
    user.deletionScheduledAt = null;
    user.deletionCompletedAt = now;
    user.updatedAt = now;
    return user;
  });

  return {
    userId: updated.id,
    email: updated.email,
    name: updated.name,
    completedAt: now,
    orders,
  };
}
