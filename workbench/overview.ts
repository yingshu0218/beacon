import type { Device, ExecutionBoard, TaskListItem } from './api.ts';
import { byTime, clock, minute, planAction, planState, runningRows } from './execution-board.ts';
import { calendarDay, chevron, connections, escapeText, icon } from './secondary.ts';
import { attention } from './waiting.ts';

const heartbeatFormat = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'medium' });

export function browserStatus(device: Device) {
  const browser = device.presence?.browser;
  return browser ? { ready: '浏览器就绪', offline: '浏览器离线', unconfigured: '浏览器已检测到，Profile 未匹配' }[browser] : '浏览器状态未知';
}

export function renderCapabilities(device: Device) {
  const types = device.supported_task_types;
  if (!types?.length) return '—';
  return `<ul class="capability-list">${types.map(type =>
    `<li><span>${escapeText(type.id)} v${type.version}</span>
      <span data-ready="${type.ready}">${type.ready ? '就绪' : '待配置'}</span></li>`).join('')}</ul>`;
}

function fleet(rows: Device[]) {
  const online = rows.filter(row => row.status === 'online').length;
  const devices = rows.map(row => `<tr><th scope="row"><strong>${escapeText(row.name)}</strong>
    <span class="task-id">${escapeText(row.kinds.join(' · ').toUpperCase())}</span></th>
    <td data-label="连接状态"><span class="ec-st" data-s="${row.status}"><i></i>${row.status === 'online' ? '在线' : '离线'}</span></td>
    <td data-label="浏览器">${browserStatus(row)}</td>
    <td class="readout" data-label="执行中">${row.active_executions?.length ?? '—'}</td>
    <td class="readout" data-label="最近确认"><time datetime="${escapeText(row.last_heartbeat_at)}">${heartbeatFormat.format(new Date(row.last_heartbeat_at))}</time></td></tr>`).join('');
  return `<details data-result-panel="fleet" class="fleet-summary"><summary>${connections(rows)} ${icon('chevron-down')}</summary>
    <div class="fleet-data"><div class="op-title"><h2 id="fleet-title">执行器状态</h2><a href="#executors">管理执行器 ${chevron}</a></div>
    <p class="sub">已接入 <strong>${rows.length}</strong> 台 · 在线 <strong>${online}</strong> 台 · 离线 <strong>${rows.length - online}</strong> 台</p>
    <div class="panel">${devices ? `<div class="task-table"><table class="tbl stack-table" aria-labelledby="fleet-title"><thead><tr>
      <th>执行器</th><th>连接状态</th><th>浏览器</th><th>执行中</th><th>最近确认</th></tr></thead><tbody>${devices}</tbody></table></div>`
    : '<div class="empty"><div class="t">等待第一台执行器接入</div><div class="h">在本机 DSH 启用 Beacon MCP 连接后，这里会显示设备状态。</div></div>'}</div></div></details>`;
}

export function renderOverview(rows: Device[] | undefined, now: Date, board: ExecutionBoard = { running: [], planned: [] }, waiting: TaskListItem[] = []) {
  const pending = byTime(board.planned.filter(item => item.status === 'pending'));
  const upcoming = pending.filter(item => item.planned_at && +new Date(item.planned_at) >= +now);
  const plans = (upcoming.length ? upcoming : pending).slice(0, 2).map(item =>
    `<a class="upcoming-row" href="#tasks/${encodeURIComponent(item.id)}">${clock(item.planned_at)}
    <strong>${escapeText(item.task_name)}</strong><span>${escapeText(item.executor_name ?? '未指定执行器')}</span>
    <span>${icon('clock')}${planState(item, now)}</span></a>`).join('');
  return `<section class="page operations today"><header class="op-head"><div class="op-date"><h1>今日</h1>${calendarDay(now)}</div>
    ${planAction}</header><div class="today-meta"><span>${minute(now)} 更新</span>
      ${rows ? fleet(rows) : '设备状态未知'}</div>
    ${attention(waiting, board.planned, now)}
    <section class="op-group"><div class="op-title"><h2><i></i>正在执行 <span>${board.running.length}</span></h2>
      ${board.running.length > 2 ? `<a href="#execution-board">查看全部 ${chevron}</a>` : ''}</div>
      ${runningRows(board.running.slice(0, 2), now)}</section>
    <section class="op-group"><div class="op-title"><h2>今日计划 <span>${board.planned.length}</span></h2>
      <a href="#execution-board">全部计划 ${chevron}</a></div>
      ${plans || `<p class="op-empty">${board.planned.length ? '今天没有待领取的计划' : '今天还没有计划'} · <a href="#execution-board/plan">编排日程</a></p>`}</section></section>`;
}
