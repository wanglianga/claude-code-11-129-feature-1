import {
  Frame,
  HopRecord,
  HostConfig,
  InFlightFrame,
  LinkConfig,
  LogEvent,
  LogKind,
  NeighborEntry,
  Project,
  QueuedFrame,
  RouterConfig,
  RouterRuntime,
  SwitchConfig,
  SwitchRuntime,
} from './types';
import { isBroadcast, serializationMs, validateFrameInput } from './validation';
import { lookupRoute, nextHopIpOf } from './routing';
import { parseIpv4, sameSubnet } from './ip';

/** 主机通过本机直连目标/默认网关邻居发帧时解析出的发送计划 */
interface HostSendPlan {
  /** 外层帧目的二层地址 */
  outerDst: string;
  /** 内层 IPv4 报文（可选） */
  ip: Frame['ip'];
  /** 供日志/逐跳记录的人类可读说明 */
  note: string;
}

/**
 * 二层转发 + 教学路由器三层转发的离散事件模拟引擎。
 *
 * 同刻事件顺序（教学约定）：
 *   1. 发送完成（出口发送器释放）与学习项到期
 *   2. 到达事件，按 帧号 → 设备号 → 端口号 排序处理
 *   3. 启动可发送队列
 *
 * 队列模型（交换机）：
 *   - shared（共享 FIFO）：整台交换机一个队列、一个发送器，存在队头阻塞；
 *   - per-port（每出口 FIFO）：各出口独立队列、可并发发送。
 *   路由器固定为每出口 FIFO。
 */
export class Engine {
  constructor(public state: Project) {}

  private deviceIndex(deviceId: string): number {
    const i = this.state.devices.findIndex((d) => d.id === deviceId);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  }

  private switchCfg(id: string): SwitchConfig | undefined {
    const d = this.state.devices.find((x) => x.id === id);
    return d && d.kind === 'switch' ? d : undefined;
  }

  private hostCfg(id: string): HostConfig | undefined {
    const d = this.state.devices.find((x) => x.id === id);
    return d && d.kind === 'host' ? d : undefined;
  }

  private linkOnPort(deviceId: string, port: number): LinkConfig | undefined {
    return this.state.links.find(
      (l) =>
        l.connected &&
        ((l.a.deviceId === deviceId && l.a.port === port) ||
          (l.b.deviceId === deviceId && l.b.port === port)),
    );
  }

  private peerOf(link: LinkConfig, deviceId: string, port: number) {
    if (link.a.deviceId === deviceId && link.a.port === port) return link.b;
    return link.a;
  }

  private log(kind: LogKind, detail: string, extra?: Partial<LogEvent>): LogEvent {
    const ev: LogEvent = {
      seq: this.state.nextEventSeq++,
      time: this.state.now,
      kind,
      detail,
      ...extra,
    };
    this.state.logs.push(ev);
    return ev;
  }

  private hop(rec: Omit<HopRecord, 'at'>): void {
    this.state.hops.push({ ...rec, at: this.state.now });
  }

  private nextCopyId(): string {
    return `c${this.state.nextCopyId++}`;
  }

  /** 网络是否已无帧活动（队列、发送器、在途均空） */
  get isIdle(): boolean {
    if (this.state.inFlight.length > 0) return false;
    for (const rt of Object.values(this.state.switchRuntime)) {
      if (rt.sharedQueue.length > 0 || rt.portQueues.some((q) => q.length > 0)) return false;
      if (rt.transmitting.some((t) => t !== null)) return false;
    }
    for (const rt of Object.values(this.state.routerRuntime)) {
      if (rt.portQueues.some((q) => q.length > 0)) return false;
      if (rt.transmitting.some((t) => t !== null)) return false;
    }
    return true;
  }

  /** 下一个事件时刻：发送完成、在途到达、学习项老化三者取最早 */
  nextEventTime(): number | null {
    let t: number | null = null;
    const consider = (x: number) => {
      if (t === null || x < t) t = x;
    };
    for (const sw of this.state.devices.filter((d): d is SwitchConfig => d.kind === 'switch')) {
      const rt = this.state.switchRuntime[sw.id];
      for (const tx of rt.transmitting) if (tx !== null) consider(tx.finishAt);
      for (const e of rt.table) consider(e.learnedAt + sw.agingMs);
    }
    for (const router of this.state.devices.filter((d): d is RouterConfig => d.kind === 'router')) {
      const rt = this.state.routerRuntime[router.id];
      for (const tx of rt.transmitting) if (tx !== null) consider(tx.finishAt);
    }
    for (const f of this.state.inFlight) consider(f.arriveAt);
    return t;
  }

