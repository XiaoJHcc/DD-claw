/**
 * X/推特时间线源：轮询 x_accounts 里 enabled 的账号 → posts 归档（UNIQUE(platform,item_id) 去重）
 * → 新帖 emit feed_post。模子 = sources/weibo/feed.ts，纪律逐条照抄。
 *
 * 两条路线（选哪条由 settings 决定，失败自动降级）：
 *   ① Nitter 实例 RSS（主）：唯一能区分原创/转发、带图、时间的免登录路线
 *   ② 免登录 x.com HTML + 单推接口（备）：零第三方依赖，但**看不到转发**
 *
 * 失败纪律（与"拉取失败绝不能当成下播"同源）：
 * - 拉取失败**绝不当成「没有新推文」**：保留旧数据、什么都不写，只记账；
 * - 故障分两级：
 *   · 链路级 = 一轮内全部账号失败（代理挂 / Nitter 实例全挂 / 回退也挂）→ 源级计数，
 *     聚合告警（持续阈值 → toast；持续满 600 秒 → 告警 QQ 一次），恢复复位；
 *     故障起点与两级已告警位持久化，重启不丢失也不重复；
 *     全灭后下一轮进入 canary 退避：先只拉第一个账号，通了才继续全量，不通计一次全灭——
 *     链路故障期间不做 N×M 的必然失败请求（浪费且加剧实例限流）。
 *   · 账号级 = 一轮内有人成功、个别账号失败（改名/销号/被单点 ban，长期问题）→
 *     不推送，持续失败满阈值落库 fetch_fail_since/fetch_error，面板账号卡展示，成功即清。
 * - 「登录态心跳」在这里换成**代理/实例可用性心跳**（X 没有登录态）。
 *
 * 轮次政策见 core/backlog.ts：缺口轮（首轮）默认只归档，补推开关开了才按时间窗+
 * 条数上限补推；主动关闭恢复轮（silent_next）一律静默。
 */
import { makeLogger } from '../../logger.js';
import { PeriodicTask } from '../../core/scheduler.js';
import { mapLimit } from '../../core/concurrency.js';
import type { Signal } from '../../core/types.js';
import { STREAK_QQ_ALERT_AFTER_SEC } from '../../core/types.js';
import type { NewPost } from '../../core/posts.js';
import { pickBacklogPush, roundKind } from '../../core/backlog.js';
import { getPostBacklogConfig } from '../../core/runtime-config.js';
import { emptyXFeedSnapshot, type XFeedSnapshot } from '../../core/x-config.js';
import type { XAccount } from '../../core/x-accounts.js';
import type { Source, SourceContext } from '../types.js';
import {
  fetchFromAnyInstance,
  FeedFetchError,
  type FetchScope,
  type NitterFetchResult,
  type ParsedTweet,
} from './nitter.js';
import { fetchWebTimeline } from './web.js';
import { cacheXAvatar } from './avatar.js';

const log = makeLogger('twitter/feed');
const LINK_HEALTH_SETTING = 'x_link_health_state';

interface PersistedLinkHealth {
  since: number;
  toastAlerted: boolean;
  durationAlerted: boolean;
}

export type TwitterRoute = 'nitter' | 'web';

/** 单账号一次拉取的结果（路线 + 数据），供注入点替换 */
export interface TimelineFetch {
  tweets: ParsedTweet[];
  via: TwitterRoute;
  host: string | null;
  /** 安全推进到的游标；web 可能只返回部分详情或被引用帖，不能简单取 tweets 最大 id */
  cursorId?: string | null;
  cursorAt?: number | null;
  /** 顺手抠到的账号头像 URL（pbs.twimg.com 形态）；两条路线都可能给不了 → null */
  avatarUrl: string | null;
  /** 顺手抠到的账号显示名（RSS 频道头 title / 免登录路线 og:title）；都抠不到 → null */
  authorName: string | null;
}

