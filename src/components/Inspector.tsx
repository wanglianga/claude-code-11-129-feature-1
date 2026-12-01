import { useState } from 'react';
import { useLab } from '../state/labStore';
import {
  HostConfig,
  LinkConfig,
  NeighborEntry,
  RouterConfig,
  SwitchConfig,
} from '../sim/types';
import { serializationMs } from '../sim/validation';
import { lookupRoute, sortedRoutes } from '../sim/routing';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
    </label>
  );
}

/** 邻居映射编辑表：每个出口上一行“下一跳/目标 IP → 二层地址” */
function NeighborEditor({
  ownerId,
  portCount,
  singlePort,
  neighbors,
}: {
  ownerId: string;
  portCount: number;
  singlePort?: boolean;
  neighbors: NeighborEntry[];
}) {
  const { setNeighborEntry, removeNeighborEntry } = useLab.getState();
  const [port, setPort] = useState(0);
  const [ip, setIp] = useState('');
  const [mac, setMac] = useState('');
  return (
    <div className="neighbor-editor">
      <table className="mini-table">
        <thead>
          <tr><th>出口</th><th>下一跳/目标 IP</th><th>二层地址</th><th></th></tr>
        </thead>
        <tbody>
          {[...neighbors].sort((a, b) => a.port - b.port || a.ip.localeCompare(b.ip)).map((n) => (
            <tr key={`${n.port}-${n.ip}`}>
              <td>{n.port}</td>
              <td className="mono">{n.ip}</td>
              <td className="mono">{n.mac}</td>
              <td>
                <button className="btn btn-small btn-danger" onClick={() => removeNeighborEntry(ownerId, n.port, n.ip)}>×</button>
              </td>
            </tr>
          ))}
          {neighbors.length === 0 && <tr><td colSpan={4} className="empty">暂无邻居映射（无 ARP，缺映射会明确丢弃）</td></tr>}
        </tbody>
      </table>
      <div className="field-row">
        <Field label="出口">
          <input
            className="input"
            type="number"
            min={0}
            max={singlePort ? 0 : portCount - 1}
            value={port}
            onChange={(e) => setPort(Number(e.target.value))}
            disabled={singlePort}
          />
        </Field>
        <Field label="IP">
          <input className="input mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="10.2.3.9" />
        </Field>
        <Field label="MAC">
          <input className="input mono" value={mac} onChange={(e) => setMac(e.target.value)} placeholder="02:00:.." />
        </Field>
      </div>
      <button
        className="btn btn-small btn-block"
        onClick={() => {
          if (!ip || !mac) return;
          setNeighborEntry(ownerId, { port: singlePort ? 0 : port, ip, mac });
          setIp('');
          setMac('');
        }}
      >
        保存邻居映射
      </button>
    </div>
  );
}

