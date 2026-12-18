/** 同步主流程：收藏夹清单 → 逐夹增量 → 预算内逐视频转录 → 统计与诊断。 */

import type { PollResult } from '@gety-ai/connector-sdk';
import { del, upsert } from '@gety-ai/connector-sdk';
import type { NormalizedConfig } from './config.ts';
import {
	AuthError,
	fetchFavFolders,
	fetchFolderPage,
	fetchSelfMid,
	fetchSubtitleSegments,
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

	// 2. 收藏夹 diff：消失的夹 → 其视频全删；数量变化 → 全量重扫该夹。
	let removed = 0;
	for (const [folderId, folder] of Object.entries(state.folders)) {
		const live = folders.find((f) => String(f.id) === folderId);
		if (!live) {
			for (const bvid of folder.vids) {
				const entry = state.videos[bvid];
				if (entry && videoOnlyIn(state, bvid, folderId)) {
					updates.push(del(docId(bvid)));
					delete state.videos[bvid];
					removed += 1;
				}
			}
			delete state.folders[folderId];
			continue;
		}
		if (live.mediaCount !== folder.mediaCount) {
			folder.mediaCount = live.mediaCount;
			folder.lastFavTime = 0; // 触发全量重扫
		}
	}
	stats.deleted += removed;
	if (updates.length >= BATCH_SIZE) yield* flush(updates, state);

	// 3. 逐夹增量：拉收藏时间晚于游标的新视频；拉到游标或预算为止。
	const pending: Array<{ bvid: string; favTime: number; folderId: string }> =
		[];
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
				if (!pending.some((p) => p.bvid === item.bvid)) {
					pending.push({ bvid: item.bvid, favTime: item.favTime, folderId });
				}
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

	// 4. 预算内逐视频收录（新收藏从新到旧）；已知视频不占预算（由存量刷新通道负责），
	//    被预算跳过的收藏夹游标不推进，保证新视频下轮必被收录。
	const nowMs = Date.now();
	const newPending = pending
		.filter((item) => state.videos[item.bvid] == null)
		.filter((item) => !inFailBackoff(state, item.bvid, nowMs))
		.sort((a, b) => b.favTime - a.favTime);
	const budget = newPending.slice(0, config.maxVideosPerPoll);
	const skippedByBudget = newPending.slice(config.maxVideosPerPoll);
	const addedNow = new Set<string>();
	for (const item of budget) {
		if (signal.aborted) break;
		try {
			await syncVideo(ctx, item.bvid, item.favTime, updates, stats, {
				isNew: state.videos[item.bvid] == null,
			});
		} catch (error) {
			rethrowFatal(error);
			recordFailure(state, item.bvid, stats, error);
		}
		addedNow.add(item.bvid);
		if (updates.length >= BATCH_SIZE) yield* flush(updates, state);
	}
	// 跳过的收藏夹：游标回退到「最旧跳过项 −1」，保证下轮它们仍在新鲜集合里。
	const skipMinByFolder = new Map<string, number>();
	for (const item of skippedByBudget) {
		const min = skipMinByFolder.get(item.folderId);
		if (min == null || item.favTime < min) {
			skipMinByFolder.set(item.folderId, item.favTime);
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

	// 5. 存量刷新：round-robin，预算同额；30 分钟内刷过或处于失败退避的跳过。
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
				await syncVideo(ctx, bvid, 0, updates, stats, {});
			} catch (error) {
				rethrowFatal(error);
				recordFailure(state, bvid, stats, error);
			}
		}
	}

	// 6. 收尾：诊断 + 最后一批。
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
		`Bilibili: poll done; folders=${folders.length}; +${stats.added} ~${stats.updated} -${stats.deleted} =${stats.unchanged}; state ${
			estimateStateBytes(state)
		} bytes`,
	);
}

/** 该视频是否只存在于指定收藏夹（其余夹都不含）。 */
function videoOnlyIn(
	state: BiliState,
	bvid: string,
	folderId: string,
): boolean {
	for (const [id, folder] of Object.entries(state.folders)) {
		if (id !== folderId && folder.vids.includes(bvid)) return false;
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

/** 拉取并渲染一个视频：信息 + 简介与字幕，hash 变了才 upsert。 */
async function syncVideo(
	ctx: SyncContext,
	bvid: string,
	favTime: number,
	updates: PollResult['updates'],
	stats: RoundStats,
	options: { isNew?: boolean },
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
	const entry: VideoEntry = state.videos[bvid] ?? { n: bvid, rc: null, lr: 0 };
	entry.lr = Date.now();
	delete state.fails[bvid];
	const rendered = renderVideoDoc(
		{
			bvid,
			title: info.title,
			desc: info.desc,
			owner: info.owner,
			ownerMid: info.ownerMid,
			durationSeconds: info.durationSeconds,
			favTime: favTime || Date.now(),
		},
		subtitleSegments,
	);
	const isNew = options.isNew === true || state.videos[bvid] == null;
	if (!isNew && entry.rc != null && rendered.hash === entry.rc) {
		state.videos[bvid] = { n: rendered.title, rc: entry.rc, lr: entry.lr };
		stats.unchanged += 1;
		return;
	}
	state.videos[bvid] = { n: rendered.title, rc: rendered.hash, lr: entry.lr };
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
