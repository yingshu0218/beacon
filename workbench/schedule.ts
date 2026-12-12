import { ApiFailure, createTask, dispatchSchedule, loadExecutionBoard, loadProjects, saveScheduleTime,
  type AssignedTaskInput, type BoardItem, type CatalogType, type Device, type ExecutionBoard, type Project, type TaskCatalog } from './api.ts';
import { readSchedule, renderScheduleReview, renderTaskPool, scheduleConflicts, scheduleTime, validateSchedule } from './execution-board.ts';
import { escapeText as esc } from './secondary.ts';

const minutes = (d: Date) => d.getHours() * 60 + d.getMinutes();
const two = (n: number) => String(n).padStart(2, '0');
const label = (n: number) => two(Math.floor(n / 60)) + ':' + two(n % 60);
const message = (error: unknown) => error instanceof Error ? error.message : '暂时无法访问任务中心。';
type Chip = CatalogType | BoardItem;

export function restoredTime(day: Date, saved: string | null) {
  if (!saved) return '';
  const date = new Date(saved);
  return date.toDateString() === day.toDateString() ? label(minutes(date)) : '';
}

export function dropTime(offset: number, height: number) {
  if (!(height > 0 && offset >= 0 && offset < height)) return;
  return label(Math.min(1435, Math.round(offset / height * 288) * 5));
}

export function canPlace(chip: Chip, device: Device) {
  if ('task_name' in chip) {
    return chip.status === 'pending' && chip.dispatch_mode === 'enqueue' && chip.target_executor_id === device.id;
  }
  return !!chip.executor_configured && !chip.draft && device.kinds.includes(chip.executor_kind) &&
    !!device.supported_task_types?.some(s => s.id === chip.id && s.version === chip.version && s.ready);
}

// A label marks a start time only. Share width within each overlapping group.
export function arrangeLabels(times: number[], gap: number) {
  const positions = times.map(() => ({ column: 0, columns: 1 }));
  const sorted = times.map((time, index) => ({ time, index })).sort((a, b) => a.time - b.time);
  let group = 0;
  let ends: number[] = [];
  function finish(until: number) {
    for (; group < until; group++) positions[sorted[group]!.index]!.columns = ends.length;
    ends = [];
  }
  sorted.forEach(({ time, index }, i) => {
    if (i && time >= sorted[i-1]!.time + gap) finish(i);
    const free = ends.findIndex(end => end <= time);
    const column = free < 0 ? ends.length : free;
    ends[column] = time + gap;
    positions[index]!.column = column;
  });
  finish(sorted.length);
  return positions;
}

function layoutLane(lane: HTMLElement) {
  const cards = [...lane.querySelectorAll<HTMLElement>('.time-chip')];
  const starts = cards.map(card => minutes(new Date(card.querySelector('time')!.dateTime)));
  const layout = arrangeLabels(starts, 30);
  let columns = 1;
  cards.forEach((card, i) => {
    const pos = layout[i]!;
    columns = Math.max(columns, pos.columns);
    card.style.top = starts[i]! / 14.4 + '%';
    card.style.left = `calc(${pos.column / pos.columns * 100}% + 5px)`;
    card.style.width = `calc(${100 / pos.columns}% - 10px)`;
  });
  lane.parentElement!.style.minWidth = Math.max(168, columns * 146) + 'px';
}

