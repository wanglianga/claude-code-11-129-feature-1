// 实验台核心数据类型定义。
// 所有帧均为内存中的虚构教学帧，不读取或发送任何真实网卡流量。

/** 设备类型：主机、二层交换机或教学路由器 */
export type DeviceKind = 'host' | 'switch' | 'router';

/** 交换机队列模型：共享 FIFO（存在队头阻塞）或每出口独立 FIFO（可并发） */
export type QueueModel = 'shared' | 'per-port';

/** 48 位 MAC 地址，统一存为小写、冒号分隔十六进制，如 0a:1b:2c:3d:4e:5f */
export type MacAddress = string;

export const BROADCAST_MAC: MacAddress = 'ff:ff:ff:ff:ff:ff';

/** 静态邻居映射：某出口上“下一跳 IP → 二层地址”。本实验不实现 ARP，完全依赖该表。 */
export interface NeighborEntry {
  /** 出口端口（主机固定为 0；路由器为接口编号） */
  port: number;
  /** 下一跳 IPv4 地址 */
  ip: string;
  /** 该 IP 对应的二层地址 */
  mac: MacAddress;
}

/** 教学路由器的单个接口：独立 IPv4 地址与独立二层地址 */
export interface RouterInterface {
  port: number;
  ip: string;
  prefixLen: number;
  mac: MacAddress;
}

/**
 * 一条路由项。network/prefixLen 必须已规范化（主机位为零）。
 * nextHop 为 null 表示直连（直接映射最终目的 IP）。匹配次序：最长前缀 → 较小管理优先数 → 较小序号。
 */
export interface RouteEntry {
  id: string;
  /** 唯一序号（插入顺序递增），用于同长同管理优先数时的最终裁决 */
  seq: number;
  /** 规范化网络前缀，如 10.2.3.0 */
  network: string;
  /** 前缀长度 0..32 */
  prefixLen: number;
  /** 出口端口 */
  egressPort: number;
  /** 下一跳 IP；null 表示直连 */
  nextHop: string | null;
  /** 管理优先数（越小越优先） */
  adminDistance: number;
}

export interface HostConfig {
  kind: 'host';
  id: string;
  name: string;
  mac: MacAddress;
  x: number;
  y: number;
  /** 本机 IPv4 地址（教学场景中配置后即可发 IPv4 探测报文） */
  ip?: string;
  /** 本机网卡前缀长度，用于判断目的是否同网段 */
  prefixLen?: number;
  /** 默认网关 IP：目的不在本网段时的下一跳 */
  gatewayIp?: string;
  /** 静态邻居映射（端口固定 0），决定外层帧目的地址 */
  neighbors?: NeighborEntry[];
}

export interface SwitchConfig {
  kind: 'switch';
  id: string;
  name: string;
  x: number;
  y: number;
  /** 交换机端口数（编号 0..portCount-1） */
  portCount: number;
  /** 总缓冲容量，按帧副本数计 */
  bufferCapacity: number;
  /** 队列模型：共享 FIFO 或每出口 FIFO */
  queueModel: QueueModel;
  /** 学习项寿命（毫秒），到点未刷新即老化 */
  agingMs: number;
}

export interface RouterConfig {
  kind: 'router';
  id: string;
  name: string;
  x: number;
  y: number;
  /** 接口数（编号 0..portCount-1） */
  portCount: number;
  /** 每出口缓冲容量，按副本数计 */
  bufferCapacity: number;
  /** 各接口（独立 IPv4 与独立二层地址） */
  interfaces: RouterInterface[];
  /** 路由表 */
  routes: RouteEntry[];
  /** 静态邻居映射，按出口给出下一跳 IP → 二层地址 */
  neighbors: NeighborEntry[];
}

export type DeviceConfig = HostConfig | SwitchConfig | RouterConfig;

/**
 * 点对点全双工链路。
 * 每个方向独立计时：序列化耗时 = ceil(载荷字节数 / 每毫秒速率) 毫秒，
 * 再加整数毫秒传播延迟；本教学模型忽略帧头序列化开销。
 */
export interface LinkConfig {
  id: string;
  a: { deviceId: string; port: number };
  b: { deviceId: string; port: number };
  /** 每毫秒可序列化的字节数（正数） */
  rateBytesPerMs: number;
  /** 传播延迟（非负整数毫秒） */
  propagationMs: number;
  /** 是否处于接通状态；拔线后在途帧丢弃，重插不复活 */
  connected: boolean;
}

/** 帧内承载的 IPv4 报文头（教学精简版：源/目的地址与 TTL） */
export interface Ipv4Header {
  srcIp: string;
  dstIp: string;
  /** 剩余跳数；每经过一台路由器减 1，二层交换机不修改此字段 */
  ttl: number;
}

/** 教学帧（虚构，非标准以太帧的完整实现，仅保留二/三层教学所需字段） */
export interface Frame {
  /** 本次实验唯一编号 */
  frameNo: number;
  src: MacAddress;
  dst: MacAddress;
  /** 有效载荷字节数，必须为正整数 */
  payloadBytes: number;
  /**
   * 转发预算：教学专用二层字段，标准以太帧中不存在。
   * 交换机收到预算为 0 的帧即丢弃；否则所有转发副本统一减 1。
   */
  budget: number;
  /** 若作为 IPv4 报文承载则存在；目的 IP 始终为原始值，跨跳不变 */
  ip?: Ipv4Header;
}

/** 一条学习表项 */
export interface LearningEntry {
  mac: MacAddress;
  port: number;
  /** 最后一次收到该源地址帧的模拟时刻（毫秒），老化以此为基准 */
  learnedAt: number;
}

