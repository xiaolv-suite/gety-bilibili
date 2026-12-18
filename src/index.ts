import { Connector, type PollResult } from '@gety-ai/connector-sdk';
import type { ManifestConfig } from './gen/manifest.d.ts';
import { normalizeConfig } from './bili/config.ts';
import { type BiliState, normalizeState } from './bili/state.ts';
import { runSync } from './bili/sync.ts';

/** Bilibili 收藏连接器：只读同步收藏夹视频为可检索 Markdown。 */
export default class BilibiliConnector
	extends Connector<ManifestConfig, BiliState> {
	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		const config = normalizeConfig(this.config);
		const state = normalizeState(this.lastState);
		yield* runSync({ config, state, signal: this.signal });
	}
}