function dragLabels(form: HTMLFormElement, find: (chip: HTMLElement) => Chip | undefined,
  devices: Device[], place: (chip: Chip, time: string, device: Device) => void, warn: (reason: string) => void) {
  const scroll = form.querySelector<HTMLElement>('.time-scroll');
  if (!scroll) return;
  const lanes = [...form.querySelectorAll<HTMLElement>('[data-lane]')];
  const preview = document.createElement('span');
  preview.className = 'drop-preview';
  let cancel: (() => void) | undefined;
  form.addEventListener('pointerdown', start => {
    const target = start.target as HTMLElement;
    const source = target.closest<HTMLElement>('[data-task-chip],[data-template-chip]');
    if (!source || source.matches(':disabled,.conflict') || start.button !== 0 || !start.isPrimary || form.ariaBusy === 'true') return;
    if (start.pointerType === 'touch' && !target.closest('.schedule-grip')) return;
    const item = find(source);
    if (!item) return;
    const valid = devices.filter(d => canPlace(item, d));
    let active = false;
    let frame = 0;
    let x = start.clientX, y = start.clientY;
    cancel?.();
    source.setPointerCapture(start.pointerId);

    function update() {
      const area = scroll!.getBoundingClientRect();
      if (x >= area.left && x < area.right && y >= area.top && y < area.bottom) {
        const velocity = (p: number, low: number, high: number) => p > high - 28 ? 9 : p < low + 28 ? -9 : 0;
        scroll!.scrollBy(velocity(x, area.left + 50, area.right), velocity(y, area.top + 44, area.bottom));
      }
      const lane = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-lane]');
      const device = valid.find(d => d.id === lane?.dataset.lane);
      if (!lane || !device || !lanes.includes(lane)) { preview.remove(); return; }
      const box = lane.getBoundingClientRect();
      const time = dropTime(y - box.top, box.height);
      if (!time) { preview.remove(); return; }
      preview.style.top = minutesFromTime(time) / 14.4 + '%';
      preview.textContent = time + '  ' + ('task_name' in item! ? item.task_name : item!.name);
      if (preview.parentNode !== lane) lane.append(preview);
      return { device, time };
    }

    function tick() {
      if (!form.isConnected) { end(); return; }
      update();
      frame = requestAnimationFrame(tick);
    }
    function move(e: PointerEvent) {
      if (e.pointerId !== start.pointerId) return;
      x = e.clientX; y = e.clientY;
      if (active || Math.hypot(x - start.clientX, y - start.clientY) < 5) return;
      active = true;
      form.classList.add('placing');
      source!.classList.add('picked');
      lanes.forEach(lane => lane.classList.toggle('blocked', !valid.some(d => d.id === lane.dataset.lane)));
      tick();
    }
    function release(e: PointerEvent) {
      if (e.pointerId !== start.pointerId) return;
      x = e.clientX; y = e.clientY;
      const drop = active && update();
      const inside = active && scroll!.contains(document.elementFromPoint(x, y));
      end();
      if (drop) place(item!, drop.time, drop.device);
      else if (inside) warn('task_name' in item! ? '请拖到原执行设备的时间轴上。' : '请拖到支持该模板的设备上。');
    }
    function escape(e: KeyboardEvent) { if (e.key === 'Escape') end(); }
    function end() {
      if (active) {
        // The click following a pointerup must not open the editor again.
        const suppress = (e: MouseEvent) => { e.preventDefault(); e.stopImmediatePropagation(); };
        form.addEventListener('click', suppress, { capture: true, once: true });
        setTimeout(() => form.removeEventListener('click', suppress, true), 0);
      }
      cancelAnimationFrame(frame);
      preview.remove();
      form.classList.remove('placing');
      source!.classList.remove('picked');
      lanes.forEach(lane => lane.classList.remove('blocked'));
      source!.removeEventListener('pointermove', move);
      source!.removeEventListener('pointerup', release);
      source!.removeEventListener('lostpointercapture', end);
      document.removeEventListener('keydown', escape);
      cancel = undefined;
    }
    cancel = end;
    source.addEventListener('pointermove', move);
    source.addEventListener('pointerup', release);
    source.addEventListener('lostpointercapture', end);
    document.addEventListener('keydown', escape);
  });
}

