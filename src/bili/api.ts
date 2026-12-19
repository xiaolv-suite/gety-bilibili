/** B 站 API 只读访问：Cookie 鉴权、WBI 签名、温和限速。零写入，只发 GET。 */

import { md5Hex } from './md5.ts';

export const API_BASE = 'https://api.bilibili.com';
/** 每次调用之间的最小间隔（毫秒）：读接口温和限速，避免高频打扰。 */
const CALL_GAP_MS = 400;

export class AuthError extends Error {}
/** 限流：本轮中止，等下个调度周期。 */
export class RateLimitError extends Error {}

export interface ApiCallInfo {
	/** 响应头里的限流余量（B 端不太规范，仅尽力读取）。 */
	remaining: number | null;
}

let lastCallAt = 0;

async function pace(signal?: AbortSignal): Promise<void> {
	const wait = lastCallAt + CALL_GAP_MS - Date.now();
	if (wait > 0) {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, wait);
			signal?.addEventListener('abort', () => {
				clearTimeout(timer);
				reject(new DOMException('Aborted', 'AbortError'));
			}, { once: true });
		});
	}
	lastCallAt = Date.now();
}

export interface BiliOptions {
	sessdata: string;
	signal?: AbortSignal;
	/** 单请求硬超时毫秒数（默认 20s；测试可调小）。 */
	timeoutMs?: number;
}

/** 单请求硬超时：任何一次网络挂起都不能拖死整轮 poll（Gety 里表现为永远 updating）。 */
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * 带硬超时的 fetch：Promise.race 保证即使传输层永不结算也按时拒绝
 * （AbortSignal 只能取消真 fetch，包不住挂死的传输）。
 */
async function fetchWithTimeout(
	url: string | URL,
	init: RequestInit,
	options: BiliOptions,
): Promise<Response> {
	const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	const timeout = AbortSignal.timeout(timeoutMs);
	const signal = options.signal
		? AbortSignal.any([options.signal, timeout])
		: timeout;
	return await Promise.race([
		fetch(url, { ...init, signal }),
		new Promise<never>((_, reject) => {
			timeout.addEventListener('abort', () => {
				reject(
					new DOMException(
						`B 站请求超过 ${timeoutMs}ms 无响应，本轮中止；下个调度周期会自动重试。`,
						'TimeoutError',
					),
				);
			}, { once: true });
		}),
	]);
}

/** GET 一个 B 站 API 端点，校验 code 字段并返回 data。 */
export async function biliGet<T>(
	path: string,
	params: Record<string, string>,
	options: BiliOptions,
): Promise<T> {
	await pace(options.signal);
	const url = new URL(API_BASE + path);
	for (const [key, value] of Object.entries(params)) {
		url.searchParams.set(key, value);
	}
	const response = await fetchWithTimeout(url, {
		headers: {
			Cookie: `SESSDATA=${options.sessdata}`,
			Referer: 'https://www.bilibili.com/',
			'User-Agent':
				'Mozilla/5.0 (Windows NT 10.0; Win64; x64) GetyConnector/0.1',
		},
	}, options);
	const remaining = response.headers.get('x-ratelimit-remaining');
	const body = await response.json().catch(() => null) as
		| { code?: number; message?: string; data?: T }
		| null;
	if (!body || typeof body.code !== 'number') {
		throw new Error(
			`B 站返回了无法解析的响应（HTTP ${response.status}），下个调度周期会自动重试。`,
		);
	}
	if (body.code === -101 || /账号未登录|not.*log/i.test(body.message ?? '')) {
		throw new AuthError(
			'B 站 SESSDATA 已过期或无效：请到浏览器重新复制 Cookie 并更新连接器设置。',
		);
	}
	if (body.code === 429 || body.code === -412) {
		throw new RateLimitError(
			'B 站限流（请求过快），本轮同步中止；下个调度周期会自动重试，无需处理。',
		);
	}
	if (body.code !== 0) {
		throw new Error(
			`B 站接口返回错误（code ${body.code}：${body.message ?? '未知'}）。`,
		);
	}
	void remaining;
	return body.data as T;
}

// ---- WBI 签名（B 站参数防篡改：query 按 key 排序拼接后 md5，追加 w_rid） ----

