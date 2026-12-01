import { describe, expect, it } from 'vitest';
import { SCENARIOS } from './presets';
import {
  addLink,
  createProject,
  engineOf,
  makeHost,
  makeLink,
  makeSwitch,
  addDevice,
} from './project';
import { HostConfig, Project, SwitchConfig } from './types';
import {
  normalizeMac,
  serializationMs,
  validateFrameInput,
  validateLinkParams,
  validateTopology,
} from './validation';

function scenario(id: string): Project {
  return SCENARIOS.find((s) => s.id === id)!.build();
}

function host(p: Project, name: string): HostConfig {
  return p.devices.find((d) => d.kind === 'host' && d.name === name) as HostConfig;
}

function sw(p: Project, name: string): SwitchConfig {
  return p.devices.find((d) => d.kind === 'switch' && d.name === name) as SwitchConfig;
}

function receivedCount(p: Project, hostId: string): number {
  return p.hostRuntime[hostId].received.length;
}

function kinds(p: Project): string[] {
  return p.logs.map((l) => l.kind);
}

const UNKNOWN_MAC = '02:00:00:00:00:99';

describe('时序基础：序列化与传播', () => {
  it('序列化耗时按 ceil(载荷/速率) 取整毫秒，再加传播延迟', () => {
    expect(serializationMs(25, 10)).toBe(3);
    expect(serializationMs(20, 10)).toBe(2);
    expect(serializationMs(1, 10)).toBe(1);
    const p = scenario('flood');
    const eng = engineOf(p);
    const r = eng.sendFrame(host(p, 'H1').id, host(p, 'H2').mac, 25, 8);
    expect(r.ok).toBe(true);
    // rate=10, prop=1：首事件应在 t = 3 + 1 = 4ms
    expect(eng.nextEventTime()).toBe(4);
    eng.step();
    expect(p.now).toBe(4);
  });
});

describe('场景① 首次未知洪泛', () => {
  it('未知目的复制到所有其他已连接端口，同时学习源入口，不预学习未发送主机', () => {
    const p = scenario('flood');
    const eng = engineOf(p);
    eng.sendFrame(host(p, 'H1').id, host(p, 'H2').mac, 10, 8);
    eng.runUntilIdle();

    expect(receivedCount(p, host(p, 'H2').id)).toBe(1);
    expect(receivedCount(p, host(p, 'H3').id)).toBe(1); // 洪泛：H3 也收到
    const rt = p.switchRuntime[sw(p, 'SW1').id];
    expect(rt.table).toHaveLength(1);
    expect(rt.table[0]).toMatchObject({ mac: host(p, 'H1').mac, port: 0 });
    // 从未实际发送帧的主机不得被预学习
    expect(rt.table.some((e) => e.mac === host(p, 'H2').mac)).toBe(false);
    expect(kinds(p)).toContain('flood');
    expect(kinds(p)).toContain('learn');
    // 静默后队列、在途、缓冲全部清空
    expect(eng.isIdle).toBe(true);
    expect(rt.bufferUsed).toBe(0);
  });

  it('广播帧同样洪泛到所有其他端口', () => {
    const p = scenario('flood');
    const eng = engineOf(p);
    eng.sendFrame(host(p, 'H1').id, 'ff:ff:ff:ff:ff:ff', 10, 8);
    eng.runUntilIdle();
    expect(receivedCount(p, host(p, 'H2').id)).toBe(1);
    expect(receivedCount(p, host(p, 'H3').id)).toBe(1);
  });
});

describe('场景② 学习后单播', () => {
  it('H2 的回复目的已知，仅转发到 H1 所在端口，H3 不再收到', () => {
    const p = scenario('unicast');
    const eng = engineOf(p);
    const h1 = host(p, 'H1');
    const h2 = host(p, 'H2');
    const h3 = host(p, 'H3');

    // 第一帧 H1→H2：未知洪泛，H2、H3 都收到，SW1 学会 H1@0
    eng.sendFrame(h1.id, h2.mac, 10, 8);
    eng.runUntilIdle();
    expect(receivedCount(p, h3.id)).toBe(1);

    // H2 回复 H1：源 H2 被学习到端口1，目的 H1 已知 @0 → 仅端口0 单播
    eng.sendFrame(h2.id, h1.mac, 10, 8);
    eng.runUntilIdle();

    expect(receivedCount(p, h3.id)).toBe(1); // 没有新增
    expect(receivedCount(p, h1.id)).toBe(1); // 回复精确交付
    const rt = p.switchRuntime[sw(p, 'SW1').id];
    expect(rt.table.find((e) => e.mac === h2.mac)?.port).toBe(1);
    expect(kinds(p)).toContain('unicast');
    const unicastLog = p.logs.filter((l) => l.kind === 'unicast');
    expect(unicastLog.length).toBeGreaterThan(0);
  });
});

