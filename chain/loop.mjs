#!/usr/bin/env node
// chain/loop.mjs —— 自动任务链入口的「明确未实现」占位。
//
// 背景：本站点已定位为发单/接单平台，AI 竞标工厂（T-001）只保留了策略与 schema
// （chain/policy.json、chain/pricing.json、chain/schemas/**）供旧接口与验收脚本读取。
// 控制层（loop/run/state/git/providers/report）从未实现，之前是 0 字节文件，
// `npm run chain` 会静默退出 0，容易让人误以为跑成功了。
//
// 现在改为明确失败：不产出任何结果，退出码 1，并在 stderr 说明该走哪条路。

const MESSAGE = [
  'chain 控制层未实现：本仓库不提供自动任务链。',
  '  手工验收：node scripts/verify.mjs --task T-004',
  '  竞标评审：node scripts/review-bids.mjs --help',
  '  策略与 schema 仍在 chain/policy.json、chain/pricing.json、chain/schemas/**。',
].join('\n');

console.error(MESSAGE);
process.exitCode = 1;
