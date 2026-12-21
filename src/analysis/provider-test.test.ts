import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAiProvider, LlmRouter, type FetchLike } from './providers.js';
import { probeLlmCapabilities } from './provider-test.js';
import type { LlmProviderConfig } from '../config/index.js';

const VALID_CLASSIFY = JSON.stringify({
  results: [
    { id: 1, match: true, evidence: '有直播时间' },
    { id: 2, match: false, evidence: '没有日常照片' },
  ],
  primary: { id: 1, evidence: '直播预告' },
});
const VALID_TRANSLATE = JSON.stringify({ translation: '今晚八点直播' });

function okResponse(content: string): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function fixture(queue: Response[]) {
  const calls: Array<Record<string, unknown>> = [];
  const fetchFn: FetchLike = async (_url, init) => {
    calls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const response = queue.length > 1 ? queue.shift()! : queue[0]!;
    return response.clone();
  };
  const spec: LlmProviderConfig = {
    id: 'p1', name: 'p1', baseURL: 'https://api.example.com/v1', model: 'm1',
    vision: false, keyEnvs: [], enabled: true, structuredOutput: 'schema', api: 'chat-completions',
  };
  const provider = new OpenAiProvider(spec, ['test-key'], {
    timeoutMs: 5000, circuitThreshold: 1, circuitCooldownMs: 60_000, retryBackoffMs: [0, 0], fetchFn,
  });
  return { router: new LlmRouter([provider], { text: ['p1'], vision: [] }), provider, calls };
}

test('能力检测：真实分类与翻译任务都通过才推荐 schema', async () => {
  const { router, calls } = fixture([okResponse(VALID_CLASSIFY), okResponse(VALID_TRANSLATE)]);
  const report = await probeLlmCapabilities(router, 'p1');
  assert.equal(report.ok, true);
  assert.equal(report.recommendedMode, 'schema');
  assert.equal(report.attempts.length, 1);
  assert.equal(calls.length, 2);
  const classifyFormat = calls[0]!.response_format as { type: string; json_schema: { name: string; schema: { required: string[] } } };
  const translateFormat = calls[1]!.response_format as { type: string; json_schema: { name: string } };
  assert.equal(classifyFormat.type, 'json_schema');
  assert.equal(classifyFormat.json_schema.name, 'classify');
  assert.deepEqual(classifyFormat.json_schema.schema.required, ['results', 'primary']);
  assert.equal(translateFormat.json_schema.name, 'post_translate');
});

test('能力检测：schema 不被端点接受时自动改测 object，并给出推荐', async () => {
  const { router, provider, calls } = fixture([
    new Response('unsupported json_schema', { status: 400 }),
    okResponse(VALID_CLASSIFY),
    okResponse(VALID_TRANSLATE),
  ]);
  const report = await probeLlmCapabilities(router, 'p1');
  assert.equal(report.ok, true);
  assert.equal(report.recommendedMode, 'object');
  assert.deepEqual(report.attempts.map((a) => [a.mode, a.ok]), [['schema', false], ['object', true]]);
  assert.equal(calls.length, 3);
  assert.equal((calls[0]!.response_format as { type: string }).type, 'json_schema');
  assert.equal((calls[1]!.response_format as { type: string }).type, 'json_object');
  assert.equal(provider.status(), 'ready', '诊断失败不计入运行时熔断');
});

test('能力检测：JSON 合法但分类字段不符会继续降档；none 不带 response_format', async () => {
  const { router, calls } = fixture([
    okResponse('{"pong":true}'),
    okResponse('{"pong":true}'),
    okResponse(VALID_CLASSIFY),
    okResponse(VALID_TRANSLATE),
  ]);
  const report = await probeLlmCapabilities(router, 'p1');
  assert.equal(report.recommendedMode, 'none');
  assert.deepEqual(report.attempts.map((a) => a.mode), ['schema', 'object', 'none']);
  assert.equal(report.attempts[0]!.stage, 'classification');
  assert.match(report.attempts[0]!.error!, /results/);
  assert.equal('response_format' in calls[2]!, false);
  assert.equal('response_format' in calls[3]!, false);
});

test('能力检测：分类通过但翻译字段不符，同样不能把该档判为可用', async () => {
  const { router } = fixture([
    okResponse(VALID_CLASSIFY),
    okResponse('{"pong":true}'),
    okResponse(VALID_CLASSIFY),
    okResponse(VALID_TRANSLATE),
  ]);
  const report = await probeLlmCapabilities(router, 'p1');
  assert.equal(report.recommendedMode, 'object');
  assert.equal(report.attempts[0]!.stage, 'translation');
  assert.match(report.attempts[0]!.error!, /translation/);
});

test('能力检测：所有模式分类字段都不符时返回完整失败报告', async () => {
  const { router, calls } = fixture([okResponse('{"pong":true}')]);
  const report = await probeLlmCapabilities(router, 'p1');
  assert.equal(report.ok, false);
  assert.equal(report.recommendedMode, null);
  assert.equal(report.attempts.length, 3);
  assert.equal(calls.length, 3);
});

test('能力检测：鉴权等致命错误立即失败，不继续消耗请求', async () => {
  const { router, calls } = fixture([new Response('invalid api key', { status: 401 })]);
  await assert.rejects(probeLlmCapabilities(router, 'p1'), /HTTP 401/);
  assert.equal(calls.length, 1);
});