export interface TwitterFeedSourceOpts {
  proxyUrl: string;
  instances: string[];
  /** Nitter 全挂时是否回退到免登录 HTML（settings `x_fallback_html`） */
  fallbackHtml: boolean;
  intervalSec: number;
  jitterSec?: number;
  /** 本地 toast 告警阈值（秒，故障持续时长）；缺省读全局配置 */
  healthAlertToastAfterSec?: number;
  /** 头像本地缓存目录（cache/x-avatars）；不注入则只抠 URL 不落盘 */
  avatarCacheDir?: string;
  /** 头像落盘注入点（单测用；默认 cacheXAvatar 走代理隧道下载） */
  avatarSaver?: (url: string, dir: string, proxyUrl: string) => Promise<string | null>;
  /** 注入点（单测用；默认走真实网络） */
  rssFetcher?: (hosts: string[], screen: string) => Promise<NitterFetchResult>;
  webFetcher?: (screen: string, sinceId: string | null) => Promise<{ tweets: ParsedTweet[]; avatarUrl?: string | null; authorName?: string | null; cursorId?: string | null; cursorAt?: number | null; bytes: number; ms: number }>;
  onStatus?: (s: XFeedSnapshot) => void;
}

/** 推文 → posts 行。uid 用被轮询账号（转发也是它转的），原作者在 raw 里 */
export function tweetToPost(t: ParsedTweet, screenName: string, via: TwitterRoute, host: string | null): NewPost {
  return {
    platform: 'twitter',
    uid: screenName,
    itemId: t.id,
    type: t.isRetweet ? 'retweet' : 'tweet',
    text: t.text,
    pics: t.pics,
    pubTs: t.pubTs,
    url: t.url,
    raw: JSON.stringify({ ...t, via, host, polledAccount: screenName }),
  };
}

/** 单账号拉取结果（pollOnce 聚合判定用） */
interface AccountPollResult {
  acc: XAccount;
  ok: boolean;
  via: TwitterRoute | null;
  host: string | null;
  error?: string;
  scope?: FetchScope;
}

export class TwitterFeedSource implements Source {
  readonly name = 'twitter/feed';

  private ctx?: SourceContext;
  private task?: PeriodicTask;
  private status: XFeedSnapshot = emptyXFeedSnapshot();
  /** 已成功跑过一轮的账号（本实例内不再算缺口轮；语义见 core/backlog.ts） */
  private polled = new Set<string>();
  /** 账号级失败计数（内存）；持续满阈值才落库 fetch_fail_*，恢复清位 */
  private failures = new Map<string, number>();
  private firstFailTs = new Map<string, number>();

  // ---- 链路级状态（一轮全灭才算链路故障；聚合告警，不逐账号发）----
  /** 上一轮全灭 = 链路中断中：本轮进入 canary 退避（先只探一个账号） */
  private linkDown = false;
  private linkFailRounds = 0;
  private linkFirstFailTs = 0;
  private linkAlerted = false;
  private linkDurationAlerted = false;

  private readonly opts: TwitterFeedSourceOpts;

  constructor(opts: TwitterFeedSourceOpts) {
    this.opts = opts;
  }

  start(ctx: SourceContext): void {
    this.bind(ctx);
    this.task = new PeriodicTask({
      name: this.name,
      intervalSec: this.opts.intervalSec,
      jitterSec: this.opts.jitterSec ?? ctx.config.pollJitterSec,
      run: async () => { await this.pollOnce(); },
    });
    this.task.start();
  }

  stop(): void {
    this.task?.stop();
    this.status = { ...this.status, running: false };
    this.opts.onStatus?.(this.status);
  }

  /** start 中除周期调度外的部分（测试可 bind 后直接驱动 pollOnce） */
  bind(ctx: SourceContext): void {
    this.ctx = ctx;
    this.restoreLinkHealth();
    this.status = {
      ...this.status,
      running: true,
      ...(this.linkDown ? { linkDown: true, lastError: '上次运行结束时的抓取故障尚未确认恢复' } : {}),
    };
    this.opts.onStatus?.(this.status);
    log.info(
      `启动：X 时间线轮询，间隔 ${this.opts.intervalSec}s，` +
      `实例 [${this.opts.instances.join(', ') || '无'}]，回退=${this.opts.fallbackHtml ? '开' : '关'}`,
    );
  }

