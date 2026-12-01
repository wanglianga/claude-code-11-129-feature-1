// 端到端冒烟：真实浏览器中驱动 React UI，验证发帧、模拟、日志与 IndexedDB 恢复。
// 运行：npm run smoke（需先启动 vite dev，或脚本内部自行处理）
import { chromium } from 'playwright';

const BASE = process.env.SMOKE_URL || 'http://localhost:8099';
const errors = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const page = await chromium.launch({ headless: true }).then((b) => b.newPage({ baseURL: BASE }));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
});
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

await page.goto('/');
await page.waitForFunction(() => window.__lab !== undefined);

const getState = () => page.evaluate(() => window.__lab.getState());
const action = (name, ...args) => page.evaluate(([n, a]) => window.__lab.getState()[n](...a), [name, args]);
const scenarioSelect = () => page.locator('.toolbar select').first();

async function loadScenario(id) {
  await scenarioSelect().selectOption(id);
  await sleep(100);
}
async function selectDevice(id) {
  await action('setSelection', { type: 'device', id });
}
async function sendFromHost(hostId, dst, bytes = 10, budget = 8) {
  await selectDevice(hostId);
  await page.locator('input[name="dst"]').fill(dst);
  await page.locator('input[name="bytes"]').fill(String(bytes));
  await page.locator('input[name="budget"]').fill(String(budget));
  await page.getByRole('button', { name: '发送帧' }).click();
  await sleep(50);
}
async function runIdle() {
  await page.getByRole('button', { name: /跑到静止/ }).click();
  await sleep(200);
}
const host = (s, name) => s.project.devices.find((d) => d.kind === 'host' && d.name === name);
const sw = (s, name) => s.project.devices.find((d) => d.kind === 'switch' && d.name === name);
const kinds = (s) => s.project.logs.map((l) => l.kind);
const recv = (s, id) => s.project.hostRuntime[id].received.length;

// ---------- 场景① 首次未知洪泛（走 UI 发帧表单） ----------
await loadScenario('flood');
let s = await getState();
const h1 = host(s, 'H1'), h2 = host(s, 'H2'), h3 = host(s, 'H3');
await sendFromHost(h1.id, h2.mac);
// 单步几次，确认 SVG 在途帧出现
await page.getByRole('button', { name: /单步/ }).click();
await sleep(80);
const inflightCount = await page.locator('.inflight').count();
if (!(inflightCount >= 1)) throw new Error('单步后画布未出现 SVG 在途帧');
await runIdle();
s = await getState();
if (recv(s, h2.id) !== 1 || recv(s, h3.id) !== 1) throw new Error('场景①：洪泛交付数量不对');
if (!kinds(s).includes('flood') || !kinds(s).includes('learn')) throw new Error('场景①：缺少 flood/learn 日志');
if (s.project.switchRuntime[sw(s, 'SW1').id].table.length !== 1) throw new Error('场景①：学习表应为 1 项');
if (await page.locator('.log-row').count() < 3) throw new Error('场景①：日志表未渲染实际事件');

// ---------- 场景② 学习后单播 ----------
await sendFromHost(h2.id, h1.mac);
await runIdle();
s = await getState();
if (!kinds(s).includes('unicast')) throw new Error('场景②：缺少 unicast 日志');
if (recv(s, h3.id) !== 1) throw new Error('场景②：单播不应再送达 H3');

// ---------- 场景③ 老化再洪泛 ----------
await loadScenario('aging');
s = await getState();
const a1 = host(s, 'H1'), a2 = host(s, 'H2'), a3 = host(s, 'H3');
const swA = sw(s, 'SW1');
await sendFromHost(a1.id, a2.mac);
await runIdle();
s = await getState();
if (s.project.switchRuntime[swA.id].table.length !== 1) throw new Error('场景③：首帧后应有学习项');
await action('runUntil', s.project.now + 30);
s = await getState();
if (!kinds(s).includes('age')) throw new Error('场景③：缺少老化事件');
if (s.project.switchRuntime[swA.id].table.length !== 0) throw new Error('场景③：老化后学习表应清空');
await selectDevice(a1.id);
await sendFromHost(a1.id, a2.mac);
await runIdle();
s = await getState();
if (kinds(s).filter((k) => k === 'flood').length !== 2) throw new Error('场景③：老化后应再次洪泛');
if (recv(s, a3.id) !== 2) throw new Error('场景③：H3 应收到两次洪泛');

