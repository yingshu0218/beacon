import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLiepinEntry, liepinEntry } from '../worker-dsh/native/liepin.ts';

/* 「猎聘职位管理核对」任务已下线，它的定义不再进中台；
 * 这里只保留仍被插件使用的入口 URL 校验。 */

test('诚猎通入口只接受招聘端域名', () => {
  const recruiterPage = 'https://h.liepin.com/job/showlistpage';
  assert.equal(defaultLiepinEntry, recruiterPage);
  assert.equal(liepinEntry(recruiterPage), recruiterPage);
  assert.equal(liepinEntry('https://lpt.liepin.com/'), 'https://lpt.liepin.com/');
  assert.equal(liepinEntry('https://example.org/job/showlistpage'), null);
  assert.equal(liepinEntry('http://h.liepin.com/job/showlistpage'), null, '只接受 https');
  assert.equal(liepinEntry('https://h.liepin.com/job/showlistpage?x=1'), null, '不接受查询串');
  assert.equal(liepinEntry('https://user:pass@h.liepin.com/'), null, '不接受带凭据的地址');
});