  /** 一轮：逐账号拉时间线 → 归档 → 新帖发信号；链路中断时 canary 退避 */
  async pollOnce(): Promise<void> {
    const ctx = this.ctx!;
    const accounts = ctx.db.listXAccounts(true);
    const nowSec = Math.floor(Date.now() / 1000);
    if (accounts.length === 0) {
      log.debug('X 名单为空，跳过本轮');
      this.patchStatus({ lastRunAt: nowSec, accounts: 0, okAccounts: 0 });
      return;
    }

    let ok = 0;
    let via: TwitterRoute | null = null;
    let host: string | null = null;
    let lastError: string | null = null;
    let lastScope: FetchScope | null = null;
    /** 本轮失败的账号（链路正常时才按账号级故障落库，全灭轮不标——那不是账号的问题） */
    const roundFailures: AccountPollResult[] = [];
    const collect = (r: AccountPollResult) => {
      if (r.ok) ok++;
      else roundFailures.push(r);
      if (r.via) via = r.via;
      if (r.host) host = r.host;
      if (r.error) lastError = r.error;
      if (r.scope) lastScope = r.scope;
    };

    if (this.linkDown) {
      // canary 退避：链路中断中只探第一个账号；通了当轮继续全量，不通跳过其余账号
      collect(await this.pollAccount(accounts[0]!));
      if (ok === 0) {
        this.onLinkFailure(accounts.length, lastError, lastScope);
        this.patchStatus({
          lastRunAt: nowSec, accounts: accounts.length, okAccounts: 0,
          lastError, linkDown: true,
        });
        return;
      }
      log.info(`X 链路恢复（canary @${accounts[0]!.screenName} 成功），本轮继续全量轮询`);
      await mapLimit(accounts.slice(1), 2, async (a) => collect(await this.pollAccount(a)));
    } else {
      await mapLimit(accounts, 2, async (a) => collect(await this.pollAccount(a)));
    }

    if (ok === 0) {
      this.onLinkFailure(accounts.length, lastError, lastScope);
    } else {
      this.onLinkSuccess();
      // 链路正常下的个别失败 = 账号级故障：持续满阈值落库给面板账号卡展示（不推送）
      const toastSec = this.opts.healthAlertToastAfterSec ?? ctx.config.healthAlertToastAfterSec;
      for (const f of roundFailures) {
        const since = this.firstFailTs.get(f.acc.screenName);
        if (f.error && since !== undefined && nowSec - since >= toastSec) {
          ctx.db.touchXAccount(f.acc.id, { fetchFail: { since, error: f.error } });
        }
      }
    }
    this.patchStatus({
      lastRunAt: nowSec,
      accounts: accounts.length,
      okAccounts: ok,
      via,
      host,
      lastOkAt: ok > 0 ? nowSec : this.status.lastOkAt,
      lastError: ok > 0 ? null : lastError,
      linkDown: ok === 0,
    });
  }

