import {
  BROADCAST_MAC,
  DeviceConfig,
  Frame,
  HostConfig,
  LinkConfig,
  MacAddress,
  NeighborEntry,
  RouteEntry,
  RouterConfig,
} from './types';
import { ipv4ToString, parseIpv4 } from './ip';

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/** 校验 48 位十六进制 MAC（小写冒号格式），返回规范化结果或错误信息 */
export function normalizeMac(input: string): { ok: true; mac: MacAddress } | { ok: false; error: string } {
  const mac = input.trim().toLowerCase();
  if (!MAC_RE.test(mac)) {
    return { ok: false, error: 'MAC 地址格式应为 6 组两位十六进制，如 0a:1b:2c:3d:4e:5f' };
  }
  if (mac === BROADCAST_MAC) {
    return { ok: false, error: '该地址是广播地址，不能分配给主机' };
  }
  return { ok: true, mac };
}

export function isBroadcast(mac: MacAddress): boolean {
  return mac === BROADCAST_MAC;
}

/** 由序号生成可预测的单播 MAC（第 1 字节最低位为 0） */
export function macFromIndex(n: number): MacAddress {
  const b = [0x02, 0, 0, 0, 0, 0];
  let v = n;
  for (let i = 5; i >= 1; i--) {
    b[i] = v & 0xff;
    v = Math.floor(v / 256);
  }
  return b.map((x) => x.toString(16).padStart(2, '0')).join(':');
}

/** 生成路由器各接口独立的二层地址（第 1 字节低两位=10，本地管理且非组播） */
export function routerIfMac(routerIndex: number, port: number): MacAddress {
  const b = [0x06, (routerIndex >> 8) & 0xff, routerIndex & 0xff, 0x00, 0x00, port & 0xff];
  return b.map((x) => x.toString(16).padStart(2, '0')).join(':');
}

export function validateFrameInput(input: {
  src: MacAddress;
  dst: string;
  payloadBytes: number;
  budget: number;
}): { ok: true; frame: Pick<Frame, 'src' | 'dst' | 'payloadBytes' | 'budget'> } | { ok: false; error: string } {
  const raw = input.dst.trim().toLowerCase();
  const dstNorm = raw === BROADCAST_MAC ? { ok: true as const, mac: BROADCAST_MAC } : normalizeMac(raw);
  if (!dstNorm.ok) return { ok: false, error: dstNorm.error };
  if (!Number.isInteger(input.payloadBytes) || input.payloadBytes <= 0) {
    return { ok: false, error: '有效载荷必须为非空正整数字节' };
  }
  if (!Number.isInteger(input.budget) || input.budget < 0) {
    return { ok: false, error: '转发预算必须为非负整数' };
  }
  return {
    ok: true,
    frame: { src: input.src, dst: dstNorm.mac, payloadBytes: input.payloadBytes, budget: input.budget },
  };
}

export function validateLinkParams(rate: number, prop: number): string | null {
  if (!Number.isFinite(rate) || rate <= 0) return '链路速率必须为正数（字节/毫秒）';
  if (!Number.isInteger(prop) || prop < 0) return '传播延迟必须为非负整数毫秒';
  return null;
}

/** 序列化占用的整数毫秒：ceil(载荷字节数 / 每毫秒速率) */
export function serializationMs(payloadBytes: number, rateBytesPerMs: number): number {
  return Math.ceil(payloadBytes / rateBytesPerMs);
}

/** 校验主机 IPv4 配置（地址、前缀、网关均合法且网关可在必要时缺省） */
export function validateHostIp(host: Partial<HostConfig>): string | null {
  if (host.ip !== undefined && host.ip !== '') {
    if (parseIpv4(host.ip) === null) return `主机 ${host.name} 的 IPv4 地址无效：${host.ip}`;
  }
  if (host.prefixLen !== undefined) {
    if (!Number.isInteger(host.prefixLen) || host.prefixLen < 0 || host.prefixLen > 32)
      return `主机 ${host.name} 的前缀长度必须为 0..32`;
  }
  if (host.gatewayIp !== undefined && host.gatewayIp !== '') {
    if (parseIpv4(host.gatewayIp) === null) return `主机 ${host.name} 的默认网关地址无效：${host.gatewayIp}`;
  }
  return null;
}