describe('场景③ 老化再洪泛', () => {
  it('学习项按最后收帧时刻老化，到期后同目的帧重新洪泛', () => {
    const p = scenario('aging');
    const eng = engineOf(p);
    const h1 = host(p, 'H1');
    const h3 = host(p, 'H3');
    eng.sendFrame(h1.id, host(p, 'H2').mac, 10, 8);
    eng.runUntilIdle();
    const rt = p.switchRuntime[sw(p, 'SW1').id];
    expect(rt.table).toHaveLength(1);

    // 推进到老化时刻（寿命 30ms）
    const evs = eng.runUntil(p.now + 30);
    expect(evs.some((l) => l.kind === 'age')).toBe(true);
    expect(rt.table).toHaveLength(0);

    // 再发同目的帧：重新洪泛，H3 再次收到
    eng.sendFrame(h1.id, host(p, 'H2').mac, 10, 8);
    eng.runUntilIdle();
    expect(receivedCount(p, h3.id)).toBe(2);
    expect(kinds(p).filter((k) => k === 'flood')).toHaveLength(2);
  });

  it('老化前再次收到同源帧会刷新老化时刻', () => {
    const p = scenario('aging');
    const eng = engineOf(p);
    const h1 = host(p, 'H1');
    eng.sendFrame(h1.id, host(p, 'H2').mac, 10, 8);
    eng.runUntilIdle();
    const firstLearned = p.switchRuntime[sw(p, 'SW1').id].table[0].learnedAt;
    // 20ms 时再发一帧（寿命 30ms，尚未老化）
    eng.runUntil(20);
    eng.sendFrame(h1.id, host(p, 'H2').mac, 10, 8);
    eng.runUntilIdle();
    const entry = p.switchRuntime[sw(p, 'SW1').id].table[0];
    expect(entry.learnedAt).toBeGreaterThan(firstLearned);
    // 旧的老化时刻 30ms 不应再产生 age 事件
    eng.runUntil(30);
    expect(p.switchRuntime[sw(p, 'SW1').id].table).toHaveLength(1);
  });
});

describe('场景④ 地址换口', () => {
  it('主机改接端口后再发帧，学习项被覆盖（move），后续单播走新端口', () => {
    const p = scenario('move');
    const eng = engineOf(p);
    const h1 = host(p, 'H1');
    const h2 = host(p, 'H2');
    const sw1 = sw(p, 'SW1');
    eng.sendFrame(h1.id, h2.mac, 10, 8);
    eng.runUntilIdle();
    const rt = p.switchRuntime[sw1.id];
    expect(rt.table.find((e) => e.mac === h1.mac)?.port).toBe(0);

    // 拔下 H1 原线，改接到端口 3
    const oldLink = p.links.find((l) => l.a.deviceId === h1.id || l.b.deviceId === h1.id)!;
    eng.setLinkConnected(oldLink.id, false);
    p.links = p.links.filter((l) => l.id !== oldLink.id);
    addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: sw1.id, port: 3 }, 10, 1));

    eng.sendFrame(h1.id, h2.mac, 10, 8);
    eng.runUntilIdle();
    expect(kinds(p)).toContain('move');
    expect(rt.table.find((e) => e.mac === h1.mac)?.port).toBe(3);

    // H2 再发给 H1：应单播到新端口 3 并成功交付
    eng.sendFrame(h2.id, h1.mac, 10, 8);
    eng.runUntilIdle();
    expect(receivedCount(p, h1.id)).toBe(1);
    const lastUnicast = [...p.logs].reverse().find((l) => l.kind === 'unicast');
    expect(lastUnicast?.port).toBe(1); // 入口端口1，出口3
  });
});

