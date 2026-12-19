/** 持久化状态：收藏夹游标（按收藏时间）与视频条目（以 bvid 为键）。 */

export interface FolderState {
	/** 该收藏夹已同步到的最早收藏时间（ms 倒序游标）。 */
	lastFavTime: number;
	/** 上次全量扫描时该夹的视频数（变化触发全量 diff）。 */
	mediaCount: number;
	/** 该夹内的 bvid 集合（上次扫描时）。 */
	vids: string[];
}

export interface VideoEntry {
	/** 上次渲染时的标题。 */
	n: string;
	/** 上次渲染内容 hash。 */
	rc: number | null;
	/** 上次内容刷新时间（epoch ms，round-robin 排序用）。 */
	lr: number;
	/** 收藏时间（epoch ms；0 = 未收藏）。 */
	favTime: number;
	/** 最近观看时间（epoch ms；0 = 不在历史窗口内）。 */
	viewAt: number;
}

export interface SyncDiag {
	signature: number | null;
	updatedAt: string | null;
	lastSuccessAt: string | null;
	lastError: string | null;
	lastCounts: {
		added: number;
		updated: number;
		deleted: number;
		unchanged: number;
		failed: number;
	} | null;
}

export interface BiliState {
	version: 1;
	folders: Record<string, FolderState>;
	videos: Record<string, VideoEntry>;
	/** 近期拉取失败的视频（bvid → 上次失败 epoch ms），退避期内跳过。 */
	fails: Record<string, number>;
	/** 观看历史窗口内当前保留的 bvid（开关关闭时为空）。 */
	historyVids: string[];
	/** 稍后再看列表当前的 bvid（开关关闭时为空）。 */
	toviewVids: string[];
	diag: SyncDiag;
}

/** 失败退避：24 小时内不再重试该视频（失效视频/瞬时故障都适用）。 */
export const FAIL_BACKOFF_MS = 24 * 60 * 60 * 1000;
/** 失败备忘保留 30 天，防无限增长。 */
const FAIL_PRUNE_MS = 30 * 24 * 60 * 60 * 1000;

export function emptyState(): BiliState {
	return {
		version: 1,
		folders: {},
		videos: {},
		fails: {},
		historyVids: [],
		toviewVids: [],
		diag: {
			signature: null,
			updatedAt: null,
			lastSuccessAt: null,
			lastError: null,
			lastCounts: null,
		},
	};
}

export function normalizeState(raw: unknown): BiliState {
	const base = emptyState();
	if (raw == null || typeof raw !== 'object') return base;
	const state = raw as Partial<BiliState>;
	if (
		state.version !== 1 || typeof state.videos !== 'object' ||
		state.videos == null
	) {
		return base;
	}
	const folders: Record<string, FolderState> = {};
	for (const [id, f] of Object.entries(state.folders ?? {})) {
		if (f == null || typeof f !== 'object') continue;
		const folder = f as Partial<FolderState>;
		folders[id] = {
			lastFavTime: typeof folder.lastFavTime === 'number'
				? folder.lastFavTime
				: 0,
			mediaCount: typeof folder.mediaCount === 'number'
				? folder.mediaCount
				: -1,
			vids: Array.isArray(folder.vids) ? folder.vids.map(String) : [],
		};
	}
	const videos: Record<string, VideoEntry> = {};
	for (const [bvid, entry] of Object.entries(state.videos)) {
		if (entry == null || typeof entry !== 'object') continue;
		const e = entry as Partial<VideoEntry>;
		if (typeof e.n !== 'string' || !e.n) continue;
		videos[bvid] = {
			n: e.n,
			rc: typeof e.rc === 'number' ? e.rc : null,
			lr: typeof e.lr === 'number' ? e.lr : 0,
			favTime: typeof e.favTime === 'number' ? e.favTime : 0,
			viewAt: typeof e.viewAt === 'number' ? e.viewAt : 0,
		};
	}
	const fails: Record<string, number> = {};
	const pruneBefore = Date.now() - FAIL_PRUNE_MS;
	for (const [bvid, failedAt] of Object.entries(state.fails ?? {})) {
		if (typeof failedAt === 'number' && failedAt > pruneBefore) {
			fails[bvid] = failedAt;
		}
	}
	return {
		version: 1,
		folders,
		videos,
		fails,
		historyVids: Array.isArray(state.historyVids)
			? state.historyVids.map(String)
			: [],
		toviewVids: Array.isArray(state.toviewVids)
			? state.toviewVids.map(String)
			: [],
		diag: normalizeDiag(state.diag),
	};
}

function normalizeDiag(raw: unknown): SyncDiag {
	const empty = emptyState().diag;
	if (raw == null || typeof raw !== 'object') return empty;
	const diag = raw as Partial<SyncDiag>;
	const counts = diag.lastCounts;
	return {
		signature: typeof diag.signature === 'number' ? diag.signature : null,
		updatedAt: typeof diag.updatedAt === 'string' ? diag.updatedAt : null,
		lastSuccessAt: typeof diag.lastSuccessAt === 'string'
			? diag.lastSuccessAt
			: null,
		lastError: typeof diag.lastError === 'string' ? diag.lastError : null,
		lastCounts: counts != null && typeof counts === 'object'
			? {
				added: Number((counts as Record<string, unknown>).added ?? 0) || 0,
				updated: Number((counts as Record<string, unknown>).updated ?? 0) || 0,
				deleted: Number((counts as Record<string, unknown>).deleted ?? 0) || 0,
				unchanged: Number((counts as Record<string, unknown>).unchanged ?? 0) ||
					0,
				failed: Number((counts as Record<string, unknown>).failed ?? 0) || 0,
			}
			: null,
	};
}

export function estimateStateBytes(state: BiliState): number {
	return new TextEncoder().encode(JSON.stringify(state)).byteLength;
}

/** 内容 hash（djb2）：检测渲染结果是否变化，变了才 upsert。 */
export function contentHash(content: string): number {
	let hash = 5381;
	for (let i = 0; i < content.length; i++) {
		hash = ((hash << 5) + hash + content.charCodeAt(i)) | 0;
	}
	return hash;
}
