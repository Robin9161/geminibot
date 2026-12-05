import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const WORKSPACE_DIR =
  process.env.GEMINIBOT_WORKSPACE || path.join(os.homedir(), "GeminiBot-Workspace");
export const ATTACHMENTS_DIR = path.join(WORKSPACE_DIR, "attachments");
const TOPICS_JSON = path.join(WORKSPACE_DIR, "state/topics.json");
const TIMELINE_JSON = path.join(WORKSPACE_DIR, "state/timeline.json");
const ARTIFACTS_JSON = path.join(WORKSPACE_DIR, "state/artifacts.json");

export function safeResolve(relPath) {
  const cleaned = String(relPath || "").replace(/^\/+/, "");
  const resolved = path.resolve(WORKSPACE_DIR, cleaned);
  const root = path.resolve(WORKSPACE_DIR);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error("Path outside geminibot workspace is not allowed");
  }
  return resolved;
}

export function getBeijingNow(tsMs = Date.now()) {
  const iso = new Date(tsMs + 8 * 3600 * 1000).toISOString();
  return { date: iso.slice(0, 10), hhmm: iso.slice(11, 16), yearMonth: iso.slice(0, 7) };
}

export function getBeijingDate(tsMs = Date.now()) {
  return getBeijingNow(tsMs).date;
}

export function getBeijingWeekday(dateStr) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  return "周" + ["日", "一", "二", "三", "四", "五", "六"][d.getUTCDay()];
}