describe('场景⑤ 缓冲不足', () => {
  it('洪泛副本数超过总缓冲时整帧丢弃，不部分入队，缓冲完整释放', () => {
    const p = scenario('buffer');
    const eng = engineOf(p);
    const rt = p.switchRuntime[sw(p, 'SW1').id];
    expect(sw(p, 'SW1').bufferCapacity).toBe(2);
    eng.sendFrame(host(p, 'H1').id, 'ff:ff:ff:ff:ff:ff', 10, 8);
    eng.runUntilIdle();
    expect(kinds(p)).toContain('drop-buffer');
    for (const n of ['H2', 'H3', 'H4']) expect(receivedCount(p, host(p, n).id)).toBe(0);
    expect(rt.bufferUsed).toBe(0);
    expect(rt.sharedQueue).toHaveLength(0);
    expect(rt.portQueues.every((q) => q.length === 0)).toBe(true);
    expect(eng.isIdle).toBe(true);
  });

  it('缓冲容量足够时同样洪泛成功（3 副本 ≤ 容量 3）', () => {
    const p = scenario('buffer');
    sw(p, 'SW1').bufferCapacity = 3;
    const eng = engineOf(p);
    eng.sendFrame(host(p, 'H1').id, 'ff:ff:ff:ff:ff:ff', 10, 8);
    eng.runUntilIdle();
    expect(kinds(p)).not.toContain('drop-buffer');
    expect(receivedCount(p, host(p, 'H2').id)).toBe(1);
    expect(receivedCount(p, host(p, 'H4').id)).toBe(1);
  });
});

describe('场景⑥ 环路与转发预算', () => {
  it('环路反复洪泛在预算耗尽后逐跳停止，网络最终静止，预算字段逐跳减1', () => {
    const p = scenario('loop');
    const eng = engineOf(p);
    const initialBudget = 5;
    eng.sendFrame(host(p, 'H1').id, UNKNOWN_MAC, 10, initialBudget);
    const evs = eng.runUntilIdle();
    expect(eng.isIdle).toBe(true); // 没有无限循环
    expect(kinds(p)).toContain('drop-budget');
    // 交付到 H2 的副本预算必然小于初始值（逐跳减 1）
    const h2 = host(p, 'H2');
    const delivered = p.hostRuntime[h2.id].received;
    expect(delivered.length).toBeGreaterThan(0);
    expect(delivered.every((r) => r.frame.budget < initialBudget)).toBe(true);
    // 事件序号连续
    evs.forEach((l, i) => {
      if (i > 0) expect(l.seq).toBeGreaterThan(evs[i - 1].seq);
    });
  });

  it('目的学习项指向入口时按同口规则丢弃，不向来源回发', () => {
    const p = createProject('同口丢弃');
    const s1 = makeSwitch('SW1', 400, 200, { portCount: 3, agingMs: 100000 });
    const h1 = makeHost('H1', 100, 120, 1);
    const h2 = makeHost('H2', 100, 280, 2);
    [s1, h1, h2].forEach((d) => addDevice(p, d));
    addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: s1.id, port: 0 }, 10, 1));
    addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: s1.id, port: 1 }, 10, 1));
    const eng = engineOf(p);
    // H1 先发出一帧，让 SW1 在端口 0 学会 H1
    eng.sendFrame(h1.id, h2.mac, 10, 8);
    eng.runUntilIdle();
    // H2 向 H1 发帧：入口是端口1，目的 H1 的学习项指向端口0，正常单播
    eng.sendFrame(h2.id, h1.mac, 10, 8);
    eng.runUntilIdle();
    // H1 再发一帧，目的填自己的 MAC：入口与学习端口同为 0 → 同口丢弃
    eng.sendFrame(h1.id, h1.mac, 10, 8);
    eng.runUntilIdle();
    expect(kinds(p)).toContain('drop-same-port');
    expect(receivedCount(p, h2.id)).toBe(1); // 同口帧没有洪泛给 H2
  });

  it('预算为 0 的帧到达交换机即丢弃，不学习不转发', () => {
    const p = scenario('flood');
    const eng = engineOf(p);
    const h1 = host(p, 'H1');
    eng.sendFrame(h1.id, 'ff:ff:ff:ff:ff:ff', 10, 0);
    eng.runUntilIdle();
    expect(kinds(p)).toContain('drop-budget');
    expect(receivedCount(p, host(p, 'H2').id)).toBe(0);
    // 预算 0 在学习之前丢弃：交换机没有学会 H1
    expect(p.switchRuntime[sw(p, 'SW1').id].table).toHaveLength(0);
  });
});

