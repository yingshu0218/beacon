/* 猎聘相关的两个纯工具：入口 URL 校验、页面状态观察。
 *
 * 「猎聘职位管理核对」那个任务模块 2026-12-10 下线了——岗位上架、简历筛选、
 * 聊天跟进都自带验证码/登录检测，单独留一个只读核对没有实际用途。
 * 这里剩下的两个函数仍被 index.ts（账号入口校验）和 ego.ts（页面观察）使用。
 */
import type { Observation } from './runner.ts';

const origin = /^https:\/\/(?:h|lpt)\.liepin\.com$/;
export const defaultLiepinEntry = 'https://h.liepin.com/job/showlistpage';

export function liepinEntry(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url && origin.test(url.origin) && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
}

// Runs inside the browser. No page data beyond the observed status, navigation label and URL is returned.
export function observeLiepinPage(): Observation | null {
  const visible = (el: Element) => Boolean(el.getClientRects().length) && getComputedStyle(el).visibility === 'visible';
  const shown = (selector: string) => Array.from(document.querySelectorAll(selector)).some(visible);
  if (!document.body) return null;
  const text = document.body.innerText;
  if (shown('iframe[title*="captcha" i], iframe[title*="安全验证"], .geetest_panel, #captchaFrame, [role="dialog"][class*="captcha" i]')
      || /滑动完成验证|请完成安全验证|请完成下方验证|请先进行安全验证|请进行人机验证|访问安全验证/.test(text)) {
    return { status: 'waiting_human', reason: 'CAPTCHA' };
  }
  const liepin = location.hostname === 'liepin.com' || location.hostname.endsWith('.liepin.com');
  if (liepin && (/登录已失效|请重新登录|登录状态已过期/.test(text)
      || (/^\/(?:login|passport)(?:\/|$)/i.test(location.pathname) && /登录|扫码/.test(text))
      || shown('input[type="password"], input[autocomplete="one-time-code"]'))) {
    return { status: 'waiting_human', reason: 'LOGIN_EXPIRED' };
  }
  if (!/^https:\/\/(?:h|lpt)\.liepin\.com$/.test(location.origin)) return null;
  const labels = new Set(['岗位管理', '职位管理', '管理职位', '我的职位', '招聘职位']);
  for (const el of document.querySelectorAll('a, button, [role="menuitem"], [role="link"], span, li, h1, h2')) {
    const label = (el.textContent ?? '').replace(/\s/g, '');
    if (labels.has(label) && visible(el)) {
      return { status: 'ready', page_url: location.origin + location.pathname, management_entry: label };
    }
  }
  return null;
}
