import {
  addDevice,
  addLink,
  createProject,
  makeHost,
  makeLink,
  makeRoute,
  makeRouter,
  makeSwitch,
} from './project';
import { Project, RouterConfig } from './types';

/**
 * 教学验证场景。每个 build() 返回一份全新工程，
 * 界面与测试都从这些工厂取得完全相同的起点。
 */
export interface ScenarioDef {
  id: string;
  title: string;
  description: string;
  build: () => Project;
}

const RATE = 10; // 字节/毫秒：10B 载荷恰好序列化 1ms
const PROP = 1; // 传播延迟 1ms

/** 场景 1：首次未知洪泛 —— 一台交换机接三台主机 */
function buildFlood(): Project {
  const p = createProject('场景1-首次未知洪泛');
  const sw = makeSwitch('SW1', 420, 200, { portCount: 4, agingMs: 1000 });
  const h1 = makeHost('H1', 120, 100, 1);
  const h2 = makeHost('H2', 120, 220, 2);
  const h3 = makeHost('H3', 120, 340, 3);
  [sw, h1, h2, h3].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h3.id, port: 0 }, { deviceId: sw.id, port: 2 }, RATE, PROP));
  return p;
}

/** 场景 2：学习后单播 —— 同拓扑，第二帧走已知端口 */
function buildUnicast(): Project {
  return buildFlood();
}

/** 场景 3：老化再洪泛 —— 学习寿命缩短到 30ms */
function buildAging(): Project {
  const p = createProject('场景3-老化再洪泛');
  const sw = makeSwitch('SW1', 420, 200, { portCount: 4, agingMs: 30 });
  const h1 = makeHost('H1', 120, 100, 1);
  const h2 = makeHost('H2', 120, 220, 2);
  const h3 = makeHost('H3', 120, 340, 3);
  [sw, h1, h2, h3].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h3.id, port: 0 }, { deviceId: sw.id, port: 2 }, RATE, PROP));
  return p;
}

/** 场景 4：地址换口 —— H1 先接端口 0，实验中改接到端口 3 */
function buildMove(): Project {
  const p = createProject('场景4-地址换口');
  const sw = makeSwitch('SW1', 420, 200, { portCount: 4, agingMs: 1000 });
  const h1 = makeHost('H1', 120, 100, 1);
  const h2 = makeHost('H2', 120, 220, 2);
  [sw, h1, h2].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw.id, port: 1 }, RATE, PROP));
  return p;
}

/** 场景 5：缓冲不足 —— 缓冲仅 2 副本，洪泛需要 3 个，整帧丢弃 */
function buildBuffer(): Project {
  const p = createProject('场景5-缓冲不足');
  const sw = makeSwitch('SW1', 420, 200, { portCount: 4, bufferCapacity: 2, agingMs: 1000 });
  const hosts = [1, 2, 3, 4].map((i) => makeHost(`H${i}`, 120, 80 + i * 110, i));
  [sw, ...hosts].forEach((d) => addDevice(p, d));
  hosts.forEach((h, i) =>
    addLink(p, makeLink({ deviceId: h.id, port: 0 }, { deviceId: sw.id, port: i }, RATE, PROP)),
  );
  return p;
}

/**
 * 场景 6：环路停止 —— 两台交换机用两条链路连成环，
 * 未知洪泛会被反复复制，转发预算耗尽后逐跳停止。
 */
function buildLoop(): Project {
  const p = createProject('场景6-环路预算停止');
  const sw1 = makeSwitch('SW1', 300, 200, { portCount: 4, bufferCapacity: 64, agingMs: 100000 });
  const sw2 = makeSwitch('SW2', 640, 200, { portCount: 4, bufferCapacity: 64, agingMs: 100000 });
  const h1 = makeHost('H1', 100, 200, 1);
  const h2 = makeHost('H2', 840, 200, 2);
  [sw1, sw2, h1, h2].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw1.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: sw2.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: sw1.id, port: 1 }, { deviceId: sw2.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: sw1.id, port: 2 }, { deviceId: sw2.id, port: 2 }, RATE, PROP));
  return p;
}

/**
 * 队头阻塞对照场景：慢出口 Hslow（1 字节/毫秒）排两帧，
 * 再向空闲快出口 Hfast 发一帧。
 */
function buildHeadOfLine(): Project {
  const p = createProject('附-队头阻塞对照');
  const sw = makeSwitch('SW1', 420, 200, {
    portCount: 4,
    bufferCapacity: 32,
    agingMs: 1000,
    queueModel: 'per-port',
  });
  const sender = makeHost('Sender', 100, 360, 1);
  const slow = makeHost('Hslow', 120, 100, 2);
  const fast = makeHost('Hfast', 120, 220, 3);
  [sw, sender, slow, fast].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: sender.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: slow.id, port: 0 }, { deviceId: sw.id, port: 1 }, 1, PROP));
  addLink(p, makeLink({ deviceId: fast.id, port: 0 }, { deviceId: sw.id, port: 2 }, RATE, PROP));
  return p;
}

// ---------------- 路由器三层转发场景 ----------------