describe('队列模型：共享 FIFO 队头阻塞 vs 每出口并发', () => {
  function setup(queueModel: 'shared' | 'per-port'): Project {
    const p = scenario('hol');
    sw(p, 'SW1').queueModel = queueModel;
    const eng = engineOf(p);
    const sender = host(p, 'Sender');
    const slow = host(p, 'Hslow');
    const fast = host(p, 'Hfast');
    // 学习阶段：让交换机学会 slow@1、fast@2
    eng.sendFrame(slow.id, sender.mac, 10, 8);
    eng.runUntilIdle();
    eng.sendFrame(fast.id, sender.mac, 10, 8);
    eng.runUntilIdle();
    // 慢出口连排两帧（100B / 1B-per-ms = 100ms 每帧），再向空闲快出口发一帧
    eng.sendFrame(sender.id, slow.mac, 100, 8);
    eng.sendFrame(sender.id, slow.mac, 100, 8);
    eng.sendFrame(sender.id, fast.mac, 100, 8);
    eng.runUntilIdle();
    return p;
  }

  /** 取主机收到的 100B 实验帧时刻（过滤 10B 学习帧） */
  function recvAt100(p: Project, name: string): number {
    const r = p.hostRuntime[host(p, name).id].received.filter((x) => x.frame.payloadBytes === 100);
    expect(r.length).toBeGreaterThan(0);
    return r[0].at;
  }

  it('每出口 FIFO：空闲快出口并发先走，Hfast 先于 Hslow 首帧到达', () => {
    const p = setup('per-port');
    expect(recvAt100(p, 'Hfast')).toBeLessThan(recvAt100(p, 'Hslow'));
  });

  it('共享 FIFO：队头慢出口挡住后续帧，Hfast 必须等慢出口两帧发完', () => {
    const p = setup('shared');
    const fastAt = recvAt100(p, 'Hfast');
    const slowAt = recvAt100(p, 'Hslow');
    expect(fastAt).toBeGreaterThan(slowAt);
    // 共享模型下 fast 帧的交付在两帧慢流量（每帧约 100ms 序列化）之后
    expect(fastAt).toBeGreaterThanOrEqual(200);
    expect(kinds(p)).toContain('tx-done');
  });
});

describe('拔线与重插', () => {
  it('拔线丢弃在途帧，重插不复活', () => {
    const p = scenario('flood');
    const eng = engineOf(p);
    const h2 = host(p, 'H2');
    eng.sendFrame(host(p, 'H1').id, h2.mac, 100, 8); // 长帧尚在链路中
    const link = p.links.find((l) => l.a.deviceId === host(p, 'H1').id)!;
    eng.setLinkConnected(link.id, false);
    expect(kinds(p)).toContain('link-down');
    eng.runUntilIdle();
    expect(receivedCount(p, h2.id)).toBe(0);
    eng.setLinkConnected(link.id, true);
    eng.runUntilIdle();
    expect(receivedCount(p, h2.id)).toBe(0); // 不复活
  });

  it('拔线释放该端口排队副本占用的缓冲', () => {
    const p = scenario('hol');
    const eng = engineOf(p);
    const sender = host(p, 'Sender');
    const slow = host(p, 'Hslow');
    const fast = host(p, 'Hfast');
    eng.sendFrame(slow.id, sender.mac, 10, 8);
    eng.runUntilIdle();
    eng.sendFrame(fast.id, sender.mac, 10, 8);
    eng.runUntilIdle();
    const rt = p.switchRuntime[sw(p, 'SW1').id];
    eng.sendFrame(sender.id, slow.mac, 1000, 8);
    eng.step(); // 第一帧进入慢出口发送
    eng.sendFrame(sender.id, slow.mac, 1000, 8);
    // 推进到第二帧已入慢端口队列（每 1000ms 一帧，主机串行发送后第二帧约 t≈1004 入队）
    for (let i = 0; i < 200 && rt.portQueues[1].length === 0; i++) eng.step();
    expect(rt.portQueues[1].length).toBeGreaterThan(0);
    const usedBefore = rt.bufferUsed;
    expect(usedBefore).toBeGreaterThan(0);
    const slowLink = p.links.find((l) => l.a.deviceId === slow.id || l.b.deviceId === slow.id)!;
    eng.setLinkConnected(slowLink.id, false);
    expect(rt.bufferUsed).toBeLessThan(usedBefore);
    expect(rt.portQueues[1]).toHaveLength(0);
  });
});

describe('暂停/恢复：工程快照即全部运行态', () => {
  it('中途保存 Project 后用新引擎恢复，时钟、队列、学习表、事件序号完全一致', () => {
    const p = scenario('hol');
    const eng = engineOf(p);
    const sender = host(p, 'Sender');
    const slow = host(p, 'Hslow');
    const fast = host(p, 'Hfast');
    eng.sendFrame(slow.id, sender.mac, 10, 8);
    eng.runUntilIdle();
    eng.sendFrame(fast.id, sender.mac, 10, 8);
    eng.runUntilIdle();
    eng.sendFrame(sender.id, slow.mac, 1000, 8);
    eng.step();
    eng.sendFrame(sender.id, slow.mac, 1000, 8);
    eng.runUntil(60);

    const snapshot = structuredClone(p);
    const continued = engineOf(structuredClone(p));
    continued.runUntilIdle();
    const restored = engineOf(structuredClone(snapshot));
    restored.runUntilIdle();

    expect(restored.state.now).toBe(continued.state.now);
    expect(restored.state.logs).toEqual(continued.state.logs);
    expect(restored.state.hops).toEqual(continued.state.hops);
    expect(restored.state.switchRuntime).toEqual(continued.state.switchRuntime);
    expect(restored.state.nextEventSeq).toBe(continued.state.nextEventSeq);
    expect(restored.state.inFlight).toEqual(continued.state.inFlight);
  });
});

