/** 收藏视频 → 可检索 Markdown 文档：元信息头 + 简介与字幕全文。 */

import type { WireDoc } from '@gety-ai/connector-sdk';
import { contentHash } from './state.ts';

/** 单篇文档截断上限（字符）。 */
export const MAX_DOC_CHARS = 120_000;
/** 单条字幕文本截断上限。 */
export const MAX_SECTION_CHARS = 30_000;

export const DOC_ID_PREFIX = 'xiaolv-bilibili:video:';
export const STATUS_DOC_ID = 'xiaolv-bilibili:sync-status';

export function docId(bvid: string): string {
	return `${DOC_ID_PREFIX}${bvid}`;
}

/** 秒 → RFC3339（UTC，无时区漂移）。 */
export function toRfc3339(ms: number | null): string | null {
	if (!Number.isFinite(ms ?? NaN) || (ms ?? 0) <= 0) return null;
	return new Date(ms as number).toISOString();
}

export interface RenderedVideo {
	id: string;
	title: string;
	content: string;
	hash: number;
	metadata: Record<string, string | number | null>;
	docUpdatedAt: string | null;
}

export function renderVideoDoc(
	info: {
		bvid: string;
		title: string;
		desc: string;
		owner: string;
		durationSeconds: number;
		favTime: number;
	},
	subtitleText: string,
): RenderedVideo {
	const mmss = (seconds: number): string => {
		const m = Math.floor(seconds / 60);
		const s = seconds % 60;
		return `${m}:${String(s).padStart(2, '0')}`;
	};
	const parts: string[] = [`# ${info.title}`, ''];
	parts.push(
		`- UP 主：${info.owner || '未知'}`,
		`- 时长：${mmss(info.durationSeconds)}`,
		`- 收藏：${(toRfc3339(info.favTime) ?? '未知').slice(0, 10)}`,
		`- 链接：https://www.bilibili.com/video/${info.bvid}`,
	);
	if (info.desc.trim()) {
		parts.push('', `> ${info.desc.trim()}`);
	}
	if (subtitleText.trim()) {
		parts.push('', '## 字幕全文', '', subtitleText.trim());
	} else {
		parts.push('', '（该视频没有可检索的字幕）');
	}
	let content = parts.join('\n');
	if (content.length > MAX_DOC_CHARS) {
		content = `${content.slice(0, MAX_DOC_CHARS)}\n\n> （文档过长，已截断。）`;
	}
	return {
		id: docId(info.bvid),
		title: info.title,
		content,
		hash: contentHash(content),
		metadata: {
			bvid: info.bvid,
			owner: info.owner || null,
		},
		docUpdatedAt: toRfc3339(info.favTime),
	};
}

export interface StatusCounts {
	added: number;
	updated: number;
	deleted: number;
	unchanged: number;
	failed: number;
}

export function renderStatusDoc(
	state: import('./state.ts').BiliState,
	fallbackNow: string,
): { doc: WireDoc; signature: number } {
	const diag = state.diag;
	const latest = diag.lastSuccessAt ?? diag.updatedAt ?? fallbackNow;
	const lines: string[] = [
		'# Bilibili 收藏同步状态',
		'',
		`更新：${latest}`,
		'',
		`- 已收录视频：${Object.keys(state.videos).length}`,
		`- 收藏夹：${Object.keys(state.folders).length}`,
	];
	if (diag.lastCounts) {
		const c = diag.lastCounts;
		const failedNote = c.failed > 0
			? ` · 失败 ${c.failed}（24 小时后自动重试）`
			: '';
		lines.push(
			`- 最近一轮：新增 ${c.added} · 更新 ${c.updated} · 删除 ${c.deleted} · 无变化 ${c.unchanged}${failedNote}`,
		);
	}
	if (diag.lastError) {
		lines.push('', `> 最近错误：${diag.lastError}`);
	}
	const content = lines.join('\n');
	return {
		doc: {
			id: STATUS_DOC_ID,
			title: 'Bilibili 收藏同步状态',
			content,
			content_format: 'markdown',
			doc_type: 'bilibili:sync-status',
		},
		signature: contentHash(content),
	};
}