function minutesFromTime(value: string) {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

export function scheduleInput(type: CatalogType, fields: FormData) {
  const text = (name: string) => String(fields.get(name) ?? '').trim();
  const data: Omit<AssignedTaskInput, 'idempotency_key'> = {
    task_type_id: type.id, target_executor_id: text('target'), task_name: text('task_name'),
  };
  if (!data.task_name) throw new Error('请填写执行单名称。');
  if (!data.target_executor_id) throw new Error('请选择执行设备。');
  if (type.goal) {
    const count = Number(text('goal'));
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('请输入有效的目标数量。');
    data.goal = { target_count: count };
  }
  if (type.id === 'xiaohongshu_leads') {
    data.project_id = text('project');
    data.role_name = text('role');
    if (!data.project_id || !data.role_name) throw new Error('请选择项目并填写角色名称。');
  }
  return data;
}

function createFields(type: CatalogType, devices: Device[], selected?: Device) {
  const available = devices.filter(d => canPlace(type, d));
  const options = available.map(d => `<option value="${esc(d.id)}" ${selected?.id === d.id ? 'selected' : ''}>
    ${esc(d.name)} · ${d.status === 'online' ? '在线' : '离线'}</option>`);
  const xhs = type.id === 'xiaohongshu_leads';
  const base = '#tasks/template/' + encodeURIComponent(type.id);
  return `<label class="field form-wide">执行单名称<input class="input" name="task_name" maxlength="120" required value="${esc(type.name)}"></label>
    <label class="field form-wide">执行设备<select class="input" name="target" required>
      ${available.length === 1 ? '' : `<option value="">${available.length ? '选择执行设备' : '暂无支持该模板的设备'}</option>`}
      ${options.join('')}</select></label>
    ${xhs ? `<label class="field">关联项目<select class="input" name="project" required><option value="">正在读取项目…</option></select></label>
      <label class="field">角色名称<input name="role" class="input" maxlength="120" required></label>` : ''}
    ${type.goal ? `<label class="field">目标数量${type.completion_unit ? '（' + esc(type.completion_unit) + '）' : ''}
      <input class="input" name="goal" type="number" step="1" min="1" value="${type.goal.default_count}" required ${type.goal.fixed ? 'readonly' : ''}></label>` : ''}
    <div class="schedule-links"><a href="${base}">查看项目</a>${xhs ? '' : `<a href="${base}/new/plan">完整建单</a>`}</div>`;
}

function editDialog(dialog: HTMLDialogElement, item: Chip, devices: Device[], time: string, selected?: Device) {
  const create = !('task_name' in item);
  const title = create ? '创建执行单' : '设置执行时间';
  dialog.innerHTML = `<form>
    <h2 id="schedule-dialog-title">${title}</h2>
    ${create ? '' : `<p>${esc(item.task_name)} · ${esc(item.executor_name ?? '')}</p>`}
    <div class="form-grid">
      ${create ? createFields(item, devices, selected) : ''}
      <label class="field">今日执行时间<input type="time" class="input" name="time" step="60" value="${time}" ${create ? '' : 'required autofocus'}></label>
    </div>
    ${create ? '<p class="sub">留空时间可稍后安排。创建后需在时间轴下方统一下发。</p>' : ''}
    <p role="alert" class="notice"></p>
    <div class="dialog-actions">
      ${!create && time ? '<button type="button" class="btn" data-remove>移回待安排</button>' : ''}
      <button type="button" class="btn" data-cancel>取消</button>
      <button type="submit" class="btn primary">${create ? '创建执行单' : '保存时间'}</button>
    </div></form>`;
  const editor = dialog.querySelector('form')!;
  editor.querySelector('[data-cancel]')!.addEventListener('click', () => dialog.requestClose());
  dialog.showModal();
  return editor;
}

function filterProjects(editor: HTMLFormElement, projects: Project[], catalog: TaskCatalog, devices: Device[]) {
  const target = editor.querySelector<HTMLSelectElement>('[name=target]')!;
  const select = editor.querySelector<HTMLSelectElement>('[name=project]')!;
  function update() {
    const device = devices.find(d => d.id === target.value);
    const available = projects.filter(project => device?.protocol_version === 1 && catalog.accounts.some(a =>
      a.id === project.account_id && a.executor_id === device.id && a.status === 'active' && device.account_ids?.includes(a.id)));
    select.replaceChildren(new Option(!device ? '先选择执行设备' : available.length ? '选择项目' : '该设备暂无可用项目', ''));
    for (const p of available) select.add(new Option(p.name, p.id));
    if (available.length === 1) select.value = available[0]!.id;
  }
  target.addEventListener('change', update);
  update();
}

export function mountSchedule(main: HTMLElement, client: string, day: Date, board: ExecutionBoard, devices: Device[],
  catalog: TaskCatalog, expired: () => void) {
  const form = main.querySelector<HTMLFormElement>('#execution-schedule')!;
  const dialog = main.querySelector<HTMLDialogElement>('.schedule-dialog')!;
  const scroll = form.querySelector<HTMLElement>('.time-scroll');
  const pool = form.querySelector<HTMLElement>('#schedule-pool')!;
  const notice = form.querySelector<HTMLElement>('#execution-schedule-error')!;
  const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!;
  const review = form.querySelector<HTMLDetailsElement>('.schedule-review')!;
  const inputs = () => [...pool.querySelectorAll<HTMLInputElement>('[data-schedule-task]')];
  const drafts = board.drafts ??= [];
  const saveStatus = form.querySelector<HTMLElement>('.save-status')!;
  const excluded = new Set<string>();
  const inputFor = (id: string) => inputs().find(i => i.dataset.scheduleTask === id)!;
  const find = (el: HTMLElement) => el.dataset.taskChip ? drafts.find(row => row.id === el.dataset.taskChip)
    : catalog.task_types.find(row => row.id === el.dataset.templateChip);
  const warn = (reason: string) => { notice.textContent = reason; };
  let busy = false;

  function timeNow() {
    if (!scroll) return;
    const now = new Date();
    const marker = scroll.querySelector<HTMLElement>('.now-time')!;
    const current = label(minutes(now));
    const today = now.toDateString() === day.toDateString();
    if (marker.textContent === current && marker.hidden === !today) return;
    marker.textContent = current;
    marker.hidden = !today;
    scroll.querySelectorAll<HTMLElement>('.hour-labels > span').forEach((tick, index) => {
      tick.style.visibility = today && Math.abs(index * 60 - minutes(now)) < 15 ? 'hidden' : '';
    });
    scroll.style.setProperty('--now', today ? minutes(now) / 14.4 + '%' : '100%');
    if (!today) {
      submit.disabled = true;
      warn('日期已更换，请刷新页面编排今天的任务。');
    }
  }

  function locate(value: string, id?: string) {
    if (!scroll) return;
    const axis = scroll.querySelector<HTMLElement>('.hour-labels')!;
    const y = minutesFromTime(value) / 1440 * axis.offsetHeight;
    if (!id || y < scroll.scrollTop || y > scroll.scrollTop + scroll.clientHeight - 106) {
      scroll.scrollTop = y - Math.round(scroll.clientHeight / 4);
    }
    const card = [...scroll.querySelectorAll<HTMLElement>('[data-task-chip]')].find(el => el.dataset.taskChip === id);
    if (card) {
      const area = scroll.getBoundingClientRect(), box = card.getBoundingClientRect();
      if (box.left < area.left + 64 || box.right > area.right) scroll.scrollLeft += box.left - area.left - 64;
      card.focus({ preventScroll: true });
    }
  }

  function refresh() {
    const entries = readSchedule(form, day);
    const count = entries.filter(row => !excluded.has(row.task_id)).length;
    form.querySelector('#schedule-selection')!.textContent = count === entries.length ? `已安排 ${count} 单` : `已选 ${count} / ${entries.length} 单`;
    form.querySelector('#schedule-review-list')!.innerHTML = renderScheduleReview(entries, board, excluded);
    const conflict = !!form.querySelector('[data-conflict]');
    submit.disabled = busy || conflict || !count || day.toDateString() !== new Date().toDateString();
    const byId = new Map(drafts.map(task => [task.id, task]));
    const lanes = new Map([...form.querySelectorAll<HTMLElement>('[data-lane]')].map(lane => [lane.dataset.lane, lane]));
    scroll?.querySelectorAll('[data-task-chip]').forEach(card => card.remove());
    for (const input of inputs()) {
      const parent = input.parentElement!;
      parent.hidden = !!input.value;
      if (!input.value) continue;
      const task = byId.get(input.dataset.scheduleTask!)!;
      const card = parent.querySelector('button')!.cloneNode(true) as HTMLButtonElement;
      card.className = 'time-chip';
      card.querySelector('.icon')!.remove();
      const clock = document.createElement('time');
      clock.dateTime = task.planned_at!;
      clock.textContent = input.value;
      card.querySelector('span:last-child')!.before(clock);
      card.classList.toggle('excluded', excluded.has(task.id));
      card.classList.toggle('conflict', input.hasAttribute('data-conflict'));
      lanes.get(task.target_executor_id!)!.append(card);
    }
    for (const group of pool.querySelectorAll<HTMLElement>('.task-pool')) {
      const count = group.querySelectorAll('.pool-item:not([hidden])').length;
      group.hidden = !count;
      group.querySelector('h3 span')!.textContent = '待安排 ' + count;
    }
    form.querySelector<HTMLElement>('.pool-empty')!.hidden = !!pool.querySelector('.pool-item:not([hidden])');
    for (const lane of lanes.values()) layoutLane(lane);
  }

  function restore(input: HTMLInputElement, task: BoardItem) {
    input.value = restoredTime(day, task.planned_at);
    input.dataset.plannedAt = task.planned_at ?? '';
    if (input.value && Date.parse(task.planned_at!) <= Date.now()) excluded.add(task.id);
    else excluded.delete(task.id);
  }

  function displaySaved(task: BoardItem) {
    const input = inputFor(task.id);
    restore(input, task);
    const value = input.value;
    if (!value && input.hasAttribute('data-conflict')) {
      input.parentElement!.remove();
      drafts.splice(drafts.indexOf(task), 1);
    }
    if (!form.querySelector('[data-conflict]')) warn('');
    refresh();
    if (value) locate(value, task.id);
    else if (input.isConnected) input.parentElement!.querySelector('button')!.focus();
    else review.querySelector('summary')!.focus();
  }

  async function persist(task: BoardItem, time: string) {
    if (busy) return;
    if (!time && inputFor(task.id).hasAttribute('data-conflict')) {
      dialog.close();
      task.planned_at = null;
      displaySaved(task);
      return;
    }
    const next = time ? scheduleTime(day, time) : null;
    busy = true;
    form.ariaBusy = 'true';
    submit.disabled = true;
    saveStatus.textContent = '保存中…';
    const controls = dialog.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button');
    controls.forEach(el => { el.disabled = true; });
    try {
      const saved = await saveScheduleTime(client, task.id, next, task.planned_at);
      if (!form.isConnected) return;
      task.planned_at = saved.planned_at;
      dialog.close();
      saveStatus.textContent = '已保存';
    } catch (e) {
      saveStatus.textContent = '';
      if (form.isConnected) {
        if (e instanceof ApiFailure && e.status === 401) expired();
        else {
          const hint = '时间未确认保存。' + message(e);
          if (dialog.open) dialog.querySelector('.notice')!.textContent = hint;
          else warn(hint);
        }
      }
      return;
    } finally {
      busy = false;
      form.ariaBusy = 'false';
      controls.forEach(el => { el.disabled = false; });
      if (form.isConnected && !saveStatus.textContent) refresh();
    }
    displaySaved(task);
  }

  function checkTime(value: string) {
    if (Date.parse(scheduleTime(day, value)) <= Date.now()) throw new Error('计划时间须晚于当前时间。');
  }

  function edit(item: Chip, value: string, selected?: Device) {
    if (busy) return;
    const editor = editDialog(dialog, item, devices, value, selected);
    const error = editor.querySelector('.notice')!;
    const save = editor.querySelector<HTMLButtonElement>('[type=submit]')!;
    const active = () => editor.isConnected && dialog.open;
    function failure(e: unknown) {
      if (!active()) return;
      if (e instanceof ApiFailure && e.status === 401) expired();
      else error.textContent = message(e);
    }
    if (item.id === 'xiaohongshu_leads') {
      void loadProjects(client, item.id).then(rows => {
        if (active()) filterProjects(editor, rows, catalog, devices);
      }).catch(failure);
    }
    if ('task_name' in item) {
      editor.querySelector('[data-remove]')?.addEventListener('click', () => {
        void persist(item, '');
      });
      if (inputFor(item.id).hasAttribute('data-conflict')) {
        error.textContent = '执行单状态已变化，请将它移出本次编排。';
        editor.querySelector('[data-remove]')!.textContent = '移出本次编排';
        editor.querySelector('input')!.disabled = true;
        save.disabled = true;
      }
    }
    let pending: { content: string; key: string } | undefined;
    dialog.oncancel = e => { if (busy) e.preventDefault(); };
    editor.addEventListener('submit', async e => {
      e.preventDefault();
      if (busy || save.disabled) return;
      const fields = new FormData(editor);
      const time = String(fields.get('time') ?? '');
      error.textContent = '';
      try {
        if (time) checkTime(time);
        if ('task_name' in item) await persist(item, time);
        else {
          const data = scheduleInput(item, fields);
          if (time) data.planned_at = scheduleTime(day, time);
          const content = JSON.stringify(data);
          if (pending?.content !== content) pending = { content, key: crypto.randomUUID() };
          busy = true;
          for (const el of editor.querySelectorAll('button,input,select')) el.setAttribute('disabled', '');
          const created = await createTask(client, { ...data, idempotency_key: pending.key });
          if (!active()) return;
          const fresh = await loadExecutionBoard(client, day, true);
          if (!active()) return;
          const row = fresh.drafts?.find(t => t.id === created.task_id && t.target_executor_id === data.target_executor_id);
          if (!row) throw new Error('建单已完成，当前任务不在待安排列表中。请刷新后核对。');
          drafts.unshift(row);
          const group = [...pool.querySelectorAll<HTMLElement>('.task-pool')].find(el => el.dataset.poolDevice === row.target_executor_id);
          const html = renderTaskPool([row], devices);
          if (!group) pool.insertAdjacentHTML('afterbegin', html);
          else {
            const template = document.createElement('template');
            template.innerHTML = html;
            group.querySelector('.chip-list')!.prepend(template.content.querySelector('.pool-item')!);
          }
          busy = false;
          dialog.close();
          saveStatus.textContent = '已保存';
          displaySaved(row);
        }
      } catch (e) {
        busy = false;
        editor.querySelectorAll('[disabled]').forEach(el => el.removeAttribute('disabled'));
        failure(e);
      }
    });
  }

  dragLabels(form, find, devices, (item, value, device) => {
    try {
      checkTime(value);
      if ('task_name' in item) void persist(item, value);
      else edit(item, value, device);
    } catch (e) { warn(message(e)); }
  }, warn);
  form.addEventListener('click', event => {
    const target = event.target as HTMLElement;
    if (!target.closest('.schedule-review')) review.open = false;
    if (busy) return;
    if (target.closest('[data-now]')) { locate(label(minutes(new Date()))); return; }
    const source = target.closest<HTMLElement>('[data-task-chip],[data-template-chip]');
    if (!source) return;
    const item = find(source);
    if (item) edit(item, 'task_name' in item ? inputFor(item.id).value : '');
  });
  review.addEventListener('change', event => {
    const input = event.target as HTMLInputElement;
    const id = input.dataset.include;
    if (!id) return;
    if (input.checked) excluded.delete(id);
    else excluded.add(id);
    refresh();
    [...review.querySelectorAll<HTMLInputElement>('[data-include]')].find(el => el.dataset.include === id)?.focus({ preventScroll: true });
  });
  form.addEventListener('keydown', e => { if (e.key === 'Escape') review.open = false; });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (busy || submit.disabled) return;
    review.open = false;
    warn('');
    const batch = readSchedule(form, day).filter(entry => !excluded.has(entry.task_id))
      .map(row => ({ ...row, expected_planned_at: row.planned_at }));
    try {
      validateSchedule(batch, new Date());
      busy = true;
      form.ariaBusy = 'true';
      submit.disabled = true;
      await dispatchSchedule(client, batch);
      if (form.isConnected) location.hash = 'execution-board';
    } catch (error) {
      if (!form.isConnected) return;
      if (error instanceof ApiFailure && error.status === 401) expired();
      else if (error instanceof ApiFailure && error.status === 409) {
        warn('本批次未下发。' + message(error));
        try {
          const current = await loadExecutionBoard(client, day, true);
          if (!form.isConnected) return;
          const conflicts = scheduleConflicts(batch, current);
          for (const id of conflicts) inputFor(id).setAttribute('data-conflict', '');
          const names = drafts.filter(t => conflicts.includes(t.id)).map(t => t.task_name);
          if (names.length) notice.textContent += ` 请移除已变更的任务：${names.join('、')}。`;
        } catch (failure) {
          if (failure instanceof ApiFailure && failure.status === 401 && form.isConnected) expired();
          else notice.textContent += ' 暂时无法核对最新状态。';
        }
      } else warn(message(error));
    } finally {
      busy = false;
      form.ariaBusy = 'false';
      if (form.isConnected) refresh();
    }
  });

  const initial = new Map(drafts.map(task => [task.id, task]));
  for (const input of inputs()) restore(input, initial.get(input.dataset.scheduleTask!)!);
  if (excluded.size) warn('已过时的任务未勾选，请点击标签改时或移回待安排。');
  refresh();
  timeNow();
  locate(label(minutes(day)));
  return timeNow;
}
