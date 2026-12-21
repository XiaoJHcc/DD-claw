import { test } from 'node:test';
import assert from 'node:assert/strict';
import { XAccountVerificationCache } from './account-verifier.js';
import type { AccountVerify } from './web.js';

function ok(name: string | null = null): AccountVerify {
  return { checked: true, ok: true, kind: 'ok', name, message: '账号存在' };
}

test('XAccountVerificationCache：搜索候选直接供添加复用，handle 归一化', async () => {
  let remoteCalls = 0;
  const cache = new XAccountVerificationCache(async () => {
    remoteCalls++;
    return ok();
  });
  cache.remember([{
    screenName: 'Hina_Youmiya', url: 'https://x.com/Hina_Youmiya', name: '羊宮妃那', exists: true, sources: [],
  }]);

  const result = await cache.verify('@hina_youmiya');
  assert.equal(result.name, '羊宮妃那');
  assert.equal(remoteCalls, 0);
});

test('XAccountVerificationCache：成功校验可复用，链路失败不缓存', async () => {
  const results: AccountVerify[] = [
    ok('羊宮妃那'),
    { checked: true, ok: false, kind: 'link', message: '代理不可达' },
    { checked: true, ok: false, kind: 'link', message: '代理不可达' },
  ];
  let remoteCalls = 0;
  const cache = new XAccountVerificationCache(async () => {
    return results[remoteCalls++]!;
  });

  assert.equal((await cache.verify('hina_youmiya')).kind, 'ok');
  assert.equal((await cache.verify('hina_youmiya')).name, '羊宮妃那');
  assert.equal(remoteCalls, 1);
  await cache.verify('other_account');
  await cache.verify('other_account');
  assert.equal(remoteCalls, 3);
});
