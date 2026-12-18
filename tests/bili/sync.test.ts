import assert from 'node:assert/strict';
import type { PollResult } from '@gety-ai/connector-sdk';
import { md5Hex } from '../../src/bili/md5.ts';
import { normalizeConfig } from '../../src/bili/config.ts';
import { type BiliState, normalizeState } from '../../src/bili/state.ts';
import { runSync } from '../../src/bili/sync.ts';
import {
	groupSubtitleParagraphs,
	positionLabel,
	toRfc3339,
} from '../../src/bili/render.ts';

interface Handler {
	match: (url: string) => boolean;
	status: number;
	body?: unknown;
	/** true = 请求永远不响应（模拟网络挂起）。 */
	hang?: boolean;
}

function installFetch(handlers: Handler[], log: string[] = []): () => void {
	const original = globalThis.fetch;
	const hangResolvers: Array<() => void> = [];
	globalThis.fetch = (async (input: Request | URL | string) => {
		const url = String(input instanceof Request ? input.url : input);
		log.push(url);
		for (const handler of handlers) {
			if (!handler.match(url)) continue;
			if (handler.hang) {
				return new Promise<Response>((resolve) => {
					hangResolvers.push(() =>
						resolve(new Response('{}', { status: 599 }))
					);
				});
			}
			const result = { status: handler.status, body: handler.body };
			if (result) {
				return new Response(JSON.stringify(result.body), {
					status: result.status,
					headers: { 'content-type': 'application/json' },
				});
			}
		}
		throw new Error(`unrouted fetch: ${url}`);
	}) as typeof fetch;
	return () => {
		globalThis.fetch = original;
		// 放掉挂起的请求，避免事件循环残留 pending promise。
		for (const release of hangResolvers.splice(0)) release();
	};
}

const OK = (body: unknown) => ({ status: 200, body: { code: 0, data: body } });

function standardHandlers(videoExtra: Record<string, unknown> = {}): Handler[] {
	return [
		{
			match: (url: string) => url.includes('/x/web-interface/nav'),
			status: 200,
			body: {
				code: 0,
				data: {
					mid: 42,
					isLogin: true,
					wbi_img: {
						img_url:
							'https://upos-hz-mirrorakam.akamaized.net/upload/2023/img.png',
						sub_url:
							'https://upos-hz-mirrorakam.akamaized.net/upload/2023/sub.png',
					},
				},
			},
		},
		{
			match: (url: string) => url.includes('/x/v3/fav/folder/created/list-all'),
			status: 200,
			body: {
				code: 0,
				data: { list: [{ id: 7, title: '默认收藏夹', media_count: 2 }] },
			},
		},
		{
			match: (url: string) => url.includes('/x/v3/fav/resource/list'),
			status: 200,
			body: {
				code: 0,
				data: {
					has_more: false,
					total: 2,
					medias: [
						{ bvid: 'BV1a', fav_time: 1700000000, title: '视频一' },
						{ bvid: 'BV2b', fav_time: 1699990000, title: '视频二' },
					],
				},
			},
		},
		{
			match: (url: string) => url.includes('/x/web-interface/view?bvid=BV1a'),
			status: 200,
			body: {
				code: 0,
				data: {
					bvid: 'BV1a',
					title: '视频一',
					desc: '这是简介',
					owner: { name: 'UP主甲', mid: 777 },
					duration: 321,
					pubdate: 1699000000,
					cid: 111,
				},
			},
		},
		{
			match: (url: string) => url.includes('/x/web-interface/view?bvid=BV2b'),
			status: 200,
			body: {
				code: 0,
				data: {
					bvid: 'BV2b',
					title: '视频二',
					desc: '',
					owner: { name: 'UP主乙' },
					duration: 65,
					pubdate: 1699000001,
					cid: 222,
				},
				...videoExtra,
			},
		},
		{
			match: (url: string) => url.includes('/x/player/wbi/v2'),
			status: 200,
			body: {
				code: 0,
				data: {
					subtitle: {
						subtitles: [{ subtitle_url: 'https://api.bilibili.com/sub.json' }],
					},
				},
			},
		},
		{
			match: (url: string) => url.includes('/sub.json'),
			status: 200,
			body: {
				code: 0,
				data: { subtitles: [] },
				body: [
					{ from: 0, to: 2.0, content: '字幕第一句' },
					{ from: 6, to: 8, content: '第二句在停顿之后' },
				],
			},
		},
	];
}

