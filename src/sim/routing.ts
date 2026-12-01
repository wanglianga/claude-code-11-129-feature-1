import { ipInPrefix, normalizeNetwork, parseIpv4 } from './ip';
import { RouteEntry } from './types';

/**
 * 路由查找实现选择：逐条前缀比较（线性扫描）。
 *
 * 题面允许两种实现：逐条比前缀，或按地址位构造前缀树。本实验台选择线性扫描：
 *  - 改动直接：新增/删除路由只改数组，无需维护树的回退前缀；
 *  - 每次探测都能逐条列出候选的“命中 / 未命中”，正好用于向学习者展示“为什么选这条出口”；
 *  - 教学规模的路由表（个位数到几十条）全表扫描成本可忽略。
 * 匹配顺序严格为：最长前缀 → 较小管理优先数 → 较小序号；绝不使用字符串包含关系。
 */

export interface RouteCandidate {
  route: RouteEntry;
  matched: boolean;
}

export interface LookupResult {
  /** 胜出的路由；无任何前缀命中时为 null */
  best: RouteEntry | null;
  /** 所有候选及其是否命中，用于日志展示探测过程 */
  candidates: RouteCandidate[];
}

/** 比较两条路由的优先级：返回负数表示 a 更优先 */
export function compareRoutes(a: RouteEntry, b: RouteEntry): number {
  if (a.prefixLen !== b.prefixLen) return b.prefixLen - a.prefixLen; // 前缀更长优先
  if (a.adminDistance !== b.adminDistance) return a.adminDistance - b.adminDistance; // 管理优先数更小优先
  return a.seq - b.seq; // 序号更小优先
}

/** 按目的 IP 查表：逐条比较前缀，按 最长前缀 → 管理优先数 → 序号 选出唯一胜者 */
export function lookupRoute(routes: RouteEntry[], dstIp: string): LookupResult {
  const dstNum = parseIpv4(dstIp);
  if (dstNum === null) return { best: null, candidates: [] };

  const candidates: RouteCandidate[] = [];
  for (const route of routes) {
    const netNum = parseIpv4(route.network);
    const matched = netNum !== null && ipInPrefix(dstNum, netNum, route.prefixLen);
    candidates.push({ route, matched });
  }
  const matches = candidates.filter((c) => c.matched).map((c) => c.route);
  matches.sort(compareRoutes);
  return { best: matches[0] ?? null, candidates };
}

export interface RouteInput {
  network: string;
  prefixLen: number;
  egressPort: number;
  nextHop: string | null;
  adminDistance: number;
}

/** 校验并规范化一条路由输入；主机位非零的前缀会被明确拒绝 */
export function validateRouteInput(
  input: RouteInput,
  portCount: number,
): { ok: true; value: Omit<RouteEntry, 'id' | 'seq'> } | { ok: false; error: string } {
  const rawNum = parseIpv4(input.network);
  if (rawNum === null) return { ok: false, error: `网络地址格式无效：${input.network}` };
  if (!Number.isInteger(input.prefixLen) || input.prefixLen < 0 || input.prefixLen > 32) {
    return { ok: false, error: '前缀长度必须为 0..32 的整数' };
  }
  const norm = normalizeNetwork(input.network, input.prefixLen);
  if (!norm.ok) return { ok: false, error: norm.error };
  if (norm.networkNum !== rawNum) {
    return {
      ok: false,
      error: `网络前缀的主机位必须为零，规范写法应为 ${norm.networkText}/${input.prefixLen}`,
    };
  }
  if (!Number.isInteger(input.egressPort) || input.egressPort < 0 || input.egressPort >= portCount) {
    return { ok: false, error: `出口端口必须为 0..${portCount - 1} 的整数` };
  }
  if (!Number.isInteger(input.adminDistance) || input.adminDistance < 0) {
    return { ok: false, error: '管理优先数必须为非负整数' };
  }
  let nextHop: string | null = null;
  if (input.nextHop !== null && input.nextHop.trim() !== '') {
    const nh = parseIpv4(input.nextHop);
    if (nh === null) return { ok: false, error: `下一跳地址格式无效：${input.nextHop}` };
    nextHop = input.nextHop.trim();
  }
  return {
    ok: true,
    value: {
      network: norm.networkText,
      prefixLen: input.prefixLen,
      egressPort: input.egressPort,
      nextHop,
      adminDistance: input.adminDistance,
    },
  };
}

/** 命中路由的下一跳 IP：直连路由映射最终目的 IP，间接路由用配置的下一跳 */
export function nextHopIpOf(route: RouteEntry, dstIp: string): string {
  return route.nextHop ?? dstIp;
}

/** 按优先级排序路由表的展示顺序 */
export function sortedRoutes(routes: RouteEntry[]): RouteEntry[] {
  return [...routes].sort(compareRoutes);
}
