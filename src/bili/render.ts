/** 收藏视频 → 可检索 Markdown 文档：元信息头 + 简介与分段字幕。 */

import type { WireDoc } from '@gety-ai/connector-sdk';
import type { SubtitleSeg } from './api.ts';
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

/** 秒 → m:ss / h:mm:ss（视频内位置显示）。 */
export function positionLabel(seconds: number): string {
	const total = Math.max(0, Math.floor(seconds));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
	return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

function videoUrl(bvid: string, tSeconds?: number): string {
	const base = `https://www.bilibili.com/video/${bvid}`;
	return tSeconds == null || tSeconds <= 0
		? base
		: `${base}?t=${Math.floor(tSeconds)}`;
}

/**
 * 字幕段 → 可读段落：按停顿（句间 >2.5 秒）或每段 ≥120 字切分；
 * AI 字幕原文无标点，短段落 + 时间戳锚点是可读性的关键；段首时间戳深链可在 B 站直接跳到该位置。
 */
export function groupSubtitleParagraphs(
	segments: SubtitleSeg[],
): Array<{ at: number; text: string }> {
	const GAP_SECONDS = 2.5;
	const MAX_PARA_CHARS = 120;
	const paragraphs: Array<{ at: number; text: string }> = [];
	let lastTo: number | null = null;
	for (const seg of segments) {
		const gap = lastTo == null ? Infinity : seg.from - lastTo;
		const current = paragraphs.at(-1);
		if (
			current == null || gap > GAP_SECONDS ||
			current.text.length >= MAX_PARA_CHARS
		) {
			paragraphs.push({ at: seg.from, text: seg.text });
		} else {
			current.text += seg.text;
		}
		lastTo = seg.to > seg.from ? seg.to : (lastTo ?? seg.from);
	}
	return paragraphs;
}

/** 章节粒度：字幕全文每 5 分钟一个 ### 标题，作为阅读目录。 */
const CHAPTER_SECONDS = 300;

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
		ownerMid?: number;
		durationSeconds: number;
		/** 收藏时间（ms；0 = 未收藏）。 */
		favTime: number;
		/** 最近观看时间（ms；0 = 不在历史窗口内）。 */
		viewAt: number;
	},
	subtitleSegments: SubtitleSeg[],
): RenderedVideo {
	const parts: string[] = [`# ${info.title}`, ''];
	const upLink = info.ownerMid
		? `[${info.owner || '未知'}](https://space.bilibili.com/${info.ownerMid})`
		: (info.owner || '未知');
	parts.push(
		`- UP 主：${upLink}`,
		`- 时长：${positionLabel(info.durationSeconds)}`,
	);
	if (info.favTime > 0) {
		parts.push(`- 收藏：${(toRfc3339(info.favTime) ?? '未知').slice(0, 10)}`);
	}
	if (info.viewAt > 0) {
		parts.push(`- 看过：${(toRfc3339(info.viewAt) ?? '未知').slice(0, 10)}`);
	}
	parts.push(`- 链接：[▶ 在 B 站打开](${videoUrl(info.bvid)})`);
	if (info.desc.trim()) {
		parts.push('', `> ${info.desc.trim()}`);
	}
	if (subtitleSegments.length > 0) {
		const paragraphs = groupSubtitleParagraphs(subtitleSegments);
		parts.push(
			'',
			'## 字幕全文',
			'',
			'> B 站字幕原文（AI 识别稿无标点）；已按停顿分段，点段首时间戳跳到视频对应位置。',
			'',
		);
		let chapter: number | null = null;
		for (const paragraph of paragraphs) {
			// 每 5 分钟一个章节标题，作为长视频的阅读目录。
			if (chapter == null || paragraph.at - chapter >= CHAPTER_SECONDS) {
				chapter = paragraph.at;
				parts.push(`### ${positionLabel(chapter)}`, '');
			}
			const label = positionLabel(paragraph.at);
			const link = `**[${label}](${videoUrl(info.bvid, paragraph.at)})**`;
			parts.push(`${link} ${paragraph.text}`, '');
		}
	} else {
		parts.push('', '（该视频没有可检索的字幕）');
	}
	let content = parts.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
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
			owner_mid: info.ownerMid || null,
		},
		docUpdatedAt: toRfc3339(Math.max(info.favTime, info.viewAt)),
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
