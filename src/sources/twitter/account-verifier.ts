import { normalizeScreenName } from '../../core/x-accounts.js';
import type { XAccountCandidate } from './search.js';
import type { AccountVerify } from './web.js';

interface CacheEntry {
  value: AccountVerify;
  expiresAt: number;
}

/** 账号搜索与添加共用短期校验结果，避免选中候选后立即重复请求 x.com。 */
export class XAccountVerificationCache {
  private readonly entries = new Map<string, CacheEntry>();

  constructor(
    private readonly remoteVerify: (screenName: string) => Promise<AccountVerify>,
    private readonly ttlMs = 5 * 60_000,
  ) {}

  remember(candidates: XAccountCandidate[]): void {
    for (const candidate of candidates) {
      if (candidate.exists !== true) continue;
      this.set(candidate.screenName, {
        checked: true,
        ok: true,
        kind: 'ok',
        name: candidate.name,
        message: '账号存在（近期账号搜索结果）',
      });
    }
  }

  async verify(screenName: string): Promise<AccountVerify> {
    const key = normalizeScreenName(screenName);
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    if (cached) this.entries.delete(key);

    const value = await this.remoteVerify(key);
    if (value.kind === 'ok') this.set(key, value);
    return value;
  }

  private set(screenName: string, value: AccountVerify): void {
    this.entries.set(normalizeScreenName(screenName), {
      value,
      expiresAt: Date.now() + this.ttlMs,
    });
  }
}
