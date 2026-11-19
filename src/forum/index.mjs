// src/forum/index.mjs —— 论坛对外入口。
//
// T-004 创建订单时只依赖这里的 createThread：
//   const thread = await createThread({
//     boardSlug: 'demand',
//     title: `订单讨论：${order.title}`,
//     content: '...',
//     authorId: buyerId,
//     refType: 'ORDER',
//     refId: order.id,
//   });
// 详见 docs/forum-orders.md。

export {
  createReply,
  createThread,
  deleteThread,
  getThread,
  listBoards,
  listThreads,
  toggleLike,
} from './service.mjs';
export { FORUM_VERSION, THREAD_STATUS, forumFilePath } from './store.mjs';
export { handleForumRoute } from './routes.mjs';