describe('同刻事件排序', () => {
  it('同一时刻到达按 帧号 → 设备号 → 端口号 处理，日志顺序稳定', () => {
    const p = createProject('排序测试');
    const s = makeSwitch('SW', 400, 200, { portCount: 3, agingMs: 1000 });
    const h1 = makeHost('H1', 100, 100, 1);
    const h2 = makeHost('H2', 100, 300, 2);
    [s, h1, h2].forEach((d) => addDevice(p, d));
    addLink(p, makeLink({ deviceId: h1.id, port: 0 }, { deviceId: s.id, port: 0 }, 10, 5));
    addLink(p, makeLink({ deviceId: h2.id, port: 0 }, { deviceId: s.id, port: 1 }, 10, 5));
    const eng = engineOf(p);
    // 两帧不同主机、相同时延，将在同一时刻到达交换机
    eng.sendFrame(h1.id, 'ff:ff:ff:ff:ff:ff', 10, 8);
    eng.sendFrame(h2.id, 'ff:ff:ff:ff:ff:ff', 10, 8);
    eng.runUntilIdle();
    const floods = p.logs.filter((l) => l.kind === 'flood');
    expect(floods.length).toBeGreaterThanOrEqual(2);
    // 同刻处理顺序：帧号 1 先于帧号 2
    const firstFrame2 = floods.findIndex((l) => l.frameNo === 2);
    const lastFrame1 = floods.map((l) => l.frameNo).lastIndexOf(1);
    expect(lastFrame1).toBeLessThan(firstFrame2);
  });
});

describe('输入校验', () => {
  it('MAC、载荷、速率、传播延迟与端口占用校验', () => {
    expect(normalizeMac('AA:BB:CC:DD:EE:FF').ok).toBe(true);
    expect(normalizeMac('aa-bb-cc-dd-ee-ff').ok).toBe(false);
    expect(normalizeMac('ff:ff:ff:ff:ff:ff').ok).toBe(false);
    expect(validateFrameInput({ src: '02:00:00:00:00:01', dst: '02:00:00:00:00:02', payloadBytes: 0, budget: 1 }).ok).toBe(false);
    expect(validateFrameInput({ src: '02:00:00:00:00:01', dst: '02:00:00:00:00:02', payloadBytes: 10, budget: -1 }).ok).toBe(false);
    expect(validateLinkParams(0, 1)).not.toBeNull();
    expect(validateLinkParams(10, -1)).not.toBeNull();
    expect(validateLinkParams(10, 0)).toBeNull();

    const p = scenario('flood');
    const dup = makeLink({ deviceId: host(p, 'H1').id, port: 0 }, { deviceId: sw(p, 'SW1').id, port: 0 });
    expect(addLink(p, dup)).not.toBeNull();
    expect(validateTopology(p.devices, p.links)).toBeNull();
  });

  it('未接线主机不能发送', () => {
    const p = createProject('空');
    const h = makeHost('Hx', 0, 0, 1);
    addDevice(p, h);
    const r = engineOf(p).sendFrame(h.id, '02:00:00:00:00:02', 10, 8);
    expect(r.ok).toBe(false);
  });
});

// ---------------- 路由器三层转发 ----------------

import { lookupRoute, compareRoutes, validateRouteInput } from './routing';
import { ipInPrefix, normalizeNetwork, parseIpv4, ipv4ToString } from './ip';
import { RouterConfig, RouteEntry } from './types';

function router(p: Project, name: string): RouterConfig {
  return p.devices.find((d) => d.kind === 'router' && d.name === name) as RouterConfig;
}

const probeDst = '10.2.3.9';

