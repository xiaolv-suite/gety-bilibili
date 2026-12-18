import { generateManifestConfig } from './generate-manifest-config.ts';

const watch = Deno.args.includes('--watch');
const root = filePath(new URL('../', import.meta.url));
const entry = filePath(new URL('../src/index.ts', import.meta.url));
const outfile = filePath(new URL('../dist/main.js', import.meta.url));

/**
 * 用 Deno 自带打包器生成单文件入口。
 *
 * 不能用 esbuild + @luca/esbuild-deno-loader：linkedom 与 imapflow 这类
 * 依赖无法解析（`unreachable` / CJS 入口），而 Gety 沙箱禁止运行时
 * npm/远程导入，所有依赖必须打进 dist/main.js。
 */
async function build(): Promise<void> {
	await generateManifestConfig();
	const command = new Deno.Command(Deno.execPath(), {
		args: [
			'bundle',
			'--external',
			'@gety-ai/connector-sdk',
			'--sourcemap=external',
			'-o',
			outfile,
			entry,
		],
		cwd: root,
		stdout: 'inherit',
		stderr: 'inherit',
	});
	const result = await command.output();
	if (!result.success) {
		throw new Error(`deno bundle failed with exit code ${result.code}`);
	}
}

function filePath(url: URL): string {
	const path = decodeURIComponent(url.pathname);
	return Deno.build.os === 'windows' && /^\/[A-Za-z]:/.test(path)
		? path.slice(1)
		: path;
}

await build();

if (watch) {
	await watchSources();
}

async function watchSources(): Promise<void> {
	console.log('Watching src/, manifest.json and deno.json...');
	const watcher = Deno.watchFs([root], { recursive: true });
	let timer: ReturnType<typeof setTimeout> | undefined;
	for await (const event of watcher) {
		if (event.kind === 'access') continue;
		const relevant = event.paths.some((path) => {
			const relative = path.slice(root.length).replace(/^[\\/]+/, '');
			const separator = Deno.build.os === 'windows' ? '\\' : '/';
			return relative === 'manifest.json' || relative === 'deno.json' ||
				relative.startsWith(`src${separator}`);
		});
		if (!relevant) continue;
		if (timer !== undefined) clearTimeout(timer);
		timer = setTimeout(async () => {
			timer = undefined;
			try {
				await build();
			} catch (error) {
				console.error(error instanceof Error ? error.message : error);
			}
		}, 300);
	}
}
