/**
 * 免登录回退路线（Nitter 实例全挂时用）：
 *   ① `https://x.com/<screen>` 无 cookie 取 HTML → 抠 `rest_id` 得到**最新推文 id 列表**
 *   ② 对每个新 id 打 `cdn.syndication.twimg.com/tweet-result` 换正文 / 时间 / 图片
 *
 * 为什么这样分工：HTML 里的数据是 React Flight 载荷，id 与正文的配对关系不可靠；
 * 而单推接口给的是干净 JSON。于是 HTML 只用来「发现 id」，详情一律走单推接口。
 *
 * 能力差异（实测，别当 bug）：这条路线的 HTML **拿不到转发**（`retweeted_status_results` 恒 null），
 * 也拿不到引用标记；所以这里产出的推文 `isRetweet` 恒 false——用回退路线时「转发」筛选永不命中。
 * 需要转发就得让 Nitter 实例活着（RSS 是唯一能区分转发的免登录路线）。
 */
import { parseProxyUrl, tunnelFetch, describeTunnelError } from '../../core/proxy.js';
import { normalizeScreenName } from '../../core/x-accounts.js';
import { decodeEntities, FeedFetchError, scopeOfTunnelError, type ParsedTweet } from './nitter.js';

const TWEET_RESULT_HOST = 'cdn.syndication.twimg.com';

export interface WebIdsResult {
  ids: string[];
  /** 页面 `og:image` 抠出的账号头像（pbs.twimg.com 直链）；抠不到为 null */
  avatarUrl: string | null;
  /** 页面 `og:title` 抠出的账号显示名（`名字 (@handle) / X` 形态）；抠不到为 null */
  authorName: string | null;
  accountNotFound: boolean;
  bytes: number;
  ms: number;
}

/** 免登录 HTML → `og:image` 内容（meta 属性顺序不固定，先定位标签再取 content） */
export function parseOgImage(html: string): string | null {
  const tagM = html.match(/<meta[^>]*(?:property|name)="og:image"[^>]*>/);
  if (!tagM) return null;
  const content = tagM[0].match(/content="([^"]+)"/);
  if (!content) return null;
  const url = content[1]!.replace(/&amp;/g, '&').trim();
  return /^https?:\/\//.test(url) ? url : null;
}

/**
 * 免登录 HTML → `og:title` 里的账号显示名。形态是 `渡瀬 結月 (@Watase_Yuzuki) / X` 或
 * `渡瀬 結月 (@Watase_Yuzuki) on X`（2026-10 起 og:title 用后者，`<title>` 仍是前者）：
 * 贪婪匹配剥掉尾部的 `(@handle)`（显示名本身可能含括号，取最后一个）与 ` / X` / ` on X` 后缀。
 * 形态对不上（页面结构变了）返回 null——昵称缺失不影响抓取主流程。
 */
export function parseOgTitleName(html: string): string | null {
  const tagM = html.match(/<meta[^>]*(?:property|name)="og:title"[^>]*>/);
  if (!tagM) return null;
  const content = tagM[0].match(/content="([^"]+)"/);
  if (!content) return null;
  const raw = decodeEntities(content[1]!).trim();
  const m = raw.match(/^(.*)\s*\(@[A-Za-z0-9_]+\)(?:\s*(?:\/|on)\s*X)?\s*$/);
  const name = (m ? m[1]! : '').trim();
  return name || null;
}

/** 免登录 HTML → 全部 rest_id（降序）。Flight/RSC 的引号可能经过多层转义。 */
export function parseWebTweetIds(html: string): string[] {
  const ids = [...new Set([...html.matchAll(/rest_id[^0-9]{0,24}(\d{15,25})/g)].map((m) => m[1]!))];
  return ids.sort((a, b) => (BigInt(b) > BigInt(a) ? 1 : -1));
}

/** 免登录 HTML → 推文 id 列表（降序）。返回空数组 = 页面结构变了或没有推文 */
export async function fetchWebTweetIds(
  screen: string,
  proxyUrl: string,
  opts: { timeoutMs?: number } = {},
): Promise<WebIdsResult> {
  const started = Date.now();
  const proxy = parseProxyUrl(proxyUrl);
  if (!proxy) throw new FeedFetchError('proxy', '未配置代理，无法访问 x.com');
  const user = normalizeScreenName(screen);
  let res;
  try {
    res = await tunnelFetch(`https://x.com/${encodeURIComponent(user)}`, proxy, {
      timeoutMs: opts.timeoutMs ?? 20_000,
      maxBytes: 8 * 1024 * 1024,
    });
  } catch (e) {
    throw new FeedFetchError(scopeOfTunnelError(e, 'web'), `x.com 请求失败：${describeTunnelError(e)}`);
  }
  if (res.status !== 200) throw new FeedFetchError('web', `x.com HTTP ${res.status}`);
  const ids = parseWebTweetIds(res.text);
  return {
    ids,
    avatarUrl: parseOgImage(res.text),
    authorName: parseOgTitleName(res.text),
    accountNotFound: /doesn'?t exist|account doesn'?t exist|このアカウントは存在しません|不存在/i.test(res.text),
    bytes: res.body.length,
    ms: Date.now() - started,
  };
}

