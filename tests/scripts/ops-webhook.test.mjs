// tests/scripts/ops-webhook.test.mjs —— 群机器人告警 payload 与响应判定（v41）。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { buildWebhookPayload, sendWebhook, webhookTypeFor } from '../../scripts/ops-watch.mjs';

let server;
let url;
let received = [];
let reply = { status: 200, body: { errcode: 0, errmsg: 'ok' } };

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
    received.push({ method: req.method, path: req.url, contentType: req.headers['content-type'], body });
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/hook`;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

describe('群机器人告警', () => {
  it('auto 按域名识别渠道，未知域名与非法 URL 退回 generic', () => {
    expect(webhookTypeFor('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x')).toBe('wecom');
    expect(webhookTypeFor('https://oapi.dingtalk.com/robot/send?access_token=x')).toBe('dingtalk');
    expect(webhookTypeFor('https://open.feishu.cn/open-apis/bot/v2/hook/x')).toBe('feishu');
    expect(webhookTypeFor('https://open.larksuite.com/open-apis/bot/v2/hook/x')).toBe('feishu');
    expect(webhookTypeFor('https://hooks.example.com/notify')).toBe('generic');
    expect(webhookTypeFor('not-a-url')).toBe('generic');
    expect(webhookTypeFor('https://qyapi.weixin.qq.com/x', 'generic')).toBe('generic');
  });

  it('各渠道 payload 形状符合官方机器人协议', () => {
    const subject = '[交易站点巡检] 测试';
    const text = '发现异常：backup:missing';
    expect(buildWebhookPayload('wecom', { subject, text })).toEqual({
      msgtype: 'text',
      text: { content: `${subject}\n${text}` },
    });
    expect(buildWebhookPayload('dingtalk', { subject, text })).toEqual({
      msgtype: 'text',
      text: { content: `${subject}\n${text}` },
    });
    expect(buildWebhookPayload('feishu', { subject, text })).toEqual({
      msg_type: 'text',
      content: { text: `${subject}\n${text}` },
    });
    const generic = buildWebhookPayload('generic', { subject, text });
    expect(generic).toMatchObject({ source: 'ops-watch', subject, text });
    expect(typeof generic.ts).toBe('string');
  });

  it('sendWebhook 真实 POST；企微/钉钉 errcode 非 0 判失败，飞书 code 非 0 判失败，HTTP 非 2xx 判失败', async () => {
    received = [];
    reply = { status: 200, body: { errcode: 0, errmsg: 'ok' } };
    const ok = await sendWebhook({ url, type: 'wecom', subject: '巡检', text: '异常' });
    expect(ok.ok).toBe(true);
    expect(ok.type).toBe('wecom');
    expect(received).toHaveLength(1);
    expect(received[0].method).toBe('POST');
    expect(received[0].contentType).toContain('application/json');
    expect(received[0].body.msgtype).toBe('text');

    reply = { status: 200, body: { errcode: 310000, errmsg: 'keywords not in content' } };
    const badWecom = await sendWebhook({ url, type: 'wecom', subject: '巡检', text: '异常' });
    expect(badWecom.ok).toBe(false);
    expect(badWecom.detail).toContain('keywords not in content');

    reply = { status: 200, body: { code: 19021, msg: 'sign match fail' } };
    const badFeishu = await sendWebhook({ url, type: 'feishu', subject: '巡检', text: '异常' });
    expect(badFeishu.ok).toBe(false);

    reply = { status: 500, body: { error: 'boom' } };
    const serverError = await sendWebhook({ url, type: 'generic', subject: '巡检', text: '异常' });
    expect(serverError.ok).toBe(false);
    expect(serverError.status).toBe(500);

    reply = { status: 200, body: { errcode: 0 } };
    const auto = await sendWebhook({ url, type: 'auto', subject: '巡检', text: '异常' });
    expect(auto.ok).toBe(true);
    expect(auto.type).toBe('generic');

    const missing = await sendWebhook({ url: '', subject: '巡检', text: '异常' });
    expect(missing.skipped).toBe(true);
  });
});