describe('IPv4 前缀工具', () => {
  it('点分十进制与 32 位整数互转，拒绝非法与主机位非零', () => {
    expect(parseIpv4('10.2.3.9')).toBe(ipv4ToString(parseIpv4('10.2.3.9')!).split('.').reduce((a, o) => a * 256 + Number(o), 0));
    expect(parseIpv4('256.0.0.1')).toBeNull();
    expect(parseIpv4('10.2.3')).toBeNull();
    expect(parseIpv4('010.0.0.1')).toBeNull();
    const norm = normalizeNetwork('10.2.3.9', 24);
    expect(norm.ok && norm.networkText).toBe('10.2.3.0');
    // 主机位非零应被校验拒绝，而不是被静默改写成网络地址
    expect(validateRouteInput({ network: '10.2.3.9', prefixLen: 24, egressPort: 0, nextHop: null, adminDistance: 1 }, 4).ok).toBe(false);
    expect(ipInPrefix(parseIpv4('10.2.3.9')!, parseIpv4('10.2.0.0')!, 16)).toBe(true);
    expect(ipInPrefix(parseIpv4('10.3.0.1')!, parseIpv4('10.2.0.0')!, 16)).toBe(false);
  });

  it('按位而非字符串包含：10.2.30.1 不属于 10.2.3.0/24', () => {
    expect(ipInPrefix(parseIpv4('10.2.30.1')!, parseIpv4('10.2.3.0')!, 24)).toBe(false);
    const routes: RouteEntry[] = [
      { id: 'a', seq: 1, network: '10.2.3.0', prefixLen: 24, egressPort: 0, nextHop: null, adminDistance: 1 },
      { id: 'b', seq: 2, network: '10.2.0.0', prefixLen: 16, egressPort: 1, nextHop: '10.20.0.2', adminDistance: 5 },
      { id: 'c', seq: 3, network: '0.0.0.0', prefixLen: 0, egressPort: 2, nextHop: '10.99.0.2', adminDistance: 10 },
    ];
    const r = lookupRoute(routes, '10.2.30.1');
    expect(r.best?.id).toBe('b'); // 只命中 /16 与 /0，最长前缀胜出
  });
});

describe('路由匹配次序', () => {
  it('最长前缀优先，其次管理优先数，仍同值取较小序号', () => {
    const base = (over: Partial<RouteEntry>): RouteEntry => ({
      id: 'x', seq: 1, network: '10.2.0.0', prefixLen: 16, egressPort: 1, nextHop: '10.20.0.2', adminDistance: 5, ...over,
    });
    const a = base({ id: 'a', seq: 3, network: '10.2.3.0', prefixLen: 24, adminDistance: 20 });
    const b = base({ id: 'b', seq: 4, network: '10.2.0.0', prefixLen: 16, adminDistance: 1 });
    expect(lookupRoute([b, a], probeDst).best?.id).toBe('a'); // 更长前缀胜出，即使 adm 很差
    // 同长：管理优先数更小优先
    const c = base({ id: 'c', seq: 5, network: '10.2.3.0', prefixLen: 24, adminDistance: 2 });
    const d = base({ id: 'd', seq: 6, network: '10.2.3.0', prefixLen: 24, adminDistance: 7 });
    expect(lookupRoute([d, c], probeDst).best?.id).toBe('c');
    // 同长同 adm：序号更小优先
    const e = base({ id: 'e', seq: 9, network: '10.2.3.0', prefixLen: 24, adminDistance: 2 });
    const f = base({ id: 'f', seq: 8, network: '10.2.3.0', prefixLen: 24, adminDistance: 2 });
    expect(lookupRoute([e, f], probeDst).best?.id).toBe('f');
    expect(compareRoutes({ ...a, id: 'a' }, { ...b, id: 'b' })).toBeLessThan(0);
  });
});

