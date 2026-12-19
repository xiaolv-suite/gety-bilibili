// src/index.ts
import { Connector } from "@gety-ai/connector-sdk";

// src/bili/config.ts
function clampInt(value, fallback, min, max) {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}
function normalizeConfig(raw) {
  const config = raw ?? {};
  const sessdata = String(config.sessdata ?? "").trim();
  if (!sessdata) {
    throw new Error("\u672A\u914D\u7F6E B \u7AD9 SESSDATA Cookie\uFF1A\u6D4F\u89C8\u5668\u767B\u5F55 B \u7AD9\u540E\uFF0CF12 \u2192 Application \u2192 Cookies \u2192 bilibili.com \u590D\u5236 SESSDATA \u7684\u503C\u586B\u5165\u8FDE\u63A5\u5668\u8BBE\u7F6E\u5373\u53EF\u3002");
  }
  return {
    sessdata,
    includeSubtitles: config.include_subtitles !== false,
    maxVideosPerPoll: clampInt(config.max_videos_per_poll, 30, 1, 200),
    includeHistory: config.include_history === true,
    historySinceDays: clampInt(config.history_since_days, 90, 1, 3650),
    historyMaxItems: clampInt(config.history_max_items, 300, 1, 5e3),
    includeToview: config.include_toview === true,
    timeoutMs: clampInt(config.timeout_ms, 2e4, 100, 6e4)
  };
}

// src/bili/state.ts
var FAIL_BACKOFF_MS = 24 * 60 * 60 * 1e3;
var FAIL_PRUNE_MS = 30 * 24 * 60 * 60 * 1e3;
function emptyState() {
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
      lastCounts: null
    }
  };
}
function normalizeState(raw) {
  const base = emptyState();
  if (raw == null || typeof raw !== "object") return base;
  const state = raw;
  if (state.version !== 1 || typeof state.videos !== "object" || state.videos == null) {
    return base;
  }
  const folders = {};
  for (const [id, f] of Object.entries(state.folders ?? {})) {
    if (f == null || typeof f !== "object") continue;
    const folder = f;
    folders[id] = {
      lastFavTime: typeof folder.lastFavTime === "number" ? folder.lastFavTime : 0,
      mediaCount: typeof folder.mediaCount === "number" ? folder.mediaCount : -1,
      vids: Array.isArray(folder.vids) ? folder.vids.map(String) : []
    };
  }
  const videos = {};
  for (const [bvid, entry] of Object.entries(state.videos)) {
    if (entry == null || typeof entry !== "object") continue;
    const e = entry;
    if (typeof e.n !== "string" || !e.n) continue;
    videos[bvid] = {
      n: e.n,
      rc: typeof e.rc === "number" ? e.rc : null,
      lr: typeof e.lr === "number" ? e.lr : 0,
      favTime: typeof e.favTime === "number" ? e.favTime : 0,
      viewAt: typeof e.viewAt === "number" ? e.viewAt : 0
    };
  }
  const fails = {};
  const pruneBefore = Date.now() - FAIL_PRUNE_MS;
  for (const [bvid, failedAt] of Object.entries(state.fails ?? {})) {
    if (typeof failedAt === "number" && failedAt > pruneBefore) {
      fails[bvid] = failedAt;
    }
  }
  return {
    version: 1,
    folders,
    videos,
    fails,
    historyVids: Array.isArray(state.historyVids) ? state.historyVids.map(String) : [],
    toviewVids: Array.isArray(state.toviewVids) ? state.toviewVids.map(String) : [],
    diag: normalizeDiag(state.diag)
  };
}
function normalizeDiag(raw) {
  const empty = emptyState().diag;
  if (raw == null || typeof raw !== "object") return empty;
  const diag = raw;
  const counts = diag.lastCounts;
  return {
    signature: typeof diag.signature === "number" ? diag.signature : null,
    updatedAt: typeof diag.updatedAt === "string" ? diag.updatedAt : null,
    lastSuccessAt: typeof diag.lastSuccessAt === "string" ? diag.lastSuccessAt : null,
    lastError: typeof diag.lastError === "string" ? diag.lastError : null,
    lastCounts: counts != null && typeof counts === "object" ? {
      added: Number(counts.added ?? 0) || 0,
      updated: Number(counts.updated ?? 0) || 0,
      deleted: Number(counts.deleted ?? 0) || 0,
      unchanged: Number(counts.unchanged ?? 0) || 0,
      failed: Number(counts.failed ?? 0) || 0
    } : null
  };
}
function estimateStateBytes(state) {
  return new TextEncoder().encode(JSON.stringify(state)).byteLength;
}
function contentHash(content) {
  let hash = 5381;
  for (let i = 0; i < content.length; i++) {
    hash = (hash << 5) + hash + content.charCodeAt(i) | 0;
  }
  return hash;
}