/** WBI 混排表：把 img/sub key 拼接后的 64 字符按该表重排取前 32 位。 */
const WBI_MIXIN = [
	46,
	47,
	18,
	2,
	53,
	8,
	23,
	32,
	5,
	62,
	29,
	18,
	59,
	51,
	48,
	9,
	31,
	9,
	25,
	43,
	32,
	4,
	33,
	51,
	55,
	40,
	27,
	8,
	35,
	28,
	25,
	13,
	35,
	9,
	46,
	34,
	52,
	15,
	18,
	49,
	24,
	34,
	12,
	30,
	3,
	21,
	17,
	31,
	47,
	20,
	38,
	6,
	53,
	47,
	36,
	9,
	21,
	28,
	10,
	24,
	35,
	55,
	11,
	30,
];

interface WbiKeys {
	imgKey: string;
	subKey: string;
	fetchedAt: number;
}

let wbiCache: WbiKeys | null = null;
const WBI_TTL_MS = 12 * 60 * 60 * 1000;

async function getMixinKey(options: BiliOptions): Promise<string> {
	if (wbiCache && Date.now() - wbiCache.fetchedAt < WBI_TTL_MS) {
		return mixinKeyOf(wbiCache);
	}
	const nav = await biliGet<
		{ wbi_img?: { img_url?: string; sub_url?: string } }
	>(
		'/x/web-interface/nav',
		{},
		options,
	);
	const imgKey = (nav.wbi_img?.img_url ?? '').split('/').pop()
		?.split('.')[0] ?? '';
	const subKey = (nav.wbi_img?.sub_url ?? '').split('/').pop()
		?.split('.')[0] ?? '';
	if (!imgKey || !subKey) {
		throw new Error(
			'无法获取 B 站 WBI 密钥（nav 接口异常），本轮同步中止；下个调度周期会自动重试。',
		);
	}
	wbiCache = { imgKey, subKey, fetchedAt: Date.now() };
	return mixinKeyOf(wbiCache);
}

function mixinKeyOf(keys: WbiKeys): string {
	const combined = keys.imgKey + keys.subKey;
	return WBI_MIXIN.filter((i) => i < combined.length)
		.map((i) => combined[i])
		.join('')
		.slice(0, 32);
}

/** 给参数追加 WBI 签名（w_rid + wts），返回可直接使用的参数集。 */
export async function withWbi(
	params: Record<string, string>,
	options: BiliOptions,
): Promise<Record<string, string>> {
	const mixinKey = await getMixinKey(options);
	const wts = String(Math.floor(Date.now() / 1000));
	const merged: Record<string, string> = { ...params, wts };
	const query = Object.keys(merged)
		.sort()
		.map((key) =>
			`${key}=${encodeURIComponent(merged[key]).replace(/[!'()*]/g, '')}`
		)
		.join('&');
	const wRid = md5Hex(query + mixinKey);
	return { ...merged, w_rid: wRid };
}

// ---- 具体端点 ----

export interface FavFolder {
	id: number;
	title: string;
	mediaCount: number;
}

export async function fetchSelfMid(options: BiliOptions): Promise<number> {
	const nav = await biliGet<{ mid?: number }>(
		'/x/web-interface/nav',
		{},
		options,
	);
	if (!nav.mid) {
		throw new AuthError(
			'无法读取 B 站账号信息（mid 为空）：SESSDATA 可能已过期。',
		);
	}
	return nav.mid;
}

export async function fetchFavFolders(
	mid: number,
	options: BiliOptions,
): Promise<FavFolder[]> {
	const data = await biliGet<{ list?: Array<Record<string, unknown>> }>(
		'/x/v3/fav/folder/created/list-all',
		{ up_mid: String(mid) },
		options,
	);
	return (data.list ?? []).map((f) => ({
		id: Number(f.id),
		title: String(f.title ?? ''),
		mediaCount: Number(f.media_count ?? 0),
	}));
}

export interface FavResource {
	bvid: string;
	favTime: number;
}

/** 拉取收藏夹内容（按收藏时间倒序翻页），返回本页资源。 */
export async function fetchFolderPage(
	folderId: string,
	page: number,
	options: BiliOptions,
): Promise<{ items: FavResource[]; hasMore: boolean; total: number }> {
	const data = await biliGet<{
		medias?: Array<Record<string, unknown>> | null;
		has_more?: boolean;
		total?: number;
	}>(
		'/x/v3/fav/resource/list',
		{
			media_id: String(folderId),
			pn: String(page),
			ps: '20',
			order: 'mtime',
			type: '0',
			platform: 'web',
		},
		options,
	);
	const items = (data.medias ?? [])
		.filter((m) => m.bvid != null)
		.map((m) => ({
			bvid: String(m.bvid),
			favTime: Number(m.fav_time ?? 0) * 1000,
		}));
	return {
		items,
		hasMore: data.has_more === true,
		total: Number(data.total ?? 0),
	};
}

