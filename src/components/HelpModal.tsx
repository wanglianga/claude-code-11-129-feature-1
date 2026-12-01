import { SCENARIOS } from '../sim/presets';

/** 实验说明：二层/三层模型约定、路由查找、静态邻居与验证步骤 */
export function HelpModal({ onClose }: { onClose: () => void }) {
  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>实验说明与验证指南</h2>
          <button className="btn btn-small" onClick={onClose}>关闭</button>
        </div>
        <div className="modal-body">
          <section>
            <h3>模型边界</h3>
            <p>
              本实验台完全使用内存中的<strong>虚构教学帧</strong>，不读取也不发送任何真实网卡流量。
              每台主机拥有唯一 48 位十六进制 MAC；帧可承载一个教学精简版 IPv4 报文头（源/目的地址与 TTL）。
              不实现 ARP、ICMP 或其他扩展协议。
            </p>
          </section>
          <section>
            <h3>二层转发规则</h3>
            <ul>
              <li>交换机收到<strong>完整帧</strong>后先学习源地址所在入口，再做转发决策。</li>
              <li>目的已知：仅转发到对应端口；目的未知或广播：复制到所有<strong>其他已连接</strong>端口。</li>
              <li>学习项按最后一次收到该源的模拟时刻老化；地址移动覆盖旧端口；不会从未实际到达的未来帧预学习。</li>
              <li>同刻顺序：先处理发送完成与学习项到期，再按「帧号 → 设备号 → 端口号」处理到达，最后启动可发送队列。</li>
            </ul>
          </section>
          <section>
            <h3>教学路由器与 IPv4 转发</h3>
            <ul>
              <li>路由器各接口拥有<strong>独立 IPv4 地址与独立二层地址</strong>；仅处理外层目的二层地址等于该入口接口的帧，其余忽略。</li>
              <li>路由项含：规范化网络前缀（<strong>主机位必须为零</strong>）、前缀长度、出口、下一跳或直连标记、唯一序号。</li>
              <li>匹配次序：<strong>最长前缀 → 较小管理优先数 → 较小序号</strong>；只按 32 位地址做位比较，绝不把地址字符串包含关系当匹配。</li>
              <li>查找实现为<strong>逐条前缀比较</strong>（线性扫描）：改动直接，而且每次探测都能把每条候选的命中/未命中列进日志，便于向学习者解释“为什么选这条出口”。</li>
              <li><strong>报文目的 IP 始终保持原值</strong>；下一跳只决定这一跳外层帧的目的二层地址。直连路由则映射最终目的 IP。</li>
              <li>不实现地址解析协议：出口上没有对应 IP 的<strong>静态邻居映射</strong>时明确丢弃，不改走次优路由。</li>
              <li>命中路由的出口断开时同样明确丢弃，不改走次优路由。</li>
              <li>每次转发前检查剩余跳数：值 ≤1 即丢弃；否则减 1 再封帧。二层交换机不修改 TTL。</li>
              <li>修改路由只影响<strong>后续到达该路由器</strong>的报文；已在链路上的帧保持原封装。</li>
            </ul>
          </section>
          <section>
            <h3>主机发帧</h3>
            <ul>
              <li>主机先判断目的是否与本机同网段：同网段用目的 IP 的邻居映射，否则用<strong>默认网关</strong>的邻居映射，解析出这一跳外层帧目的地址。</li>
              <li>无邻居映射即无法发帧：明确提示丢弃，不猜测、不改走其他路径。</li>
            </ul>
          </section>
          <section>
            <h3>链路时序</h3>
            <ul>
              <li>全双工链路，每个方向独立计时：占用整数毫秒 = ⌈载荷字节数 ÷ 每毫秒速率⌉，另加整数毫秒传播延迟；完整帧到达后才处理。</li>
            </ul>
          </section>
          <section>
            <h3>队列与缓冲（开发者选择的模型，可在交换机检视器切换对照）</h3>
            <ul>
              <li><strong>每出口 FIFO（默认）</strong>：各出口独立队列、可并发发送；洪泛副本在入队前原子计入总缓冲。</li>
              <li><strong>共享 FIFO</strong>：整台交换机一个队列、一个发送器，队头是忙出口时会挡住后续帧（队头阻塞）。路由器固定每出口 FIFO。</li>
              <li>洪泛全部副本装不下时<strong>整帧丢弃</strong>，不部分入队；副本开始发送即释放缓冲。</li>
            </ul>
          </section>
          <section>
            <h3>拔线 / 暂停 / 恢复</h3>
            <ul>
              <li>拔线后该链路上的在途帧与目标端口排队副本立即丢弃；重插不复活任何旧帧。</li>
              <li>暂停与刷新不会丢失现场：队列、学习表、路由表、邻居映射、模拟时钟与事件序号随工程整体保存在 IndexedDB。</li>
            </ul>
          </section>
          <section>
            <h3>必验场景（顶部下拉载入，日志均由实际模拟生成）</h3>
            <ol className="scenario-list">
              {SCENARIOS.map((s) => (
                <li key={s.id}>
                  <b>{s.title}</b>
                  <p>{s.description}</p>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </div>
    </div>
  );
}