describe('⑦ 路由：最长前缀与删除回退', () => {
  it('目的 10.2.3.9 依次命中 /24、删后落回 /16、再删落回 /0，且日志逐条显示探测', () => {
    const p = scenario('routing');
    const r1 = router(p, 'R1');
    const sHost = host(p, 'S');
    const eng = engineOf(p);

    // 第一次：命中 /24，出口0
    eng.sendIpv4Probe(sHost.id, probeDst, 10, 8, 32);
    eng.runUntilIdle();
    const route1 = p.logs.filter((l) => l.kind === 'route').at(-1)!;
    expect(route1.detail).toContain('10.2.3.0/24');
    expect(route1.detail).toContain('出口 0');
    expect(route1.detail).toContain('10.2.3.0/24 命中');
    expect(route1.detail).toContain('10.2.0.0/16 命中'); // /16 也命中，但 /24 更长
    expect(route1.detail).toContain('0.0.0.0/0 命中');
    // 探针最终发给 H1（10.2.3.9）
    expect(p.hostRuntime[host(p, 'H1').id].received.length).toBe(1);

    // 删除 /24（树叶）
    const leaf = r1.routes.find((r) => r.network === '10.2.3.0' && r.prefixLen === 24)!;
    useLabRemoveRoute(r1, leaf.id);
    eng.sendIpv4Probe(sHost.id, probeDst, 10, 8, 32);
    eng.runUntilIdle();
    const route2 = p.logs.filter((l) => l.kind === 'route').at(-1)!;
    expect(route2.detail).toContain('10.2.0.0/16');
    expect(route2.detail).toContain('出口 1');
    // 新外层目的为 /16 下一跳邻居（Hmid）
    expect(route2.detail).toContain(host(p, 'Hmid').mac);
    expect(r1.routes.some((r) => r.prefixLen === 0)).toBe(true); // 祖先 /0 仍在

    // 再删 /16 → 落回 /0
    const mid = r1.routes.find((r) => r.prefixLen === 16)!;
    useLabRemoveRoute(r1, mid.id);
    eng.sendIpv4Probe(sHost.id, probeDst, 10, 8, 32);
    eng.runUntilIdle();
    const route3 = p.logs.filter((l) => l.kind === 'route').at(-1)!;
    expect(route3.detail).toContain('0.0.0.0/0');
    expect(route3.detail).toContain('出口 2');
    expect(route3.detail).toContain(host(p, 'Hdef').mac);
  });

  it('删除树叶后祖先仍在，路由表保留 /16 与 /0', () => {
    const p = scenario('leaf-delete');
    const r1 = router(p, 'R1');
    expect(r1.routes.some((r) => r.network === '10.2.3.0' && r.prefixLen === 24)).toBe(false);
    expect(r1.routes.filter((r) => r.prefixLen === 16)).toHaveLength(1);
    expect(r1.routes.filter((r) => r.prefixLen === 0)).toHaveLength(1);
  });

  it('已在链路上的帧保持原封装：改表只影响之后到达该路由器的报文', () => {
    const p = scenario('routing');
    const r1 = router(p, 'R1');
    const sHost = host(p, 'S');
    const eng = engineOf(p);
    eng.sendIpv4Probe(sHost.id, probeDst, 10, 8, 32);
    // 推进到帧已离开 R1、在途于出口0 链路上（from 为 R1 端口 0）
    let inFlight: (typeof p.inFlight)[number] | undefined;
    for (let i = 0; i < 200; i++) {
      eng.step();
      inFlight = p.inFlight.find((f) => f.from.deviceId === r1.id && f.from.port === 0);
      if (inFlight) break;
    }
    expect(inFlight).toBeTruthy();
    // 此刻删除 /24，把 /16 提前；但在途帧的外层封装已是出口0 邻居
    const frozenDst = inFlight!.frame.dst;
    useLabRemoveRoute(r1, r1.routes.find((r) => r.prefixLen === 24)!.id);
    eng.runUntilIdle();
    // 在途帧仍按原封装到达 H1（10.2.3.9），未被新表改写
    expect(frozenDst).toBe(host(p, 'H1').mac);
    expect(p.hostRuntime[host(p, 'H1').id].received.length).toBe(1);
  });
});