function validateNeighbors(
  owner: string,
  neighbors: NeighborEntry[],
  portCount: number,
  macPool: Set<string>,
): string | null {
  const seen = new Set<string>();
  for (const n of neighbors) {
    if (!Number.isInteger(n.port) || n.port < 0 || n.port >= portCount)
      return `${owner} 的邻居映射出口 ${n.port} 越界`;
    if (parseIpv4(n.ip) === null) return `${owner} 的邻居映射 IP 无效：${n.ip}`;
    const mac = normalizeMac(n.mac);
    if (!mac.ok) return `${owner} 的邻居映射：${mac.error}`;
    const key = `${n.port}:${ipv4ToString(parseIpv4(n.ip)!)}`;
    if (seen.has(key)) return `${owner} 的出口 ${n.port} 上邻居 ${n.ip} 重复`;
    seen.add(key);
    macPool.add(mac.mac);
  }
  return null;
}

/** 校验单台路由器的接口、路由与邻居映射 */
export function validateRouter(router: RouterConfig, macPool: Set<string>): string | null {
  if (!Number.isInteger(router.portCount) || router.portCount <= 0) return `路由器 ${router.name} 端口数必须为正整数`;
  if (!Number.isInteger(router.bufferCapacity) || router.bufferCapacity <= 0)
    return `路由器 ${router.name} 缓冲容量必须为正整数`;
  if (router.interfaces.length !== router.portCount) return `路由器 ${router.name} 接口数与端口数不一致`;
  const ips = new Set<string>();
  const ifPorts = new Set<number>();
  for (const itf of router.interfaces) {
    if (!Number.isInteger(itf.port) || itf.port < 0 || itf.port >= router.portCount)
      return `路由器 ${router.name} 接口端口 ${itf.port} 越界`;
    if (ifPorts.has(itf.port)) return `路由器 ${router.name} 接口端口 ${itf.port} 重复`;
    ifPorts.add(itf.port);
    const ip = parseIpv4(itf.ip);
    if (ip === null) return `路由器 ${router.name} 接口 ${itf.port} 的 IPv4 无效：${itf.ip}`;
    if (ips.has(itf.ip)) return `路由器 ${router.name} 接口 IPv4 重复：${itf.ip}`;
    ips.add(itf.ip);
    if (!Number.isInteger(itf.prefixLen) || itf.prefixLen < 0 || itf.prefixLen > 32)
      return `路由器 ${router.name} 接口 ${itf.port} 前缀长度必须为 0..32`;
    const mac = normalizeMac(itf.mac);
    if (!mac.ok) return `路由器 ${router.name} 接口 ${itf.port}：${mac.error}`;
    macPool.add(mac.mac);
  }
  const seqs = new Set<number>();
  for (const r of router.routes) {
    if (seqs.has(r.seq)) return `路由器 ${router.name} 路由序号重复：${r.seq}`;
    seqs.add(r.seq);
    const netNum = parseIpv4(r.network);
    if (netNum === null) return `路由器 ${router.name} 路由网络地址无效：${r.network}`;
    if (!Number.isInteger(r.prefixLen) || r.prefixLen < 0 || r.prefixLen > 32)
      return `路由器 ${router.name} 路由 ${r.network} 前缀长度非法`;
    const masked = r.prefixLen === 0 ? 0 : ((0xffffffff << (32 - r.prefixLen)) >>> 0);
    if ((netNum & masked) >>> 0 !== netNum >>> 0)
      return `路由器 ${router.name} 路由 ${r.network}/${r.prefixLen} 的主机位必须为零`;
    if (r.egressPort < 0 || r.egressPort >= router.portCount)
      return `路由器 ${router.name} 路由 ${r.network}/${r.prefixLen} 出口越界`;
    if (r.nextHop !== null && parseIpv4(r.nextHop) === null)
      return `路由器 ${router.name} 路由 ${r.network}/${r.prefixLen} 下一跳无效：${r.nextHop}`;
    if (!Number.isInteger(r.adminDistance) || r.adminDistance < 0)
      return `路由器 ${router.name} 路由 ${r.network}/${r.prefixLen} 管理优先数非法`;
  }
  return validateNeighbors(router.name, router.neighbors, router.portCount, macPool);
}