function HostInspector({ host }: { host: HostConfig }) {
  const { updateHost, sendFrame, sendProbe } = useLab.getState();
  const project = useLab((s) => s.project);
  const rt = project.hostRuntime[host.id];
  return (
    <div className="inspector-body">
      <Field label="主机名">
        <input className="input" defaultValue={host.name} onBlur={(e) => updateHost(host.id, { name: e.target.value })} />
      </Field>
      <Field label="48 位 MAC（唯一）">
        <input
          className="input mono"
          defaultValue={host.mac}
          onBlur={(e) => updateHost(host.id, { mac: e.target.value })}
        />
      </Field>
      <div className="field-row">
        <Field label="IPv4 地址">
          <input
            className="input mono"
            defaultValue={host.ip ?? ''}
            placeholder="10.2.3.9"
            onBlur={(e) => updateHost(host.id, { ip: e.target.value })}
          />
        </Field>
        <Field label="前缀长度">
          <input
            className="input"
            type="number"
            min={0}
            max={32}
            defaultValue={host.prefixLen ?? 24}
            onBlur={(e) => updateHost(host.id, { prefixLen: Number(e.target.value) })}
          />
        </Field>
      </div>
      <Field label="默认网关 IP（目的不在本网段时使用）">
        <input
          className="input mono"
          defaultValue={host.gatewayIp ?? ''}
          placeholder="10.2.3.1"
          onBlur={(e) => updateHost(host.id, { gatewayIp: e.target.value })}
        />
      </Field>
      <div className="hint">主机先按已配置的直连目标或默认网关邻居发帧；本实验不实现 ARP，缺邻居映射时明确丢弃。</div>

      <SendForm hostId={host.id} mac={host.mac} onSend={sendFrame} />

      <form
        className="send-form"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          const dstIp = String(fd.get('dstIp') || '');
          const bytes = Number(fd.get('probeBytes'));
          const ttl = Number(fd.get('ttl'));
          const budget = Number(fd.get('probeBudget'));
          sendProbe(host.id, dstIp, bytes, ttl, budget);
        }}
      >
        <div className="section-title">发 IPv4 探测报文</div>
        <Field label="目的 IP">
          <input className="input mono" name="dstIp" placeholder="10.2.3.9" required />
        </Field>
        <div className="field-row">
          <Field label="载荷字节数">
            <input className="input" name="probeBytes" type="number" min={1} step={1} defaultValue={10} required />
          </Field>
          <Field label="TTL（剩余跳数）">
            <input className="input" name="ttl" type="number" min={1} step={1} defaultValue={8} required />
          </Field>
        </div>
        <Field label="转发预算（教学二层字段）">
          <input className="input" name="probeBudget" type="number" min={0} step={1} defaultValue={32} required />
        </Field>
        <div className="hint">目的 IP 全程保持原值；下一跳只决定这一跳外层帧目的地址。</div>
        <button className="btn btn-primary btn-block" type="submit">发送探测</button>
      </form>

      <div className="section-title">本机邻居映射（端口 0）</div>
      <NeighborEditor ownerId={host.id} portCount={1} singlePort neighbors={host.neighbors ?? []} />

      <div className="section-title">本机接收档案（{rt?.received.length ?? 0}）</div>
      <div className="recv-list">
        {(rt?.received ?? []).slice(-8).reverse().map((r, i) => (
          <div key={i} className="recv-item">
            <span className="mono">t={r.at}ms</span>
            <span>帧 #{r.frame.frameNo} {r.frame.src}→{r.frame.dst}</span>
            {r.frame.ip && <span className="mono">IPv4 {r.frame.ip.srcIp}→{r.frame.ip.dstIp} TTL {r.frame.ip.ttl}</span>}
            <span>{r.frame.payloadBytes}B · 预算 {r.frame.budget}</span>
          </div>
        ))}
        {(!rt || rt.received.length === 0) && <div className="empty">尚未完整收到任何帧</div>}
      </div>
    </div>
  );
}

function SendForm({
  hostId,
  mac,
  onSend,
}: {
  hostId: string;
  mac: string;
  onSend: (hostId: string, dst: string, payloadBytes: number, budget: number) => unknown;
}) {
  const project = useLab((s) => s.project);
  const others = project.devices.filter((d) => d.kind === 'host' && d.id !== hostId) as HostConfig[];
  return (
    <form
      className="send-form"
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const dst = String(fd.get('dst') || '');
        const payloadBytes = Number(fd.get('bytes'));
        const budget = Number(fd.get('budget'));
        onSend(hostId, dst, payloadBytes, budget);
      }}
    >
      <div className="section-title">亲手发一帧（二层帧）</div>
      <Field label="目的 MAC">
        <input className="input mono" name="dst" list="mac-list" placeholder="02:00:.. 或 ff:ff:ff:ff:ff:ff" required />
        <datalist id="mac-list">
          {others.map((h) => (
            <option key={h.id} value={h.mac}>
              {h.name}
            </option>
          ))}
          <option value="ff:ff:ff:ff:ff:ff">广播</option>
        </datalist>
      </Field>
      <div className="field-row">
        <Field label="载荷字节数（正整数）">
          <input className="input" name="bytes" type="number" min={1} step={1} defaultValue={10} required />
        </Field>
        <Field label="转发预算（教学字段）">
          <input className="input" name="budget" type="number" min={0} step={1} defaultValue={8} required />
        </Field>
      </div>
      <div className="hint">源 MAC 自动取本机 {mac}。此表单发送不带 IPv4 报头的纯二层帧。</div>
      <button className="btn btn-primary btn-block" type="submit">发送帧</button>
    </form>
  );
}

