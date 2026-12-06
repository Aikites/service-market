// src/forum/index.mjs —— 论坛对外入口。
//
// 论坛与发单/抢单是两套独立数据：订单服务不导入本模块，也不会在建单/改单/删单时
// 写论坛数据。需要发帖时由用户在 /forum/new 手动发布，refType/refId 可留空。

export {
  createReply,
  createThread,
  deleteThread,
  getThread,
  listBoards,
  listThreads,
  reportThread,
  toggleLike,
} from './service.mjs';
export { FORUM_VERSION, THREAD_STATUS, forumFilePath } from './store.mjs';
export { handleForumRoute } from './routes.mjs';
