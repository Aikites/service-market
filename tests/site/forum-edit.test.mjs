// tests/site/forum-edit.test.mjs —— 帖子和回复限时编辑（第二批 B2-3）。
//
// 覆盖：
//   1. 作者窗口内编辑标题+正文成功，editCount/editedAt/edited 正确，canEdit 按视角返回；
//   2. 他人编辑 403，匿名 401；
//   3. 回复编辑成功；编辑时写入敏感词 400 且原内容不变；
//   4. 超过窗口 409（用 FORUM_EDIT_WINDOW_MINUTES=0.02 约 1.2 秒做时间旅行）。

import { afterAll, describe, expect, it } from 'vitest';
import { request, getJson, postJson, registerUser, startServer } from './helpers.mjs';

const VALID_THREAD = {
  boardSlug: 'chat',
  title: '限时编辑的测试帖',
  content: '这是原始正文，长度足够通过论坛的最小长度校验。',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('限时编辑', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('作者窗口内可编辑、他人 403、敏感词 400 且原内容不变', async () => {
    server = await startServer();
    const author = await registerUser(server.base, { name: '编辑作者' });
    const other = await registerUser(server.base, { name: '路过用户' });

    const created = await postJson(server.base, '/api/forum/threads', VALID_THREAD, author.cookie);
    expect(created.status).toBe(201);
    const threadId = (await created.json()).thread.id;

    const replyCreated = await postJson(
      server.base,
      `/api/forum/threads/${threadId}/replies`,
      { content: '这是原始回复内容' },
      author.cookie
    );
    expect(replyCreated.status).toBe(201);
    const replyId = (await replyCreated.json()).reply.id;

    const detailForAuthor = await (await getJson(server.base, `/api/forum/threads/${threadId}`, author.cookie)).json();
    expect(detailForAuthor.thread.canEdit).toBe(true);
    expect(detailForAuthor.replies.items[0].canEdit).toBe(true);

    const detailForOther = await (await getJson(server.base, `/api/forum/threads/${threadId}`, other.cookie)).json();
    expect(detailForOther.thread.canEdit).toBe(false);
    expect(detailForOther.replies.items[0].canEdit).toBe(false);

    const anonymousEdit = await request(server.base, `/api/forum/threads/${threadId}`, {
      method: 'PATCH',
      body: { title: '匿名也想改标题' },
    });
    expect(anonymousEdit.status).toBe(401);

    const foreignEdit = await request(server.base, `/api/forum/threads/${threadId}`, {
      method: 'PATCH',
      body: { title: '别人改标题' },
      cookie: other.cookie,
    });
    expect(foreignEdit.status).toBe(403);

    const edited = await request(server.base, `/api/forum/threads/${threadId}`, {
      method: 'PATCH',
      body: { title: '编辑后的标题', content: '这是编辑后的正文，内容已更新但仍足够长。' },
      cookie: author.cookie,
    });
    const editedBody = await edited.json();
    expect(edited.status, JSON.stringify(editedBody)).toBe(200);
    expect(editedBody.thread.title).toBe('编辑后的标题');
    expect(editedBody.thread.editCount).toBe(1);
    expect(editedBody.thread.edited).toBe(true);
    expect(editedBody.thread.editedAt).toBeTruthy();

    const replyEdited = await request(server.base, `/api/forum/replies/${replyId}`, {
      method: 'PATCH',
      body: { content: '这是编辑后的回复内容' },
      cookie: author.cookie,
    });
    const replyEditedBody = await replyEdited.json();
    expect(replyEdited.status).toBe(200);
    expect(replyEditedBody.reply.editCount).toBe(1);
    expect(replyEditedBody.reply.edited).toBe(true);

    const foreignReply = await request(server.base, `/api/forum/replies/${replyId}`, {
      method: 'PATCH',
      body: { content: '别人改回复' },
      cookie: other.cookie,
    });
    expect(foreignReply.status).toBe(403);

    const dirty = await request(server.base, `/api/forum/threads/${threadId}`, {
      method: 'PATCH',
      body: { content: '这段内容包含赌博字样，应该被拦下来。' },
      cookie: author.cookie,
    });
    expect(dirty.status).toBe(400);

    const afterDirty = await (await getJson(server.base, `/api/forum/threads/${threadId}`)).json();
    expect(afterDirty.thread.content).toContain('编辑后的正文');
    expect(afterDirty.thread.editCount).toBe(1);

    const emptyBody = await request(server.base, `/api/forum/threads/${threadId}`, {
      method: 'PATCH',
      body: {},
      cookie: author.cookie,
    });
    expect(emptyBody.status).toBe(400);
  }, 40000);

  it('超过编辑窗口返回 409', async () => {
    const short = await startServer({ FORUM_EDIT_WINDOW_MINUTES: '0.02' });
    try {
      const author = await registerUser(short.base, { name: '窗口作者' });
      const created = await postJson(short.base, '/api/forum/threads', VALID_THREAD, author.cookie);
      const threadId = (await created.json()).thread.id;

      const inWindow = await request(short.base, `/api/forum/threads/${threadId}`, {
        method: 'PATCH',
        body: { title: '窗口内的修改' },
        cookie: author.cookie,
      });
      expect(inWindow.status).toBe(200);

      await sleep(1600);

      const late = await request(short.base, `/api/forum/threads/${threadId}`, {
        method: 'PATCH',
        body: { title: '超窗口的修改' },
        cookie: author.cookie,
      });
      const lateBody = await late.json();
      expect(late.status).toBe(409);
      expect(lateBody.error).toContain('编辑窗口');
    } finally {
      await short.stop();
    }
  }, 30000);
});