  /** 面板添加账号后的即时首拉（不等下个轮询周期、不在全量轮里排队；缺口轮语义同样生效） */
  async kickAccount(screenName: string): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return;
    const acc = ctx.db.getXAccountByScreenName(screenName);
    if (!acc) return;
    await this.pollAccount(acc);
  }

  private async pollAccount(acc: XAccount): Promise<AccountPollResult> {
    const ctx = this.ctx!;
    const screenName = acc.screenName;
    let fetched: TimelineFetch;
    try {
      fetched = await this.fetchTimeline(screenName, acc.lastTweetId);
    } catch (e) {
      // 关键：拉取失败绝不当成「没有新推文」—— 保留旧数据，什么都不写
      const msg = e instanceof Error ? e.message : String(e);
      log.error(`X 时间线拉取失败 @${screenName}（保留旧数据）：${msg}`);
      this.onAccountFailure(acc);
      return {
        acc, ok: false, via: null, host: null, error: `@${screenName}: ${msg}`,
        scope: e instanceof FeedFetchError ? e.scope : undefined,
      };
    }
    this.onAccountSuccess(acc);

    const posts = fetched.tweets.map((t) => tweetToPost(t, screenName, fetched.via, fetched.host));
    const inserted = ctx.db.insertPosts(posts);
    const firstRound = !this.polled.has(screenName);
    this.polled.add(screenName);

    // 游标只往前推（按数值比较，不用时间戳——时间戳会被置顶/编辑搅乱）
    const newest = fetched.tweets.reduce<ParsedTweet | null>(
      (acc2, t) => (acc2 === null || BigInt(t.id) > BigInt(acc2.id) ? t : acc2),
      null,
    );
    const cursorId = fetched.cursorId ?? newest?.id ?? null;
    const cursorAt = fetched.cursorAt ?? newest?.pubTs ?? null;
    const advanceCursor = cursorId !== null && (
      acc.lastTweetId === null || !/^\d+$/.test(acc.lastTweetId) || BigInt(cursorId) > BigInt(acc.lastTweetId)
    );
    const nowSec = Math.floor(Date.now() / 1000);
    ctx.db.touchXAccount(acc.id, {
      lastOkAt: nowSec,
      ...(advanceCursor ? { lastTweetId: cursorId, lastTweetAt: cursorAt } : {}),
      // 昵称（平台显示名）是平台事实：拿到非空才回写（RSS 频道头 title / 免登录路线
      // og:title 都能给；都没有就靠添加时 verify 种入的值保持）
      ...(fetched.authorName ? { nickname: fetched.authorName } : {}),
      // 恢复位消费：本轮按 resume 轮静默处理过了，顺手清位
      ...(acc.silentNext ? { silentNext: false } : {}),
      // 账号级故障恢复：清面板上的失败标记
      ...(acc.fetchError !== null ? { fetchFail: null } : {}),
    });

    // UNIQUE 只能识别「见过的 id」，不能识别「第一次出现但早于游标的历史帖」。
    // Nitter 每轮返回的历史样本会变化，因此归档照全量做，信号必须再用本轮开始前的游标过滤。
    const previousCursor = acc.lastTweetId && /^\d+$/.test(acc.lastTweetId) ? BigInt(acc.lastTweetId) : null;
    const freshInserted = inserted.filter((i) =>
      previousCursor === null || BigInt(posts[i]!.itemId) > previousCursor,
    );

    // 轮次语义（core/backlog.ts）：resume=主动关闭恢复，一律静默；gap=本实例首轮
    // （服务未运行期间 / 新加账号），默认静默、开了补推开关才按时间窗+条数上限补推；
    // normal=新帖全推
    const kind = roundKind(acc.silentNext, firstRound);
    const backlog = kind === 'gap' ? getPostBacklogConfig(ctx.db) : null;
    const emitIdx = kind === 'resume' ? [] :
      kind === 'normal' ? freshInserted :
      backlog && backlog.enabled ? pickBacklogPush(posts, freshInserted, backlog, nowSec) : [];
    for (const i of emitIdx) {
      const p = posts[i]!;
      const src = fetched.tweets[i]; // posts 与 tweets 同序（posts 就是 tweets.map 出来的）
      const sig: Signal = {
        source: this.name,
        kind: 'feed_post',
        uid: screenName,
        roomId: '',
        ts: nowSec,
        payload: {
          platform: p.platform, itemId: p.itemId, type: p.type,
          text: p.text, pics: p.pics, pubTs: p.pubTs, url: p.url,
          // 引用只在免登录回退路线可知；RSS 帖缺省 = 未知（规则里的 quote 筛选据此不命中）
          ...(src?.isQuote !== undefined ? { isQuote: src.isQuote } : {}),
        },
      };
      ctx.bus.emit(sig);
    }
    const viaNote = `（via ${fetched.via}${fetched.host ? ' ' + fetched.host : ''}）`;
    if (kind === 'resume') {
      log.info(`@${screenName} 恢复轮静默归档 ${inserted.length} 条（主动关闭期间的内容不补推）`);
    } else if (kind === 'normal') {
      if (emitIdx.length > 0) log.info(`@${screenName} 新推文 ${emitIdx.length} 条${viaNote}`);
      const historical = inserted.length - freshInserted.length;
      if (historical > 0) log.info(`@${screenName} ${historical} 条早于游标的历史推文仅归档${viaNote}`);
    } else if (emitIdx.length === 0) {
      log.info(`@${screenName} 首轮归档 ${inserted.length} 条（静默，不发信号）`);
    } else {
      log.info(`@${screenName} 首轮补推 ${emitIdx.length} 条，上限外跳过 ${freshInserted.length - emitIdx.length} 条${viaNote}`);
    }

    // 头像最后做：下载慢也不能挡 feed_post 信号。账号还没有本地头像且这轮抠到了 URL
    // → 经代理落盘缓存，回写文件名；失败静默，下轮再试（已有头像不重复下载）。
    if (!acc.avatar && fetched.avatarUrl && this.opts.avatarCacheDir) {
      const saver = this.opts.avatarSaver ?? cacheXAvatar;
      const avatar = await saver(fetched.avatarUrl, this.opts.avatarCacheDir, this.opts.proxyUrl);
      if (avatar) ctx.db.touchXAccount(acc.id, { avatar });
    }
    return { acc, ok: true, via: fetched.via, host: fetched.host };
  }

  /**
   * 主路线 Nitter RSS；失败且开了回退时走免登录 HTML。
   * 回退路线用 `sinceId` 只取增量详情，避免每次把最新十几条都换成单推请求。
   * 抛出的 FeedFetchError.scope 取主路线（nitter）的责任归属——回退只是备，
   * 链路告警的原因按主路线说。
   */
  private async fetchTimeline(screenName: string, sinceId: string | null): Promise<TimelineFetch> {
    const { proxyUrl, instances, fallbackHtml } = this.opts;
    let rssError: FeedFetchError | null = null;
    if (instances.length > 0) {
      try {
        const rss = this.opts.rssFetcher
          ? await this.opts.rssFetcher(instances, screenName)
          : await fetchFromAnyInstance(instances, screenName, proxyUrl);
        return { tweets: rss.tweets, via: 'nitter', host: rss.host, avatarUrl: rss.avatarCdn ?? null, authorName: rss.authorName ?? null };
      } catch (e) {
        rssError = e instanceof FeedFetchError
          ? e
          : new FeedFetchError('instance', e instanceof Error ? e.message : String(e));
      }
    }
    if (!fallbackHtml) {
      throw rssError ?? new FeedFetchError('instance', '没有可用路线（未配置实例且回退已关）');
    }
    try {
      const web = this.opts.webFetcher
        ? await this.opts.webFetcher(screenName, sinceId)
        : await fetchWebTimeline(screenName, proxyUrl, { sinceId });
      return {
        tweets: web.tweets,
        via: 'web',
        host: null,
        cursorId: web.cursorId ?? null,
        cursorAt: web.cursorAt ?? null,
        avatarUrl: web.avatarUrl ?? null,
        authorName: web.authorName ?? null,
      };
    } catch (e) {
      const webMsg = e instanceof Error ? e.message : String(e);
      throw new FeedFetchError(
        rssError ? rssError.scope : e instanceof FeedFetchError ? e.scope : 'web',
        rssError ? `Nitter 失败（${rssError.message}）；回退也失败（${webMsg}）` : `回退路线失败（${webMsg}）`,
      );
    }
  }

  private patchStatus(patch: Partial<XFeedSnapshot>): void {
    this.status = { ...this.status, ...patch };
    this.opts.onStatus?.(this.status);
  }

  // ---- 账号级失败：不推送，持续满阈值落库给面板展示，成功即清 ----

  private onAccountSuccess(acc: XAccount): void {
    const n = this.failures.get(acc.screenName) ?? 0;
    if (n > 0) log.info(`@${acc.screenName} X 时间线拉取恢复正常（此前连续失败 ${n} 次）`);
    this.failures.delete(acc.screenName);
    this.firstFailTs.delete(acc.screenName);
    // 库里的故障标记在 pollAccount 成功路径顺手清（fetchFail: null）
  }

  private onAccountFailure(acc: XAccount): void {
    const nowSec = Math.floor(Date.now() / 1000);
    const n = (this.failures.get(acc.screenName) ?? 0) + 1;
    if (n === 1) this.firstFailTs.set(acc.screenName, nowSec);
    this.failures.set(acc.screenName, n);
    // 落库不在这里做：账号级故障的判定要等 pollOnce 聚合出「链路正常」才成立，
    // 全灭轮里所有账号都在失败，标账号故障是冤枉它们（见 pollOnce 末尾）
  }

  // ---- 链路级失败：一轮全灭才算；聚合告警一条 + canary 退避（见 pollOnce）----

  private restoreLinkHealth(): void {
    const raw = this.ctx!.db.getSetting(LINK_HEALTH_SETTING);
    if (!raw) return;
    try {
      const state = JSON.parse(raw) as Partial<PersistedLinkHealth>;
      if (!Number.isInteger(state.since) || (state.since ?? 0) <= 0) throw new Error('invalid since');
      this.linkDown = true;
      this.linkFailRounds = 1;
      this.linkFirstFailTs = state.since!;
      this.linkAlerted = state.toastAlerted === true;
      this.linkDurationAlerted = state.durationAlerted === true;
    } catch {
      log.warn('X 链路故障状态快照无效，已重置');
      this.ctx!.db.setSetting(LINK_HEALTH_SETTING, '');
    }
  }

  private persistLinkHealth(): void {
    const db = this.ctx!.db;
    if (this.linkFirstFailTs === 0) {
      db.setSetting(LINK_HEALTH_SETTING, '');
      return;
    }
    const state: PersistedLinkHealth = {
      since: this.linkFirstFailTs,
      toastAlerted: this.linkAlerted,
      durationAlerted: this.linkDurationAlerted,
    };
    db.setSetting(LINK_HEALTH_SETTING, JSON.stringify(state));
  }

  private onLinkSuccess(): void {
    const hadIncident = this.linkDown || this.linkFailRounds > 0;
    if (this.linkDown || this.linkFailRounds > 0) {
      log.info(`X 链路抓取恢复正常（此前连续全灭 ${this.linkFailRounds} 轮）`);
    }
    this.linkDown = false;
    this.linkFailRounds = 0;
    this.linkFirstFailTs = 0;
    this.linkAlerted = false;
    this.linkDurationAlerted = false;
    if (hadIncident) this.persistLinkHealth();
  }

  private onLinkFailure(accounts: number, err: string | null, scope: FetchScope | null): void {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.linkFailRounds === 0) {
      this.linkFirstFailTs = nowSec;
      this.persistLinkHealth();
    }
    this.linkFailRounds++;
    this.linkDown = true;
    const durationSec = nowSec - this.linkFirstFailTs;
    // 两级告警都是时间口径（同一根时间轴上的两个点，顺序永不倒挂）：
    // 持续满 healthAlertToastAfterSec → 本机 toast；满 STREAK_QQ_ALERT_AFTER_SEC → 告警 QQ
    const toastSec = this.opts.healthAlertToastAfterSec ?? this.ctx!.config.healthAlertToastAfterSec;
    if (durationSec >= toastSec && !this.linkAlerted) {
      this.linkAlerted = true; // 同一段故障只告警一次，恢复后才复位
      this.persistLinkHealth();
      this.emitLinkAlert(accounts, durationSec, err, scope, false);
    }
    if (durationSec >= STREAK_QQ_ALERT_AFTER_SEC && !this.linkDurationAlerted) {
      this.linkDurationAlerted = true;
      this.persistLinkHealth();
      this.emitLinkAlert(accounts, durationSec, err, scope, true);
    }
  }

  /** 链路告警的一句话原因：按底层分型说真实原因，不猜 */
  private linkReason(scope: FetchScope | null, err: string | null): string {
    if (scope === 'proxy') {
      return `代理不可用（${this.opts.proxyUrl || '未配置'}）`;
    }
    if (scope === 'instance') {
      // 首条实例原因做摘要（剥掉账号前缀与聚合前缀），详情在面板「测试全部」
      const first = (err ?? '').replace(/^@[A-Za-z0-9_]+: /, '').replace(/^全部 \d+ 个实例都失败：/, '').split('；')[0] ?? '';
      return `Nitter 实例全挂（${this.opts.instances.length} 个均失败${first ? `：${first}` : ''}）` +
        (this.opts.fallbackHtml ? '，免登录回退也不可用' : '');
    }
    if (scope === 'web') return '免登录回退路线不可用';
    return err ?? '未知原因';
  }

  private emitLinkAlert(accounts: number, durationSec: number, err: string | null, scope: FetchScope | null, durationAlert: boolean): void {
    const reason = this.linkReason(scope, err);
    // 两级共用同一句式（时间口径统一后，两级只是同一根时间轴上的两个点）
    const message =
      `X 抓取已中断约 ${Math.max(1, Math.round(durationSec / 60))} 分钟：${reason}。` +
      '自动重试中，恢复后自动继续。';
    this.ctx!.bus.emit({
      source: this.name,
      kind: 'health_alert',
      uid: '',
      roomId: '',
      ts: Math.floor(Date.now() / 1000),
      payload: {
        alertKind: 'streak',
        message,
        failures: this.linkFailRounds,
        accounts,
        lastError: err,
        ...(durationAlert ? { durationAlert: true } : {}),
      },
    });
  }
}
