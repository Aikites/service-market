// src/orders/categories.mjs —— 订单分类的唯一事实来源。
//
// 服务端校验、关键词推断、前端下拉/筛选条都从这里取，避免三处各写一份分类表。
// 分类是封闭枚举：新分类只要往 CATEGORIES 里加一条，前后端同时生效。

export const CATEGORIES = [
  {
    id: 'ERRAND',
    label: '跑腿代办',
    hint: '取快递、代买、排队',
    keywords: ['快递', '代取', '代买', '跑腿', '排队', '带饭', '帮买', '外卖', '寄件', '取件', '送到'],
  },
  {
    id: 'PRINT',
    label: '打印文印',
    hint: '打印、复印、装订',
    keywords: ['打印', '复印', '装订', '扫描', '彩印', '塑封', '排版', '论文', '实验报告'],
  },
  {
    id: 'STUDY',
    label: '学习辅导',
    hint: '讲题、答疑、复习',
    keywords: ['辅导', '讲题', '答疑', '复习', '笔记', '课程', '高数', '英语', '四级', '六级', '作业'],
  },
  {
    id: 'TECH',
    label: '技术数码',
    hint: '装机、修电脑、写代码',
    keywords: ['电脑', '装机', '重装', '系统', '代码', '编程', '程序', '软件', '路由', '网络', '手机', '硬盘', '数据恢复'],
  },
  {
    id: 'DESIGN',
    label: '设计制作',
    hint: '海报、PPT、修图',
    keywords: ['设计', '海报', 'ppt', '修图', '作图', '剪辑', 'logo', '美化', '封面', '图片处理'],
  },
  {
    id: 'EVENT',
    label: '活动兼职',
    hint: '布场、签到、摄影',
    keywords: ['活动', '兼职', '志愿者', '礼仪', '主持', '摄影', '拍照', '签到', '布场', '宣讲'],
  },
  {
    id: 'LIFE',
    label: '生活服务',
    hint: '搬运、清洁、维修',
    keywords: ['搬家', '搬运', '搬', '清洁', '打扫', '维修', '组装', '家具', '洗衣', '疏通', '修'],
  },
  { id: 'OTHER', label: '其他', hint: '不好归类就放这里', keywords: [] },
];

export const CATEGORY_IDS = CATEGORIES.map((item) => item.id);
export const DEFAULT_CATEGORY = 'OTHER';

const BY_ID = new Map(CATEGORIES.map((item) => [item.id, item]));

// 关键词推断时「其他」必然没有关键词，不能参与匹配，否则会抢先命中。
const KEYWORD_ORDER = CATEGORIES.filter((item) => item.keywords.length > 0);

export function isCategoryId(value) {
  return typeof value === 'string' && BY_ID.has(value);
}

export function categoryLabel(id) {
  const item = BY_ID.get(id) || BY_ID.get(DEFAULT_CATEGORY);
  return item.label;
}

export function categoryHint(id) {
  const item = BY_ID.get(id) || BY_ID.get(DEFAULT_CATEGORY);
  return item.hint;
}

// 老数据（v11 之前创建的订单）没有 category 字段，读的时候按标题+描述猜一个。
// 猜不出来就落到「其他」，绝不返回空分类导致筛选时凭空消失。
export function inferCategory(...texts) {
  const haystack = texts
    .filter((text) => typeof text === 'string' && text)
    .join(' ')
    .toLowerCase();
  if (!haystack) return DEFAULT_CATEGORY;
  for (const item of KEYWORD_ORDER) {
    if (item.keywords.some((keyword) => haystack.includes(keyword))) return item.id;
  }
  return DEFAULT_CATEGORY;
}