/** 校验整份工程配置（设备、链路端口占用、参数范围、MAC 唯一性、IPv4 与路由） */
export function validateTopology(devices: DeviceConfig[], links: LinkConfig[]): string | null {
  const ids = new Set<string>();
  const macs = new Set<MacAddress>();
  const routerMacPool = new Set<string>();
  for (const d of devices) {
    if (ids.has(d.id)) return `设备 id 重复：${d.id}`;
    ids.add(d.id);
    if (d.kind === 'host') {
      const mac = normalizeMac(d.mac);
      if (!mac.ok) return `主机 ${d.name}：${mac.error}`;
      if (macs.has(mac.mac)) return `MAC 地址重复：${mac.mac}`;
      macs.add(mac.mac);
      const ipErr = validateHostIp(d);
      if (ipErr) return ipErr;
      if (d.neighbors) {
        const keyOwner = `主机 ${d.name}`;
        const seen = new Set<string>();
        for (const n of d.neighbors) {
          if (n.port !== 0) return `${keyOwner} 只有端口 0`;
          if (parseIpv4(n.ip) === null) return `${keyOwner} 的邻居映射 IP 无效：${n.ip}`;
          const nm = normalizeMac(n.mac);
          if (!nm.ok) return `${keyOwner} 的邻居映射：${nm.error}`;
          if (seen.has(n.ip)) return `${keyOwner} 的邻居 ${n.ip} 重复`;
          seen.add(n.ip);
          routerMacPool.add(nm.mac);
        }
      }
    } else if (d.kind === 'switch') {
      if (!Number.isInteger(d.portCount) || d.portCount <= 0) return `交换机 ${d.name} 端口数必须为正整数`;
      if (!Number.isInteger(d.bufferCapacity) || d.bufferCapacity <= 0)
        return `交换机 ${d.name} 缓冲容量必须为正整数`;
      if (!Number.isInteger(d.agingMs) || d.agingMs <= 0) return `交换机 ${d.name} 学习寿命必须为正整数毫秒`;
    } else {
      const err = validateRouter(d, routerMacPool);
      if (err) return err;
    }
  }
  const occupied = new Set<string>();
  for (const l of links) {
    const da = devices.find((d) => d.id === l.a.deviceId);
    const db = devices.find((d) => d.id === l.b.deviceId);
    if (!da || !db) return `链路 ${l.id} 引用了不存在的设备`;
    if (da.kind !== 'host' && l.a.port >= da.portCount) return `链路 ${l.id} 的端口超出 ${da.name} 端口数`;
    if (db.kind !== 'host' && l.b.port >= db.portCount) return `链路 ${l.id} 的端口超出 ${db.name} 端口数`;
    if (da.kind === 'host' && l.a.port !== 0) return `主机 ${da.name} 只有端口 0`;
    if (db.kind === 'host' && l.b.port !== 0) return `主机 ${db.name} 只有端口 0`;
    const ka = `${l.a.deviceId}:${l.a.port}`;
    const kb = `${l.b.deviceId}:${l.b.port}`;
    if (occupied.has(ka) || occupied.has(kb)) return `端口被重复占用：${ka} / ${kb}`;
    occupied.add(ka);
    occupied.add(kb);
    const err = validateLinkParams(l.rateBytesPerMs, l.propagationMs);
    if (err) return `链路 ${l.id}：${err}`;
  }
  return null;
}

/** 判断一条路由是否属于给定路由器（导出给界面重用） */
export function isRouteOfRouter(routes: RouteEntry[], route: RouteEntry): boolean {
  return routes.includes(route);
}