describe('⑧⑨⑩ 路由边界场景', () => {
  it('同长前缀按管理优先数选择出口', () => {
    const p = scenario('same-length');
    const r1 = router(p, 'R1');
    const sHost = host(p, 'S');
    const eng = engineOf(p);
    const res = lookupRoute(r1.routes, probeDst);
    expect(res.best?.egressPort).toBe(0); // 直连 /24 adm 1 胜过分支 /24 adm 9
    eng.sendIpv4Probe(sHost.id, probeDst, 10, 8, 32);
    eng.runUntilIdle();
    const route = p.logs.filter((l) => l.kind === 'route').at(-1)!;
    expect(route.detail).toContain('出口 0');
  });

  it('缺邻居映射时明确丢弃，不改走次优路由', () => {
    const p = scenario('no-neighbor');
    const sHost = host(p, 'S');
    const eng = engineOf(p);
    eng.sendIpv4Probe(sHost.id, probeDst, 10, 8, 32);
    eng.runUntilIdle();
    expect(kinds(p)).toContain('drop-no-neighbor');
    expect(kinds(p)).not.toContain('route');
    expect(p.hostRuntime[host(p, 'H1').id].received.length).toBe(0);
  });

  it('TTL=1 在路由器处丢弃；TTL=2 可转发一次', () => {
    const p = scenario('ttl');
    const sHost = host(p, 'S');
    const eng = engineOf(p);
    eng.sendIpv4Probe(sHost.id, probeDst, 10, 1, 32);
    eng.runUntilIdle();
    expect(kinds(p)).toContain('drop-ttl');
    expect(p.hostRuntime[host(p, 'H1').id].received.length).toBe(0);

    const p2 = scenario('ttl');
    const s2 = host(p2, 'S');
    const eng2 = engineOf(p2);
    eng2.sendIpv4Probe(s2.id, probeDst, 10, 2, 32);
    eng2.runUntilIdle();
    expect(kinds(p2)).toContain('route');
    const delivered = p2.hostRuntime[host(p2, 'H1').id].received;
    expect(delivered.length).toBe(1);
    expect(delivered[0].frame.ip?.ttl).toBe(1); // 转发时减 1
  });

  it('出口断开时明确丢弃，不改走次优路由', () => {
    const p = scenario('routing');
    const sHost = host(p, 'S');
    const eng = engineOf(p);
    const r1 = router(p, 'R1');
    const outLink = p.links.find((l) => l.a.deviceId === r1.id && l.a.port === 0) ?? p.links.find((l) => l.b.deviceId === r1.id && l.b.port === 0)!;
    eng.setLinkConnected(outLink.id, false);
    eng.sendIpv4Probe(sHost.id, probeDst, 10, 8, 32);
    eng.runUntilIdle();
    expect(kinds(p)).toContain('drop-egress-down');
  });

  it('路由器只处理发给本接口二层地址的帧', () => {
    const p = scenario('routing');
    const sHost = host(p, 'S');
    const eng = engineOf(p);
    // 直接构造一个外层目的不是 R1 出口3 的帧：用二层帧表单发往未知 MAC
    eng.sendFrame(sHost.id, '02:00:00:00:00:77', 10, 32);
    eng.runUntilIdle();
    expect(kinds(p)).toContain('drop-not-for-me');
  });

  it('报文目的 IP 跨跳保持原值，外层目的按下一跳变化', () => {
    const p = scenario('leaf-delete'); // 直接命中 /16 → 出口1 下一跳 Hmid
    const sHost = host(p, 'S');
    const eng = engineOf(p);
    eng.sendIpv4Probe(sHost.id, probeDst, 10, 8, 32);
    eng.runUntilIdle();
    const hmidRecv = p.hostRuntime[host(p, 'Hmid').id].received;
    expect(hmidRecv.length).toBe(1);
    expect(hmidRecv[0].frame.ip?.dstIp).toBe(probeDst); // 目的 IP 不变
    const route = p.logs.filter((l) => l.kind === 'route').at(-1)!;
    expect(route.detail).toContain(host(p, 'Hmid').mac);
  });
});

/** 测试辅助：删除一条路由项（不经过 UI store） */
function useLabRemoveRoute(router: RouterConfig, routeId: string): void {
  router.routes = router.routes.filter((r) => r.id !== routeId);
}

describe('存档恢复与工程校验', () => {
  it('全部内置场景通过 validateTopology', () => {
    for (const s of SCENARIOS) {
      const p = s.build();
      const err = validateTopology(p.devices, p.links);
      expect(err, `场景 ${s.title}: ${err}`).toBeNull();
    }
  });

  it('JSON 往返保留路由表、邻居映射与接口地址（存档恢复）', () => {
    const p = scenario('routing');
    const round = JSON.parse(JSON.stringify(p)) as Project;
    const r1a = router(p, 'R1');
    const r1b = router(round, 'R1');
    expect(r1b.routes).toEqual(r1a.routes);
    expect(r1b.neighbors).toEqual(r1a.neighbors);
    expect(r1b.interfaces).toEqual(r1a.interfaces);
    // 恢复后的路由查找结果一致
    expect(lookupRoute(r1b.routes, probeDst).best?.id).toBe(lookupRoute(r1a.routes, probeDst).best?.id);
  });

  it('路由器主机位非零的路由在拓扑校验中被拒绝', () => {
    const p = scenario('routing');
    const r1 = router(p, 'R1');
    r1.routes.push({ id: 'bad', seq: 999, network: '10.2.3.9', prefixLen: 24, egressPort: 0, nextHop: null, adminDistance: 1 });
    expect(validateTopology(p.devices, p.links)).not.toBeNull();
  });
});

describe('路由器仅处理 IPv4 报文', () => {
  it('外层目的为本接口但无 IPv4 报文头的二层帧按 drop-not-ip 丢弃', () => {
    const p = scenario('routing');
    const sHost = host(p, 'S');
    const eng = engineOf(p);
    const r = eng.sendFrame(sHost.id, '06:00:00:00:00:03', 10, 8); // R1 出口3 的接口二层地址
    expect(r.ok).toBe(true);
    eng.runUntilIdle();
    expect(kinds(p)).toContain('drop-not-ip');
  });
});
