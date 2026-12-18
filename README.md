# gety-bilibili

小驴思源生态配套 · Gety 社区连接器：只读同步 B 站收藏夹为可检索 Markdown。

## 功能

- **收藏检索**：视频标题、UP 主、简介、时长、收藏日期与**字幕全文**（含 AI 字幕）全部可全文检索（fast_text：`owner`、`bvid`）。
- **省预算设计**：按 `每轮最多处理视频数`（默认 30）从新收藏到旧逐轮补齐；存量内容轮转刷新（30 分钟节流）；分批让渡，中断不清进度。
- **安全无风险**：只读 GET + 温和限速（单次调用间隔 400ms+），不存在写操作封号问题；凭据只存本机 Gety 配置，日志/错误不回显。

## 配置

| 字段 | 说明 |
| --- | --- |
| SESSDATA Cookie | 必填；浏览器 B 站登录态 Cookie（过期后连接器会提示，重新复制即可） |
| 收录视频字幕 | 默认开；有字幕（含 AI 字幕）的视频全文入索引 |
| 每轮最多处理视频数 | 默认 30（1–200） |

## 开发

```sh
deno task verify     # sync + fmt + lint + check + test + build
deno task runner     # 构建并用 .env 配置跑一轮真实 poll（快照写入 dev/runs/）
```

## 发布红线

未经孙堃确认不 push、不发 npm。

## License

Apache-2.0