  /**
   * 主机发一帧二层帧（非 IPv4）。目的 MAC 必须已知或广播；
   * 若主机配置了 IPv4，也可用 sendIpv4Probe 发带有报头的探测帧。
   */
  sendFrame(
    hostId: string,
    dst: string,
    payloadBytes: number,
    budget: number,
  ): { ok: true; frame: Frame } | { ok: false; error: string } {
    const host = this.hostCfg(hostId);
    if (!host) return { ok: false, error: '发送方主机不存在' };
    const checked = validateFrameInput({ src: host.mac, dst, payloadBytes, budget });
    if (!checked.ok) return { ok: false, error: checked.error };
    const link = this.linkOnPort(hostId, 0);
    if (!link) return { ok: false, error: '主机未接线或链路已断开，无法发送' };

    const frame: Frame = { frameNo: this.state.nextFrameNo++, ...checked.frame };
    const note = this.transmitFromHost(host, link, frame);
    this.state.sentFrames.push({ frame, at: this.state.now, fromHostId: hostId });
    this.log('send', `${host.name} 发出帧 #${frame.frameNo}：${frame.src} → ${frame.dst}，载荷 ${frame.payloadBytes}B，预算 ${frame.budget}`, {
      deviceId: hostId,
      frameNo: frame.frameNo,
    });
    this.hop({
      frameNo: frame.frameNo,
      copyId: this.state.inFlight[this.state.inFlight.length - 1].copyId,
      deviceId: hostId,
      inPort: null,
      action: 'send',
      outPorts: [],
      note,
      outerDst: frame.dst,
    });
    return { ok: true, frame };
  }

  /**
   * 主机发一个 IPv4 探测报文：按已配置的直连目标或默认网关邻居解析外层目的二层地址，
   * 目的 IP 保持原值。无邻居映射时明确丢弃，不改走其他目标。
   */
  sendIpv4Probe(
    hostId: string,
    dstIp: string,
    payloadBytes: number,
    ttl: number,
    budget: number,
  ): { ok: true; frame: Frame } | { ok: false; error: string } {
    const host = this.hostCfg(hostId);
    if (!host) return { ok: false, error: '发送方主机不存在' };
    if (!host.ip) return { ok: false, error: '主机尚未配置 IPv4 地址' };
    const dstNum = parseIpv4(dstIp);
    if (dstNum === null) return { ok: false, error: `目的 IP 格式无效：${dstIp}` };
    if (!Number.isInteger(payloadBytes) || payloadBytes <= 0) return { ok: false, error: '有效载荷必须为非空正整数字节' };
    if (!Number.isInteger(ttl) || ttl < 1) return { ok: false, error: '剩余跳数 TTL 必须为 ≥1 的整数' };
    if (!Number.isInteger(budget) || budget < 0) return { ok: false, error: '转发预算必须为非负整数' };

    const plan = this.resolveHostSendPlan(host, dstIp, dstNum, ttl);
    if (!plan.ok) return { ok: false, error: plan.error };
    const link = this.linkOnPort(hostId, 0);
    if (!link) return { ok: false, error: '主机未接线或链路已断开，无法发送' };

    const frame: Frame = {
      frameNo: this.state.nextFrameNo++,
      src: host.mac,
      dst: plan.plan.outerDst,
      payloadBytes,
      budget,
      ip: plan.plan.ip,
    };
    const note = this.transmitFromHost(host, link, frame);
    this.state.sentFrames.push({ frame, at: this.state.now, fromHostId: hostId });
    this.log(
      'send',
      `${host.name} 发 IPv4 探测：${host.ip} → ${dstIp}，外层目的 ${frame.dst}，TTL ${ttl}，载荷 ${payloadBytes}B`,
      { deviceId: hostId, frameNo: frame.frameNo },
    );
    this.hop({
      frameNo: frame.frameNo,
      copyId: this.state.inFlight[this.state.inFlight.length - 1].copyId,
      deviceId: hostId,
      inPort: null,
      action: 'send',
      outPorts: [],
      note: `${plan.plan.note}；${note}`,
      outerDst: frame.dst,
      ttl,
    });
    return { ok: true, frame };
  }

