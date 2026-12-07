// scripts/lib/uniq-id.mjs —— 生成「校验位合法」的身份证号，供种子脚本与测试使用。
//
// 只做格式与校验位，不代表任何真实身份：这里造出来的号码在现实中不存在，
// 用途是让实名认证的本地校验（省份码/出生日期/校验位/年龄）能通过，
// 好让演示数据与用例覆盖到审核之后的链路。
//
// 用法：
//   makeIdNumber({ area: '110105', birth: '19900101', seq: '001' })

const WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const CHECK_CODES = '10X98765432';

export function checkDigit(first17) {
  const text = String(first17);
  if (!/^\d{17}$/.test(text)) throw new Error('前 17 位必须是数字');
  let sum = 0;
  for (let index = 0; index < 17; index += 1) sum += Number(text[index]) * WEIGHTS[index];
  return CHECK_CODES[sum % 11];
}

export function makeIdNumber({ area = '110105', birth = '19900101', seq = '001' } = {}) {
  const prefix = `${area}${birth}${String(seq).padStart(3, '0')}`;
  if (prefix.length !== 17) throw new Error('area(6) + birth(8) + seq(3) 必须是 17 位');
  return `${prefix}${checkDigit(prefix)}`;
}