export interface VideoInfo {
	bvid: string;
	title: string;
	desc: string;
	owner: string;
	ownerMid: number;
	durationSeconds: number;
	pubdateMs: number;
	cid: number;
}

export async function fetchVideoInfo(
	bvid: string,
	options: BiliOptions,
): Promise<VideoInfo> {
	const data = await biliGet<Record<string, unknown>>(
		'/x/web-interface/view',
		{ bvid },
		options,
	);
	const owner = (data.owner as Record<string, unknown> | undefined) ?? {};
	return {
		bvid,
		title: String(data.title ?? bvid),
		desc: String(data.desc ?? ''),
		owner: String(owner.name ?? ''),
		ownerMid: Number(owner.mid ?? 0),
		durationSeconds: Number(data.duration ?? 0),
		pubdateMs: Number(data.pubdate ?? 0) * 1000,
		cid: Number(data.cid ?? 0),
	};
}

/** 字幕段：from/to 为视频内秒数，text 为该句原文。 */
export interface SubtitleSeg {
	from: number;
	to: number;
	text: string;
}

export interface HistoryItem {
	bvid: string;
	viewAtMs: number;
}

/** 拉取一页观看历史（按观看时间倒序；business=archive 只看视频投稿）。 */
export async function fetchHistoryPage(
	page: number,
	options: BiliOptions,
): Promise<{ items: HistoryItem[]; hasMore: boolean }> {
	const signed = await withWbi(
		{ pn: String(page), ps: '20', business: 'archive' },
		options,
	);
	const data = await biliGet<{
		list?: Array<Record<string, unknown>> | null;
		has_more?: boolean;
	}>('/x/web-interface/history/search', signed, options);
	const items = (data.list ?? [])
		.map((item) => ({
			bvid: String(
				(item.history as Record<string, unknown> | undefined)?.bvid ?? '',
			),
			viewAtMs: Number(item.view_at ?? 0) * 1000,
		}))
		.filter((item) => item.bvid !== '');
	return { items, hasMore: data.has_more === true };
}

export interface ToviewItem {
	bvid: string;
	addedAtMs: number;
}

/** 拉取稍后再看全量列表（B 站侧上限 512 条）。 */
export async function fetchToview(
	options: BiliOptions,
): Promise<ToviewItem[]> {
	const data = await biliGet<{
		list?: Array<Record<string, unknown>> | null;
	}>('/x/v2/history/toview', {}, options);
	return (data.list ?? [])
		.map((item) => ({
			bvid: String(item.bvid ?? ''),
			addedAtMs: Number(item.add_at ?? 0) * 1000,
		}))
		.filter((item) => item.bvid !== '');
}

/** 取视频字幕时间轴（无字幕/拉取失败返回空数组；字幕 JSON 在另一域名，带 Cookie 拉取）。 */
export async function fetchSubtitleSegments(
	bvid: string,
	cid: number,
	options: BiliOptions,
): Promise<SubtitleSeg[]> {
	if (!cid) return [];
	const signed = await withWbi({ bvid, cid: String(cid) }, options);
	const player = await biliGet<{
		subtitle?: {
			subtitles?: Array<{ lan?: string; subtitle_url?: string }>;
		};
	}>('/x/player/wbi/v2', signed, options);
	const list = player.subtitle?.subtitles ?? [];
	// 人工 CC 优先（通常带标点），否则用第一条（AI 识别稿）。
	const track = list.find((s) => !(s.lan ?? '').startsWith('ai')) ??
		list[0];
	const url = track?.subtitle_url;
	if (!url) return [];
	const subtitleUrl = url.startsWith('//') ? `https:${url}` : url;
	await pace(options.signal);
	const response = await fetchWithTimeout(subtitleUrl, {
		headers: {
			Cookie: `SESSDATA=${options.sessdata}`,
			Referer: 'https://www.bilibili.com/',
		},
	}, options);
	const json = await response.json().catch(() => null) as
		| { body?: Array<{ from?: number; to?: number; content?: string }> }
		| null;
	return (json?.body ?? [])
		.map((item) => ({
			from: Number(item.from ?? 0),
			to: Number(item.to ?? 0),
			text: (item.content ?? '').trim(),
		}))
		.filter((seg) => seg.text.length > 0);
}