function RouteEditor({ router }: { router: RouterConfig }) {
  const { addRouteEntry, removeRouteEntry } = useLab.getState();
  const [network, setNetwork] = useState('');
  const [prefixLen, setPrefixLen] = useState(24);
  const [egressPort, setEgressPort] = useState(0);
  const [nextHop, setNextHop] = useState('');
  const [admin, setAdmin] = useState(1);
  const [probeIp, setProbeIp] = useState('10.2.3.9');

  const probe = lookupRoute(router.routes, probeIp);

  return (
    <div>
      <div className="section-title">路由表（按优先级排序，{router.routes.length} 条）</div>
      <table className="mini-table">
        <thead>
          <tr><th>前缀</th><th>出口</th><th>下一跳</th><th>adm</th><th>seq</th><th></th></tr>
        </thead>
        <tbody>
          {sortedRoutes(router.routes).map((r) => (
            <tr key={r.id} className={probe.best?.id === r.id ? 'route-hit' : ''}>
              <td className="mono">{r.network}/{r.prefixLen}</td>
              <td>{r.egressPort}</td>
              <td className="mono">{r.nextHop ?? '直连'}</td>
              <td>{r.adminDistance}</td>
              <td>{r.seq}</td>
              <td><button className="btn btn-small btn-danger" onClick={() => removeRouteEntry(router.id, r.id)}>删</button></td>
            </tr>
          ))}
          {router.routes.length === 0 && <tr><td colSpan={6} className="empty">路由表为空</td></tr>}
        </tbody>
      </table>

      <div className="probe-box">
        <Field label="路由查找预览（不影响模拟）">
          <input className="input mono" value={probeIp} onChange={(e) => setProbeIp(e.target.value)} />
        </Field>
        {probe.candidates.length > 0 && (
          <div className="probe-lines">
            {probe.candidates.map((c) => (
              <div key={c.route.id} className={c.matched ? 'probe-hit' : 'probe-miss'}>
                {c.route.network}/{c.route.prefixLen} {c.matched ? '命中' : '未命中'}
                {probe.best?.id === c.route.id ? ' ← 胜出' : ''}
              </div>
            ))}
            <div className="probe-result">
              {probe.best
                ? `结论：${probe.best.network}/${probe.best.prefixLen} → 出口 ${probe.best.egressPort}，${probe.best.nextHop ? `下一跳 ${probe.best.nextHop}` : '直连（映射最终目的 IP）'}`
                : '结论：无匹配路由，报文将被丢弃'}
            </div>
          </div>
        )}
      </div>

      <div className="section-title">新增路由项</div>
      <div className="field-row">
        <Field label="网络前缀（主机位须为 0）">
          <input className="input mono" value={network} onChange={(e) => setNetwork(e.target.value)} placeholder="10.2.3.0" />
        </Field>
        <Field label="长度">
          <input className="input" type="number" min={0} max={32} value={prefixLen} onChange={(e) => setPrefixLen(Number(e.target.value))} />
        </Field>
      </div>
      <div className="field-row">
        <Field label="出口">
          <input className="input" type="number" min={0} max={router.portCount - 1} value={egressPort} onChange={(e) => setEgressPort(Number(e.target.value))} />
        </Field>
        <Field label="管理优先数">
          <input className="input" type="number" min={0} value={admin} onChange={(e) => setAdmin(Number(e.target.value))} />
        </Field>
      </div>
      <Field label="下一跳（留空 = 直连）">
        <input className="input mono" value={nextHop} onChange={(e) => setNextHop(e.target.value)} placeholder="10.20.0.2" />
      </Field>
      <button
        className="btn btn-primary btn-block"
        onClick={() => {
          addRouteEntry(router.id, { network, prefixLen, egressPort, nextHop, adminDistance: admin });
          setNetwork('');
        }}
      >
        新增路由项
      </button>
    </div>
  );
}