// src/bili/sync.ts
import { del, upsert } from "@gety-ai/connector-sdk";

// src/bili/md5.ts
function toUtf8Bytes(input) {
  return new TextEncoder().encode(input);
}
function rotl(x, n) {
  return (x << n | x >>> 32 - n) >>> 0;
}
function add32(a, b) {
  return a + b >>> 0;
}
var S = [
  7,
  12,
  17,
  22,
  7,
  12,
  17,
  22,
  7,
  12,
  17,
  22,
  7,
  12,
  17,
  22,
  5,
  9,
  14,
  20,
  5,
  9,
  14,
  20,
  5,
  9,
  14,
  20,
  5,
  9,
  14,
  20,
  4,
  11,
  16,
  23,
  4,
  11,
  16,
  23,
  4,
  11,
  16,
  23,
  4,
  11,
  16,
  23,
  6,
  10,
  15,
  21,
  6,
  10,
  15,
  21,
  6,
  10,
  15,
  21,
  6,
  10,
  15,
  21
];
var K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0;
}
function md5Hex(input) {
  const bytes = toUtf8Bytes(input);
  const origLen = bytes.length;
  const bitLen = origLen * 8;
  const padded = (origLen + 8 >> 6) * 64 + 64;
  const buf = new Uint8Array(padded);
  buf.set(bytes);
  buf[origLen] = 128;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padded - 8, bitLen >>> 0, true);
  dv.setUint32(padded - 4, Math.floor(bitLen / 2 ** 32), true);
  let a0 = 1732584193, b0 = 4023233417, c0 = 2562383102, d0 = 271733878;
  const m = new Uint32Array(16);
  for (let off = 0; off < padded; off += 64) {
    for (let i = 0; i < 16; i++) m[i] = dv.getUint32(off + i * 4, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) {
        f = b & c | ~b & d;
        g = i;
      } else if (i < 32) {
        f = d & b | ~d & c;
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = 7 * i % 16;
      }
      f = add32(add32(f, a), add32(K[i], m[g]));
      a = d;
      d = c;
      c = b;
      b = add32(b, rotl(f, S[i]));
    }
    a0 = add32(a0, a);
    b0 = add32(b0, b);
    c0 = add32(c0, c);
    d0 = add32(d0, d);
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true);
  odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true);
  odv.setUint32(12, d0, true);
  return [
    ...out
  ].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// src/bili/api.ts