  /** 主机把一帧推上其网卡并计入序列化占用 */
  private transmitFromHost(host: HostConfig, link: LinkConfig, frame: Frame): string {
    const peer = this.peerOf(link, host.id, 0);
    const ser = serializationMs(frame.payloadBytes, link.rateBytesPerMs);
    const hostRt = this.state.hostRuntime[host.id];
    const sentAt = Math.max(this.state.now, hostRt.linkBusyUntil);
    hostRt.linkBusyUntil = sentAt + ser;
    const arriveAt = sentAt + ser + link.propagationMs;
    const copyId = this.nextCopyId();
    const inFlight: InFlightFrame = {
      copyId,
      linkId: link.id,
      frame,
      from: { deviceId: host.id, port: 0 },
      to: { deviceId: peer.deviceId, port: peer.port },
      sentAt,
      arriveAt,
    };
    this.state.inFlight.push(inFlight);
    return `序列化 ${ser}ms + 传播 ${link.propagationMs}ms，完整帧将于 t=${arriveAt}ms 到达`;
  }

  /** 计算主机发帧的外层目的与说明：同网段直连则用目的 IP 的邻居，否则用默认网关邻居 */
  private resolveHostSendPlan(
    host: HostConfig,
    dstIp: string,
    dstNum: number,
    ttl: number,
  ): { ok: true; plan: HostSendPlan } | { ok: false; error: string } {
    const neighbors = host.neighbors ?? [];
    let hopIp: string;
    let reason: string;
    if (host.ip && host.prefixLen !== undefined && sameSubnet(parseIpv4(host.ip)!, dstNum, host.prefixLen)) {
      hopIp = dstIp;
      reason = `目的 ${dstIp} 与主机 ${host.ip}/${host.prefixLen} 同网段：直连`;
    } else if (host.gatewayIp) {
      hopIp = host.gatewayIp;
      reason = `目的 ${dstIp} 不在本网段：交给默认网关 ${host.gatewayIp}`;
    } else {
      return { ok: false, error: `目的 ${dstIp} 不在本网段且主机未配置默认网关，无法发送` };
    }
    const nb = this.findNeighbor(neighbors, hopIp);
    if (!nb) {
      return {
        ok: false,
        error: `出口 0 上缺少 ${hopIp} 的静态邻居映射（本实验不实现 ARP），已丢弃`,
      };
    }
    return {
      ok: true,
      plan: {
        outerDst: nb.mac,
        ip: { srcIp: host.ip!, dstIp, ttl },
        note: `${reason}；出口 0 邻居 ${hopIp} → ${nb.mac}`,
      },
    };
  }

  private findNeighbor(neighbors: NeighborEntry[], ip: string): NeighborEntry | undefined {
    const n = parseIpv4(ip);
    return neighbors.find((e) => parseIpv4(e.ip) === n);
  }

  private findNeighborOnPort(neighbors: NeighborEntry[], port: number, ip: string): NeighborEntry | undefined {
    const n = parseIpv4(ip);
    return neighbors.find((e) => e.port === port && parseIpv4(e.ip) === n);
  }

  /** 拔线 / 重插。拔线丢弃在途帧与各设备该端口排队副本，重插不复活任何帧 */
  setLinkConnected(linkId: string, connected: boolean): void {
    const link = this.state.links.find((l) => l.id === linkId);
    if (!link || link.connected === connected) return;
    link.connected = connected;
    if (!connected) {
      const dropped = this.state.inFlight.filter((f) => f.linkId === linkId);
      this.state.inFlight = this.state.inFlight.filter((f) => f.linkId !== linkId);
      for (const f of dropped) {
        this.log('link-down', `拔线丢弃在途副本 ${f.copyId}（帧 #${f.frame.frameNo}）`, {
          frameNo: f.frame.frameNo,
        });
      }
      for (const ep of [link.a, link.b]) {
        const swRt = this.state.switchRuntime[ep.deviceId];
        if (swRt) {
          const purge = (q: QueuedFrame[]): QueuedFrame[] =>
            q.filter((qf) => {
              if (qf.outPort !== ep.port) return true;
              swRt.bufferUsed--;
              this.log('link-down', `拔线丢弃排队副本 ${qf.copyId}（帧 #${qf.frame.frameNo}）`, {
                deviceId: ep.deviceId,
                port: ep.port,
                frameNo: qf.frame.frameNo,
              });
              return false;
            });
          swRt.sharedQueue = purge(swRt.sharedQueue);
          swRt.portQueues = swRt.portQueues.map(purge);
        }
        const rRt = this.state.routerRuntime[ep.deviceId];
        if (rRt) {
          const q = rRt.portQueues[ep.port];
          if (q) {
            const kept = q.filter((qf) => {
              rRt.bufferUsed--;
              this.log('link-down', `拔线丢弃排队副本 ${qf.copyId}（帧 #${qf.frame.frameNo}）`, {
                deviceId: ep.deviceId,
                port: ep.port,
                frameNo: qf.frame.frameNo,
              });
              return false;
            });
            rRt.portQueues[ep.port] = kept;
          }
        }
      }
      this.log('link-down', `链路 ${link.id} 已断开`);
    } else {
      this.log('link-up', `链路 ${link.id} 已重新接通（此前在途/排队帧不复活）`);
    }
  }

