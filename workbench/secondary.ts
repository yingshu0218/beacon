import type { Device } from './api.ts';

export function connectionLabel(signedIn: boolean, devicesReady: boolean, deviceError: boolean, taskError: boolean) {
  if (!signedIn) return '待登录';
  if (deviceError) return '连接异常';
  if (taskError) return '刷新失败';
  return devicesReady ? '已连接' : '读取中';
}

export function workspaceRoute(route: string) {
  const [section, param] = route.split('/');
  if (section === 'tasks' && param?.startsWith('task_')) return section;
  if (section === 'waiting' || section === 'employees' || section === 'projects') return section;
  return route || 'overview';
}

export const calendarDay = (now: Date) => `${now.getMonth() + 1}月${now.getDate()}日 周${'日一二三四五六'[now.getDay()]}`;
export function connections(devices?: Device[]) {
  if (!devices) return '设备状态未知';
  const online = devices.filter(row => row.status === 'online').length;
  return `${online} 台在线，${devices.length - online} 台离线`;
}

export type Breadcrumb = { label: string; href?: string };

export const escapeText = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export const icon = (name: string) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;

export const chevron = '<svg class="secondary-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg>';

export function breadcrumbs(ancestors: Breadcrumb[], current: string) {
  const links = ancestors.map(({ label, href }) => `<li>${href ? `<a href="${escapeText(href)}">${escapeText(label)}</a>` : escapeText(label)}${chevron}</li>`);
  return `<nav class="breadcrumbs" aria-label="页面路径"><ol>${links.join('')}<li aria-current="page">${escapeText(current)}</li></ol></nav>`;
}
