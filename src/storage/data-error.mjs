// src/storage/data-error.mjs —— 数据文件损坏的统一错误类型。
//
// 为什么需要单独的类型：以前各 store 抛的是普通 Error，路由层只能一律当 500
// 「服务暂时不可用」，而 /api/health 对同样的故障返回 503「数据文件异常」。
// 同一个故障两种口径，运维无法判断该重启还是该修文件。
//
// 现在 store 抛 DataError，路由层据此返回 503，与健康检查说同一句话：
// 文件坏了，重启修不好，需要人工处理。

export class DataError extends Error {
  constructor(kind) {
    super(`${kind}数据文件损坏，需人工处理`);
    this.name = 'DataError';
    this.kind = kind;
    // 与 HTTP 语义对齐；路由层可以直接读这个字段，不必再判断类型。
    this.status = 503;
  }
}

export function isDataError(error) {
  return error instanceof DataError;
}
