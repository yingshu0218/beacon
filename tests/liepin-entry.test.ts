import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readDefinitions, Validators } from '../task-center/definitions.ts';
import { defaultLiepinEntry, liepinEntry } from '../worker-dsh/native/liepin.ts';

test('诚猎通的职位管理页可作为默认验收入口，企业招聘端也可单独指定', async () => {
  const { types } = await readDefinitions(fileURLToPath(new URL('../definitions', import.meta.url)));
  const type = types.find(item => item.id === 'liepin_access_check' && item.version === 1)!;
  const check = new Validators().get(type);
  const recruiterPage = 'https://h.liepin.com/job/showlistpage';
  assert.equal(type.default_params?.entry_url, recruiterPage);
  assert.equal(check.input({ entry_url: recruiterPage, ego_profile_id: 'fixture-profile' }), true);
  assert.equal(check.input({ entry_url: 'https://lpt.liepin.com/' }), true);
  assert.equal(check.input({ entry_url: 'https://example.org/job/showlistpage' }), false);
  assert.equal(check.output({ logged_in: true, management_entry: '职位管理', page_url: recruiterPage,
    screenshot_artifact_id: 'art_00000000000000000000000001' }), true);
  const v2 = types.find(item => item.id === 'liepin_access_check' && item.version === 2)!;
  const v2Input = new Validators().get(v2).input;
  assert.equal(v2.default_params, undefined);
  assert.equal(v2Input({}), true);
  assert.equal(v2Input({ entry_url: recruiterPage }), false);
  assert.equal(defaultLiepinEntry, recruiterPage);
  assert.equal(liepinEntry('https://lpt.liepin.com/'), 'https://lpt.liepin.com/');
  assert.equal(liepinEntry('https://example.org/job/showlistpage'), null);
});
