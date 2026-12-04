# 网站现状审计 · 2026-12-04

## 审计范围

- 仓库：`E:\网站\交易网站`
- 页面：`/`、`/hall`、`/orders`、`/forum`、`/my-orders`、`/messages`、`/admin.html`、登录注册
- 接口：认证、论坛、订单、搜索/分类、评价、私信、管理员
- 测试：Vitest + 真实 HTTP 服务
- 环境：Windows 11、Node 24.15.0、本地 127.0.0.1:3000

## 一页结论

网站已经能演示完整主流程：

**注册/登录 → 逛论坛 → 发单 → 服务商抢单 → 开始/完成 → 评价 → 私信 → 管理员查看**

但距离「可长期运行」还有差距，主要集中在：

1. JSON 文件存储，单实例，没有数据库/备份
2. 没有 seed/演示数据脚本，换机器或清空 data 后是空站
3. 新功能测试覆盖不完整（订单编辑/删除、管理员改角色/删帖、私信校验、评价越权）
4. 没有浏览器 E2E，页面交互靠手工检查
5. `chain/**` 控制层仍是 0 字节，不能自动跑任务链
6. 旧 T-001 竞标代码/接口还保留，但页面已不主推，属于遗留技术债

## 问题统计

| 级别 | 数量 | 说明 |
|---|---:|---|
| P0 | 2 | 数据可靠性与可复现性 |
| P1 | 5 | 测试、环境、自动化、遗留代码 |
| P2 | 5 | 安全/运维/体验优化 |

详细清单见 [issues.md](issues.md)，机器可读见 [issues.csv](issues.csv)。

## 已验证

```text
Vitest: 18 files / 81 tests passed
页面: / /hall /forum /login 200
/orders 302 -> /hall
/my-orders /messages 未登录 302 -> /login
/admin.html 未登录 302 -> /login
```

截图见 [screenshots](screenshots/)。

## 文档索引

- [issues.md](issues.md)：逐条问题、证据、影响、建议
- [issues.csv](issues.csv)：表格版，方便导入看板
- [test-coverage.md](test-coverage.md)：测试覆盖与缺口
- [technical-debt.md](technical-debt.md)：遗留代码与结构债
- [security-ops.md](security-ops.md)：安全、部署、备份、CI

## 建议优先级

1. 补 seed 脚本：一条命令生成演示用户/订单/帖子/评价
2. 补 P1 测试：订单编辑/删除、管理员角色/删帖、私信校验、评价越权
3. 决定是否删除 T-001 legacy（`src/bid`、`bids`、`/api/bids`）
4. 迁移 SQLite/Postgres，至少加备份
5. 补浏览器 E2E 和部署说明
6. 最后再考虑管理员审计、私信限流等增强