  /** 推进一个事件时刻 */
  step(): LogEvent[] {
    const t = this.nextEventTime();
    if (t === null || t < this.state.now) return [];
    this.state.now = t;
    const before = this.state.logs.length;

    // 1a. 发送完成：释放交换机与路由器出口发送器
    for (const [id, rt] of Object.entries(this.state.switchRuntime)) {
      rt.transmitting.forEach((tx, port) => {
        if (tx && tx.finishAt === t) {
          rt.transmitting[port] = null;
          this.log('tx-done', `出口 ${port} 完成帧 #${tx.frame.frameNo} 副本 ${tx.copyId} 的序列化，发送器释放`, {
            deviceId: id,
            port,
            frameNo: tx.frame.frameNo,
          });
        }
      });
    }
    for (const [id, rt] of Object.entries(this.state.routerRuntime)) {
      rt.transmitting.forEach((tx, port) => {
        if (tx && tx.finishAt === t) {
          rt.transmitting[port] = null;
          this.log('tx-done', `接口 ${port} 完成帧 #${tx.frame.frameNo} 副本 ${tx.copyId} 的序列化，发送器释放`, {
            deviceId: id,
            port,
            frameNo: tx.frame.frameNo,
          });
        }
      });
    }

    // 1b. 学习项到期
    for (const [id, rt] of Object.entries(this.state.switchRuntime)) {
      const sw = this.switchCfg(id);
      if (!sw) continue;
      const expired = rt.table.filter((e) => e.learnedAt + sw.agingMs <= t);
      rt.table = rt.table.filter((e) => e.learnedAt + sw.agingMs > t);
      for (const e of expired) {
        this.log('age', `${sw.name} 学习项 ${e.mac} → 端口 ${e.port} 老化`, {
          deviceId: id,
          port: e.port,
        });
      }
    }

    // 2. 到达：按 帧号 → 设备号 → 端口号 排序
    const arrivals = this.state.inFlight
      .filter((f) => f.arriveAt === t)
      .sort((x, y) => {
        if (x.frame.frameNo !== y.frame.frameNo) return x.frame.frameNo - y.frame.frameNo;
        const dx = this.deviceIndex(x.to.deviceId) - this.deviceIndex(y.to.deviceId);
        if (dx !== 0) return dx;
        return x.to.port - y.to.port;
      });
    this.state.inFlight = this.state.inFlight.filter((f) => f.arriveAt !== t);
    for (const f of arrivals) this.handleArrival(f);

    // 3. 启动可发送队列
    this.startQueues(t);

    return this.state.logs.slice(before);
  }

  /** 连续模拟直到网络无帧活动 */
  runUntilIdle(maxTicks = 100000): LogEvent[] {
    const out: LogEvent[] = [];
    let guard = 0;
    while (!this.isIdle && guard++ < maxTicks) {
      const evs = this.step();
      out.push(...evs);
    }
    return out;
  }

  /** 推进到不晚于 target 的所有事件（用于精确观察老化等时刻） */
  runUntil(target: number, maxTicks = 100000): LogEvent[] {
    const out: LogEvent[] = [];
    let guard = 0;
    while (guard++ < maxTicks) {
      const t = this.nextEventTime();
      if (t === null || t > target) break;
      out.push(...this.step());
    }
    return out;
  }

