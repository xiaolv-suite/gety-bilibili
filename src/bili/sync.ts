/** 同步主流程：收藏夹 + 可选观看历史/稍后再看 → 多来源统一预算逐视频转录 → 统计与诊断。 */

import type { PollResult } from '@gety-ai/connector-sdk';
import { del, upsert } from '@gety-ai/connector-sdk';
import type { NormalizedConfig } from './config.ts';
import {
	AuthError,
	fetchFavFolders,
	fetchFolderPage,
	fetchHistoryPage,
	fetchSelfMid,
	fetchSubtitleSegments,
	fetchToview,
	fetchVideoInfo,
	RateLimitError,
	type SubtitleSeg,
} from './api.ts';
import {
	type BiliState,
	estimateStateBytes,
	FAIL_BACKOFF_MS,
	type FolderState,
	type VideoEntry,
} from './state.ts';
import { docId, renderStatusDoc, renderVideoDoc } from './render.ts';

const BATCH_SIZE = 50;
/** 内容刷新节流：30 分钟内刷过的视频本轮跳过。 */
const REFRESH_MIN_INTERVAL_MS = 30 * 60 * 1000;
/** 历史最多翻 200 页（20 条/页），防意外死循环。 */
const HISTORY_MAX_PAGES = 200;

export interface SyncContext {
	config: NormalizedConfig;
	state: BiliState;
	signal: AbortSignal;
}

interface RoundStats {
	added: number;
	updated: number;
	deleted: number;
	unchanged: number;
	failed: number;
}

/** 待收录条目：来源用于更新 entry 的对应时间字段。 */
type Source = 'fav' | 'history' | 'toview';

interface PendingItem {
	bvid: string;
	/** 排序用时间（收藏时间/观看时间/加入稍后再看时间，ms）。 */
	timeMs: number;
	source: Source;
	/** 来源为收藏夹时的夹 id（预算跳过后回退游标用）。 */
	folderId?: string;
	favTime?: number;
	viewAt?: number;
}

/** 单视频失败不中断整轮；认证/限流/网络超时这类全局性错误向上抛（本轮中止，下周期重试）。 */
function rethrowFatal(error: unknown): void {
	const isTimeout = error instanceof DOMException &&
		error.name === 'TimeoutError';
	if (
		error instanceof AuthError || error instanceof RateLimitError ||
		isTimeout
	) {
		throw error;
	}
}

/** 该视频是否处于失败退避期内（24 小时内失败过）。 */
function inFailBackoff(state: BiliState, bvid: string, now: number): boolean {
	const failedAt = state.fails[bvid];
	return failedAt != null && now - failedAt < FAIL_BACKOFF_MS;
}

export async function* runSync(
	ctx: SyncContext,
): AsyncGenerator<PollResult, void, unknown> {
	const nowIso = new Date().toISOString();
	try {
		yield* runSyncInner(ctx, nowIso);
	} catch (error) {
		ctx.state.diag.lastError = String(
			error instanceof Error ? error.message : error,
		).slice(0, 240);
		const { doc, signature } = renderStatusDoc(ctx.state, nowIso);
		ctx.state.diag.signature = signature;
		ctx.state.diag.updatedAt = nowIso;
		yield { updates: [upsert(doc)] };
		throw error;
	}
}

