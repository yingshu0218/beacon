import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Device } from '../workbench/api.ts';

const source = (name: string) => readFileSync(new URL('../workbench/' + name, import.meta.url), 'utf8');

test('桌面伸缩按钮独立于可滚动的导航和视图菜单，窄屏仍由抽屉按钮控制', () => {
  const html = source('index.html');
  const header = html.match(/<header class="topbar">([\s\S]*?)<\/header>/)![1]!;
  const side = html.match(/<aside class="sidebar" id="sidebar">([\s\S]*?)<\/aside>/)![1]!;
  assert.equal(html.match(/id="collapse"/g)?.length, 1);
  for (const id of ['menu', 'collapse']) {
    assert.ok(header.includes('id="' + id + '"'), id + ' 必须在顶栏');
    assert.match(header.split('id="' + id + '"')[1]!.split('>')[0]!, /aria-controls="sidebar"/);
  }
  const navigation = side.split('class="nav-scroll"')[1]?.split('</div>')[0];
  assert.ok(navigation);
  assert.ok(navigation.includes('id="workbench-nav"'));
  assert.ok(!navigation.includes('id="view-menu"'));
  const footer = side.split('class="side-foot"')[1]!;
  assert.ok(footer.includes('id="view-menu"') && !footer.includes('id="collapse"'));
  assert.match(source('styles.css'), /\.nav-scroll\s*\{[^}]*overflow-y:\s*auto/);
});

test('切换视图保留三个选项名称，收起侧栏时选项不超出底部可用宽度', () => {
  const html = source('index.html');
  const views = html.split('id="view-menu"')[1]!.split('</details>')[0]!;
  assert.deepEqual(Array.from(views.matchAll(/<a [^>]*title="(.*?)"/g), m => m[1]), ['工作台', '客户视图', '大屏']);
  assert.match(views, /<summary [^>]*title="切换视图"/);
  const css = source('styles.css');
  assert.match(css, /\.side-foot\s*\{[^}]*display:\s*grid/);
  assert.match(css, /\.nav-item\s*\{[^}]*white-space:\s*nowrap/);
  const compact = css.match(/\.app\[data-nav="collapsed"\] \.pv\s*\{([^}]*)\}/)?.[1];
  assert.ok(compact && compact.includes('grid-template-columns: 1fr'));
  assert.doesNotMatch(compact, /margin[^:]*:\s*-/);
});

test('执行器能力逐项展示版本与配置状态，名称转义，空列表不占用一组空行', async () => {
  const overview = await import('../workbench/overview.ts');
  const device: Device = { id: 'exe_d', name: '工作站', kinds: ['dsh'], status: 'online',
    last_heartbeat_at: new Date().toISOString(), supported_task_types: [
      { id: 'review<1>', version: 3, ready: true }, { id: 'collect', version: 2, ready: false },
    ] };
  const html = overview.renderCapabilities(device);
  assert.equal(html.match(/<li>/g)?.length, 2);
  assert.match(html, /review&lt;1&gt; v3[\s\S]*就绪[\s\S]*collect v2[\s\S]*待配置/);
  assert.doesNotMatch(html, /<br>|review<1>/);
  assert.equal(overview.renderCapabilities({ ...device, supported_task_types: [] }), '—');
});