export function splitDiarySections(raw) {
  const text = String(raw || "");
  const title = (text.match(/^#\s+(.+)$/m)?.[1] || "").trim();
  const tagLine = text.match(/\*\*(?:标签|主题)\*\*[：:]\s*(.+)$/m)?.[1] || "";
  const tags = [...tagLine.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

  let polished = "";
  let verbatim = "";
  const polMatch = text.match(/#{2,4}\s*日记师整理版[^\n]*\n([\s\S]*?)(?=\n#{2,4}\s*你的原话|\n---\s*$|$)/);
  const verMatch = text.match(/#{2,4}\s*你的原话[^\n]*\n([\s\S]*)$/);
  if (polMatch) polished = polMatch[1].trim();
  if (verMatch) verbatim = verMatch[1].trim();
  if (!polished && !verbatim) polished = text;
  return { title, tags, polished: polished || text, verbatim: verbatim || "" };
}

const SEED_TOPICS = [
  { title: "如何搭建专属的 AI 协同工作流？", category: "工作流思考", note: "拆解「收集箱 → 选题卡片 → 协同画布 → 复盘档案」四个环节的最小闭环。", status: "todo" },
  { title: "长内容与短口播的叙事节奏差异", category: "内容策划", note: "对比前 3 秒钩子开场、中段事实例证与结尾留白收束的结构模板。", status: "todo" },
  { title: "高频重复决策如何沉淀成个人检查清单", category: "效率方法", note: "把每次踩坑总结成可复用规则，交给角色「手艺记忆」长期保持一致性。", status: "todo" },
  { title: "从零梳理可检索的本地 Markdown 知识库", category: "知识管理", note: "用按日归档、主题看板与月历回看，让碎片灵感随时间自然复利。", status: "todo" },
];

export async function loadTopicCards() {
  try {
    return JSON.parse(await fs.readFile(TOPICS_JSON, "utf-8"));
  } catch {
    const seeded = SEED_TOPICS.map((t, i) => ({
      id: `tp-${i + 1}`,
      ...t,
      createdAt: getBeijingDate(),
    }));
    await saveTopicCards(seeded);
    return seeded;
  }
}

export async function saveTopicCards(cards) {
  await fs.mkdir(path.dirname(TOPICS_JSON), { recursive: true });
  await fs.writeFile(TOPICS_JSON, JSON.stringify(cards, null, 2), "utf-8");
}

export async function addTopicCard({ title, category = "1分钟思考口播", note = "", status = "todo", linkedThreadId = "" }) {
  const cards = await loadTopicCards();
  const item = {
    id: `tp-${crypto.randomUUID().slice(0, 6)}`,
    title: String(title || "").trim(),
    category,
    note: String(note || "").trim(),
    status,
    linkedThreadId: linkedThreadId || "",
    linkedCanvasId: "",
    linkedArtifactId: "",
    metrics: null,
    createdAt: getBeijingDate(),
  };
  cards.unshift(item);
  await saveTopicCards(cards);

  try {
    const fp = safeResolve("topics/灵感选题库.md");
    const prev = await fs.readFile(fp, "utf-8").catch(() => "");
    const header = prev.includes("### 新增灵感记录") ? "" : "\n\n### 新增灵感记录\n";
    const line = `\n- **[${item.createdAt} · ${category}]** ${item.title}${item.note ? ` —— ${item.note}` : ""}\n`;
    await fs.writeFile(fp, prev.trimEnd() + header + line, "utf-8");
  } catch {}
  return item;
}

export async function updateTopicCard(topicId, patch = {}) {
  const cards = await loadTopicCards();
  const card = cards.find((c) => c.id === topicId);
  if (!card) throw new Error("Topic card not found");
  for (const k of ["title", "category", "note", "status", "linkedThreadId", "linkedCanvasId", "linkedArtifactId"]) {
    if (patch[k] !== undefined) card[k] = patch[k];
  }
  if (patch.metrics && typeof patch.metrics === "object") {
    card.metrics = { ...(card.metrics || {}), ...patch.metrics };
  }
  await saveTopicCards(cards);
  return { card, topicCards: cards };
}

/* ---------- Craft Memories Normalization (#8) ---------- */
export function normalizeCraftMemories(memories = []) {
  const today = getBeijingDate();
  return (Array.isArray(memories) ? memories : []).map((m, idx) => {
    if (typeof m === "string") {
      return { id: `cm-${idx}`, text: m, createdAt: "", expiresAt: null, expired: false, kind: "long" };
    }
    const expiresAt = m?.expiresAt || null;
    return {
      id: m?.id || `cm-${idx}`,
      text: String(m?.text || "").trim(),
      createdAt: m?.createdAt || "",
      expiresAt,
      expired: Boolean(expiresAt && expiresAt < today),
      kind: expiresAt ? "short" : m?.kind || "long",
    };
  }).filter((m) => m.text);
}

export function formatActiveCraftMemories(memories = []) {
  return normalizeCraftMemories(memories)
    .filter((m) => !m.expired)
    .map((m) => m.text);
}

/* ---------- Multimodal Attachments & URL Fetch (#1) ---------- */
export async function saveAttachment({ name = "file.bin", mime = "application/octet-stream", base64 = "" } = {}) {
  const cleanB64 = String(base64 || "").replace(/^data:[^;]+;base64,/, "");
  const buf = Buffer.from(cleanB64, "base64");
  if (!buf.length) throw new Error("附件内容为空");
  if (buf.length > 8 * 1024 * 1024) throw new Error("单个附件请控制在 8MB 以内");

  const sha8 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8);
  const safeName = path.basename(String(name || "attachment")).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_").slice(0, 64) || "file";
  const ym = getBeijingNow().yearMonth;
  const relPath = `attachments/${ym}/${sha8}-${safeName}`;
  const absPath = safeResolve(relPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, buf);

  const isImage = String(mime || "").startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(safeName);
  const isText = String(mime || "").startsWith("text/") || /\.(md|txt|csv|json)$/i.test(safeName);
  return {
    id: `att-${sha8}`,
    kind: isImage ? "image" : "file",
    name: safeName,
    mime,
    size: buf.length,
    relPath,
    absPath,
    isImage,
    previewDataUrl: isImage && buf.length <= 280_000 ? `data:${mime || "image/jpeg"};base64,${buf.toString("base64")}` : null,
    textExcerpt: isText ? buf.toString("utf-8").slice(0, 2600) : "",
  };
}

export async function fetchUrlSummary(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("请输入有效的 http:// 或 https:// 网页链接");
  }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("仅支持 http / https 网页链接");

  const res = await fetch(u.toString(), {
    headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`网页抓取返回 HTTP ${res.status}`);
  const html = await res.text();
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = (titleMatch?.[1] || u.hostname).replace(/\s+/g, " ").trim().slice(0, 120);
  const cleanBody = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();

  return {
    id: `url-${crypto.createHash("sha1").update(u.toString()).digest("hex").slice(0, 8)}`,
    kind: "url",
    name: title,
    url: u.toString(),
    snippet: cleanBody.slice(0, 220),
    textExcerpt: cleanBody.slice(0, 3500),
  };
}

/* ---------- Timeline Universal Calendar Index ---------- */
export async function loadTimeline() {
  try {
    const list = JSON.parse(await fs.readFile(TIMELINE_JSON, "utf-8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function saveTimeline(items) {
  await fs.mkdir(path.dirname(TIMELINE_JSON), { recursive: true });
  await fs.writeFile(TIMELINE_JSON, JSON.stringify(items, null, 2), "utf-8");
}

export async function appendTimelineEntry(entry) {
  const list = await loadTimeline();
  const { date, hhmm } = getBeijingNow();
  const norm = {
    id: entry.id || `tl-${Date.now()}-${crypto.randomUUID().slice(0, 5)}`,
    date: entry.date || date,
    time: entry.time || hhmm,
    domain: entry.domain || "records",
    roleId: entry.roleId || "",
    roleName: entry.roleName || "工作室",
    headline: String(entry.headline || "新记录").trim().slice(0, 48),
    bullets: Array.isArray(entry.bullets) ? entry.bullets.slice(0, 4) : [],
    relPath: entry.relPath || null,
    threadId: entry.threadId || entry.roleId || null,
    unread: Boolean(entry.unread),
  };
  const dupIdx = list.findIndex(
    (x) => x.date === norm.date && x.domain === norm.domain && ((norm.relPath && x.relPath === norm.relPath) || x.headline === norm.headline)
  );
  if (dupIdx !== -1) {
    list[dupIdx] = { ...list[dupIdx], ...norm, id: list[dupIdx].id };
  } else {
    list.unshift(norm);
  }
  list.sort((a, b) => (b.date + (b.time || "")).localeCompare(a.date + (a.time || "")));
  await saveTimeline(list);
  return norm;
}

export async function getCalendarMonthData({ yearMonth, domain = "all" } = {}) {
  const all = await loadTimeline();
  const ym = yearMonth || getBeijingNow().yearMonth;
  const monthsSet = new Set(all.map((x) => String(x.date || "").slice(0, 7)).filter(Boolean));
  monthsSet.add(ym);
  const availableMonths = [...monthsSet].sort((a, b) => b.localeCompare(a));

  const filtered = all.filter((x) => {
    const matchMonth = String(x.date || "").startsWith(ym);
    const matchDomain = domain === "all" || x.domain === domain;
    return matchMonth && matchDomain;
  });

  const unreadAll = all.filter((x) => x.unread);
  const unreadDates = [...new Set(unreadAll.map((x) => x.date))].sort();

  const days = {};
  for (const item of filtered) {
    days[item.date] ||= [];
    days[item.date].push(item);
  }
  return {
    yearMonth: ym,
    availableMonths,
    days,
    totalCount: filtered.length,
    unreadStats: {
      count: unreadAll.length,
      daysCount: unreadDates.length,
      startDate: unreadDates[0] || null,
      endDate: unreadDates[unreadDates.length - 1] || null,
    },
  };
}

export async function markTimelineRead({ yearMonth, date, ids } = {}) {
  const all = await loadTimeline();
  let changed = 0;
  for (const item of all) {
    if (!item.unread) continue;
    if (Array.isArray(ids) && !ids.includes(item.id)) continue;
    if (date && item.date !== date) continue;
    if (yearMonth && !String(item.date || "").startsWith(yearMonth)) continue;
    item.unread = false;
    changed++;
  }
  if (changed) await saveTimeline(all);
  return { changed, unreadRemaining: all.filter((x) => x.unread).length };
}

/* ---------- Pinned Artifacts Library (📌 成品库) ---------- */
export async function loadArtifacts() {
  try {
    const list = JSON.parse(await fs.readFile(ARTIFACTS_JSON, "utf-8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function saveArtifacts(list) {
  await fs.mkdir(path.dirname(ARTIFACTS_JSON), { recursive: true });
  await fs.writeFile(ARTIFACTS_JSON, JSON.stringify(list, null, 2), "utf-8");
}

export async function addArtifact({ title, category = "成稿沉淀", content = "", sourceRoleId = "", sourceRoleName = "", sourceThreadId = "" }) {
  const list = await loadArtifacts();
  const item = {
    id: `art-${Date.now()}-${crypto.randomUUID().slice(0, 5)}`,
    title: String(title || "未命名成品").trim().slice(0, 80),
    category: String(category || "成稿沉淀").trim(),
    content: String(content || "").trim(),
    sourceRoleId,
    sourceRoleName,
    sourceThreadId,
    createdAt: getBeijingDate(),
    ts: Date.now(),
  };
  list.unshift(item);
  await saveArtifacts(list);
  return item;
}

export async function deleteArtifact(id) {
  const list = (await loadArtifacts()).filter((x) => x.id !== id);
  await saveArtifacts(list);
  return list;
}

export async function listMdFiles(subDir, sortDesc = true) {
  const dir = safeResolve(subDir);
  const names = await fs.readdir(dir).catch(() => []);
  const out = [];
  for (const fn of names) {
    if (!fn.endsWith(".md")) continue;
    const fp = path.join(dir, fn);
    const st = await fs.stat(fp);
    const raw = await fs.readFile(fp, "utf-8");
    const firstHeading = (raw.match(/^#\s+(.+)$/m)?.[1] || fn.replace(/\.md$/, "")).trim();
    const tagLine = raw.match(/\*\*(?:标签|主题)\*\*[：:]\s*(.+)$/m)?.[1] || "";
    const tags = [...tagLine.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const preview = raw
      .replace(/^<!--.*?-->\s*/s, "")
      .replace(/^#.*$/gm, "")
      .replace(/[*>`#-]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    out.push({
      relPath: `${subDir}/${fn}`,
      absPath: fp,
      fileName: fn,
      date: fn.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || "",
      title: firstHeading,
      tags,
      preview,
      mtimeMs: st.mtimeMs,
    });
  }
  out.sort((a, b) =>
    sortDesc
      ? b.fileName.localeCompare(a.fileName, "zh-CN")
      : a.fileName.localeCompare(b.fileName, "zh-CN")
  );
  return out;
}

export async function getDrawerIndex() {
  const [diaries, dailyReports, topicCards, artifacts, timeline] = await Promise.all([
    listMdFiles("diaries/entries", true),
    listMdFiles("topics/daily", true),
    loadTopicCards(),
    loadArtifacts(),
    loadTimeline(),
  ]);
  const unreadTimeline = timeline.filter((t) => t.unread).length;
  return {
    workspaceDir: WORKSPACE_DIR,
    counts: {
      diaries: diaries.length,
      dailyReports: dailyReports.length,
      topicsTodo: topicCards.filter((c) => !["done", "published"].includes(c.status)).length,
      artifacts: artifacts.length,
      unreadTimeline,
    },
    diaries,
    dailyReports,
    topicCards,
    artifacts,
  };
}

export async function searchWorkspaceDocs(query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return [];
  const [diaries, dailyReports, archives] = await Promise.all([
    listMdFiles("diaries/entries", true),
    listMdFiles("topics/daily", true),
    listMdFiles("archive/transcripts-md", false),
  ]);
  const docs = [
    ...diaries.map((d) => ({ ...d, group: "记录" })),
    { relPath: "topics/灵感选题库.md", title: "灵感选题库与创作者画像", group: "看板" },
    ...dailyReports.map((d) => ({ ...d, group: "简报" })),
    ...archives.map((d) => ({ ...d, group: "归档" })),
  ];
  const results = [];
  for (const doc of docs) {
    try {
      const text = await fs.readFile(safeResolve(doc.relPath), "utf-8");
      const pos = text.toLowerCase().indexOf(q);
      if (pos !== -1 || doc.title.toLowerCase().includes(q)) {
        const start = Math.max(0, (pos === -1 ? 0 : pos) - 40);
        results.push({
          relPath: doc.relPath,
          title: doc.title,
          group: doc.group,
          snippet: text.slice(start, start + 140).replace(/\s+/g, " "),
        });
        if (results.length >= 36) break;
      }
    } catch {}
  }
  return results;
}

export async function searchReferenceSnippets(query = "") {
  const q = String(query || "").trim().toLowerCase();
  const [diaries, dailyReports, topicCards, artifacts] = await Promise.all([
    listMdFiles("diaries/entries", true),
    listMdFiles("topics/daily", true),
    loadTopicCards(),
    loadArtifacts(),
  ]);
  const pool = [
    ...artifacts.map((a) => ({
      id: a.id,
      kind: "成品",
      label: a.title,
      date: a.createdAt || "",
      snippet: a.content.slice(0, 120),
      fullText: a.content.slice(0, 1500),
    })),
    ...diaries.slice(0, 18).map((d) => ({
      id: d.relPath,
      kind: "记录",
      label: d.title,
      date: d.date,
      snippet: d.preview,
      fullText: d.preview,
      relPath: d.relPath,
    })),
    ...dailyReports.slice(0, 15).map((d) => ({
      id: d.relPath,
      kind: "简报",
      label: d.title,
      date: d.date,
      snippet: d.preview,
      fullText: d.preview,
      relPath: d.relPath,
    })),
    ...topicCards.slice(0, 20).map((t) => ({
      id: t.id,
      kind: "看板",
      label: t.title,
      date: t.createdAt || "",
      snippet: t.note || t.category,
      fullText: `${t.title}${t.note ? `（${t.note}）` : ""}`,
    })),
  ];

  const hits = pool
    .filter((x) => !q || `${x.kind} ${x.label} ${x.date} ${x.snippet}`.toLowerCase().includes(q))
    .slice(0, 12);

  for (const h of hits) {
    if (h.relPath) {
      try {
        h.fullText = (await fs.readFile(safeResolve(h.relPath), "utf-8")).slice(0, 1800);
      } catch {}
    }
  }
  return hits;
}

function isCleanHeadline(str) {
  const s = String(str || "").replace(/^[#>*\s"'「【]+|[：:。\s"'」】]+$/g, "").trim();
  if (s.length < 6) return false;
  if (/^[，。、；：！？,.;:]/.test(s)) return false;
  if (/^(以及|但是|不过|同时|另外|此外|而且|或者|总结|核心|看点)$/.test(s)) return false;
  if (["一、今日热点资讯", "二、选题建议", "三、今天最推荐", "三、今日最推荐", "测评长视频", "口播短视频"].includes(s)) return false;
  return true;
}

export async function cleanTimelineHeadlines() {
  const all = await loadTimeline();
  let dirty = false;
  for (const item of all) {
    if (!isCleanHeadline(item.headline)) {
      const alt = (item.bullets || []).find((b) => isCleanHeadline(b)) || `${item.date || ""} ${item.roleName || "工作室"} 动态`;
      item.headline = String(alt).replace(/[《》#*`]/g, "").trim().slice(0, 48);
      dirty = true;
    }
    if (Array.isArray(item.bullets)) {
      const cleanBullets = item.bullets.filter((b) => isCleanHeadline(b));
      if (cleanBullets.length !== item.bullets.length) {
        item.bullets = cleanBullets;
        dirty = true;
      }
    }
  }
  if (dirty) await saveTimeline(all);
  return { cleaned: dirty, count: all.length };
}

export function extractMagazineMeta(txt) {
  const s = String(txt || "");
  if (s.length < 1800) return null;
  const mDate = s.match(/(\d{1,2}\s*月\s*\d{1,2}\s*日|2026-\d{2}-\d{2})/);
  const bullets = [];
  const pushClean = (raw) => {
    const b = String(raw || "").replace(/^[#>*\s]+|[：:。\s]+$/g, "").trim();
    if (isCleanHeadline(b) && !bullets.includes(b) && bullets.length < 3) bullets.push(b);
  };
  for (const m of s.matchAll(/《([^》\n]{5,46})》/g)) pushClean(m[1]);
  for (const m of s.matchAll(/^#{2,3}\s+([^\n]{5,48})$/gm)) pushClean(m[1]);
  for (const m of s.matchAll(/\*\*([^*]{6,44})\*\*/g)) pushClean(m[1]);

  return {
    title: `${mDate ? mDate[1] + " · " : ""}长文简报 / 深度调研`,
    bullets,
    charCount: s.length,
  };
}

export async function applyStructuredTags(rawReply, rawUserInput, ctx = {}) {
  let cleanText = String(rawReply || "").trim();
  const cards = [];
  const learnedMemories = [];
  let widget = null;

  const memRe = /<geminibot-memory>([\s\S]*?)<\/geminibot-memory>/gi;
  for (const m of [...cleanText.matchAll(memRe)]) {
    const fact = (m[1] || "").trim();
    if (fact) learnedMemories.push(fact);
  }
  cleanText = cleanText.replace(memRe, "").trim();

  const widRe = /<geminibot-widget\b([^>]*)(?:\/>|>([\s\S]*?)<\/geminibot-widget>)/gi;
  for (const m of [...cleanText.matchAll(widRe)]) {
    const attrs = m[1] || "";
    const prompt = attrs.match(/prompt\s*=\s*"([^"]+)"/i)?.[1] || "请选择下一步：";
    const optsRaw = attrs.match(/options\s*=\s*"([^"]+)"/i)?.[1] || (m[2] || "");
    const options = optsRaw
      .split(/[|\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => ({ label: s, value: s }));
    if (options.length) {
      widget = { prompt, options, allowCustom: true };
    }
  }
  cleanText = cleanText.replace(widRe, "").trim();

  const diaryRe = /<geminibot-diary\b([^>]*)>([\s\S]*?)<\/geminibot-diary>/gi;
  for (const m of [...cleanText.matchAll(diaryRe)]) {
    const attrs = m[1] || "";
    const body = (m[2] || "").trim();
    const dt = (attrs.match(/date\s*=\s*"([^"]+)"/i)?.[1] || getBeijingDate()).replace(/[^0-9-]/g, "");
    const tags = (attrs.match(/tags\s*=\s*"([^"]+)"/i)?.[1] || "日常记录")
      .split(/[,，·\s]+/)
      .filter(Boolean)
      .map((t) => `\`${t}\``)
      .join(" · ");
    const relPath = `diaries/entries/${dt}.md`;
    const fp = safeResolve(relPath);
    await fs.mkdir(path.dirname(fp), { recursive: true });
    const wd = getBeijingWeekday(dt);
    const verbatim = String(rawUserInput || "").trim().replace(/\n/g, "\n> ");
    const prev = await fs.readFile(fp, "utf-8").catch(() => null);
    if (prev !== null) {
      await fs.writeFile(
        fp,
        `${prev.trimEnd()}\n\n---\n\n### 补充记录（${tags}）\n\n## 日记师整理版\n${body}\n\n## 你的原话记录\n> ${verbatim}\n`,
        "utf-8"
      );
    } else {
      await fs.writeFile(
        fp,
        `# ${dt}（${wd}）\n**标签**：${tags}\n\n## 日记师整理版\n${body}\n\n## 你的原话记录\n> ${verbatim}\n`,
        "utf-8"
      );
    }
    try {
      const bookFp = safeResolve("diaries/日记总汇编.md");
      const prevBook = await fs.readFile(bookFp, "utf-8");
      await fs.writeFile(
        bookFp,
        `${prevBook.trimEnd()}\n\n---\n\n## ${dt}（${wd}）\n**标签**：${tags}\n\n### 日记师整理版\n${body}\n\n### 你的原话记录\n> ${verbatim}\n`,
        "utf-8"
      );
    } catch {}
    await appendTimelineEntry({
      date: dt,
      domain: "records",
      roleId: ctx.botId || "",
      roleName: ctx.botName || "日记师",
      headline: body.replace(/\s+/g, " ").slice(0, 40),
      bullets: [body.slice(0, 100)],
      relPath,
      threadId: ctx.threadId || ctx.botId,
      unread: Boolean(ctx.unread),
    });
    cards.push({ kind: "diary", relPath, label: `📖 已收入 ${dt} 记录 · 对照原话` });
  }
  cleanText = cleanText.replace(diaryRe, "").trim();

  const topicRe = /<geminibot-topic\b([^>]*)>([\s\S]*?)<\/geminibot-topic>/gi;
  for (const m of [...cleanText.matchAll(topicRe)]) {
    const cat = (m[1] || "").match(/category\s*=\s*"([^"]+)"/i)?.[1] || "1分钟思考口播";
    const body = (m[2] || "").trim();
    const [firstLine, ...rest] = body.split(/\n+/);
    const card = await addTopicCard({ title: firstLine, category: cat, note: rest.join(" ") });
    await appendTimelineEntry({
      date: card.createdAt,
      domain: "board",
      roleId: ctx.botId || "",
      roleName: ctx.botName || "选题师",
      headline: card.title,
      bullets: card.note ? [card.note] : [],
      threadId: ctx.threadId || ctx.botId,
      unread: Boolean(ctx.unread),
    });
    cards.push({ kind: "topic", relPath: "topics/灵感选题库.md", label: `💡 已加入看板 · 点击查看` });
  }
  cleanText = cleanText.replace(topicRe, "").trim();

  const dailyRe = /<geminibot-daily\b([^>]*)>([\s\S]*?)<\/geminibot-daily>/gi;
  for (const m of [...cleanText.matchAll(dailyRe)]) {
    const dt = ((m[1] || "").match(/date\s*=\s*"([^"]+)"/i)?.[1] || getBeijingDate()).replace(/[^0-9-]/g, "");
    const body = (m[2] || "").trim();
    const relPath = `topics/daily/热点日报-${dt}.md`;
    const fp = safeResolve(relPath);
    await fs.mkdir(path.dirname(fp), { recursive: true });
    await fs.writeFile(fp, body + "\n", "utf-8");
    const mag = extractMagazineMeta(body);
    await appendTimelineEntry({
      date: dt,
      domain: "briefs",
      roleId: ctx.botId || "",
      roleName: ctx.botName || "选题师",
      headline: mag?.bullets?.[0] || `${dt} 热点早报`,
      bullets: mag?.bullets || [],
      relPath,
      threadId: ctx.threadId || ctx.botId,
      unread: Boolean(ctx.unread),
    });
    cards.push({ kind: "daily", relPath, label: `📰 打开《${dt} 简报》精读视图` });
  }
  cleanText = cleanText.replace(dailyRe, "").trim();

  let canvasUpdate = null;
  const cvsRe = /<geminibot-canvas\b[^>]*>([\s\S]*?)<\/geminibot-canvas>/gi;
  for (const m of [...cleanText.matchAll(cvsRe)]) {
    const body = (m[1] || "").trim();
    if (body) canvasUpdate = body;
  }
  cleanText = cleanText.replace(cvsRe, "").trim();

  return {
    cleanText,
    cards,
    learnedMemories,
    widget,
    magazine: extractMagazineMeta(cleanText),
    canvasUpdate,
  };
}