  private handleArrival(f: InFlightFrame): void {
    const target = this.state.devices.find((d) => d.id === f.to.deviceId);
    if (!target) return;
    if (target.kind === 'host') {
      const rt = this.state.hostRuntime[target.id];
      rt.received.push({ frame: f.frame, at: this.state.now, fromPort: f.to.port });
      const ipNote = f.frame.ip ? `，IPv4 ${f.frame.ip.srcIp}→${f.frame.ip.dstIp} TTL ${f.frame.ip.ttl}` : '';
      this.log('deliver', `${target.name} 完整收到帧 #${f.frame.frameNo}（${f.frame.src} → ${f.frame.dst}，载荷 ${f.frame.payloadBytes}B${ipNote}）`, {
        deviceId: target.id,
        port: f.to.port,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: target.id,
        inPort: f.to.port,
        action: 'deliver',
        outPorts: [],
        note: '主机完整收帧，上交协议栈（教学模型中记入接收档案）',
        outerDst: f.frame.dst,
        ttl: f.frame.ip?.ttl,
      });
      return;
    }

    if (target.kind === 'switch') {
      this.handleSwitchArrival(target, f);
    } else {
      this.handleRouterArrival(target, f);
    }
  }

  private handleSwitchArrival(sw: SwitchConfig, f: InFlightFrame): void {
    const rt = this.state.switchRuntime[sw.id];
    const inPort = f.to.port;
    const link = this.linkOnPort(sw.id, inPort);
    if (!link) {
      this.log('drop-input', `帧 #${f.frame.frameNo} 从已断开端口 ${inPort} 到达，丢弃`, {
        deviceId: sw.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      return;
    }

    if (f.frame.budget <= 0) {
      this.log('drop-budget', `帧 #${f.frame.frameNo} 副本 ${f.copyId} 转发预算为 0，丢弃以终止环路洪泛`, {
        deviceId: sw.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action: 'drop-budget',
        outPorts: [],
        note: '收到预算为 0 的帧即丢弃，不学习、不转发',
      });
      return;
    }

    this.learn(sw, rt, f.frame.src, inPort, f.frame.frameNo, f.copyId);

    let outPorts: number[];
    let action: LogKind;
    let note: string;
    if (isBroadcast(f.frame.dst)) {
      outPorts = this.connectedOtherPorts(sw, inPort);
      action = 'flood';
      note = '广播帧：复制到所有其他已连接端口';
    } else {
      const entry = rt.table.find((e) => e.mac === f.frame.dst);
      if (!entry) {
        outPorts = this.connectedOtherPorts(sw, inPort);
        action = 'flood';
        note = `目的 ${f.frame.dst} 未知：洪泛到所有其他已连接端口`;
      } else if (entry.port === inPort) {
        outPorts = [];
        action = 'drop-same-port';
        note = `目的 ${f.frame.dst} 的学习项正指向入口 ${inPort}，不向来源回发，丢弃`;
      } else if (!this.linkOnPort(sw.id, entry.port)) {
        outPorts = [];
        action = 'drop-nolink';
        note = `目的端口 ${entry.port} 链路未接通，丢弃`;
      } else {
        outPorts = [entry.port];
        action = 'unicast';
        note = `目的已知：仅转发到端口 ${entry.port}`;
      }
    }

    if (action === 'drop-same-port' || action === 'drop-nolink') {
      this.log(action, note, { deviceId: sw.id, port: inPort, frameNo: f.frame.frameNo });
      this.hop({ frameNo: f.frame.frameNo, copyId: f.copyId, deviceId: sw.id, inPort, action, outPorts: [], note });
      return;
    }

    if (outPorts.length === 0) {
      this.log('drop-nolink', '没有任何其他已连接出口，帧无处可去，丢弃', {
        deviceId: sw.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action: 'drop-nolink',
        outPorts: [],
        note: '唯一链路即入口，无其他出口',
      });
      return;
    }

    const need = outPorts.length;
    if (rt.bufferUsed + need > sw.bufferCapacity) {
      this.log(
        'drop-buffer',
        `帧 #${f.frame.frameNo} 需要 ${need} 个副本缓冲，已用 ${rt.bufferUsed}/${sw.bufferCapacity}，整帧丢弃`,
        { deviceId: sw.id, port: inPort, frameNo: f.frame.frameNo },
      );
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: sw.id,
        inPort,
        action: 'drop-buffer',
        outPorts: [],
        note: `缓冲不足（需要 ${need}，剩余 ${sw.bufferCapacity - rt.bufferUsed}），洪泛整帧丢弃，不部分入队`,
      });
      return;
    }

    // 交换机不改 TTL，只把教学转发预算减 1
    const forwarded: Frame = { ...f.frame, budget: f.frame.budget - 1 };
    const copies: QueuedFrame[] = outPorts.map((p) => ({
      copyId: this.nextCopyId(),
      frame: forwarded,
      enqueuedAt: this.state.now,
      outPort: p,
    }));
    rt.bufferUsed += copies.length;
    if (sw.queueModel === 'shared') {
      rt.sharedQueue.push(...copies);
    } else {
      for (const c of copies) rt.portQueues[c.outPort].push(c);
    }
    this.log(
      action,
      `${action === 'flood' ? '洪泛' : '单播'}帧 #${f.frame.frameNo}，${copies.length} 个副本入缓冲（预算 ${f.frame.budget}→${forwarded.budget}），出口 ${outPorts.join(', ')}`,
      { deviceId: sw.id, port: inPort, frameNo: f.frame.frameNo },
    );
    this.hop({
      frameNo: f.frame.frameNo,
      copyId: f.copyId,
      deviceId: sw.id,
      inPort,
      action,
      outPorts,
      note: `${note}；副本 ${copies.map((c) => c.copyId).join(', ')} 预算统一减 1${f.frame.ip ? '（二层交换机不改 TTL）' : ''}`,
      ttl: f.frame.ip?.ttl,
    });
  }