export interface AccountVerify {
  checked: boolean;
  ok: boolean;
  /** ok=账号存在；not-found=账号不存在；link=链路原因，判不了 */
  kind: 'ok' | 'not-found' | 'link';
  message: string;
  /** 账号显示名（og:title 抠出）——面板添加账号时顺手种进 nickname（平台事实不收手填）；
   *  链路不通或抠不到为 null，之后由抓取回写补上 */
  name?: string | null;
}

/**
 * 账号存在性校验（面板添加 X 账号时用）。
 *
 * 为什么必须把 `not-found` 与 `link` 分开：面板据此决定「拒绝添加」（敲错了）
 * 还是「照收但提示原因」（代理不通 / 被限流）——代理没开就加不了账号是很烦的体验。
 */
export async function verifyAccount(
  screenName: string,
  proxyUrl: string,
  opts: { timeoutMs?: number } = {},
): Promise<AccountVerify> {
  const user = normalizeScreenName(screenName);
  let res;
  try {
    res = await fetchWebTweetIds(user, proxyUrl, opts);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // fetchWebTweetIds 对非 200 直接抛；404 是「账号不存在」的硬证据，不能混进「链路不通」
    // （否则面板加错账号只会提示「未能校验」，白名单永久接受不存在的 handle）
    if (/HTTP 404/.test(message)) {
      return { checked: true, ok: false, kind: 'not-found', message: 'x.com 返回 404' };
    }
    return { checked: true, ok: false, kind: 'link', message };
  }
  if (res.ids.length > 0) {
    return { checked: true, ok: true, kind: 'ok', name: res.authorName, message: `账号存在（页面含 ${res.ids.length} 条推文）` };
  }
  // profile 页若提供「名字 (@handle)」形态的 og:title，200 + 显示名即可证明账号存在，
  // 同时初始化昵称；只有通用页面外壳时按链路未确认处理，不把空数据当成账号不存在。
  if (res.authorName) {
    return { checked: true, ok: true, kind: 'ok', name: res.authorName, message: '账号存在（profile 页 og:title）' };
  }
  if (res.accountNotFound) {
    return { checked: true, ok: false, kind: 'not-found', message: 'x.com 提示该账号不存在' };
  }
  return {
    checked: true,
    ok: false,
    kind: 'link',
    message: '页面没抓到推文（HTTP 200）——可能是空账号，也可能是页面结构已变',
  };
}

interface SyndicationPhoto {
  url?: string;
}
interface SyndicationMedia {
  type?: string;
  media_url_https?: string;
}
interface SyndicationUser {
  screen_name?: string;
  name?: string;
}
interface SyndicationTweet {
  id_str?: string;
  created_at?: string;
  text?: string;
  lang?: string;
  possibly_sensitive?: boolean;
  is_quote_status?: boolean;
  quoted_tweet?: unknown;
  user?: SyndicationUser;
  mediaDetails?: SyndicationMedia[];
  photos?: SyndicationPhoto[];
  note_tweet?: { note_tweet_results?: { result?: { text?: string } } };
}

/**
 * 单推详情。`token` 只需存在且非空（实测任意值即可，缺失时接口回 200 + `{}`）；
 * 返回 `{}` 说明推文不可见/已删除，必须当失败——空对象不是「没有内容」。
 */