function ctx(
	state: unknown,
	overrides: Record<string, unknown> = {},
): {
	config: ReturnType<typeof normalizeConfig>;
	state: BiliState;
	signal: AbortSignal;
} {
	return {
		config: normalizeConfig({ sessdata: 'SESS', ...overrides }),
		state: normalizeState(state),
		signal: new AbortController().signal,
	};
}

async function collect(
	generator: AsyncGenerator<PollResult, void, unknown>,
): Promise<{ batches: PollResult[]; final: BiliState }> {
	const batches: PollResult[] = [];
	for await (const batch of generator) batches.push(batch);
	const last = batches[batches.length - 1];
	assert.ok(last?.state, '最后一批必须携带 state');
	return { batches, final: last.state as BiliState };
}

function videoUpserts(batches: PollResult[]): number {
	return batches.flatMap((b) => b.updates).filter((u) =>
		u.kind === 'upsert' && u.doc.id.startsWith('xiaolv-bilibili:video:')
	).length;
}

Deno.test('md5Hex：标准测试向量', () => {
	assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
	assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
	assert.equal(
		md5Hex('The quick brown fox jumps over the lazy dog'),
		'9e107d9d372bb6826bd81d3542a419d6',
	);
});

Deno.test('首同步：两个收藏视频 → 两条文档（含字幕全文与元信息）', async () => {
	const log: string[] = [];
	const restore = installFetch(standardHandlers(), log);
	try {
		const { batches, final } = await collect(runSync(ctx({})));
		assert.equal(videoUpserts(batches), 2);
		const one = batches.flatMap((b) => b.updates).find((u) =>
			u.kind === 'upsert' && u.doc.id === 'xiaolv-bilibili:video:BV1a'
		);
		assert.ok(one && one.kind === 'upsert');
		assert.equal(one.doc.title, '视频一');
		assert.ok(
			one.doc.content?.includes(
				'UP 主：[UP主甲](https://space.bilibili.com/777)',
			),
			'UP 主应是可点的空间链接',
		);
		assert.equal(
			(one.doc.metadata as Record<string, unknown>).owner_mid,
			777,
		);
		assert.ok(one.doc.content?.includes('5:21'));
		assert.ok(one.doc.content?.includes('字幕第一句'));
		// 原帖链接与字幕分段（停顿 >2.5s 切段）+ 时间戳深链。
		assert.ok(
			one.doc.content?.includes(
				'[▶ 在 B 站打开](https://www.bilibili.com/video/BV1a)',
			),
			'头部应有可点击的 B 站原帖链接',
		);
		assert.ok(
			one.doc.content?.includes(
				'**[0:00](https://www.bilibili.com/video/BV1a)** 字幕第一句',
			),
			'段首应有 0:00 时间戳',
		);
		assert.ok(
			one.doc.content?.includes(
				'\n\n**[0:06](https://www.bilibili.com/video/BV1a?t=6)** 第二句在停顿之后',
			),
			'停顿 >2.5s 应切段并带 ?t= 深链',
		);
		const meta = one.doc.metadata as Record<string, unknown>;
		assert.equal(meta.owner, 'UP主甲');
		assert.equal(final.videos['BV1a'].n, '视频一');
		assert.equal(final.folders['7'].mediaCount, 2);
		assert.ok(
			log.some((url) => url.includes('w_rid=')),
			'player 接口应带 WBI 签名',
		);
	} finally {
		restore();
	}
});

