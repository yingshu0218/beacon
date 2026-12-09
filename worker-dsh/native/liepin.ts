import type { Claim, Completion } from '../../task-center/model.ts';
import { executorFailure, authFailure, lostLease } from './errors.ts';
import type { BeaconModule } from './registry.ts';
import type { Browser, BrowserPage, NativeCenter, Observation } from './runner.ts';

const origin = /^https:\/\/(?:h|lpt)\.liepin\.com$/;
const workflow = [
  { id: 'open_profile', label: '准备执行环境', description: '打开执行器本机的 Ego Profile' },
  { id: 'open_site', label: '打开猎聘招聘端', description: '进入执行器所配置的招聘工作台' },
  { id: 'check_access', label: '核对登录与职位管理', description: '检查登录状态和可见的职位管理入口' },
  { id: 'return_evidence', label: '回传截图与结果', description: '保存当前页面的核对证据并记录业务完成量' },
] as const;
type Step = typeof workflow[number]['id'];

export const defaultLiepinEntry = 'https://h.liepin.com/job/showlistpage';

export function liepinEntry(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url && origin.test(url.origin) && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
}

function destination(task: Claim, defaultProfile?: string, localEntry?: string) {
  const params = task.params as { entry_url?: string; ego_profile_id?: string };
  const local = task.definition.executor_configured;
  const url = liepinEntry(local ? localEntry : params?.entry_url);
  const version = task.task_type_version;
  const knownWorkflow = version === 3 || ((version === 1 || version === 2)
    && task.definition.workflow?.map(step => step.id).join(',') === workflow.map(step => step.id).join(','));
  if (task.task_type_id !== 'liepin_access_check' || task.site.id !== 'liepin' || !url || (local && !defaultProfile) || !knownWorkflow) {
    return null;
  }
  return { url, profile: local ? defaultProfile : params.ego_profile_id };
}

export async function runLiepinCheck(task: Claim, browser: Browser, center: NativeCenter, signal: AbortSignal,
  defaultProfile?: string, availableProfiles?: string[], localEntry?: string): Promise<Completion> {
  const target = destination(task, defaultProfile, localEntry);
  if (!target) return { outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message: 'DSH 无法执行此版本的猎聘通核对', retryable: false } };
  let page: BrowserPage | undefined;
  let current: Step | undefined;
  async function begin(step_id: Step, summary: string) {
    signal.throwIfAborted();
    await center.step(task, { step_id, status: 'running', summary,
      ...(task.task_type_version === 3 && step_id === workflow[0].id ? { workflow: [...workflow] } : {}) }, signal);
    current = step_id;
    signal.throwIfAborted();
  }
  async function end(status: 'completed' | 'waiting_human' | 'failed', summary: string) {
    signal.throwIfAborted();
    await center.step(task, { step_id: current!, status, summary }, signal);
    current = undefined;
  }
  try {
    await begin('open_profile', '正在打开 Ego Profile');
    const profiles = availableProfiles ?? (target.profile ? [target.profile] : await browser.profiles(signal));
    const profile = target.profile ?? defaultProfile ?? (profiles.length === 1 ? profiles[0] : undefined);
    if (!profile || !profiles.includes(profile)) {
      const message = 'Ego Profile 不可用或未指定';
      await end('failed', message);
      return { outcome: 'failed', error: { code: 'EXECUTOR_ERROR', message, retryable: false } };
    }
    page = await browser.open(profile, task.claim_id, signal);
    await end('completed', '已在指定 Profile 打开任务页面');

    await begin('open_site', '正在打开猎聘通入口');
    await page.navigate(target.url, signal);
    await end('completed', '猎聘通入口已打开');

    await begin('check_access', '正在核对登录状态与岗位管理入口');
    const observed = await page.observe(signal);
    if (observed.status === 'waiting_human') {
      await end('waiting_human', observed.reason === 'CAPTCHA' ? '页面要求安全验证' : '猎聘通登录已失效');
      return { outcome: 'waiting_human', wait_reason: observed.reason };
    }
    if (observed.status === 'changed') {
      const message = '页面未显示可确认的招聘工作台岗位管理入口';
      await end('failed', message);
      return { outcome: 'failed', error: { code: 'PAGE_CHANGED', message, retryable: false } };
    }
    await end('completed', '已确认登录及' + observed.management_entry + '入口');
    const unit = task.definition.completion_unit;
    if (unit) await center.progress(task, 1, signal);

    await begin('return_evidence', '正在截取核对页面并上传证据');
    const bytes = await page.capture(signal);
    const screenshot_artifact_id = await center.artifact(task, 'return_evidence', bytes, signal);
    const result = { logged_in: true, management_entry: observed.management_entry, page_url: observed.page_url, screenshot_artifact_id,
      ...(unit ? { completed_count: 1, completed_unit: unit } : {}) };
    await end('completed', '截图已保存，核对结果已生成');
    return { outcome: 'succeeded', result };
  } catch (error) {
    if (signal.aborted || lostLease(error) || authFailure(error)) throw error;
    const message = '本次猎聘通核对遇到浏览器或证据传输异常';
    if (current) await end('failed', message);
    return executorFailure(message);
  } finally {
    await page?.close().catch(() => {});
  }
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

/**
 * 猎聘职位管理只读核对。v1 沿用锁定的输入与账号绑定；v2、v3 从本机配置读取
 * 浏览器入口和 Ego Profile，因此需要本机具备可用的 Profile 或账号绑定才算就绪。
 */
export const liepinModule: BeaconModule = {
  id: 'liepin_access_check',
  versions: [1, 2, 3],
  session: {
    toolName: 'beacon_verify_liepin',
    toolDescription: '执行本会话已经领取的猎聘职位管理只读核对。调用一次。',
    instruction: taskId => `执行已领取的 Beacon 任务 ${taskId}。立即调用 beacon_verify_liepin 一次，`
      + '按工具返回的真实核对结果用中文简短汇报。',
  },
  ready(version, context) {
    if (version === 1) return true;
    return Boolean((context.defaultProfile && liepinEntry(context.entryUrl)) || context.accounts.length);
  },
  run({ task, browser, center, signal, profiles, profile, defaultProfile, entryUrl }) {
    return runLiepinCheck(task, browser, center, signal, profile ?? defaultProfile, [...profiles], entryUrl);
  },
};