/**
 * 路由实验拓扑（单台教学路由器 R1，四个接口各接不同网段）：
 *
 *   H1(10.2.3.9/24) ── SW1 ── R1.p0(10.2.3.1/24)      目标主机所在 10.2.3.0/24
 *   Hmid(10.20.0.2/16) ────── R1.p1(10.20.0.1/16)     /16 的下一跳所在链路
 *   Hdef(10.99.0.2/24) ────── R1.p2(10.99.0.1/24)     默认路由的下一跳所在链路
 *   S(10.88.0.2/24) ───────── R1.p3(10.88.0.1/24)     探测发起方
 *
 *  R1 路由表（初始）：
 *    10.2.3.0/24  出口0  直连                       (adm 1)
 *    10.2.0.0/16  出口1  下一跳 10.20.0.2            (adm 5)
 *    0.0.0.0/0    出口2  下一跳 10.99.0.2            (adm 10)
 *
 *  S 探测目的 10.2.3.9：命中 /24 → 删 /24 后落回 /16 → 删 /16 后落回 /0。
 *  三条路由的出口、下一跳、外层目的二层地址各不相同，日志可逐条对照。
 */
function buildRouting(): Project {
  const p = createProject('路由-最长前缀与删除回退');
  const sw = makeSwitch('SW1', 360, 120, { portCount: 4, agingMs: 100000 });
  const r1 = makeRouter('R1', 640, 300, { portCount: 4 });

  // 路由器接口：地址 + 独立二层地址
  setRouterInterface(r1, 0, '10.2.3.1', 24, '06:00:00:00:00:00');
  setRouterInterface(r1, 1, '10.20.0.1', 16, '06:00:00:00:00:01');
  setRouterInterface(r1, 2, '10.99.0.1', 24, '06:00:00:00:00:02');
  setRouterInterface(r1, 3, '10.88.0.1', 24, '06:00:00:00:00:03');

  // 目标主机 H1：10.2.3.9/24，网关为 R1 出口0
  const h1 = makeHost('H1', 120, 120, 1);
  h1.ip = '10.2.3.9';
  h1.prefixLen = 24;
  h1.gatewayIp = '10.2.3.1';
  h1.neighbors = [{ port: 0, ip: '10.2.3.1', mac: '06:00:00:00:00:00' }];

  // /16 的下一跳代理主机
  const hmid = makeHost('Hmid', 900, 160, 2);
  hmid.ip = '10.20.0.2';
  hmid.prefixLen = 16;

  // 默认路由的下一跳代理主机
  const hdef = makeHost('Hdef', 900, 320, 3);
  hdef.ip = '10.99.0.2';
  hdef.prefixLen = 24;

  // 探测发起方 S：自有网段，目的 10.2.3.9 不在本网段，交给默认网关 R1 出口3
  const s = makeHost('S', 900, 480, 4);
  s.ip = '10.88.0.2';
  s.prefixLen = 24;
  s.gatewayIp = '10.88.0.1';
  s.neighbors = [{ port: 0, ip: '10.88.0.1', mac: '06:00:00:00:00:03' }];

  [sw, r1, h1, hmid, hdef, s].forEach((d) => addDevice(p, d));
  addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: sw.id, port: 1 }, { deviceId: r1.id, port: 0 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: hmid.id, port: 0 }, { deviceId: r1.id, port: 1 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: hdef.id, port: 0 }, { deviceId: r1.id, port: 2 }, RATE, PROP));
  addLink(p, makeLink({ deviceId: s.id, port: 0 }, { deviceId: r1.id, port: 3 }, RATE, PROP));

  // 静态邻居映射：每个出口给出下一跳/目标 IP → 二层地址
  r1.neighbors = [
    { port: 0, ip: '10.2.3.9', mac: h1.mac }, // /24 直连：映射最终目的 IP
    { port: 1, ip: '10.20.0.2', mac: hmid.mac }, // /16 下一跳
    { port: 2, ip: '10.99.0.2', mac: hdef.mac }, // /0 下一跳
  ];

  r1.routes = [];
  makeRouteInto(p, r1, '10.2.3.0', 24, 0, null, 1);
  makeRouteInto(p, r1, '10.2.0.0', 16, 1, '10.20.0.2', 5);
  makeRouteInto(p, r1, '0.0.0.0', 0, 2, '10.99.0.2', 10);
  return p;
}

/** 同长前缀对照：两条 /24 都能匹配 10.2.3.9，管理优先数更小者胜出 */
function buildSameLength(): Project {
  const p = buildRouting();
  p.name = '路由-同长优先';
  const r1 = p.devices.find((d): d is RouterConfig => d.kind === 'router')!;
  // 追加一条同长 /24（经出口1，管理优先数更大），与直连 /24 竞争同一目的
  makeRouteInto(p, r1, '10.2.3.0', 24, 1, '10.20.0.2', 9);
  return p;
}

/** 缺邻居映射：命中直连 /24，但出口0 上缺少目的 IP 的二层映射 → 明确丢弃 */
function buildNoNeighbor(): Project {
  const p = buildRouting();
  p.name = '路由-缺邻居映射丢弃';
  const r1 = p.devices.find((d): d is RouterConfig => d.kind === 'router')!;
  r1.neighbors = r1.neighbors.filter((n) => !(n.port === 0 && n.ip === '10.2.3.9'));
  return p;
}