async function* runSyncInner(
	ctx: SyncContext,
	nowIso: string,
): AsyncGenerator<PollResult, void, unknown> {
	const { config, state, signal } = ctx;
	const updates: PollResult['updates'] = [];
	const stats: RoundStats = {
		added: 0,
		updated: 0,
		deleted: 0,
		unchanged: 0,
		failed: 0,
	};
	const opts = {
		sessdata: config.sessdata,
		signal,
		timeoutMs: config.timeoutMs,
	};

	// 1. 账号与收藏夹清单。
	const mid = await fetchSelfMid(opts);
	const folders = await fetchFavFolders(mid, opts);

	// 2. 逐夹增量：拉收藏时间晚于游标的新视频。
	const pending: PendingItem[] = [];
	const pendingByBvid = new Map<string, PendingItem>();
	const addPending = (item: PendingItem): void => {
		const existing = pendingByBvid.get(item.bvid);
		if (!existing) {
			pendingByBvid.set(item.bvid, item);
			pending.push(item);
			return;
		}
		// 同一视频多来源命中：合并各来源的时间与夹信息，文档渲染用并集。
		if (item.favTime != null) {
			existing.favTime = item.favTime;
			existing.folderId = item.folderId ?? existing.folderId;
		}
		if (item.viewAt != null) existing.viewAt = item.viewAt;
		existing.timeMs = Math.max(existing.timeMs, item.timeMs);
	};
	const scanOldest = new Map<string, number>();
	for (const folder of folders) {
		const folderId = String(folder.id);
		const folderState: FolderState = state.folders[folderId] ??
			{ lastFavTime: 0, mediaCount: folder.mediaCount, vids: [] };
		let page = 1;
		let cursor = folderState.lastFavTime;
		let scanned = 0;
		while (!signal.aborted) {
			const { items, hasMore } = await fetchFolderPage(folderId, page, opts);
			const fresh = items.filter((item) => item.favTime > cursor);
			for (const item of fresh) {
				if (!folderState.vids.includes(item.bvid)) {
					folderState.vids.push(item.bvid);
				}
				addPending({
					bvid: item.bvid,
					timeMs: item.favTime,
					source: 'fav',
					folderId,
					favTime: item.favTime,
				});
			}
			// 游标必须在本页更新后再判断是否继续——否则最后一页永远推不动游标。
			const oldest = items.at(-1)?.favTime ?? 0;
			if (oldest > cursor) cursor = oldest;
			if (fresh.length === 0 || !hasMore) break;
			scanned = items.length;
			page += 1;
			if (scanned > 200) break;
		}
		// 本轮扫描到的最旧点暂存；是否推进游标在预算处理后决定。
		const prev = folderState.lastFavTime;
		scanOldest.set(folderId, prev === 0 ? cursor : Math.min(prev, cursor));
		state.folders[folderId] = folderState;
	}

	// 3. 观看历史（可选）：按观看时间倒序整段重算保留窗口（时间范围 + 数量上限）。
	const historyKept: string[] = [];
	if (config.includeHistory && !signal.aborted) {
		const cutoff = Date.now() - config.historySinceDays * 86_400_000;
		const seen = new Set<string>();
		let stopped = false;
		for (let page = 1; page <= HISTORY_MAX_PAGES && !stopped; page++) {
			const { items, hasMore } = await fetchHistoryPage(page, opts);
			if (items.length === 0) break;
			for (const item of items) {
				if (item.viewAtMs > 0 && item.viewAtMs < cutoff) {
					stopped = true; // 时间倒序，后面更旧，全部出窗
					break;
				}
				if (seen.has(item.bvid)) continue;
				seen.add(item.bvid);
				if (historyKept.length >= config.historyMaxItems) {
					stopped = true; // 列表按时间倒序，到上限即可停
					break;
				}
				historyKept.push(item.bvid);
				addPending({
					bvid: item.bvid,
					timeMs: item.viewAtMs,
					source: 'history',
					viewAt: item.viewAtMs,
				});
			}
			if (stopped || !hasMore) break;
		}
	}

	// 4. 稍后再看（可选）：全量小列表重算。
	const toviewKept: string[] = [];
	if (config.includeToview && !signal.aborted) {
		for (const item of await fetchToview(opts)) {
			if (!toviewKept.includes(item.bvid)) toviewKept.push(item.bvid);
			addPending({
				bvid: item.bvid,
				timeMs: item.addedAtMs,
				source: 'toview',
			});
		}
	}

	// 5. 收藏夹 diff：消失的夹 → 其视频删除（仍被历史/稍后再看引用的除外）；数量变化 → 全量重扫该夹。
	let removed = 0;
	for (const [folderId, folder] of Object.entries(state.folders)) {
		const live = folders.find((f) => String(f.id) === folderId);
		if (!live) {
			// 先把消失的夹从引用表摘除，再判断各视频是否还有别的来源引用。
			delete state.folders[folderId];
			for (const bvid of folder.vids) {
				if (
					state.videos[bvid] &&
					unreferenced(state, bvid, historyKept, toviewKept)
				) {
					updates.push(del(docId(bvid)));
					delete state.videos[bvid];
					removed += 1;
				}
			}
			continue;
		}
		if (live.mediaCount !== folder.mediaCount) {
			folder.mediaCount = live.mediaCount;
			folder.lastFavTime = 0; // 触发全量重扫
		}
	}
	stats.deleted += removed;
	if (updates.length >= BATCH_SIZE) yield* flush(updates, state);

	// 6. 历史/稍后再看淘汰 diff：掉出保留窗口且无任何来源引用 → 删文档。
	for (const bvid of state.historyVids) {
		if (
			!historyKept.includes(bvid) &&
			state.videos[bvid] &&
			unreferenced(state, bvid, historyKept, toviewKept)
		) {
			updates.push(del(docId(bvid)));
			delete state.videos[bvid];
			stats.deleted += 1;
		}
	}
	for (const bvid of state.toviewVids) {
		if (
			!toviewKept.includes(bvid) &&
			state.videos[bvid] &&
			unreferenced(state, bvid, historyKept, toviewKept)
		) {
			updates.push(del(docId(bvid)));
			delete state.videos[bvid];
			stats.deleted += 1;
		}
	}
	state.historyVids = historyKept;
	state.toviewVids = toviewKept;
	if (updates.length >= BATCH_SIZE) yield* flush(updates, state);

	// 7. 预算内逐视频收录（全部来源按时间从新到旧统一排序）；已知视频不占预算
	//    （由存量刷新通道负责），被预算跳过的收藏夹游标不推进，保证下轮必被收录。
	const nowMs = Date.now();
	const newPending = pending
		.filter((item) => state.videos[item.bvid] == null)
		.filter((item) => !inFailBackoff(state, item.bvid, nowMs))
		.sort((a, b) => b.timeMs - a.timeMs);
	const budget = newPending.slice(0, config.maxVideosPerPoll);
	const skippedByBudget = newPending.slice(config.maxVideosPerPoll);
	const addedNow = new Set<string>();
	for (const item of budget) {
		if (signal.aborted) break;
		try {
			await syncVideo(ctx, item.bvid, updates, stats, {
				source: item.source,
				favTime: item.favTime,
				viewAt: item.viewAt,
				isNew: true,
			});
		} catch (error) {
			rethrowFatal(error);
			recordFailure(state, item.bvid, stats, error);
		}
		addedNow.add(item.bvid);
		if (updates.length >= BATCH_SIZE) yield* flush(updates, state);
	}
	// 跳过的收藏夹：游标回退到「最旧跳过项 −1」，保证下轮它们仍在新鲜集合里。
	// 历史/稍后再看每轮整段重算保留窗口，跳过项下轮自然重现，无需游标处理。
	const skipMinByFolder = new Map<string, number>();
	for (const item of skippedByBudget) {
		if (item.source !== 'fav' || item.favTime == null) continue;
		const min = skipMinByFolder.get(item.folderId!);
		if (min == null || item.favTime < min) {
			skipMinByFolder.set(item.folderId!, item.favTime);
		}
	}
	for (const [folderId, folder] of Object.entries(state.folders)) {
		const skipMin = skipMinByFolder.get(folderId);
		if (skipMin != null) {
			folder.lastFavTime = Math.min(
				folder.lastFavTime === 0 ? Number.MAX_SAFE_INTEGER : folder.lastFavTime,
				skipMin - 1,
			);
		} else {
			const scan = scanOldest.get(folderId);
			if (scan != null) folder.lastFavTime = scan;
		}
	}

	// 8. 存量刷新：round-robin，预算同额；30 分钟内刷过或处于失败退避的跳过。
	if (!signal.aborted) {
		const now = Date.now();
		const candidates = Object.keys(state.videos)
			.filter((bvid) => !addedNow.has(bvid))
			.filter((bvid) => !inFailBackoff(state, bvid, now))
			.filter((bvid) => {
				const entry = state.videos[bvid];
				return entry.rc == null || now - entry.lr >= REFRESH_MIN_INTERVAL_MS;
			})
			.sort((a, b) => state.videos[a].lr - state.videos[b].lr)
			.slice(0, config.maxVideosPerPoll);
		for (const bvid of candidates) {
			if (signal.aborted) break;
			try {
				await syncVideo(ctx, bvid, updates, stats, {
					source: 'refresh',
				});
			} catch (error) {
				rethrowFatal(error);
				recordFailure(state, bvid, stats, error);
			}
		}
	}

	// 9. 收尾：诊断 + 最后一批。
	state.diag.lastCounts = {
		added: stats.added,
		updated: stats.updated,
		deleted: stats.deleted,
		unchanged: stats.unchanged,
		failed: stats.failed,
	};
	state.diag.lastError = null;
	state.diag.lastSuccessAt = nowIso;
	const { doc, signature } = renderStatusDoc(state, nowIso);
	if (state.diag.signature !== signature) {
		state.diag.signature = signature;
		state.diag.updatedAt = nowIso;
		updates.push(upsert(doc));
	}
	yield* flush(updates, state, true);
	console.log(
		`Bilibili: poll done; folders=${folders.length}; history=${historyKept.length}; toview=${toviewKept.length}; +${stats.added} ~${stats.updated} -${stats.deleted} =${stats.unchanged}; state ${
			estimateStateBytes(state)
		} bytes`,
	);
}