/** 队列中缓冲的一个帧副本 */
export interface QueuedFrame {
  /** 同一原始帧在同一设备内的副本标识 */
  copyId: string;
  frame: Frame;
  /** 进入缓冲的时刻 */
  enqueuedAt: number;
  /** 目标出口端口 */
  outPort: number;
}

/** 链路上正在传输的帧（某一方向） */
export interface InFlightFrame {
  copyId: string;
  /** 所在链路 id，拔线时据此丢弃在途帧 */
  linkId: string;
  frame: Frame;
  /** 发送方设备与端口 */
  from: { deviceId: string; port: number };
  /** 接收方设备与端口 */
  to: { deviceId: string; port: number };
  /** 帧完整到达（可被处理）的模拟时刻 */
  arriveAt: number;
  /** 开始发送的时刻（副本开始发送即释放缓冲） */
  sentAt: number;
}

/** 发送器状态 */
export interface TransmitState {
  copyId: string;
  frame: Frame;
  outPort: number;
  finishAt: number;
}

/** 交换机内部可变运行态 */
export interface SwitchRuntime {
  /** MAC 学习表 */
  table: LearningEntry[];
  /** 共享 FIFO（queueModel = 'shared' 时使用） */
  sharedQueue: QueuedFrame[];
  /** 每出口 FIFO（queueModel = 'per-port' 时使用） */
  portQueues: QueuedFrame[][];
  /** 当前已占用缓冲（副本数） */
  bufferUsed: number;
  /** 各出口正在发送的副本及完成时刻；共享模型下整台交换机同时只发一帧 */
  transmitting: (TransmitState | null)[];
}

/** 路由器内部可变运行态（每出口独立 FIFO，无需学习表） */
export interface RouterRuntime {
  /** 每出口 FIFO */
  portQueues: QueuedFrame[][];
  /** 当前已占用缓冲（副本数） */
  bufferUsed: number;
  /** 各出口发送器 */
  transmitting: (TransmitState | null)[];
}

export interface HostRuntime {
  /** 主机已完整收到的帧记录（用于界面展示与测试断言） */
  received: { frame: Frame; at: number; fromPort: number }[];
  /** 主机网卡出口占用到的时刻：单网卡 FIFO，同主机连发帧依次序列化 */
  linkBusyUntil: number;
}

/** 日志事件种类 */
export type LogKind =
  | 'send'        // 主机发出帧
  | 'tx-done'     // 出口完成序列化（发送器释放）
  | 'arrive'      // 帧完整到达某设备
  | 'learn'       // 学习 / 刷新学习项
  | 'move'        // 地址移动，覆盖旧端口
  | 'unicast'     // 已知单播转发
  | 'flood'       // 未知 / 广播洪泛
  | 'route'       // 路由器选出出口并重新封装转发
  | 'drop-budget' // 预算耗尽丢弃
  | 'drop-buffer' // 缓冲不足整帧丢弃
  | 'drop-same-port' // 目的学习项指向入口，丢弃
  | 'drop-nolink' // 目标出口无可用链路，丢弃
  | 'drop-input'  // 从断开端口到达（理论上不会出现，留作防御）
  | 'drop-no-route'    // 路由表无匹配（含未配置默认路由）
  | 'drop-no-neighbor' // 出口上缺少下一跳的二层地址映射（不实现 ARP）
  | 'drop-ttl'         // 剩余跳数不大于 1，丢弃
  | 'drop-egress-down' // 命中路由的出口断开，明确丢弃，不改走次优路由
  | 'drop-not-for-me'  // 目的二层地址不是本接口，忽略该帧
  | 'drop-not-ip'      // 路由器收到不含 IPv4 报文的帧
  | 'age'         // 学习项老化
  | 'deliver'     // 帧交付主机
  | 'link-down'   // 拔线，在途帧丢弃
  | 'link-up';    // 重插（不复活在途帧）

export interface LogEvent {
  /** 事件序号（暂停/恢复后保持连续） */
  seq: number;
  /** 模拟时刻（毫秒） */
  time: number;
  kind: LogKind;
  deviceId?: string;
  port?: number;
  frameNo?: number;
  detail: string;
}

/** 一帧从发出到交付/丢弃的逐跳记录 */
export interface HopRecord {
  frameNo: number;
  /** 网络范围内的副本序号，便于区分洪泛出的多个副本 */
  copyId: string;
  at: number;
  deviceId: string;
  inPort: number | null; // 主机发出时为 null
  action: LogKind;
  outPorts: number[];
  note: string;
  /** 本跳外层帧目的二层地址（便于对照“下一跳只决定这一跳外层帧目的地址”） */
  outerDst?: MacAddress;
  /** 本跳内层 IPv4 报文的 TTL（若有） */
  ttl?: number;
}

/** 可整体持久化的工程（拓扑 + 运行态 + 时钟） */
export interface Project {
  version: 1;
  name: string;
  devices: DeviceConfig[];
  links: LinkConfig[];
  /** 学习寿命等链路参数均随工程保存 —— 学习寿命位于交换机配置内 */
  nextFrameNo: number;
  nextEventSeq: number;
  /** 副本 id 分配计数器，保证网络范围内 copyId 唯一 */
  nextCopyId: number;
  /** 路由项唯一序号计数器（全工程共享，保证“较小序号”裁决稳定） */
  nextRouteSeq: number;
  now: number;
  switchRuntime: Record<string, SwitchRuntime>;
  routerRuntime: Record<string, RouterRuntime>;
  hostRuntime: Record<string, HostRuntime>;
  inFlight: InFlightFrame[];
  logs: LogEvent[];
  hops: HopRecord[];
  /** 已发帧档案（发帧面板历史） */
  sentFrames: { frame: Frame; at: number; fromHostId: string }[];
}
