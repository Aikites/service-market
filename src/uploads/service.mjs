// src/uploads/service.mjs —— 图片上传（第二批 B2-6）。
//
// 设计：
//   - 不引第三方依赖，图片以 base64 JSON 上传（前端先压缩），避免手写 multipart；
//   - 类型白名单 jpeg/png/webp/gif，**按文件头判定扩展名**，不信任客户端 mime 与文件名；
// 解码后 ≤ 8MB（UPLOAD_MAX_BYTES），每用户每分钟 20 张。
//   - 原上限 2MB：手机直出照片常在 3–6MB，前端压缩失败时会直接撞 413，
//     而 413 的文案是「请求体过大」，用户根本看不出是图片太大。放宽到 8MB 后
//     绝大多数原图都能过，压缩只是省流量的优化而不是准入门槛。
//   - 落盘前剥离 EXIF/XMP 等元数据（GPS、设备型号不该跟着图片一起公开）；
//   - 每用户总容量与总张数有配额（quota.mjs），超限 413，不产生文件；
//   - 文件名 = randomBytes(16).base64url + 文件头决定的扩展名，杜绝路径穿越与覆盖；
//   - 读取走严格正则，只允许 /uploads/<name> 形态。

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from '../auth/http.mjs';
import { createRateLimiter } from '../messages/ratelimit.mjs';
import { stripImageMetadata } from './metadata.mjs';
import { assertQuota, readIndex, recordUpload } from './quota.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_DIR = 'data/uploads';

export const MAX_IMAGE_BYTES = positiveInt(process.env.UPLOAD_MAX_BYTES, 8 * 1024 * 1024);
// 文案里的 MB 数跟着常量走，避免改了上限忘了改提示。
export const MAX_IMAGE_MB = Math.round(MAX_IMAGE_BYTES / (1024 * 1024));
// base64 膨胀 4/3，再留 1KB 给 JSON 外壳；超过这个长度连解码都不用做。
export const MAX_PAYLOAD_CHARS = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 1024;
export const NAME_RE = /^[A-Za-z0-9_-]{16,64}\.(?:jpg|png|webp|gif)$/;
export const URL_RE = /^\/uploads\/([A-Za-z0-9_-]{16,64}\.(?:jpg|png|webp|gif))$/;

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function uploadDir() {
  const custom = process.env.UPLOAD_DIR;
  if (typeof custom === 'string' && custom.trim()) {
    const value = custom.trim();
    return isAbsolute(value) ? value : resolve(process.cwd(), value);
  }
  return join(ROOT, DEFAULT_DIR);
}

export const uploadLimiter = createRateLimiter({
  burstWindowMs: 60 * 1000,
  burstLimit: 20,
  sustainedWindowMs: 10 * 60 * 1000,
  sustainedLimit: 40,
  label: '上传图片',
});

// 按文件头判定真实类型；返回扩展名或 null。
export function extensionOf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') {
    return 'webp';
  }
  const head = buffer.slice(0, 6).toString('ascii');
  if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  return null;
}

export function saveImage({ userId, data } = {}) {
  if (typeof userId !== 'string' || !userId) throw new HttpError(401, '未登录');
  if (typeof data !== 'string' || !data.trim()) throw new HttpError(400, '缺少图片数据');
  if (data.length > MAX_PAYLOAD_CHARS) throw new HttpError(413, `图片不能超过 ${MAX_IMAGE_MB}MB`);

  uploadLimiter.assertAllowed(userId);

  let buffer;
  try {
    buffer = Buffer.from(data, 'base64');
  } catch {
    throw new HttpError(400, '图片编码不合法');
  }
  if (!buffer.length) throw new HttpError(400, '图片编码不合法');
  if (buffer.length > MAX_IMAGE_BYTES) throw new HttpError(413, `图片不能超过 ${MAX_IMAGE_MB}MB`);

  const ext = extensionOf(buffer);
  if (!ext) throw new HttpError(400, '只支持 JPEG / PNG / WebP / GIF 图片');

  // 先剥元数据再算配额：剥完更小，用户不会为被丢掉的部分付空间。
  const clean = stripImageMetadata(buffer, ext);
  const bytes = clean.length;
  if (!bytes) throw new HttpError(400, '图片编码不合法');

  assertQuota({ userId, incomingBytes: bytes });

  const dir = uploadDir();
  mkdirSync(dir, { recursive: true });
  const name = `${randomBytes(16).toString('base64url')}.${ext}`;
  writeFileSync(join(dir, name), clean, { mode: 0o600 });
  // 归属登记失败不回滚：图片已经可用，配额账本下次还能补记。
  recordUpload({ name, userId, bytes });

  return {
    url: `/uploads/${name}`,
    bytes,
    mime: MIME_BY_EXT[ext],
    // 前端可据此提示"已移除照片中的位置/设备信息"，false 时不显示。
    stripped: clean.length !== buffer.length,
  };
}

// 只允许读取符合命名规则的图片；不存在返回 null。
export function readImage(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) return null;
  const file = join(uploadDir(), name);
  if (!existsSync(file)) return null;
  try {
    if (!statSync(file).isFile()) return null;
    return { buffer: readFileSync(file), mime: MIME_BY_EXT[name.slice(name.lastIndexOf('.') + 1)] };
  } catch {
    return null;
  }
}

// 引用附图时校验：必须是本站 /uploads/ 且文件真实存在。
// 传 forUser 时再查归属：索引里有记录且不是本人 → 拒绝。
// 索引里没有记录的是配额索引上线前上传的历史文件，保持可用（否则老帖一编辑就报错）。
// 错误信息统一成「不存在或不属于你」，避免用响应差异探测别人的文件是否存在。
export function imageExists(url, { forUser } = {}) {
  const match = typeof url === 'string' ? URL_RE.exec(url) : null;
  if (!match) return false;
  const name = match[1];
  if (!existsSync(join(uploadDir(), name))) return false;
  if (!forUser) return true;

  const owner = ownerOf(name);
  return !owner || owner === forUser;
}

// 图片归属（来自配额索引）；没有记录返回 null。
export function ownerOf(name) {
  if (typeof name !== 'string') return null;
  try {
    const row = readIndex().files.find((item) => item.name === name);
    return row && typeof row.userId === 'string' && row.userId ? row.userId : null;
  } catch {
    return null;
  }
}