var API_BASE = "https://api.bilibili.com";
var CALL_GAP_MS = 400;
var AuthError = class extends Error {
};
var RateLimitError = class extends Error {
};
var lastCallAt = 0;
async function pace(signal) {
  const wait = lastCallAt + CALL_GAP_MS - Date.now();
  if (wait > 0) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, wait);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, {
        once: true
      });
    });
  }
  lastCallAt = Date.now();
}
var REQUEST_TIMEOUT_MS = 2e4;
async function fetchWithTimeout(url, init, options) {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([
    options.signal,
    timeout
  ]) : timeout;
  return await Promise.race([
    fetch(url, {
      ...init,
      signal
    }),
    new Promise((_, reject) => {
      timeout.addEventListener("abort", () => {
        reject(new DOMException(`B \u7AD9\u8BF7\u6C42\u8D85\u8FC7 ${timeoutMs}ms \u65E0\u54CD\u5E94\uFF0C\u672C\u8F6E\u4E2D\u6B62\uFF1B\u4E0B\u4E2A\u8C03\u5EA6\u5468\u671F\u4F1A\u81EA\u52A8\u91CD\u8BD5\u3002`, "TimeoutError"));
      }, {
        once: true
      });
    })
  ]);
}
async function biliGet(path, params, options) {
  await pace(options.signal);
  const url = new URL(API_BASE + path);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const response = await fetchWithTimeout(url, {
    headers: {
      Cookie: `SESSDATA=${options.sessdata}`,
      Referer: "https://www.bilibili.com/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) GetyConnector/0.1"
    }
  }, options);
  const remaining = response.headers.get("x-ratelimit-remaining");
  const body = await response.json().catch(() => null);
  if (!body || typeof body.code !== "number") {
    throw new Error(`B \u7AD9\u8FD4\u56DE\u4E86\u65E0\u6CD5\u89E3\u6790\u7684\u54CD\u5E94\uFF08HTTP ${response.status}\uFF09\uFF0C\u4E0B\u4E2A\u8C03\u5EA6\u5468\u671F\u4F1A\u81EA\u52A8\u91CD\u8BD5\u3002`);
  }
  if (body.code === -101 || /账号未登录|not.*log/i.test(body.message ?? "")) {
    throw new AuthError("B \u7AD9 SESSDATA \u5DF2\u8FC7\u671F\u6216\u65E0\u6548\uFF1A\u8BF7\u5230\u6D4F\u89C8\u5668\u91CD\u65B0\u590D\u5236 Cookie \u5E76\u66F4\u65B0\u8FDE\u63A5\u5668\u8BBE\u7F6E\u3002");
  }
  if (body.code === 429 || body.code === -412) {
    throw new RateLimitError("B \u7AD9\u9650\u6D41\uFF08\u8BF7\u6C42\u8FC7\u5FEB\uFF09\uFF0C\u672C\u8F6E\u540C\u6B65\u4E2D\u6B62\uFF1B\u4E0B\u4E2A\u8C03\u5EA6\u5468\u671F\u4F1A\u81EA\u52A8\u91CD\u8BD5\uFF0C\u65E0\u9700\u5904\u7406\u3002");
  }
  if (body.code !== 0) {
    throw new Error(`B \u7AD9\u63A5\u53E3\u8FD4\u56DE\u9519\u8BEF\uFF08code ${body.code}\uFF1A${body.message ?? "\u672A\u77E5"}\uFF09\u3002`);
  }
  void remaining;
  return body.data;
}
var WBI_MIXIN = [
  46,
  47,
  18,
  2,
  53,
  8,
  23,
  32,
  5,
  62,
  29,
  18,
  59,
  51,
  48,
  9,
  31,
  9,
  25,
  43,
  32,
  4,
  33,
  51,
  55,
  40,
  27,
  8,
  35,
  28,
  25,
  13,
  35,
  9,
  46,
  34,
  52,
  15,
  18,
  49,
  24,
  34,
  12,
  30,
  3,
  21,
  17,
  31,
  47,
  20,
  38,
  6,
  53,
  47,
  36,
  9,
  21,
  28,
  10,
  24,
  35,
  55,
  11,
  30
];
var wbiCache = null;
var WBI_TTL_MS = 12 * 60 * 60 * 1e3;
async function getMixinKey(options) {
  if (wbiCache && Date.now() - wbiCache.fetchedAt < WBI_TTL_MS) {
    return mixinKeyOf(wbiCache);
  }
  const nav = await biliGet("/x/web-interface/nav", {}, options);
  const imgKey = (nav.wbi_img?.img_url ?? "").split("/").pop()?.split(".")[0] ?? "";
  const subKey = (nav.wbi_img?.sub_url ?? "").split("/").pop()?.split(".")[0] ?? "";
  if (!imgKey || !subKey) {
    throw new Error("\u65E0\u6CD5\u83B7\u53D6 B \u7AD9 WBI \u5BC6\u94A5\uFF08nav \u63A5\u53E3\u5F02\u5E38\uFF09\uFF0C\u672C\u8F6E\u540C\u6B65\u4E2D\u6B62\uFF1B\u4E0B\u4E2A\u8C03\u5EA6\u5468\u671F\u4F1A\u81EA\u52A8\u91CD\u8BD5\u3002");
  }
  wbiCache = {
    imgKey,
    subKey,
    fetchedAt: Date.now()
  };
  return mixinKeyOf(wbiCache);
}
function mixinKeyOf(keys) {
  const combined = keys.imgKey + keys.subKey;
  return WBI_MIXIN.filter((i) => i < combined.length).map((i) => combined[i]).join("").slice(0, 32);
}
async function withWbi(params, options) {
  const mixinKey = await getMixinKey(options);
  const wts = String(Math.floor(Date.now() / 1e3));
  const merged = {
    ...params,
    wts
  };
  const query = Object.keys(merged).sort().map((key) => `${key}=${encodeURIComponent(merged[key]).replace(/[!'()*]/g, "")}`).join("&");
  const wRid = md5Hex(query + mixinKey);
  return {
    ...merged,
    w_rid: wRid
  };
}
async function fetchSelfMid(options) {
  const nav = await biliGet("/x/web-interface/nav", {}, options);
  if (!nav.mid) {
    throw new AuthError("\u65E0\u6CD5\u8BFB\u53D6 B \u7AD9\u8D26\u53F7\u4FE1\u606F\uFF08mid \u4E3A\u7A7A\uFF09\uFF1ASESSDATA \u53EF\u80FD\u5DF2\u8FC7\u671F\u3002");
  }
  return nav.mid;
}
async function fetchFavFolders(mid, options) {
  const data = await biliGet("/x/v3/fav/folder/created/list-all", {
    up_mid: String(mid)
  }, options);
  return (data.list ?? []).map((f) => ({
    id: Number(f.id),
    title: String(f.title ?? ""),
    mediaCount: Number(f.media_count ?? 0)
  }));
}
async function fetchFolderPage(folderId, page, options) {
  const data = await biliGet("/x/v3/fav/resource/list", {
    media_id: String(folderId),
    pn: String(page),
    ps: "20",
    order: "mtime",
    type: "0",
    platform: "web"
  }, options);
  const items = (data.medias ?? []).filter((m) => m.bvid != null).map((m) => ({
    bvid: String(m.bvid),
    favTime: Number(m.fav_time ?? 0) * 1e3
  }));
  return {
    items,
    hasMore: data.has_more === true,
    total: Number(data.total ?? 0)
  };
}
async function fetchVideoInfo(bvid, options) {
  const data = await biliGet("/x/web-interface/view", {
    bvid
  }, options);
  const owner = data.owner ?? {};
  return {
    bvid,
    title: String(data.title ?? bvid),
    desc: String(data.desc ?? ""),
    owner: String(owner.name ?? ""),
    ownerMid: Number(owner.mid ?? 0),
    durationSeconds: Number(data.duration ?? 0),
    pubdateMs: Number(data.pubdate ?? 0) * 1e3,
    cid: Number(data.cid ?? 0)
  };
}
async function fetchHistoryPage(page, options) {
  const signed = await withWbi({
    pn: String(page),
    ps: "20",
    business: "archive"
  }, options);
  const data = await biliGet("/x/web-interface/history/search", signed, options);
  const items = (data.list ?? []).map((item) => ({
    bvid: String(item.history?.bvid ?? ""),
    viewAtMs: Number(item.view_at ?? 0) * 1e3
  })).filter((item) => item.bvid !== "");
  return {
    items,
    hasMore: data.has_more === true
  };
}
async function fetchToview(options) {
  const data = await biliGet("/x/v2/history/toview", {}, options);
  return (data.list ?? []).map((item) => ({
    bvid: String(item.bvid ?? ""),
    addedAtMs: Number(item.add_at ?? 0) * 1e3
  })).filter((item) => item.bvid !== "");
}
async function fetchSubtitleSegments(bvid, cid, options) {
  if (!cid) return [];
  const signed = await withWbi({
    bvid,
    cid: String(cid)
  }, options);
  const player = await biliGet("/x/player/wbi/v2", signed, options);
  const list = player.subtitle?.subtitles ?? [];
  const track = list.find((s) => !(s.lan ?? "").startsWith("ai")) ?? list[0];
  const url = track?.subtitle_url;
  if (!url) return [];
  const subtitleUrl = url.startsWith("//") ? `https:${url}` : url;
  await pace(options.signal);
  const response = await fetchWithTimeout(subtitleUrl, {
    headers: {
      Cookie: `SESSDATA=${options.sessdata}`,
      Referer: "https://www.bilibili.com/"
    }
  }, options);
  const json = await response.json().catch(() => null);
  return (json?.body ?? []).map((item) => ({
    from: Number(item.from ?? 0),
    to: Number(item.to ?? 0),
    text: (item.content ?? "").trim()
  })).filter((seg) => seg.text.length > 0);
}

