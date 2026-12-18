/** 配置归一化：manifest 字段 → poll 使用的强类型配置。 */

export interface NormalizedConfig {
	/** B 站 SESSDATA Cookie 值（登录态）。 */
	sessdata: string;
	includeSubtitles: boolean;
	maxVideosPerPoll: number;
	/** 单请求硬超时毫秒（未在 manifest 暴露；测试/调优用）。 */
	timeoutMs: number;
}

function clampInt(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	const parsed = typeof value === 'number'
		? value
		: Number.parseInt(String(value ?? ''), 10);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export function normalizeConfig(raw: unknown): NormalizedConfig {
	const config = (raw ?? {}) as Record<string, unknown>;
	const sessdata = String(config.sessdata ?? '').trim();
	if (!sessdata) {
		throw new Error(
			'未配置 B 站 SESSDATA Cookie：浏览器登录 B 站后，F12 → Application → Cookies → bilibili.com 复制 SESSDATA 的值填入连接器设置即可。',
		);
	}
	return {
		sessdata,
		includeSubtitles: config.include_subtitles !== false,
		maxVideosPerPoll: clampInt(config.max_videos_per_poll, 30, 1, 200),
		timeoutMs: clampInt(config.timeout_ms, 20_000, 100, 60_000),
	};
}