Deno.test('第二轮：收藏夹数量未变 → 存量零更新，状态文档过渡后安静', async () => {
	const first = ctx({});
	const restore = installFetch(standardHandlers());
	let state: BiliState;
	try {
		({ final: state } = await collect(runSync(first)));
	} finally {
		restore();
	}
	let restore2 = installFetch(standardHandlers());
	try {
		const { batches, final } = await collect(runSync(ctx(state)));
	} finally {
		restore2();
	}
	restore2 = installFetch(standardHandlers());
	try {
		const { batches, final } = await collect(runSync(ctx(state)));
		assert.equal(videoUpserts(batches), 0);
		const updates = batches.flatMap((b) => b.updates);
		assert.equal(updates.length, 1);
	} finally {
		restore2();
	}
});

Deno.test('SESSDATA 失效（code -101）→ 认证失败文案', async () => {
	const restore = installFetch([
		{
			match: () => urlIncludesNavOrFav(),
			status: 200,
			body: { code: -101, message: '账号未登录' },
		},
	]);
	function urlIncludesNavOrFav(): boolean {
		return true;
	}
	try {
		await assert.rejects(
			() => collect(runSync(ctx({}))),
			/SESSDATA.*过期|重新复制/,
		);
	} finally {
		restore();
	}
});

Deno.test('限流（code -412）→ 限流文案', async () => {
	const restore = installFetch([
		{
			match: () => true,
			status: 200,
			body: { code: -412, message: '请求被拦截' },
		},
	]);
	try {
		await assert.rejects(
			() => collect(runSync(ctx({}))),
			/限流/,
		);
	} finally {
		restore();
	}
});

Deno.test('include_subtitles=false：不请求字幕接口', async () => {
	const log: string[] = [];
	const restore = installFetch(standardHandlers(), log);
	try {
		await collect(runSync(ctx({}, { include_subtitles: false })));
		assert.ok(
			log.every((url) => !url.includes('/x/player/')),
			'不应请求字幕接口',
		);
	} finally {
		restore();
	}
});

Deno.test('预算：max_videos_per_poll=1 时两轮同步完两个视频', async () => {
	let restore = installFetch(standardHandlers());
	let state: BiliState;
	try {
		({ final: state } = await collect(
			runSync(ctx({}, { max_videos_per_poll: 1 })),
		));
	} finally {
		restore();
	}
	assert.equal(Object.keys(state.videos).length, 1, '首轮只收录 1 个');
	restore = installFetch(standardHandlers());
	try {
		const { final } = await collect(
			runSync(ctx(state, { max_videos_per_poll: 1 })),
		);
		assert.equal(Object.keys(final.videos).length, 2, '下轮补齐');
	} finally {
		restore();
	}
});

Deno.test('收藏夹消失 → 其视频删除', async () => {
	const first = ctx({});
	const restore = installFetch(standardHandlers());
	let state: BiliState;
	try {
		({ final: state } = await collect(runSync(first)));
	} finally {
		restore();
	}
	const emptyFolders = installFetch([
		{
			match: (url: string) => url.includes('/x/web-interface/nav'),
			status: 200,
			body: {
				code: 0,
				data: { mid: 42, wbi_img: { img_url: 'a.png', sub_url: 'b.png' } },
			},
		},
		{
			match: (url: string) => url.includes('/list-all'),
			status: 200,
			body: { code: 0, data: { list: [] } },
		},
	]);
	try {
		const { batches, final } = await collect(runSync(ctx(state)));
		assert.equal(
			batches.flatMap((b) => b.updates).filter((u) => u.kind === 'delete')
				.length,
			2,
		);
		assert.equal(Object.keys(final.videos).length, 0);
	} finally {
		emptyFolders();
	}
});

