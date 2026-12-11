import type { Device } from './api.ts';

const escapeText = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full' });
const heartbeatFormat = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'medium' });
const monitor = '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8m-4-4v4"/>';
const box = '<path d="M12 2.8 21 7.7v8.6l-9 4.9-9-4.9V7.7l9-4.9Z M3 7.7l9 5 9-5m-9 5v8.5"/>';

export function browserStatus(device: Device) {
  const browser = device.presence?.browser;
  return browser ? { ready: '浏览器就绪', offline: '浏览器离线', unconfigured: '浏览器待配置' }[browser] : '浏览器状态未知';
}

export function renderOverview(rows: Device[], now: Date) {
  const online = rows.filter(row => row.status === 'online').length;
  const metrics = [
    { key: 'total', label: '已接入', count: rows.length, icon: box },
    { key: 'online', label: '在线', count: online, icon: monitor },
    { key: 'offline', label: '离线', count: rows.length - online, icon: monitor },
  ];
  const cards = metrics.map(({ key, label, count, icon }) => `<div class="fleet-metric" data-tone="${key}">
    <dt>${label}<svg viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">${icon}</svg></dt>
    <dd><strong>${count}</strong><span>台</span></dd></div>`).join('');
  const devices = rows.map(row => `<tr><th scope="row"><strong>${escapeText(row.name)}</strong>
    <span class="task-id">${escapeText(row.kinds.join(' · ').toUpperCase())}</span></th>
    <td data-label="连接状态"><span class="ec-st" data-s="${row.status}"><i></i>${row.status === 'online' ? '在线' : '离线'}</span></td>
    <td data-label="浏览器">${browserStatus(row)}</td>
    <td class="readout" data-label="执行中">${row.active_executions?.length ?? '—'}</td>
    <td class="readout" data-label="最近确认"><time datetime="${escapeText(row.last_heartbeat_at)}">${heartbeatFormat.format(new Date(row.last_heartbeat_at))}</time></td></tr>`).join('');
  return `<section class="page overview"><header class="page-head"><div><h1>总览</h1><p class="sub">${dateFormat.format(now)}</p></div>
    <div class="right"><a class="btn primary" href="#execution-board">任务执行看板</a></div></header>
    <dl class="panel fleet-metrics" aria-label="执行器统计">${cards}</dl>
    <section aria-labelledby="fleet-title"><div class="section-title"><h2 id="fleet-title">执行器状态</h2><a href="#employees">查看 AI 员工
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg></a></div>
    <div class="panel">${devices ? `<div class="task-table"><table class="tbl stack-table" aria-labelledby="fleet-title"><thead><tr>
      <th>执行器</th><th>连接状态</th><th>浏览器</th><th>执行中</th><th>最近确认</th></tr></thead><tbody>${devices}</tbody></table></div>`
    : '<div class="empty"><div class="t">等待第一台执行器接入</div><div class="h">在本机 DSH 启用 Beacon MCP 连接后，这里会显示设备状态。</div></div>'}</div></section></section>`;
}
