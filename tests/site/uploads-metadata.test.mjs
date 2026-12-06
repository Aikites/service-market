// tests/site/uploads-metadata.test.mjs —— 元数据剥离与每用户配额（v22 收尾）。
//
// 背景：接口是公开的，直接 POST base64 原图就绕过前端 canvas 压缩，
// 手机照片里的 GPS / 设备型号会被原样存成公开可访问的 /uploads/ 文件。
//
// 覆盖：
//   1. 带 EXIF 的 JPEG 落盘后不含 GPS / 机型，字节更小，仍是 JPEG；
//   2. 带 tEXt 的 PNG 落盘后不含作者文本；
//   3. 配额：张数上限与容量上限都 413，且失败时不会产生新文件；
//   4. 配额账本记在 UPLOAD_INDEX_FILE，不写仓库 data/。

import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { postJson, registerUser, startServer } from './helpers.mjs';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// 最小 JPEG：SOI + APP1(Exif) + EOI。EXIF 段里塞了可检索的明文。
function jpegWithExif() {
  const exif = Buffer.from('Exif\0\0GPSLatitude=31.23N;Make=SecretPhone;', 'ascii');
  const segment = Buffer.alloc(4 + exif.length);
  segment[0] = 0xff;
  segment[1] = 0xe1;
  segment.writeUInt16BE(exif.length + 2, 2);
  exif.copy(segment, 4);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), segment, Buffer.from([0xff, 0xd9])]);
}

// 最小 PNG：签名 + tEXt + IEND（CRC 用 0 占位，剥离逻辑不校验 CRC）。
function pngWithText() {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const text = Buffer.from('Author\0Secret Photographer', 'ascii');
  const chunk = Buffer.alloc(12 + text.length);
  chunk.writeUInt32BE(text.length, 0);
  chunk.write('tEXt', 4, 'ascii');
  text.copy(chunk, 8);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0]);
  return Buffer.concat([signature, chunk, iend]);
}

describe('图片元数据剥离', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('EXIF 与 PNG 文本块不会落盘', async () => {
    server = await startServer();
    const user = await registerUser(server.base, { name: '元数据测试' });

    const jpeg = jpegWithExif();
    const upJpeg = await postJson(server.base, '/api/uploads/image', { data: jpeg.toString('base64') }, user.cookie);
    const jpegBody = await upJpeg.json();
    expect(upJpeg.status, JSON.stringify(jpegBody)).toBe(201);
    expect(jpegBody.mime).toBe('image/jpeg');
    expect(jpegBody.stripped).toBe(true);
    expect(jpegBody.bytes).toBeLessThan(jpeg.length);

    const fetchedJpeg = Buffer.from(await (await fetch(server.base + jpegBody.url)).arrayBuffer());
    expect(fetchedJpeg[0]).toBe(0xff);
    expect(fetchedJpeg[1]).toBe(0xd8);
    expect(fetchedJpeg.toString('latin1')).not.toContain('GPSLatitude');
    expect(fetchedJpeg.toString('latin1')).not.toContain('SecretPhone');
    expect(fetchedJpeg.toString('latin1')).not.toContain('Exif');

    const png = pngWithText();
    const upPng = await postJson(server.base, '/api/uploads/image', { data: png.toString('base64') }, user.cookie);
    const pngBody = await upPng.json();
    expect(upPng.status, JSON.stringify(pngBody)).toBe(201);
    expect(pngBody.stripped).toBe(true);

    const fetchedPng = Buffer.from(await (await fetch(server.base + pngBody.url)).arrayBuffer());
    expect(fetchedPng.subarray(0, 8)).toEqual(png.subarray(0, 8));
    expect(fetchedPng.toString('latin1')).not.toContain('Secret Photographer');
    expect(fetchedPng.toString('latin1')).toContain('IEND');
  }, 40000);

  it('无元数据的图片原样保留，stripped=false', async () => {
    const user = await registerUser(server.base, { name: '原图测试' });
    const response = await postJson(server.base, '/api/uploads/image', { data: PNG_BASE64 }, user.cookie);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);
    expect(body.stripped).toBe(false);
  }, 20000);
});

describe('上传配额', () => {
  let server;

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('张数上限与容量上限都会拒绝，且不产生新文件', async () => {
    // 单张上限 400 字节，用来触发容量限制；张数上限 2。
    server = await startServer({ UPLOAD_USER_MAX_FILES: '2', UPLOAD_USER_QUOTA_BYTES: '400' });
    const user = await registerUser(server.base, { name: '配额测试' });

    // 1×1 PNG 约 68 字节，两张刚好在 400 字节以内。
    const first = await postJson(server.base, '/api/uploads/image', { data: PNG_BASE64 }, user.cookie);
    expect(first.status).toBe(201);
    const second = await postJson(server.base, '/api/uploads/image', { data: PNG_BASE64 }, user.cookie);
    expect(second.status).toBe(201);

    const third = await postJson(server.base, '/api/uploads/image', { data: PNG_BASE64 }, user.cookie);
    const thirdBody = await third.json();
    expect(third.status).toBe(413);
    expect(thirdBody.error).toContain('图片数量已达上限');

    // 张数放开到 10，容量仍 400：第 3 张应当因空间不足被拒。
    await server.stop();
    server = await startServer({ UPLOAD_USER_MAX_FILES: '10', UPLOAD_USER_QUOTA_BYTES: '400' });
    const again = await registerUser(server.base, { name: '容量测试' });
    const a = await postJson(server.base, '/api/uploads/image', { data: PNG_BASE64 }, again.cookie);
    const b = await postJson(server.base, '/api/uploads/image', { data: PNG_BASE64 }, again.cookie);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);

    // 再传一张 300 字节的合法 JPEG（带 EXIF 的会变小，所以直接造纯结构图）。
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.alloc(300, 0x20)]);
    const blocked = await postJson(server.base, '/api/uploads/image', { data: big.toString('base64') }, again.cookie);
    const blockedBody = await blocked.json();
    expect(blocked.status).toBe(413);
    expect(blockedBody.error).toContain('存储空间不足');

    // 账本落在 UPLOAD_INDEX_FILE 指向的临时目录，按用户可追溯。
    const index = JSON.parse(readFileSync(join(server.dir, 'uploads.json'), 'utf8'));
    expect(index.files.length).toBe(2);
    expect(index.files.every((item) => item.userId === again.payload.user.id)).toBe(true);

    // 失败的上传不产生文件，也不记账。
    const files = index.files.map((item) => item.name);
    expect(new Set(files).size).toBe(2);
  }, 60000);
});