function RouterInspector({ router }: { router: RouterConfig }) {
  const { updateRouter, updateRouterInterface, toggleLinkConnected } = useLab.getState();
  const project = useLab((s) => s.project);
  const rt = project.routerRuntime[router.id];
  return (
    <div className="inspector-body">
      <Field label="路由器名">
        <input className="input" defaultValue={router.name} onBlur={(e) => updateRouter(router.id, { name: e.target.value })} />
      </Field>
      <Field label="总缓冲（副本数）">
        <input
          className="input"
          type="number"
          min={1}
          defaultValue={router.bufferCapacity}
          onChange={(e) => updateRouter(router.id, { bufferCapacity: Number(e.target.value) })}
        />
      </Field>

      <div className="section-title">接口（独立 IPv4 与二层地址）</div>
      <table className="mini-table">
        <thead>
          <tr><th>口</th><th>IPv4/长度</th><th>二层地址</th><th>链路</th></tr>
        </thead>
        <tbody>
          {router.interfaces.map((itf) => {
            const link = project.links.find(
              (l) => (l.a.deviceId === router.id && l.a.port === itf.port) || (l.b.deviceId === router.id && l.b.port === itf.port),
            );
            return (
              <tr key={itf.port}>
                <td>{itf.port}</td>
                <td>
                  <input
                    className="input mono input-tiny"
                    defaultValue={itf.ip}
                    onBlur={(e) => updateRouterInterface(router.id, itf.port, { ip: e.target.value })}
                  />
                  /
                  <input
                    className="input input-tiny"
                    type="number"
                    min={0}
                    max={32}
                    defaultValue={itf.prefixLen}
                    onBlur={(e) => updateRouterInterface(router.id, itf.port, { prefixLen: Number(e.target.value) })}
                  />
                </td>
                <td>
                  <input
                    className="input mono input-tiny"
                    defaultValue={itf.mac}
                    onBlur={(e) => updateRouterInterface(router.id, itf.port, { mac: e.target.value })}
                  />
                </td>
                <td>
                  {link ? (
                    <button className={`btn btn-small ${link.connected ? '' : 'btn-danger'}`} onClick={() => toggleLinkConnected(link.id)}>
                      {link.connected ? '通' : '断'}
                    </button>
                  ) : (
                    <span className="tag">空闲</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="hint">
        路由器各接口有独立二层地址，仅处理发给该接口地址的帧（其他忽略）。缓冲 {rt?.bufferUsed ?? 0}/{router.bufferCapacity}。
      </div>

      <div className="section-title">静态邻居映射（按出口给出下一跳 → 二层地址）</div>
      <NeighborEditor ownerId={router.id} portCount={router.portCount} neighbors={router.neighbors ?? []} />

      <RouteEditor router={router} />
    </div>
  );
}

function SwitchInspector({ sw }: { sw: SwitchConfig }) {
  const { updateSwitch, toggleLinkConnected } = useLab.getState();
  const project = useLab((s) => s.project);
  const rt = project.switchRuntime[sw.id];
  return (
    <div className="inspector-body">
      <Field label="交换机名">
        <input className="input" defaultValue={sw.name} onBlur={(e) => updateSwitch(sw.id, { name: e.target.value })} />
      </Field>
      <div className="field-row">
        <Field label="端口数">
          <input
            className="input"
            type="number"
            min={1}
            max={24}
            defaultValue={sw.portCount}
            onChange={(e) => updateSwitch(sw.id, { portCount: Number(e.target.value) })}
          />
        </Field>
        <Field label="总缓冲（副本数）">
          <input
            className="input"
            type="number"
            min={1}
            defaultValue={sw.bufferCapacity}
            onChange={(e) => updateSwitch(sw.id, { bufferCapacity: Number(e.target.value) })}
          />
        </Field>
      </div>
      <Field label={`学习寿命（ms）—— 随工程保存`}>
        <input
          className="input"
          type="number"
          min={1}
          defaultValue={sw.agingMs}
          onChange={(e) => updateSwitch(sw.id, { agingMs: Number(e.target.value) })}
        />
      </Field>
      <Field label="队列模型">
        <select
          className="select"
          value={sw.queueModel}
          onChange={(e) => updateSwitch(sw.id, { queueModel: e.target.value as SwitchConfig['queueModel'] })}
        >
          <option value="per-port">每出口 FIFO（可并发，无队头阻塞）</option>
          <option value="shared">共享 FIFO（单发送器，存在队头阻塞）</option>
        </select>
      </Field>

      <div className="section-title">MAC 学习表（{rt?.table.length ?? 0}）</div>
      <table className="mini-table">
        <thead>
          <tr><th>MAC</th><th>端口</th><th>学习时刻</th><th>老化时刻</th></tr>
        </thead>
        <tbody>
          {rt?.table.map((e) => (
            <tr key={e.mac}>
              <td className="mono">{e.mac}</td>
              <td>{e.port}</td>
              <td>{e.learnedAt}</td>
              <td>{e.learnedAt + sw.agingMs}</td>
            </tr>
          ))}
          {(!rt || rt.table.length === 0) && (
            <tr><td colSpan={4} className="empty">暂无学习项（只从实际到达的帧学习）</td></tr>
          )}
        </tbody>
      </table>

      <div className="section-title">
        端口与队列（缓冲 {rt?.bufferUsed ?? 0}/{sw.bufferCapacity}）
      </div>
      {Array.from({ length: sw.portCount }, (_, port) => {
        const link = project.links.find(
          (l) =>
            (l.a.deviceId === sw.id && l.a.port === port) ||
            (l.b.deviceId === sw.id && l.b.port === port),
        );
        const q = sw.queueModel === 'shared' ? rt?.sharedQueue.filter((qf) => qf.outPort === port) : rt?.portQueues[port];
        const tx = rt?.transmitting[port];
        return (
          <div key={port} className="port-row">
            <div className="port-row-head">
              <b>端口 {port}</b>
              {link ? (
                <>
                  <span className={link.connected ? 'tag tag-ok' : 'tag tag-bad'}>
                    {link.connected ? '已接通' : '已断开'}
                  </span>
                  <button className="btn btn-small" onClick={() => toggleLinkConnected(link.id)}>
                    {link.connected ? '拔线' : '重插'}
                  </button>
                </>
              ) : (
                <span className="tag">空闲</span>
              )}
              {tx && <span className="tag tag-busy">发送中→{tx.finishAt}ms</span>}
            </div>
            <div className="queue-row">
              {(q ?? []).map((qf) => (
                <span key={qf.copyId} className="queue-chip" title={`帧 #${qf.frame.frameNo}，预算 ${qf.frame.budget}`}>
                  #{qf.frame.frameNo}
                </span>
              ))}
              {(!q || q.length === 0) && !tx && <span className="empty">队列空</span>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function LinkInspector({ link }: { link: LinkConfig }) {
  const { updateLink, toggleLinkConnected } = useLab.getState();
  const project = useLab((s) => s.project);
  const da = project.devices.find((d) => d.id === link.a.deviceId);
  const db = project.devices.find((d) => d.id === link.b.deviceId);
  return (
    <div className="inspector-body">
      <div className="hint">
        全双工点对点链路：{da?.name}(端口{link.a.port}) ⇄ {db?.name}(端口{link.b.port})
      </div>
      <Field label="速率（字节/毫秒，正数）">
        <input
          className="input"
          type="number"
          min={0.0001}
          step="0.1"
          defaultValue={link.rateBytesPerMs}
          onChange={(e) => updateLink(link.id, { rateBytesPerMs: Number(e.target.value) })}
        />
      </Field>
      <Field label="传播延迟（非负整数毫秒）">
        <input
          className="input"
          type="number"
          min={0}
          step={1}
          defaultValue={link.propagationMs}
          onChange={(e) => updateLink(link.id, { propagationMs: Number(e.target.value) })}
        />
      </Field>
      <div className="hint">
        示例：10 字节载荷在当前链路上序列化耗时 = ceil(10 / {link.rateBytesPerMs}) ={' '}
        {serializationMs(10, link.rateBytesPerMs)}ms，另加传播 {link.propagationMs}ms。
        本模型忽略帧头序列化开销，完整帧到达才处理。
      </div>
      <button className="btn btn-block" onClick={() => toggleLinkConnected(link.id)}>
        {link.connected ? '拔线（在途帧丢弃，重插不复活）' : '重新接通（不复活旧帧）'}
      </button>
    </div>
  );
}

export function Inspector() {
  const selection = useLab((s) => s.selection);
  const project = useLab((s) => s.project);
  const device = selection?.type === 'device' ? project.devices.find((d) => d.id === selection.id) : undefined;
  const link = selection?.type === 'link' ? project.links.find((l) => l.id === selection.id) : undefined;

  return (
    <aside className="inspector">
      <div className="panel-title">检视器</div>
      {device?.kind === 'host' && <HostInspector host={device} />}
      {device?.kind === 'switch' && <SwitchInspector sw={device} />}
      {device?.kind === 'router' && <RouterInspector router={device} />}
      {link && <LinkInspector link={link} />}
      {!device && !link && (
        <div className="inspector-body">
          <div className="hint">
            点选画布中的主机、交换机、路由器或链路查看与编辑参数。接线时先用「接线」工具点第一个端口，再点第二个端口。
          </div>
          <div className="section-title">设备总览</div>
          {project.devices.filter((d) => d.kind === 'switch').map((d) => {
            const sw = d as SwitchConfig;
            const rt = project.switchRuntime[sw.id];
            return (
              <div key={sw.id} className="overview-card">
                <b>{sw.name}</b>
                <div>学习项 {rt?.table.length ?? 0} · 缓冲 {rt?.bufferUsed ?? 0}/{sw.bufferCapacity}</div>
                <div>{sw.queueModel === 'shared' ? '共享 FIFO（队头阻塞可见）' : '每出口 FIFO（端口并发）'}</div>
              </div>
            );
          })}
          {project.devices.filter((d) => d.kind === 'router').map((d) => {
            const r = d as RouterConfig;
            return (
              <div key={r.id} className="overview-card">
                <b>{r.name}</b>
                <div>接口 {r.interfaces.map((i) => `${i.ip}/${i.prefixLen}`).join(' · ')}</div>
                <div>路由 {r.routes.length} 条 · 邻居 {r.neighbors.length} 条</div>
              </div>
            );
          })}
          {project.devices.every((d) => d.kind === 'host') && <div className="empty">工程中还没有交换机或路由器</div>}
        </div>
      )}
    </aside>
  );
}
