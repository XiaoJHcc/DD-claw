import { z } from 'zod';
import {
  ProviderCallError,
  type LlmRequest,
  type LlmRouter,
  type StructuredOutputMode,
} from './providers.js';
import type { ContentItem } from './content.js';
import type { PostCandidate } from './matcher.js';
import {
  buildClassifyRequest,
  parseClassifyResults,
  type ClassifyCategory,
} from './tasks/classify.js';
import { buildTranslateRequest, parseTranslation } from './tasks/post-analysis.js';

export type LlmCapabilityStage = 'classification' | 'translation';

export interface LlmCapabilityAttempt {
  mode: StructuredOutputMode;
  ok: boolean;
  ms: number;
  stage?: LlmCapabilityStage;
  error?: string;
}

export interface LlmCapabilityReport {
  ok: boolean;
  ms: number;
  recommendedMode: StructuredOutputMode | null;
  attempts: LlmCapabilityAttempt[];
}

interface CapabilityTask {
  stage: LlmCapabilityStage;
  request: LlmRequest;
  parse: (raw: unknown) => unknown;
}

const MODES: readonly StructuredOutputMode[] = ['schema', 'object', 'none'];
const CATEGORIES: ClassifyCategory[] = [
  { id: 1, name: '直播预告', prompt: '正文明确提到未来的直播时间或直播安排' },
  { id: 2, name: '日常照片', prompt: '正文分享日常生活或本人照片' },
];
const CONTENT: ContentItem = {
  subjectType: 'post',
  subjectId: 'twitter:capability-probe',
  uid: 'example',
  authorName: '@example',
  text: '今夜20時から配信します！見に来てね。',
  tags: { type: 'original', isQuote: 'false', hasMedia: 'false', platform: 'twitter' },
  imageUrls: [],
  url: 'https://x.com/example/status/capability-probe',
  ts: 0,
};
const POST: PostCandidate = {
  platform: 'twitter',
  itemId: 'capability-probe',
  accountId: 0,
  screenName: 'example',
  type: 'tweet',
  text: CONTENT.text,
  pics: [],
  pubTs: 0,
  url: CONTENT.url,
  isQuote: false,
};
const TASKS: CapabilityTask[] = [
  {
    stage: 'classification',
    request: buildClassifyRequest(CONTENT, CATEGORIES, CATEGORIES),
    parse: (raw) => parseClassifyResults(raw, CATEGORIES, CATEGORIES),
  },
  {
    stage: 'translation',
    request: buildTranslateRequest(POST),
    parse: (raw) => parseTranslation(raw),
  },
];

function errorText(error: unknown): string {
  const text = error instanceof z.ZodError
    ? error.issues.slice(0, 3).map((issue) => `${issue.path.join('.') || '根对象'}：${issue.message}`).join('；')
    : error instanceof Error ? error.message : String(error);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function canTryLowerMode(error: unknown): boolean {
  if (!(error instanceof ProviderCallError)) return true;
  return !error.retryable && /^HTTP (400|415|422)\b/.test(error.message);
}

/** 用生产分类与翻译任务自动找出最高可用约束档。 */
export async function probeLlmCapabilities(router: LlmRouter, id: string): Promise<LlmCapabilityReport> {
  const startedAt = Date.now();
  const attempts: LlmCapabilityAttempt[] = [];
  for (const mode of MODES) {
    const attemptStartedAt = Date.now();
    let stage: LlmCapabilityStage = 'classification';
    try {
      for (const task of TASKS) {
        stage = task.stage;
        await router.probe(id, task.request, mode, task.parse);
      }
      attempts.push({ mode, ok: true, ms: Date.now() - attemptStartedAt });
      return {
        ok: true,
        ms: Date.now() - startedAt,
        recommendedMode: mode,
        attempts,
      };
    } catch (error) {
      attempts.push({ mode, ok: false, ms: Date.now() - attemptStartedAt, stage, error: errorText(error) });
      if (!canTryLowerMode(error)) throw error;
    }
  }
  return { ok: false, ms: Date.now() - startedAt, recommendedMode: null, attempts };
}