/** 跳数耗尽：以 TTL=1 发出探测，R1 检查 TTL ≤ 1 即丢弃；TTL=2 时可转发一次 */
function buildTtlExhaust(): Project {
  const p = buildRouting();
  p.name = '路由-跳数耗尽';
  return p;
}

/** 删除树叶祖先保留：预删 /24，/16 与 /0 仍在，探测回退到 /16 */
function buildLeafDelete(): Project {
  const p = buildRouting();
  p.name = '路由-删树叶祖先保留';
  const r1 = p.devices.find((d): d is RouterConfig => d.kind === 'router')!;
  r1.routes = r1.routes.filter((r) => !(r.network === '10.2.3.0' && r.prefixLen === 24));
  return p;
}

export const SCENARIOS: ScenarioDef[] = [
  {
    id: 'flood',
    title: '① 首次未知洪泛',
    description: 'H1 向 H2 发帧，SW1 不认识目的地址，复制到除入口外所有端口；H2、H3 都收到，同时 SW1 学会 H1 的入口。',
    build: buildFlood,
  },
  {
    id: 'unicast',
    title: '② 学习后单播',
    description: '重复发送 H1→H2：第二帧目的已知，仅转发到 H2 所在端口，H3 不再收到。',
    build: buildUnicast,
  },
  {
    id: 'aging',
    title: '③ 老化再洪泛',
    description: '学习寿命仅 30ms。首帧洪泛并学习；时钟越过老化时刻后学习项到期，再发同目的帧重新洪泛。',
    build: buildAging,
  },
  {
    id: 'move',
    title: '④ 地址换口',
    description: '先让 SW1 在端口 0 学会 H1；把 H1 的线改接到端口 3 后再发帧，学习项被覆盖（move 事件）。',
    build: buildMove,
  },
  {
    id: 'buffer',
    title: '⑤ 缓冲不足整帧丢弃',
    description: 'SW1 总缓冲只有 2 个副本位，广播洪泛需要 3 个副本：装不下，整帧丢弃，不部分入队。',
    build: buildBuffer,
  },
  {
    id: 'loop',
    title: '⑥ 环路与转发预算',
    description: '两台交换机双链路口成环，未知帧反复洪泛；教学转发预算逐跳减 1，预算为 0 即丢弃，网络最终静止。',
    build: buildLoop,
  },
  {
    id: 'hol',
    title: '附 队头阻塞对照',
    description: '慢出口连排两帧后再向空闲出口发一帧：切换共享/每出口 FIFO 模型，对照队头阻塞与并发结果。',
    build: buildHeadOfLine,
  },
  {
    id: 'routing',
    title: '⑦ 路由：最长前缀与删除回退',
    description:
      'H1(10.2.3.9) 探测目的 10.2.3.9。R1 有 10.2.3.0/24、10.2.0.0/16、0.0.0.0/0 三条路由；删掉 /24 后落回 /16，再删 /16 后落回 /0，日志逐条显示命中/未命中与新外层目的。',
    build: buildRouting,
  },
  {
    id: 'same-length',
    title: '⑧ 路由：同长前缀按管理优先数',
    description: '两条都能匹配目的的同长 /24：管理优先数更小的一条胜出（仍相同再比序号）。',
    build: buildSameLength,
  },
  {
    id: 'no-neighbor',
    title: '⑨ 路由：缺邻居映射明确丢弃',
    description: '命中的直连路由出口上缺少目的 IP 的二层映射：明确丢弃，不改走次优路由（不实现 ARP）。',
    build: buildNoNeighbor,
  },
  {
    id: 'ttl',
    title: '⑩ 路由：跳数耗尽',
    description: '以 TTL=1 发出探测报文，路由器检查剩余跳数 ≤1 即丢弃；TTL=2 时减 1 后可转发。',
    build: buildTtlExhaust,
  },
  {
    id: 'leaf-delete',
    title: '⑪ 路由：删树叶后祖先保留',
    description: '从路由表删除 /24 树叶后，/16 与 /0 祖先仍在，探测自动回退到更短前缀。',
    build: buildLeafDelete,
  },
];

/** 在给定路由器上追加一条路由（供场景工厂使用） */
function makeRouteInto(
  p: Project,
  router: RouterConfig,
  network: string,
  prefixLen: number,
  egressPort: number,
  nextHop: string | null,
  adminDistance: number,
): void {
  const route = makeRoute(p, network, prefixLen, egressPort, nextHop, adminDistance);
  router.routes.push(route);
}

/** 设置路由器某接口地址/前缀/二层地址 */
function setRouterInterface(
  router: RouterConfig,
  port: number,
  ip: string,
  prefixLen: number,
  mac: string,
): void {
  const itf = router.interfaces.find((i) => i.port === port);
  if (itf) {
    itf.ip = ip;
    itf.prefixLen = prefixLen;
    itf.mac = mac;
  }
}