export async function fetchTweetDetail(
  id: string,
  proxyUrl: string,
  opts: { timeoutMs?: number } = {},
): Promise<ParsedTweet> {
  const proxy = parseProxyUrl(proxyUrl);
  if (!proxy) throw new FeedFetchError('proxy', '未配置代理，无法访问 x.com');
  let res;
  try {
    res = await tunnelFetch(`https://${TWEET_RESULT_HOST}/tweet-result?id=${id}&lang=ja&token=dd-claw`, proxy, {
      timeoutMs: opts.timeoutMs ?? 15_000,
      maxBytes: 2 * 1024 * 1024,
    });
  } catch (e) {
    throw new FeedFetchError(scopeOfTunnelError(e, 'web'), `单推接口请求失败：${describeTunnelError(e)}`);
  }
  if (res.status !== 200) throw new FeedFetchError('web', `单推接口 HTTP ${res.status}`);
  let j: SyndicationTweet;
  try {
    j = JSON.parse(res.text) as SyndicationTweet;
  } catch {
    throw new FeedFetchError('web', '单推接口返回的不是 JSON');
  }
  if (!j.id_str) throw new FeedFetchError('web', `推文 ${id} 不可见或已删除（接口返回空对象）`);

  const author = normalizeScreenName(j.user?.screen_name ?? '');
  const pics: string[] = [];
  for (const m of j.mediaDetails ?? []) {
    if (m.media_url_https && !pics.includes(m.media_url_https)) pics.push(m.media_url_https);
  }
  if (pics.length === 0) {
    for (const p of j.photos ?? []) {
      if (p.url && !pics.includes(p.url)) pics.push(p.url);
    }
  }
  const parsed = Date.parse(j.created_at ?? '');
  const longText = j.note_tweet?.note_tweet_results?.result?.text;
  return {
    id: j.id_str,
    author: author || normalizeScreenName(j.user?.name ?? ''),
    isRetweet: false, // 这条路线看不到转发（见文件头的能力差异说明）
    retweetedBy: null,
    text: (longText || j.text || '').trim() || null,
    pics,
    pubTs: Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000),
    url: `https://x.com/${author || 'i'}/status/${j.id_str}`,
    // 引用识别：RSS 给不了，这条路能给（`quoted_tweet` 有内容或 is_quote_status=true）
    isQuote: Boolean(j.quoted_tweet) || j.is_quote_status === true,
  };
}

export interface WebTimelineOptions {
  sinceId?: string | null;
  maxDetails?: number;
  timeoutMs?: number;
  listFetcher?: typeof fetchWebTweetIds;
  detailFetcher?: typeof fetchTweetDetail;
}

/**
 * 回退路线的完整时间线：先拿 id 列表，再只对**新于游标**的 id 取详情。
 * `sinceId` 为 null（该账号首次抓取）时只取最近 `maxDetails` 条——冷启动不做全量详情，
 * 归档够用即可，避免一次打十几个单推请求。
 */
export async function fetchWebTimeline(
  screen: string,
  proxyUrl: string,
  opts: WebTimelineOptions = {},
): Promise<{
  tweets: ParsedTweet[];
  avatarUrl: string | null;
  authorName: string | null;
  cursorId: string | null;
  cursorAt: number | null;
  bytes: number;
  ms: number;
}> {
  const started = Date.now();
  const listed = opts.listFetcher
    ? await opts.listFetcher(screen, proxyUrl, opts)
    : await fetchWebTweetIds(screen, proxyUrl, opts);
  if (listed.ids.length === 0) {
    throw new FeedFetchError('web', 'x.com 返回 200，但未发现任何推文 id（页面结构可能已变或账号无公开推文）');
  }
  const since = opts.sinceId && /^\d+$/.test(opts.sinceId) ? BigInt(opts.sinceId) : null;
  const fresh = since ? listed.ids.filter((id) => BigInt(id) > since) : listed.ids;
  const cap = Math.max(1, opts.maxDetails ?? 10);
  // 冷启动只取最新一屏；增量补抓从最旧的新 id 开始，游标不得越过本轮没处理的项。
  const targets = since ? [...fresh].reverse().slice(0, cap) : fresh.slice(0, cap);
  const owner = normalizeScreenName(screen);
  const tweets: ParsedTweet[] = [];
  const failures: string[] = [];
  let cursorId: string | null = null;
  let cursorAt: number | null = null;
  for (const id of targets) {
    try {
      const detail = opts.detailFetcher
        ? await opts.detailFetcher(id, proxyUrl, opts)
        : await fetchTweetDetail(id, proxyUrl, opts);
      // HTML 还含被引用帖与其他用户的 rest_id；只有账号自己发的帖子进入其时间线。
      if (detail.author === owner) tweets.push(detail);
      cursorId = detail.id;
      cursorAt = detail.pubTs;
    } catch (e) {
      failures.push(e instanceof Error ? e.message : String(e));
      break;
    }
  }
  if (cursorId === null && failures.length > 0) {
    throw new FeedFetchError('web', `首个待处理单推详情失败：${failures.join('；')}`, failures);
  }
  return {
    tweets: tweets.sort((a, b) => b.pubTs - a.pubTs),
    avatarUrl: listed.avatarUrl,
    authorName: listed.authorName,
    cursorId,
    cursorAt,
    bytes: listed.bytes,
    ms: Date.now() - started,
  };
}