/** 该视频是否已无任何来源引用（收藏夹/历史保留窗口/稍后再看）。 */
function unreferenced(
	state: BiliState,
	bvid: string,
	historyKept: string[],
	toviewKept: string[],
): boolean {
	if (historyKept.includes(bvid) || toviewKept.includes(bvid)) return false;
	for (const folder of Object.values(state.folders)) {
		if (folder.vids.includes(bvid)) return false;
	}
	return true;
}

/** 单视频失败：进退避备忘、计数、告警日志；整轮继续。 */
function recordFailure(
	state: BiliState,
	bvid: string,
	stats: RoundStats,
	error: unknown,
): void {
	state.fails[bvid] = Date.now();
	stats.failed += 1;
	const message = error instanceof Error ? error.message : String(error);
	console.warn(
		`Bilibili: video ${bvid} failed this round (retry after backoff): ${message}`,
	);
}

/** 拉取并渲染一个视频：信息 + 简介与字幕，来源时间并入 entry，hash 变了才 upsert。 */
async function syncVideo(
	ctx: SyncContext,
	bvid: string,
	updates: PollResult['updates'],
	stats: RoundStats,
	options: {
		source: Source | 'refresh';
		favTime?: number;
		viewAt?: number;
		isNew?: boolean;
	},
): Promise<void> {
	const { config, state, signal } = ctx;
	if (signal.aborted) return;

	const info = await fetchVideoInfo(bvid, {
		sessdata: config.sessdata,
		signal,
		timeoutMs: config.timeoutMs,
	});
	let subtitleSegments: SubtitleSeg[] = [];
	if (config.includeSubtitles) {
		subtitleSegments = await fetchSubtitleSegments(bvid, info.cid, {
			sessdata: config.sessdata,
			signal,
			timeoutMs: config.timeoutMs,
		});
	}
	// 拉取成功才动状态：失败时保留原 lr/rc，退避由 fails 备忘负责。
	const entry: VideoEntry = state.videos[bvid] ??
		{ n: bvid, rc: null, lr: 0, favTime: 0, viewAt: 0 };
	entry.lr = Date.now();
	if ((options.favTime ?? 0) > entry.favTime) {
		entry.favTime = options.favTime!;
	}
	if ((options.viewAt ?? 0) > entry.viewAt) {
		entry.viewAt = options.viewAt!;
	}
	delete state.fails[bvid];
	// 渲染用 entry 的并集时间：无论哪个来源触发，结果都一致（hash 稳定，不来回翻转）。
	const rendered = renderVideoDoc(
		{
			bvid,
			title: info.title,
			desc: info.desc,
			owner: info.owner,
			ownerMid: info.ownerMid,
			durationSeconds: info.durationSeconds,
			favTime: entry.favTime,
			viewAt: entry.viewAt,
		},
		subtitleSegments,
	);
	const isNew = options.isNew === true || state.videos[bvid] == null;
	if (!isNew && entry.rc != null && rendered.hash === entry.rc) {
		state.videos[bvid] = {
			n: rendered.title,
			rc: entry.rc,
			lr: entry.lr,
			favTime: entry.favTime,
			viewAt: entry.viewAt,
		};
		stats.unchanged += 1;
		return;
	}
	state.videos[bvid] = {
		n: rendered.title,
		rc: rendered.hash,
		lr: entry.lr,
		favTime: entry.favTime,
		viewAt: entry.viewAt,
	};
	if (isNew) stats.added += 1;
	else stats.updated += 1;
	updates.push(
		upsert({
			id: rendered.id,
			title: rendered.title,
			content: rendered.content,
			content_format: 'markdown',
			metadata: rendered.metadata,
			doc_updated_at: rendered.docUpdatedAt,
			doc_type: 'bilibili:video',
		}),
	);
}

async function* flush(
	updates: PollResult['updates'],
	state: BiliState,
	force = false,
): AsyncGenerator<PollResult, void, unknown> {
	if (updates.length > 0 || force) {
		yield { updates: [...updates], state };
		updates.length = 0;
	}
}