  /**
   * 路由器处理：仅接收目的二层地址为本接口的帧；必须承载 IPv4；
   * 先查路由（最长前缀→管理优先数→序号），再查出口邻居映射，再检查 TTL。
   * 目的 IP 始终保持原值；下一跳只决定这一跳外层帧目的地址。
   */
  private handleRouterArrival(router: RouterConfig, f: InFlightFrame): void {
    const rt = this.state.routerRuntime[router.id];
    const inPort = f.to.port;
    const itf = router.interfaces.find((i) => i.port === inPort);
    if (!itf) return;

    if (f.frame.dst !== itf.mac) {
      this.log('drop-not-for-me', `帧 #${f.frame.frameNo} 外层目的 ${f.frame.dst} 不是接口 ${inPort} 的 ${itf.mac}，路由器忽略`, {
        deviceId: router.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: router.id,
        inPort,
        action: 'drop-not-for-me',
        outPorts: [],
        note: `仅处理发给本接口二层地址 ${itf.mac} 的帧`,
      });
      return;
    }

    if (!f.frame.ip) {
      this.log('drop-not-ip', `帧 #${f.frame.frameNo} 不含 IPv4 报文，路由器丢弃`, {
        deviceId: router.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: router.id,
        inPort,
        action: 'drop-not-ip',
        outPorts: [],
        note: '缺少 IPv4 报文头，无法查路由',
      });
      return;
    }

    const ip = f.frame.ip;
    const { best, candidates } = lookupRoute(router.routes, ip.dstIp);
    const probeLines = candidates.map((c) => `${c.route.network}/${c.route.prefixLen} ${c.matched ? '命中' : '未命中'}`);
    const probeText = probeLines.length ? `；逐条探测：${probeLines.join('，')}` : '；路由表为空';

    if (!best) {
      this.log('drop-no-route', `目的 ${ip.dstIp} 无匹配路由（含未配置默认路由），丢弃${probeText}`, {
        deviceId: router.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: router.id,
        inPort,
        action: 'drop-no-route',
        outPorts: [],
        note: `无匹配路由${probeText}`,
        ttl: ip.ttl,
      });
      return;
    }

    // TTL：收到后先检查剩余跳数，≤1 丢弃；否则减 1 再封帧
    if (ip.ttl <= 1) {
      this.log('drop-ttl', `帧 #${f.frame.frameNo} 到达 ${router.name} 时 TTL=${ip.ttl} ≤ 1，丢弃（跳数耗尽）`, {
        deviceId: router.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: router.id,
        inPort,
        action: 'drop-ttl',
        outPorts: [],
        note: `命中 ${best.network}/${best.prefixLen}，但 TTL=${ip.ttl} ≤ 1，丢弃`,
        ttl: ip.ttl,
      });
      return;
    }

    const outPort = best.egressPort;
    const outLink = this.linkOnPort(router.id, outPort);
    if (!outLink) {
      this.log('drop-egress-down', `命中路由 ${best.network}/${best.prefixLen} 的出口 ${outPort} 已断开，明确丢弃，不改走次优路由`, {
        deviceId: router.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: router.id,
        inPort,
        action: 'drop-egress-down',
        outPorts: [],
        note: `命中 ${best.network}/${best.prefixLen} → 出口 ${outPort}，但该出口断开：不改走次优路由`,
        ttl: ip.ttl,
      });
      return;
    }

    // 外层目的二层地址：直连映射最终目的 IP，间接用配置的下一跳
    const hopIp = nextHopIpOf(best, ip.dstIp);
    const nb = this.findNeighborOnPort(router.neighbors, outPort, hopIp);
    if (!nb) {
      this.log('drop-no-neighbor', `出口 ${outPort} 上缺少 ${hopIp} 的静态邻居映射，丢弃（不实现 ARP，不改走次优路由）`, {
        deviceId: router.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: router.id,
        inPort,
        action: 'drop-no-neighbor',
        outPorts: [],
        note: `命中 ${best.network}/${best.prefixLen} → 出口 ${outPort}，但出口上无 ${hopIp} 的二层映射：明确丢弃`,
        ttl: ip.ttl,
      });
      return;
    }

    if (rt.bufferUsed + 1 > router.bufferCapacity) {
      this.log('drop-buffer', `路由器缓冲不足（已用 ${rt.bufferUsed}/${router.bufferCapacity}），丢弃帧 #${f.frame.frameNo}`, {
        deviceId: router.id,
        port: inPort,
        frameNo: f.frame.frameNo,
      });
      this.hop({
        frameNo: f.frame.frameNo,
        copyId: f.copyId,
        deviceId: router.id,
        inPort,
        action: 'drop-buffer',
        outPorts: [],
        note: '出口缓冲不足，丢弃',
        ttl: ip.ttl,
      });
      return;
    }

    // 重新封帧：TTL 减 1，源/目的 MAC 换成本跳，目的 IP 保持原值
    const forwarded: Frame = {
      ...f.frame,
      src: itf.mac,
      dst: nb.mac,
      budget: f.frame.budget,
      ip: { srcIp: ip.srcIp, dstIp: ip.dstIp, ttl: ip.ttl - 1 },
    };
    const copy: QueuedFrame = {
      copyId: this.nextCopyId(),
      frame: forwarded,
      enqueuedAt: this.state.now,
      outPort,
    };
    rt.bufferUsed += 1;
    rt.portQueues[outPort].push(copy);

    this.log(
      'route',
      `${router.name} 为 ${ip.dstIp} 选出 ${best.network}/${best.prefixLen} → 出口 ${outPort}${best.nextHop ? `，下一跳 ${best.nextHop}` : '（直连）'}；外层目的 ${nb.mac}，TTL ${ip.ttl}→${ip.ttl - 1}${probeText}`,
      { deviceId: router.id, port: inPort, frameNo: f.frame.frameNo },
    );
    this.hop({
      frameNo: f.frame.frameNo,
      copyId: f.copyId,
      deviceId: router.id,
      inPort,
      action: 'route',
      outPorts: [outPort],
      note: `最长前缀 ${best.network}/${best.prefixLen}（管理优先 ${best.adminDistance}，序号 ${best.seq}）${best.nextHop ? `，下一跳 ${best.nextHop}` : '，直连'}；出口 ${outPort} 邻居 ${hopIp}→${nb.mac}；TTL ${ip.ttl}→${ip.ttl - 1}，目的 IP 仍为 ${ip.dstIp}${probeText}`,
      outerDst: nb.mac,
      ttl: ip.ttl - 1,
    });
  }

