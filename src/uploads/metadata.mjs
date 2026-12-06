// src/uploads/metadata.mjs —— 图片元数据剥离（EXIF / XMP / 文本注释）。
//
// 为什么必须做：
//   - 手机拍照默认写 GPS、设备型号、拍摄时间；用户以为只传了"一张图"，
//     实际上把住址和手机型号一起公开了；
//   - 前端 canvas 压缩会顺手丢掉元数据，但接口是公开的，直接调 /api/uploads/image
//     传原图就绕过去了，所以必须在服务端做，不能只靠前端；
//   - 不引第三方依赖，按容器格式手工裁掉元数据段，其余字节原样保留。
//
// 策略：只删元数据，不动像素与编码数据；解析失败一律返回原 buffer（宁可留元数据，也不能把图弄坏）。
//   JPEG：丢弃 APP1(EXIF/XMP)、APP13(IPTC)、APP3–APP15(厂商私有，常见 GPS)、COM
//   PNG ：丢弃 eXIf / tEXt / iTXt / zTXt / tIME / dSIG
//   WebP：丢弃 EXIF / XMP  块，并清掉 VP8X 里的对应标志位
//   GIF ：丢弃 Comment 扩展与 XMP Application 扩展，保留 NETSCAPE 动画循环

const JPEG_DROP_MARKERS = new Set([
  0xe1, // APP1 EXIF / XMP
  0xe3,
  0xe4,
  0xe5,
  0xe6,
  0xe7,
  0xe8,
  0xe9,
  0xea,
  0xeb,
  0xec,
  0xed, // APP13 IPTC / Photoshop
  0xee,
  0xef, // APP15
  0xfe, // COM
]);

const PNG_DROP_CHUNKS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME', 'dSIG']);

export function stripImageMetadata(buffer, ext) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) return buffer;
  try {
    if (ext === 'jpg') return stripJpeg(buffer);
    if (ext === 'png') return stripPng(buffer);
    if (ext === 'webp') return stripWebp(buffer);
    if (ext === 'gif') return stripGif(buffer);
  } catch {
    // 结构异常时保守返回原图：可用性优先，元数据问题另有配额/权限兜底。
    return buffer;
  }
  return buffer;
}

// 是否真的含有可剥离的元数据（用于日志/统计，不代表安全判定）。
export function hasMetadata(buffer, ext) {
  const stripped = stripImageMetadata(buffer, ext);
  return stripped.length !== buffer.length;
}

function stripJpeg(buffer) {
  const parts = [buffer.subarray(0, 2)]; // SOI
  let i = 2;

  while (i < buffer.length) {
    if (buffer[i] !== 0xff) return buffer;
    // 允许 FF 填充字节（某些编码器会连续写多个 FF）。
    let markerAt = i + 1;
    while (markerAt < buffer.length && buffer[markerAt] === 0xff) markerAt += 1;
    if (markerAt >= buffer.length) return buffer;

    const marker = buffer[markerAt];

    // 无长度的标记：TEM、RSTn、SOI、EOI。
    if (marker === 0x01 || marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(buffer.subarray(i, markerAt + 1));
      i = markerAt + 1;
      continue;
    }

    // SOS 之后是熵编码数据，没有任何长度字段，剩余部分整体保留。
    if (marker === 0xda) {
      parts.push(buffer.subarray(i));
      break;
    }

    if (markerAt + 2 > buffer.length - 1) return buffer;
    const length = buffer.readUInt16BE(markerAt + 1);
    if (length < 2) return buffer;
    const end = markerAt + 1 + length;
    if (end > buffer.length) return buffer;

    if (!JPEG_DROP_MARKERS.has(marker)) parts.push(buffer.subarray(i, end));
    i = end;
  }

  const out = Buffer.concat(parts);
  return out.length >= 4 ? out : buffer;
}

function stripPng(buffer) {
  const signature = buffer.subarray(0, 8);
  const parts = [signature];
  let i = 8;

  while (i + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(i);
    const type = buffer.subarray(i + 4, i + 8).toString('ascii');
    const end = i + 12 + length;
    if (end > buffer.length) return buffer;

    if (!PNG_DROP_CHUNKS.has(type)) parts.push(buffer.subarray(i, end));
    i = end;
    if (type === 'IEND') break;
  }

  // IEND 之后不应有数据；若有（极少见），丢弃而不是拼回去。
  const out = Buffer.concat(parts);
  return out.length > 8 ? out : buffer;
}

function stripWebp(buffer) {
  const parts = [];
  let i = 12; // RIFF(4) + size(4) + WEBP(4)

  while (i + 8 <= buffer.length) {
    const fourcc = buffer.subarray(i, i + 4).toString('ascii');
    const size = buffer.readUInt32LE(i + 4);
    const end = i + 8 + size + (size % 2); // 块按偶数字节对齐
    if (end > buffer.length) return buffer;

    if (fourcc !== 'EXIF' && fourcc !== 'XMP ') {
      const chunk = Buffer.from(buffer.subarray(i, end));
      // VP8X 的 flags 字节：ICC 0x20 / Alpha 0x10 / EXIF 0x08 / XMP 0x04 / Anim 0x02。
      if (fourcc === 'VP8X' && size >= 1 && chunk.length >= 9) chunk[8] &= ~0x0c;
      parts.push(chunk);
    }
    i = end;
  }

  const body = Buffer.concat(parts);
  if (!body.length) return buffer;

  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, body]);
}

function stripGif(buffer) {
  if (buffer.length < 13) return buffer;
  const parts = [buffer.subarray(0, 13)]; // Header(6) + 逻辑屏幕描述符(7)
  let i = 13;

  const packed = buffer[10];
  if (packed & 0x80) {
    i += 3 * 2 ** ((packed & 0x07) + 1); // 全局颜色表
  }

  while (i < buffer.length) {
    const block = buffer[i];

    if (block === 0x3b) {
      parts.push(buffer.subarray(i));
      break;
    }

    if (block === 0x21) {
      if (i + 2 > buffer.length) return buffer;
      const label = buffer[i + 1];
      const end = gifSubBlocksEnd(buffer, i + 2);
      if (end < 0) return buffer;

      const isComment = label === 0xfe;
      const isXmp = label === 0xff && buffer.subarray(i + 3, i + 14).toString('ascii') === 'XMP DataXMP';
      if (!isComment && !isXmp) parts.push(buffer.subarray(i, end));
      i = end;
      continue;
    }

    if (block === 0x2c) {
      // 图像描述符：9 字节 + 可选局部颜色表 + LZW 最小码长 + 数据子块。
      if (i + 10 > buffer.length) return buffer;
      let next = i + 10;
      const localPacked = buffer[i + 9];
      if (localPacked & 0x80) next += 3 * 2 ** ((localPacked & 0x07) + 1);
      if (next >= buffer.length) return buffer;
      next += 1; // LZW minimum code size
      const dataEnd = gifSubBlocksEnd(buffer, next);
      if (dataEnd < 0) return buffer;
      parts.push(buffer.subarray(i, dataEnd));
      i = dataEnd;
      continue;
    }

    return buffer;
  }

  const out = Buffer.concat(parts);
  return out.length >= 13 ? out : buffer;
}

// 从 start 起读取「长度字节 + 数据」序列，遇到 0 结束；返回结束后的偏移。
function gifSubBlocksEnd(buffer, start) {
  let i = start;
  while (i < buffer.length) {
    const size = buffer[i];
    if (size === 0) return i + 1;
    i += 1 + size;
  }
  return -1;
}