// src/bili/render.ts
var MAX_DOC_CHARS = 12e4;
var DOC_ID_PREFIX = "xiaolv-bilibili:video:";
var STATUS_DOC_ID = "xiaolv-bilibili:sync-status";
function docId(bvid) {
  return `${DOC_ID_PREFIX}${bvid}`;
}
function toRfc3339(ms) {
  if (!Number.isFinite(ms ?? NaN) || (ms ?? 0) <= 0) return null;
  return new Date(ms).toISOString();
}
function positionLabel(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor(total % 3600 / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}
function videoUrl(bvid, tSeconds) {
  const base = `https://www.bilibili.com/video/${bvid}`;
  return tSeconds == null || tSeconds <= 0 ? base : `${base}?t=${Math.floor(tSeconds)}`;
}
function groupSubtitleParagraphs(segments) {
  const GAP_SECONDS = 2.5;
  const MAX_PARA_CHARS = 120;
  const paragraphs = [];
  let lastTo = null;
  for (const seg of segments) {
    const gap = lastTo == null ? Infinity : seg.from - lastTo;
    const current = paragraphs.at(-1);
    if (current == null || gap > GAP_SECONDS || current.text.length >= MAX_PARA_CHARS) {
      paragraphs.push({
        at: seg.from,
        text: seg.text
      });
    } else {
      current.text += seg.text;
    }
    lastTo = seg.to > seg.from ? seg.to : lastTo ?? seg.from;
  }
  return paragraphs;
}
var CHAPTER_SECONDS = 300;
function renderVideoDoc(info, subtitleSegments) {
  const parts = [
    `# ${info.title}`,
    ""
  ];
  const upLink = info.ownerMid ? `[${info.owner || "\u672A\u77E5"}](https://space.bilibili.com/${info.ownerMid})` : info.owner || "\u672A\u77E5";
  parts.push(`- UP \u4E3B\uFF1A${upLink}`, `- \u65F6\u957F\uFF1A${positionLabel(info.durationSeconds)}`);
  if (info.favTime > 0) {
    parts.push(`- \u6536\u85CF\uFF1A${(toRfc3339(info.favTime) ?? "\u672A\u77E5").slice(0, 10)}`);
  }
  if (info.viewAt > 0) {
    parts.push(`- \u770B\u8FC7\uFF1A${(toRfc3339(info.viewAt) ?? "\u672A\u77E5").slice(0, 10)}`);
  }
  parts.push(`- \u94FE\u63A5\uFF1A[\u25B6 \u5728 B \u7AD9\u6253\u5F00](${videoUrl(info.bvid)})`);
  if (info.desc.trim()) {
    parts.push("", `> ${info.desc.trim()}`);
  }
  if (subtitleSegments.length > 0) {
    const paragraphs = groupSubtitleParagraphs(subtitleSegments);
    parts.push("", "## \u5B57\u5E55\u5168\u6587", "", "> B \u7AD9\u5B57\u5E55\u539F\u6587\uFF08AI \u8BC6\u522B\u7A3F\u65E0\u6807\u70B9\uFF09\uFF1B\u5DF2\u6309\u505C\u987F\u5206\u6BB5\uFF0C\u70B9\u6BB5\u9996\u65F6\u95F4\u6233\u8DF3\u5230\u89C6\u9891\u5BF9\u5E94\u4F4D\u7F6E\u3002", "");
    let chapter = null;
    for (const paragraph of paragraphs) {
      if (chapter == null || paragraph.at - chapter >= CHAPTER_SECONDS) {
        chapter = paragraph.at;
        parts.push(`### ${positionLabel(chapter)}`, "");
      }
      const label = positionLabel(paragraph.at);
      const link = `**[${label}](${videoUrl(info.bvid, paragraph.at)})**`;
      parts.push(`${link} ${paragraph.text}`, "");
    }
  } else {
    parts.push("", "\uFF08\u8BE5\u89C6\u9891\u6CA1\u6709\u53EF\u68C0\u7D22\u7684\u5B57\u5E55\uFF09");
  }
  let content = parts.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
  if (content.length > MAX_DOC_CHARS) {
    content = `${content.slice(0, MAX_DOC_CHARS)}

> \uFF08\u6587\u6863\u8FC7\u957F\uFF0C\u5DF2\u622A\u65AD\u3002\uFF09`;
  }
  return {
    id: docId(info.bvid),
    title: info.title,
    content,
    hash: contentHash(content),
    metadata: {
      bvid: info.bvid,
      owner: info.owner || null,
      owner_mid: info.ownerMid || null
    },
    docUpdatedAt: toRfc3339(Math.max(info.favTime, info.viewAt))
  };
}
function renderStatusDoc(state, fallbackNow) {
  const diag = state.diag;
  const latest = diag.lastSuccessAt ?? diag.updatedAt ?? fallbackNow;
  const lines = [
    "# Bilibili \u6536\u85CF\u540C\u6B65\u72B6\u6001",
    "",
    `\u66F4\u65B0\uFF1A${latest}`,
    "",
    `- \u5DF2\u6536\u5F55\u89C6\u9891\uFF1A${Object.keys(state.videos).length}`,
    `- \u6536\u85CF\u5939\uFF1A${Object.keys(state.folders).length}`
  ];
  if (diag.lastCounts) {
    const c = diag.lastCounts;
    const failedNote = c.failed > 0 ? ` \xB7 \u5931\u8D25 ${c.failed}\uFF0824 \u5C0F\u65F6\u540E\u81EA\u52A8\u91CD\u8BD5\uFF09` : "";
    lines.push(`- \u6700\u8FD1\u4E00\u8F6E\uFF1A\u65B0\u589E ${c.added} \xB7 \u66F4\u65B0 ${c.updated} \xB7 \u5220\u9664 ${c.deleted} \xB7 \u65E0\u53D8\u5316 ${c.unchanged}${failedNote}`);
  }
  if (diag.lastError) {
    lines.push("", `> \u6700\u8FD1\u9519\u8BEF\uFF1A${diag.lastError}`);
  }
  const content = lines.join("\n");
  return {
    doc: {
      id: STATUS_DOC_ID,
      title: "Bilibili \u6536\u85CF\u540C\u6B65\u72B6\u6001",
      content,
      content_format: "markdown",
      doc_type: "bilibili:sync-status"
    },
    signature: contentHash(content)
  };
}

// src/bili/sync.ts
var BATCH_SIZE = 50;
var REFRESH_MIN_INTERVAL_MS = 30 * 60 * 1e3;
var HISTORY_MAX_PAGES = 200;
function rethrowFatal(error) {
  const isTimeout = error instanceof DOMException && error.name === "TimeoutError";
  if (error instanceof AuthError || error instanceof RateLimitError || isTimeout) {
    throw error;
  }
}
function inFailBackoff(state, bvid, now) {
  const failedAt = state.fails[bvid];
  return failedAt != null && now - failedAt < FAIL_BACKOFF_MS;
}
async function* runSync(ctx) {
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  try {
    yield* runSyncInner(ctx, nowIso);
  } catch (error) {
    ctx.state.diag.lastError = String(error instanceof Error ? error.message : error).slice(0, 240);
    const { doc, signature } = renderStatusDoc(ctx.state, nowIso);
    ctx.state.diag.signature = signature;
    ctx.state.diag.updatedAt = nowIso;
    yield {
      updates: [
        upsert(doc)
      ]
    };
    throw error;
  }
}
async function* runSyncInner(ctx, nowIso) {
  const { config, state, signal } = ctx;
  const updates = [];
  const stats = {
    added: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    failed: 0
  };
  const opts = {
    sessdata: config.sessdata,
    signal,
    timeoutMs: config.timeoutMs
  };
  const mid = await fetchSelfMid(opts);
  const folders = await fetchFavFolders(mid, opts);
  const pending = [];
  const pendingByBvid = /* @__PURE__ */ new Map();
  const addPending = (item) => {
    const existing = pendingByBvid.get(item.bvid);
    if (!existing) {
      pendingByBvid.set(item.bvid, item);
      pending.push(item);
      return;
    }
    if (item.favTime != null) {
      existing.favTime = item.favTime;
      existing.folderId = item.folderId ?? existing.folderId;
    }
    if (item.viewAt != null) existing.viewAt = item.viewAt;
    existing.timeMs = Math.max(existing.timeMs, item.timeMs);
  };
  const scanOldest = /* @__PURE__ */ new Map();
  for (const folder of folders) {
    const folderId = String(folder.id);
    const folderState = state.folders[folderId] ?? {
      lastFavTime: 0,
      mediaCount: folder.mediaCount,
      vids: []
    };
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
          source: "fav",
          folderId,
          favTime: item.favTime
        });
      }
      const oldest = items.at(-1)?.favTime ?? 0;
      if (oldest > cursor) cursor = oldest;
      if (fresh.length === 0 || !hasMore) break;
      scanned = items.length;
      page += 1;
      if (scanned > 200) break;
    }
    const prev = folderState.lastFavTime;
    scanOldest.set(folderId, prev === 0 ? cursor : Math.min(prev, cursor));
    state.folders[folderId] = folderState;
  }
  const historyKept = [];
  if (config.includeHistory && !signal.aborted) {
    const cutoff = Date.now() - config.historySinceDays * 864e5;
    const seen = /* @__PURE__ */ new Set();
    let stopped = false;
    for (let page = 1; page <= HISTORY_MAX_PAGES && !stopped; page++) {
      const { items, hasMore } = await fetchHistoryPage(page, opts);
      if (items.length === 0) break;
      for (const item of items) {
        if (item.viewAtMs > 0 && item.viewAtMs < cutoff) {
          stopped = true;
          break;
        }
        if (seen.has(item.bvid)) continue;
        seen.add(item.bvid);
        if (historyKept.length >= config.historyMaxItems) {
          stopped = true;
          break;
        }
        historyKept.push(item.bvid);
        addPending({
          bvid: item.bvid,
          timeMs: item.viewAtMs,
          source: "history",
          viewAt: item.viewAtMs
        });
      }
      if (stopped || !hasMore) break;
    }
  }
  const toviewKept = [];
  if (config.includeToview && !signal.aborted) {
    for (const item of await fetchToview(opts)) {
      if (!toviewKept.includes(item.bvid)) toviewKept.push(item.bvid);
      addPending({
        bvid: item.bvid,
        timeMs: item.addedAtMs,
        source: "toview"
      });
    }
  }
  let removed = 0;
  for (const [folderId, folder] of Object.entries(state.folders)) {
    const live = folders.find((f) => String(f.id) === folderId);
    if (!live) {
      delete state.folders[folderId];
      for (const bvid of folder.vids) {
        if (state.videos[bvid] && unreferenced(state, bvid, historyKept, toviewKept)) {
          updates.push(del(docId(bvid)));
          delete state.videos[bvid];
          removed += 1;
        }
      }
      continue;
    }
    if (live.mediaCount !== folder.mediaCount) {
      folder.mediaCount = live.mediaCount;
      folder.lastFavTime = 0;
    }
  }
  stats.deleted += removed;
  if (updates.length >= BATCH_SIZE) yield* flush(updates, state);
  for (const bvid of state.historyVids) {
    if (!historyKept.includes(bvid) && state.videos[bvid] && unreferenced(state, bvid, historyKept, toviewKept)) {
      updates.push(del(docId(bvid)));
      delete state.videos[bvid];
      stats.deleted += 1;
    }
  }
  for (const bvid of state.toviewVids) {
    if (!toviewKept.includes(bvid) && state.videos[bvid] && unreferenced(state, bvid, historyKept, toviewKept)) {
      updates.push(del(docId(bvid)));
      delete state.videos[bvid];
      stats.deleted += 1;
    }
  }
  state.historyVids = historyKept;
  state.toviewVids = toviewKept;
  if (updates.length >= BATCH_SIZE) yield* flush(updates, state);
  const nowMs = Date.now();
  const newPending = pending.filter((item) => state.videos[item.bvid] == null).filter((item) => !inFailBackoff(state, item.bvid, nowMs)).sort((a, b) => b.timeMs - a.timeMs);
  const budget = newPending.slice(0, config.maxVideosPerPoll);
  const skippedByBudget = newPending.slice(config.maxVideosPerPoll);
  const addedNow = /* @__PURE__ */ new Set();
  for (const item of budget) {
    if (signal.aborted) break;
    try {
      await syncVideo(ctx, item.bvid, updates, stats, {
        source: item.source,
        favTime: item.favTime,
        viewAt: item.viewAt,
        isNew: true
      });
    } catch (error) {
      rethrowFatal(error);
      recordFailure(state, item.bvid, stats, error);
    }
    addedNow.add(item.bvid);
    if (updates.length >= BATCH_SIZE) yield* flush(updates, state);
  }
  const skipMinByFolder = /* @__PURE__ */ new Map();
  for (const item of skippedByBudget) {
    if (item.source !== "fav" || item.favTime == null) continue;
    const min = skipMinByFolder.get(item.folderId);
    if (min == null || item.favTime < min) {
      skipMinByFolder.set(item.folderId, item.favTime);
    }
  }
  for (const [folderId, folder] of Object.entries(state.folders)) {
    const skipMin = skipMinByFolder.get(folderId);
    if (skipMin != null) {
      folder.lastFavTime = Math.min(folder.lastFavTime === 0 ? Number.MAX_SAFE_INTEGER : folder.lastFavTime, skipMin - 1);
    } else {
      const scan = scanOldest.get(folderId);
      if (scan != null) folder.lastFavTime = scan;
    }
  }
  if (!signal.aborted) {
    const now = Date.now();
    const candidates = Object.keys(state.videos).filter((bvid) => !addedNow.has(bvid)).filter((bvid) => !inFailBackoff(state, bvid, now)).filter((bvid) => {
      const entry = state.videos[bvid];
      return entry.rc == null || now - entry.lr >= REFRESH_MIN_INTERVAL_MS;
    }).sort((a, b) => state.videos[a].lr - state.videos[b].lr).slice(0, config.maxVideosPerPoll);
    for (const bvid of candidates) {
      if (signal.aborted) break;
      try {
        await syncVideo(ctx, bvid, updates, stats, {
          source: "refresh"
        });
      } catch (error) {
        rethrowFatal(error);
        recordFailure(state, bvid, stats, error);
      }
    }
  }
  state.diag.lastCounts = {
    added: stats.added,
    updated: stats.updated,
    deleted: stats.deleted,
    unchanged: stats.unchanged,
    failed: stats.failed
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
  console.log(`Bilibili: poll done; folders=${folders.length}; history=${historyKept.length}; toview=${toviewKept.length}; +${stats.added} ~${stats.updated} -${stats.deleted} =${stats.unchanged}; state ${estimateStateBytes(state)} bytes`);
}
function unreferenced(state, bvid, historyKept, toviewKept) {
  if (historyKept.includes(bvid) || toviewKept.includes(bvid)) return false;
  for (const folder of Object.values(state.folders)) {
    if (folder.vids.includes(bvid)) return false;
  }
  return true;
}
function recordFailure(state, bvid, stats, error) {
  state.fails[bvid] = Date.now();
  stats.failed += 1;
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`Bilibili: video ${bvid} failed this round (retry after backoff): ${message}`);
}
async function syncVideo(ctx, bvid, updates, stats, options) {
  const { config, state, signal } = ctx;
  if (signal.aborted) return;
  const info = await fetchVideoInfo(bvid, {
    sessdata: config.sessdata,
    signal,
    timeoutMs: config.timeoutMs
  });
  let subtitleSegments = [];
  if (config.includeSubtitles) {
    subtitleSegments = await fetchSubtitleSegments(bvid, info.cid, {
      sessdata: config.sessdata,
      signal,
      timeoutMs: config.timeoutMs
    });
  }
  const entry = state.videos[bvid] ?? {
    n: bvid,
    rc: null,
    lr: 0,
    favTime: 0,
    viewAt: 0
  };
  entry.lr = Date.now();
  if ((options.favTime ?? 0) > entry.favTime) {
    entry.favTime = options.favTime;
  }
  if ((options.viewAt ?? 0) > entry.viewAt) {
    entry.viewAt = options.viewAt;
  }
  delete state.fails[bvid];
  const rendered = renderVideoDoc({
    bvid,
    title: info.title,
    desc: info.desc,
    owner: info.owner,
    ownerMid: info.ownerMid,
    durationSeconds: info.durationSeconds,
    favTime: entry.favTime,
    viewAt: entry.viewAt
  }, subtitleSegments);
  const isNew = options.isNew === true || state.videos[bvid] == null;
  if (!isNew && entry.rc != null && rendered.hash === entry.rc) {
    state.videos[bvid] = {
      n: rendered.title,
      rc: entry.rc,
      lr: entry.lr,
      favTime: entry.favTime,
      viewAt: entry.viewAt
    };
    stats.unchanged += 1;
    return;
  }
  state.videos[bvid] = {
    n: rendered.title,
    rc: rendered.hash,
    lr: entry.lr,
    favTime: entry.favTime,
    viewAt: entry.viewAt
  };
  if (isNew) stats.added += 1;
  else stats.updated += 1;
  updates.push(upsert({
    id: rendered.id,
    title: rendered.title,
    content: rendered.content,
    content_format: "markdown",
    metadata: rendered.metadata,
    doc_updated_at: rendered.docUpdatedAt,
    doc_type: "bilibili:video"
  }));
}
async function* flush(updates, state, force = false) {
  if (updates.length > 0 || force) {
    yield {
      updates: [
        ...updates
      ],
      state
    };
    updates.length = 0;
  }
}

// src/index.ts
var BilibiliConnector = class extends Connector {
  async *poll() {
    const config = normalizeConfig(this.config);
    const state = normalizeState(this.lastState);
    yield* runSync({
      config,
      state,
      signal: this.signal
    });
  }
};
export {
  BilibiliConnector as default
};