  private learn(
    sw: SwitchConfig,
    rt: SwitchRuntime,
    src: string,
    port: number,
    frameNo: number,
    copyId: string,
  ): void {
    const existing = rt.table.find((e) => e.mac === src);
    if (!existing) {
      rt.table.push({ mac: src, port, learnedAt: this.state.now });
      this.log('learn', `${sw.name} 学习 ${src} → 端口 ${port}`, { deviceId: sw.id, port, frameNo });
      this.hop({
        frameNo,
        copyId,
        deviceId: sw.id,
        inPort: port,
        action: 'learn',
        outPorts: [],
        note: `新学习项，老化时刻 t=${this.state.now + sw.agingMs}ms`,
      });
    } else if (existing.port !== port) {
      const old = existing.port;
      existing.port = port;
      existing.learnedAt = this.state.now;
      this.log('move', `${sw.name} 地址移动：${src} 端口 ${old} → ${port}，旧学习项被覆盖`, {
        deviceId: sw.id,
        port,
        frameNo,
      });
      this.hop({
        frameNo,
        copyId,
        deviceId: sw.id,
        inPort: port,
        action: 'move',
        outPorts: [],
        note: `地址移动覆盖旧端口 ${old}，老化时刻刷新为 t=${this.state.now + sw.agingMs}ms`,
      });
    } else {
      existing.learnedAt = this.state.now;
      this.log('learn', `${sw.name} 刷新 ${src} → 端口 ${port} 的学习时刻`, {
        deviceId: sw.id,
        port,
        frameNo,
      });
    }
  }

