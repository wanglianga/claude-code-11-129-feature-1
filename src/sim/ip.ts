// IPv4 教学工具：点分十进制解析、前缀掩码、网络前缀规范化与归属判断。
// 一律按 32 位无符号整数做位运算，绝不把地址当字符串做包含判断。

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** 解析点分十进制 IPv4；非法时返回 null。拒绝超过 255 的段与前导零写法。 */
export function parseIpv4(input: string): number | null {
  const m = IPV4_RE.exec(input.trim());
  if (!m) return null;
  const octets: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const raw = m[i];
    if (raw.length > 1 && raw.startsWith('0')) return null;
    const v = Number(raw);
    if (v > 255) return null;
    octets.push(v);
  }
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

export function ipv4ToString(n: number): string {
  const u = n >>> 0;
  return [(u >>> 24) & 0xff, (u >>> 16) & 0xff, (u >>> 8) & 0xff, u & 0xff].join('.');
}

export function isValidPrefixLen(len: number): boolean {
  return Number.isInteger(len) && len >= 0 && len <= 32;
}

/** 前缀长度对应掩码；长度 0 时掩码为 0（默认路由） */
export function prefixMask(len: number): number {
  if (len <= 0) return 0;
  if (len >= 32) return 0xffffffff;
  return (0xffffffff << (32 - len)) >>> 0;
}

/** 规范化网络前缀：把主机位清零，返回网络地址文本与数值 */
export function normalizeNetwork(
  ip: string,
  prefixLen: number,
): { ok: true; networkText: string; networkNum: number } | { ok: false; error: string } {
  const n = parseIpv4(ip);
  if (n === null) return { ok: false, error: `IPv4 地址格式无效：${ip}` };
  if (!isValidPrefixLen(prefixLen)) return { ok: false, error: '前缀长度必须为 0..32 的整数' };
  const masked = (n & prefixMask(prefixLen)) >>> 0;
  return { ok: true, networkText: ipv4ToString(masked), networkNum: masked };
}

/** 判断某 IP 是否落在给定网络前缀内（按位比较） */
export function ipInPrefix(ipNum: number, networkNum: number, prefixLen: number): boolean {
  if (!isValidPrefixLen(prefixLen)) return false;
  return ((ipNum & prefixMask(prefixLen)) >>> 0) === (networkNum >>> 0);
}

/** 两个 IP 是否在同一网段（依据给定前缀长度） */
export function sameSubnet(aNum: number, bNum: number, prefixLen: number): boolean {
  return ipInPrefix(bNum, aNum & prefixMask(prefixLen), prefixLen);
}