// ---------- 场景④ 地址换口 ----------
await loadScenario('move');
s = await getState();
const m1 = host(s, 'H1'), m2 = host(s, 'H2'), swM = sw(s, 'SW1');
await sendFromHost(m1.id, m2.mac);
await runIdle();
const oldLink = s.project.links.find((l) => l.a.deviceId === m1.id || l.b.deviceId === m1.id);
await action('toggleLinkConnected', oldLink.id);
await action('removeLinkById', oldLink.id);
await action('clickPort', m1.id, 0);
await action('clickPort', swM.id, 3);
await sendFromHost(m1.id, m2.mac);
await runIdle();
s = await getState();
if (!kinds(s).includes('move')) throw new Error('场景④：缺少地址移动事件');
const entry = s.project.switchRuntime[swM.id].table.find((e) => e.mac === m1.mac);
if (entry.port !== 3) throw new Error('场景④：学习项应覆盖到端口 3');

// ---------- 场景⑤ 缓冲不足 ----------
await loadScenario('buffer');
s = await getState();
const b1 = host(s, 'H1');
await sendFromHost(b1.id, 'ff:ff:ff:ff:ff:ff');
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-buffer')) throw new Error('场景⑤：缺少缓冲不足整帧丢弃');
if (s.project.switchRuntime[sw(s, 'SW1').id].bufferUsed !== 0) throw new Error('场景⑤：丢弃后缓冲应归零');

// ---------- 场景⑥ 环路预算停止 ----------
await loadScenario('loop');
s = await getState();
const l1 = host(s, 'H1');
await sendFromHost(l1.id, '02:00:00:00:00:99', 10, 5);
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-budget')) throw new Error('场景⑥：缺少预算耗尽丢弃');
const idle = await page.evaluate(() => {
  const st = window.__lab.getState();
  return st.project.inFlight.length === 0 &&
    Object.values(st.project.switchRuntime).every((rt) =>
      rt.sharedQueue.length === 0 && rt.portQueues.every((q) => q.length === 0) &&
      rt.transmitting.every((t) => t === null));
});
if (!idle) throw new Error('场景⑥：环路未在预算耗尽后静止');

// ---------- 队头阻塞对照（经 store 切换两种队列模型） ----------
async function holExperiment(model) {
  await loadScenario('hol');
  s = await getState();
  const swH = sw(s, 'SW1');
  await action('updateSwitch', swH.id, { queueModel: model });
  const sender = host(s, 'Sender'), slow = host(s, 'Hslow'), fast = host(s, 'Hfast');
  await action('sendFrame', slow.id, sender.mac, 10, 8);
  await action('runIdle');
  await action('sendFrame', fast.id, sender.mac, 10, 8);
  await action('runIdle');
  await action('sendFrame', sender.id, slow.mac, 100, 8);
  await action('sendFrame', sender.id, slow.mac, 100, 8);
  await action('sendFrame', sender.id, fast.mac, 100, 8);
  await action('runIdle');
  s = await getState();
  const at = (name) => s.project.hostRuntime[host(s, name).id].received.filter((r) => r.frame.payloadBytes === 100)[0].at;
  return { fast: at('Hfast'), slow: at('Hslow') };
}
const perPort = await holExperiment('per-port');
if (!(perPort.fast < perPort.slow)) throw new Error('队头阻塞：每出口 FIFO 应让快出口先走');
const shared = await holExperiment('shared');
if (!(shared.fast > shared.slow)) throw new Error('队头阻塞：共享 FIFO 应挡住快出口');

// ---------- 拔线：在途帧丢弃、重插不复活 ----------
await loadScenario('flood');
s = await getState();
const f1 = host(s, 'H1'), f2 = host(s, 'H2');
await selectDevice(f1.id);
await sendFromHost(f1.id, f2.mac, 100, 8);
const link = s.project.links.find((l) => l.a.deviceId === f1.id || l.b.deviceId === f1.id);
await action('toggleLinkConnected', link.id);
await runIdle();
s = await getState();
if (recv(s, f2.id) !== 0) throw new Error('拔线：在途帧应被丢弃');
await action('toggleLinkConnected', link.id);
await runIdle();
s = await getState();
if (recv(s, f2.id) !== 0) throw new Error('拔线：重插不应复活旧帧');

// ---------- 路由场景：最长前缀 / 删除回退 / 同长优先 / 缺邻居 / TTL / 删树叶祖先保留 ----------
const router = (s, name) => s.project.devices.find((d) => d.kind === 'router' && d.name === name);

async function sendProbeUI(hostId, dstIp, ttl = 8, bytes = 10, budget = 32) {
  await selectDevice(hostId);
  await page.locator('input[name="dstIp"]').fill(dstIp);
  await page.locator('input[name="probeBytes"]').fill(String(bytes));
  await page.locator('input[name="ttl"]').fill(String(ttl));
  await page.locator('input[name="probeBudget"]').fill(String(budget));
  await page.getByRole('button', { name: '发送探测' }).click();
  await sleep(50);
}
const lastRouteDetail = (s) => {
  const rs = s.project.logs.filter((l) => l.kind === 'route');
  return rs.length ? rs[rs.length - 1].detail : '';
};