  private connectedOtherPorts(sw: SwitchConfig, inPort: number): number[] {
    const out: number[] = [];
    for (let p = 0; p < sw.portCount; p++) {
      if (p === inPort) continue;
      if (this.linkOnPort(sw.id, p)) out.push(p);
    }
    return out;
  }

  private startQueues(t: number): void {
    for (const sw of this.state.devices.filter((d): d is SwitchConfig => d.kind === 'switch')) {
      const rt = this.state.switchRuntime[sw.id];
      if (sw.queueModel === 'shared') {
        if (!rt.transmitting.some((tx) => tx !== null)) {
          while (rt.sharedQueue.length > 0) {
            const qf = rt.sharedQueue.shift()!;
            const link = this.linkOnPort(sw.id, qf.outPort);
            rt.bufferUsed--;
            if (!link) {
              this.log('drop-nolink', `排队副本 ${qf.copyId} 的出口 ${qf.outPort} 已断开，丢弃`, {
                deviceId: sw.id,
                port: qf.outPort,
                frameNo: qf.frame.frameNo,
              });
              continue;
            }
            this.startSwitchTransmit(sw.id, rt, qf, link, t);
            break;
          }
        }
      } else {
        for (let p = 0; p < sw.portCount; p++) {
          if (rt.transmitting[p] !== null) continue;
          const q = rt.portQueues[p];
          while (q.length > 0) {
            const qf = q.shift()!;
            const link = this.linkOnPort(sw.id, qf.outPort);
            rt.bufferUsed--;
            if (!link) {
              this.log('drop-nolink', `排队副本 ${qf.copyId} 的出口 ${qf.outPort} 已断开，丢弃`, {
                deviceId: sw.id,
                port: qf.outPort,
                frameNo: qf.frame.frameNo,
              });
              continue;
            }
            this.startSwitchTransmit(sw.id, rt, qf, link, t);
            break;
          }
        }
      }
    }

    // 路由器：每出口独立 FIFO
    for (const router of this.state.devices.filter((d): d is RouterConfig => d.kind === 'router')) {
      const rt = this.state.routerRuntime[router.id];
      if (!rt) continue;
      for (let p = 0; p < router.portCount; p++) {
        if (rt.transmitting[p] !== null) continue;
        const q = rt.portQueues[p];
        while (q.length > 0) {
          const qf = q.shift()!;
          const link = this.linkOnPort(router.id, qf.outPort);
          rt.bufferUsed--;
          if (!link) {
            this.log('drop-nolink', `排队副本 ${qf.copyId} 的接口 ${qf.outPort} 已断开，丢弃`, {
              deviceId: router.id,
              port: qf.outPort,
              frameNo: qf.frame.frameNo,
            });
            continue;
          }
          this.startRouterTransmit(router.id, rt, qf, link, t);
          break;
        }
      }
    }
  }

  private pushInFlight(
    deviceId: string,
    qf: QueuedFrame,
    link: LinkConfig,
    t: number,
    ser: number,
  ): void {
    const peer = this.peerOf(link, deviceId, qf.outPort);
    this.state.inFlight.push({
      copyId: qf.copyId,
      linkId: link.id,
      frame: qf.frame,
      from: { deviceId, port: qf.outPort },
      to: { deviceId: peer.deviceId, port: peer.port },
      sentAt: t,
      arriveAt: t + ser + link.propagationMs,
    });
  }

  private startSwitchTransmit(
    switchId: string,
    rt: SwitchRuntime,
    qf: QueuedFrame,
    link: LinkConfig,
    t: number,
  ): void {
    const ser = serializationMs(qf.frame.payloadBytes, link.rateBytesPerMs);
    rt.transmitting[qf.outPort] = { copyId: qf.copyId, frame: qf.frame, outPort: qf.outPort, finishAt: t + ser };
    this.pushInFlight(switchId, qf, link, t, ser);
  }

  private startRouterTransmit(
    routerId: string,
    rt: RouterRuntime,
    qf: QueuedFrame,
    link: LinkConfig,
    t: number,
  ): void {
    const ser = serializationMs(qf.frame.payloadBytes, link.rateBytesPerMs);
    rt.transmitting[qf.outPort] = { copyId: qf.copyId, frame: qf.frame, outPort: qf.outPort, finishAt: t + ser };
    this.pushInFlight(routerId, qf, link, t, ser);
  }
}