Deno.test('失效视频（-404）：跳过不中断整轮，退避期内不再重试', async () => {
	// BV2b 的详情接口返回 -404（视频已失效），其余路由照常。
	const handlers = [
		{
			match: (url: string) => url.includes('/x/web-interface/view?bvid=BV2b'),
			status: 200,
			body: { code: -404, message: '啥都木有' },
		},
		...standardHandlers(),
	];
	let restore = installFetch(handlers);
	let state: BiliState;
	try {
		const { batches, final } = await collect(runSync(ctx({})));
		assert.equal(videoUpserts(batches), 1, '只有健康的 BV1a 收录');
		assert.ok(final.fails['BV2b'], '失效视频进退避备忘');
		assert.equal(final.diag.lastCounts?.failed, 1);
		const statusDoc = batches.flatMap((b) => b.updates).find((u) =>
			u.kind === 'upsert' && u.doc.id === 'xiaolv-bilibili:sync-status'
		);
		assert.ok(
			statusDoc && statusDoc.kind === 'upsert' &&
				statusDoc.doc.content?.includes('失败 1'),
			'状态文档应有失败计数',
		);
		state = final;
	} finally {
		restore();
	}
	// 第二轮：BV2b 处于退避期，不应再请求它的详情。
	const log: string[] = [];
	restore = installFetch(handlers, log);
	try {
		const { batches } = await collect(runSync(ctx(state)));
		assert.equal(videoUpserts(batches), 0, '第二轮无新收录');
		assert.ok(
			log.every((url) => !url.includes('/x/web-interface/view?bvid=BV2b')),
			'退避期内不应重试失效视频',
		);
	} finally {
		restore();
	}
});

Deno.test('toRfc3339：UTC 无漂移，非法输入 null', () => {
	assert.equal(toRfc3339(0), null);
	assert.equal(toRfc3339(1700000000000), '2023-11-14T22:13:20.000Z');
});

Deno.test('groupSubtitleParagraphs：停顿切段、超长切段、时间格式', () => {
	const segs = [
		{ from: 0, to: 3, text: 'aaaa' },
		{ from: 3.5, to: 6, text: 'bbbb' }, // 无停顿 → 同段
		{ from: 10, to: 12, text: 'cccc' }, // 间隔 4s > 2.5s → 新段
	];
	const paras = groupSubtitleParagraphs(segs);
	assert.equal(paras.length, 2);
	assert.equal(paras[0].text, 'aaaabbbb');
	assert.equal(paras[0].at, 0);
	assert.equal(paras[1].text, 'cccc');
	assert.equal(paras[1].at, 10);
	// 段内超 120 字 → 强制切段。
	const long = Array.from(
		{ length: 60 },
		(_, i) => ({ from: i * 1.0, to: i * 1.0 + 0.9, text: 'x'.repeat(10) }),
	);
	const longParas = groupSubtitleParagraphs(long);
	assert.ok(longParas.length > 1, '超长应切成多段');
	assert.ok(
		longParas.slice(0, -1).every((p) => p.text.length >= 120),
		'除末段外每段都到阈值才切',
	);
	assert.ok(
		longParas.every((p) => p.text.length <= 129),
		'单段最多超阈值为一条字幕长度',
	);
	// 时间格式：小时进位。
	assert.equal(positionLabel(321), '5:21');
	assert.equal(positionLabel(3725), '1:02:05');
});

Deno.test('网络挂起：请求超时中止本轮（不永久卡死 poll）', async () => {
	const restore = installFetch([
		{
			// BV1a 的详情接口永远不响应，模拟网络挂起。
			match: (url: string) => url.includes('/x/web-interface/view?bvid=BV1a'),
			status: 0,
			body: undefined,
			hang: true,
		},
		...standardHandlers(),
	]);
	try {
		await assert.rejects(
			() => collect(runSync(ctx({}, { timeout_ms: 200 }))),
			/TimeoutError|aborted|超时/,
		);
	} finally {
		restore();
	}
});