await loadScenario('routing');
s = await getState();
const sHost = host(s, 'S');
await sendProbeUI(sHost.id, '10.2.3.9');
await runIdle();
s = await getState();
if (!lastRouteDetail(s).includes('10.2.3.0/24')) throw new Error('路由：首探应命中 /24');
// 通过 UI 删除 /24 树叶，再探测：落回 /16
let r1 = router(s, 'R1');
let leaf = r1.routes.find((r) => r.network === '10.2.3.0' && r.prefixLen === 24);
await action('removeRouteEntry', r1.id, leaf.id);
await sendProbeUI(sHost.id, '10.2.3.9');
await runIdle();
s = await getState();
if (!lastRouteDetail(s).includes('10.2.0.0/16')) throw new Error('路由：删 /24 后应落回 /16');
// 再删 /16：落回 /0
r1 = router(s, 'R1');
const mid = r1.routes.find((r) => r.prefixLen === 16);
await action('removeRouteEntry', r1.id, mid.id);
await sendProbeUI(sHost.id, '10.2.3.9');
await runIdle();
s = await getState();
if (!lastRouteDetail(s).includes('0.0.0.0/0')) throw new Error('路由：删 /16 后应落回 /0');
// 日志探测过程与命中/未命中文本确实渲染到日志表
if ((await page.locator('.log-row').count()) < 5) throw new Error('路由：日志表未渲染');

// 同长优先
await loadScenario('same-length');
s = await getState();
await sendProbeUI(host(s, 'S').id, '10.2.3.9');
await runIdle();
s = await getState();
if (!lastRouteDetail(s).includes('出口 0')) throw new Error('同长优先：管理优先数更小的出口0 应胜出');

// 缺邻居明确丢弃
await loadScenario('no-neighbor');
s = await getState();
await sendProbeUI(host(s, 'S').id, '10.2.3.9');
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-no-neighbor')) throw new Error('缺邻居：应明确丢弃');

// TTL 耗尽
await loadScenario('ttl');
s = await getState();
await sendProbeUI(host(s, 'S').id, '10.2.3.9', 1);
await runIdle();
s = await getState();
if (!kinds(s).includes('drop-ttl')) throw new Error('TTL：TTL=1 应在路由器处丢弃');

// 删树叶祖先保留
await loadScenario('leaf-delete');
s = await getState();
r1 = router(s, 'R1');
if (r1.routes.some((r) => r.prefixLen === 24)) throw new Error('删树叶：/24 应已删除');
if (!r1.routes.some((r) => r.prefixLen === 16) || !r1.routes.some((r) => r.prefixLen === 0))
  throw new Error('删树叶：祖先 /16 与 /0 应保留');

// ---------- IndexedDB 工程恢复 ----------
// 用路由场景验证：自动保存/刷新恢复后，路由表、邻居映射与接口地址都还在（存档恢复）
await loadScenario('routing');
s = await getState();
await sendProbeUI(host(s, 'S').id, '10.2.3.9');
await runIdle();
await sleep(600); // 等待自动写入 IndexedDB
const before = await getState();
const routesBefore = JSON.stringify(router(before, 'R1').routes.map((r) => `${r.network}/${r.prefixLen}@${r.egressPort}`));
const neighborsBefore = JSON.stringify(router(before, 'R1').neighbors.map((n) => `${n.port}:${n.ip}`));
const snapshot = { now: before.project.now, logs: before.project.logs.length, seq: before.project.nextEventSeq };
await page.reload();
await page.waitForFunction(() => window.__lab !== undefined);
await sleep(300);
const after = await getState();
if (after.project.now !== snapshot.now || after.project.logs.length !== snapshot.logs || after.project.nextEventSeq !== snapshot.seq) {
  throw new Error('IndexedDB 恢复后时钟/日志/事件序号不一致');
}
if (JSON.stringify(router(after, 'R1').routes.map((r) => `${r.network}/${r.prefixLen}@${r.egressPort}`)) !== routesBefore) {
  throw new Error('存档恢复后路由表不一致');
}
if (JSON.stringify(router(after, 'R1').neighbors.map((n) => `${n.port}:${n.ip}`)) !== neighborsBefore) {
  throw new Error('存档恢复后邻居映射不一致');
}

if (errors.length) throw new Error('浏览器控制台错误：\n' + errors.join('\n'));
console.log('SMOKE OK：二层六场景 + 队头阻塞对照 + 路由（最长前缀/删除回退/同长优先/缺邻居/TTL/删树叶） + 拔线 + IndexedDB 恢复全部通过，无控制台错误');
await page.context().browser().close();
