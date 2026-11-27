import assert from 'node:assert/strict';
import test from 'node:test';
import { probeDeepSeek } from '../src/deepseek.mjs';

test('проверка DeepSeek передаёт только ключ фиксированному сервису и проверяет список моделей', async () => {
  const ok = await probeDeepSeek('fixture',async (url,options) => {
    assert.equal(url,'https://api.deepseek.com/models');
    assert.deepEqual(options.headers,{Authorization:'Bearer fixture'});
    assert.equal(options.body,undefined);
    assert.equal(options.redirect,'error');
    return Response.json({data:[{id:'test-model'}]});
  });
  assert.deepEqual(ok,{ok:true});
  for (const status of [401,403,429,500,200]) {
    const failure = await probeDeepSeek('fixture',async () => Response.json({error:'fixture'},{status}));
    assert.ok(failure.error);
    assert.ok(!JSON.stringify(failure).includes('fixture'));
  }
});
