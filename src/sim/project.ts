import { Engine } from './engine';
import {
  DeviceConfig,
  HostConfig,
  HostRuntime,
  LinkConfig,
  NeighborEntry,
  Project,
  RouteEntry,
  RouterConfig,
  RouterInterface,
  RouterRuntime,
  SwitchConfig,
  SwitchRuntime,
} from './types';
import { macFromIndex, routerIfMac } from './validation';
import { parseIpv4 } from './ip';

let seq = 1;
export function uid(prefix: string): string {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq}`;
}

export function createSwitchRuntime(sw: SwitchConfig): SwitchRuntime {
  return {
    table: [],
    sharedQueue: [],
    portQueues: Array.from({ length: sw.portCount }, () => []),
    bufferUsed: 0,
    transmitting: Array.from({ length: sw.portCount }, () => null),
  };
}

export function createRouterRuntime(rt: RouterConfig): RouterRuntime {
  return {
    portQueues: Array.from({ length: rt.portCount }, () => []),
    bufferUsed: 0,
    transmitting: Array.from({ length: rt.portCount }, () => null),
  };
}

export function createHostRuntime(): HostRuntime {
  return { received: [], linkBusyUntil: 0 };
}

export function createProject(name = '未命名工程'): Project {
  return {
    version: 1,
    name,
    devices: [],
    links: [],
    nextFrameNo: 1,
    nextEventSeq: 1,
    nextCopyId: 1,
    nextRouteSeq: 1,
    now: 0,
    switchRuntime: {},
    routerRuntime: {},
    hostRuntime: {},
    inFlight: [],
    logs: [],
    hops: [],
    sentFrames: [],
  };
}

/** 深拷贝工程（暂停/恢复、撤销或测试隔离用；结构均为可序列化 JSON） */
export function cloneProject(p: Project): Project {
  return structuredClone(p);
}

export function makeHost(name: string, x: number, y: number, macIndex: number): HostConfig {
  return {
    kind: 'host',
    id: uid('h'),
    name,
    mac: macFromIndex(macIndex),
    x,
    y,
    neighbors: [],
  };
}

export function makeSwitch(
  name: string,
  x: number,
  y: number,
  opts: Partial<Pick<SwitchConfig, 'portCount' | 'bufferCapacity' | 'queueModel' | 'agingMs'>> = {},
): SwitchConfig {
  return {
    kind: 'switch',
    id: uid('s'),
    name,
    x,
    y,
    portCount: opts.portCount ?? 4,
    bufferCapacity: opts.bufferCapacity ?? 16,
    queueModel: opts.queueModel ?? 'per-port',
    agingMs: opts.agingMs ?? 1000,
  };
}

/** 创建一台教学路由器；默认 2 个接口，未配置 IPv4（由场景/用户填写） */
export function makeRouter(
  name: string,
  x: number,
  y: number,
  opts: Partial<Pick<RouterConfig, 'portCount' | 'bufferCapacity'>> & {
    interfaces?: RouterInterface[];
    routes?: RouteEntry[];
    neighbors?: NeighborEntry[];
  } = {},
): RouterConfig {
  const portCount = opts.portCount ?? 2;
  const index = seq;
  const interfaces =
    opts.interfaces ??
    Array.from({ length: portCount }, (_, port) => ({
      port,
      ip: '0.0.0.0',
      prefixLen: 24,
      mac: routerIfMac(index, port),
    }));
  return {
    kind: 'router',
    id: uid('r'),
    name,
    x,
    y,
    portCount,
    bufferCapacity: opts.bufferCapacity ?? 16,
    interfaces,
    routes: opts.routes ?? [],
    neighbors: opts.neighbors ?? [],
  };
}

/** 直接构造一条已编号的路由项（供场景工厂用，序号从工程分配器取） */
export function makeRoute(
  project: Project,
  network: string,
  prefixLen: number,
  egressPort: number,
  nextHop: string | null,
  adminDistance = 1,
): RouteEntry {
  const route: RouteEntry = {
    id: uid('rt'),
    seq: project.nextRouteSeq++,
    network,
    prefixLen,
    egressPort,
    nextHop,
    adminDistance,
  };
  return route;
}

export function addDevice(project: Project, device: DeviceConfig): void {
  project.devices.push(device);
  if (device.kind === 'switch') project.switchRuntime[device.id] = createSwitchRuntime(device);
  else if (device.kind === 'router') project.routerRuntime[device.id] = createRouterRuntime(device);
  else project.hostRuntime[device.id] = createHostRuntime();
}

export function removeDevice(project: Project, deviceId: string): void {
  project.links = project.links.filter(
    (l) => l.a.deviceId !== deviceId && l.b.deviceId !== deviceId,
  );
  project.devices = project.devices.filter((d) => d.id !== deviceId);
  delete project.switchRuntime[deviceId];
  delete project.routerRuntime[deviceId];
  delete project.hostRuntime[deviceId];
}

export function makeLink(
  a: { deviceId: string; port: number },
  b: { deviceId: string; port: number },
  rateBytesPerMs = 10,
  propagationMs = 1,
): LinkConfig {
  return { id: uid('l'), a, b, rateBytesPerMs, propagationMs, connected: true };
}

export function addLink(project: Project, link: LinkConfig): string | null {
  const busy = project.links.some(
    (l) =>
      (l.a.deviceId === link.a.deviceId && l.a.port === link.a.port) ||
      (l.b.deviceId === link.b.deviceId && l.b.port === link.b.port) ||
      (l.a.deviceId === link.b.deviceId && l.a.port === link.b.port) ||
      (l.b.deviceId === link.a.deviceId && l.b.port === link.a.port),
  );
  if (busy) return '所选端口已被占用';
  project.links.push(link);
  return null;
}

export function removeLink(project: Project, linkId: string): void {
  project.links = project.links.filter((l) => l.id !== linkId);
}

/** 调整交换机端口数时同步运行态数组（UI 应阻止缩容到仍有接线的端口以下） */
export function resizeSwitchPorts(project: Project, sw: SwitchConfig, portCount: number): void {
  sw.portCount = portCount;
  const rt = project.switchRuntime[sw.id];
  if (!rt) return;
  while (rt.portQueues.length < portCount) rt.portQueues.push([]);
  rt.portQueues.length = portCount;
  while (rt.transmitting.length < portCount) rt.transmitting.push(null);
  rt.transmitting.length = portCount;
}

/** 清空所有模拟运行态，保留拓扑与链路/学习/路由参数 */
export function resetSimulation(project: Project): void {
  project.now = 0;
  project.nextFrameNo = 1;
  project.nextEventSeq = 1;
  project.nextCopyId = 1;
  project.nextRouteSeq = 1;
  project.inFlight = [];
  project.logs = [];
  project.hops = [];
  project.sentFrames = [];
  for (const d of project.devices) {
    if (d.kind === 'switch') project.switchRuntime[d.id] = createSwitchRuntime(d);
    else if (d.kind === 'router') project.routerRuntime[d.id] = createRouterRuntime(d);
    else project.hostRuntime[d.id] = createHostRuntime();
  }
}

// ---------------- 路由表与邻居映射维护 ----------------

/** 新增路由项：校验通过后追加并分配唯一序号 */
export function addRoute(
  project: Project,
  router: RouterConfig,
  value: Omit<RouteEntry, 'id' | 'seq'>,
): RouteEntry {
  const route: RouteEntry = { id: uid('rt'), seq: project.nextRouteSeq++, ...value };
  router.routes.push(route);
  return route;
}

export function removeRoute(router: RouterConfig, routeId: string): boolean {
  const before = router.routes.length;
  router.routes = router.routes.filter((r) => r.id !== routeId);
  return router.routes.length !== before;
}

/** 设置某出口上“下一跳 IP → 二层地址”的静态邻居映射（同出口同 IP 覆盖） */
export function setNeighbor(
  router: RouterConfig | HostConfig,
  entry: NeighborEntry,
): void {
  if (!router.neighbors) router.neighbors = [];
  const ipNum = parseIpv4(entry.ip);
  if (ipNum === null) return;
  const normIp = entry.ip.trim();
  const existing = router.neighbors.find(
    (n) => n.port === entry.port && parseIpv4(n.ip) === ipNum,
  );
  if (existing) existing.mac = entry.mac;
  else router.neighbors.push({ port: entry.port, ip: normIp, mac: entry.mac });
}

export function removeNeighbor(
  router: RouterConfig | HostConfig,
  port: number,
  ip: string,
): boolean {
  if (!router.neighbors) return false;
  const ipNum = parseIpv4(ip);
  const before = router.neighbors.length;
  router.neighbors = router.neighbors.filter(
    (n) => !(n.port === port && (ipNum === null || parseIpv4(n.ip) === ipNum)),
  );
  return router.neighbors.length !== before;
}

export function engineOf(project: Project): Engine {
  return new Engine(project);
}
