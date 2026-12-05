import createDOMPurify from "dompurify";
import { marked } from "marked";

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

const FORBID_TAGS = ["script", "style", "iframe", "form", "object", "embed", "base", "meta", "link"];
const FORBID_ATTR = ["style"];

export function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeHexColor(color, fallback = "#10b981") {
  const s = String(color ?? "").trim();
  return HEX_COLOR_RE.test(s) ? s : fallback;
}

export function sanitizeCssClassList(cls) {
  return String(cls ?? "")
    .split(/\s+/)
    .map((t) => t.replace(/[^A-Za-z0-9_-]/g, ""))
    .filter(Boolean)
    .join(" ");
}

export function isSafeDataImageUrl(src) {
  const s = String(src ?? "").trim();
  return SAFE_DATA_IMAGE_RE.test(s);
}

export function sanitizeHttpUrl(src) {
  const s = String(src ?? "").trim();
  if (!s || /[\u0000-\u001F\u007F]/.test(s)) return "";
  if (!/^https?:\/\//i.test(s)) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.href;
  } catch {
    return "";
  }
}

export function sanitizeImageSrc(src) {
  const s = String(src ?? "").trim();
  if (!s) return "";
  if (isSafeDataImageUrl(s)) return s;
  return sanitizeHttpUrl(s);
}

function isSafeAnchorHref(href) {
  const s = String(href ?? "").trim();
  if (!s || /[\u0000-\u001F\u007F]/.test(s)) return { ok: false, isHttp: false, value: "" };
  if (s.startsWith("#")) return { ok: true, isHttp: false, value: s };
  try {
    const u = new URL(s);
    if (!ALLOWED_LINK_PROTOCOLS.has(u.protocol)) {
      return { ok: false, isHttp: false, value: "" };
    }
    const isHttp = u.protocol === "http:" || u.protocol === "https:";
    return { ok: true, isHttp, value: u.href };
  } catch {
    return { ok: false, isHttp: false, value: "" };
  }
}

function createConfiguredPurifier(win, { allowRemoteImages = false } = {}) {
  const purify = createDOMPurify(win);
  if (!purify.isSupported) {
    throw new Error("当前环境不支持 DOMPurify（缺少有效的 window.document）");
  }

  purify.addHook("uponSanitizeElement", (node) => {
    if (!node || !node.nodeName) return;
    if (node.nodeName.toUpperCase() !== "IMG") return;

    const rawSrc = (node.getAttribute("src") || "").trim();
    if (isSafeDataImageUrl(rawSrc)) {
      node.setAttribute("src", rawSrc);
      return;
    }

    const safeRemote = sanitizeHttpUrl(rawSrc);
    if (!safeRemote) {
      node.parentNode?.removeChild(node);
      return;
    }

    if (allowRemoteImages) {
      node.setAttribute("src", safeRemote);
      return;
    }

    const doc = node.ownerDocument || win.document;
    const btn = doc.createElement("button");
    btn.setAttribute("type", "button");
    btn.setAttribute("class", "gb-remote-img-btn");
    btn.setAttribute("data-remote-img", safeRemote);
    const alt = String(node.getAttribute("alt") || "").trim().slice(0, 120);
    if (alt) btn.setAttribute("data-remote-alt", alt);
    btn.textContent = "🖼️ 点击加载外链图片";
    node.parentNode?.replaceChild(btn, node);
  });

  purify.addHook("afterSanitizeAttributes", (node) => {
    if (!node || !node.attributes) return;
    const toRemove = [];
    for (let i = 0; i < node.attributes.length; i++) {
      const name = node.attributes[i].name.toLowerCase();
      if (name.startsWith("on") || name === "style") {
        toRemove.push(node.attributes[i].name);
      }
    }
    for (const attr of toRemove) {
      node.removeAttribute(attr);
    }

    const tag = node.tagName?.toUpperCase();
    if (tag === "A") {
      const href = node.getAttribute("href");
      if (href !== null) {
        const res = isSafeAnchorHref(href);
        if (!res.ok) {
          node.removeAttribute("href");
        } else {
          node.setAttribute("href", res.value);
          if (res.isHttp) {
            node.setAttribute("rel", "noopener noreferrer");
          }
        }
      }
    } else if (tag === "IMG") {
      const safeImg = sanitizeImageSrc(node.getAttribute("src") || "");
      if (!safeImg) {
        node.removeAttribute("src");
        node.parentNode?.removeChild(node);
      } else {
        node.setAttribute("src", safeImg);
      }
    }
  });

  return purify;
}

export function createMarkdownRenderer(win = globalThis.window) {
  if (!win || !win.document || win.document.nodeType !== 9) {
    throw new Error("createMarkdownRenderer 需要有效的 window.document");
  }

  const purifyBlocked = createConfiguredPurifier(win, { allowRemoteImages: false });
  const purifyRemote = createConfiguredPurifier(win, { allowRemoteImages: true });
  const cfg = {
    FORBID_TAGS,
    FORBID_ATTR,
    ALLOW_DATA_ATTR: true,
  };

  return function renderMarkdown(text, { allowRemoteImages = false } = {}) {
    const rawHtml = marked.parse(String(text ?? ""), { gfm: true, breaks: true });
    const purifier = allowRemoteImages ? purifyRemote : purifyBlocked;
    return purifier.sanitize(rawHtml, cfg);
  };
}

const windowRenderers = new WeakMap();
const windowCaches = new WeakMap();
const windowCacheStats = new WeakMap();

export const MAX_CACHE = 400;

export function renderMd(text, { allowRemoteImages = false } = {}) {
  const win = globalThis.window;
  if (!win || !win.document) {
    throw new Error("renderMd 在无 window 环境下请使用 createMarkdownRenderer(win)");
  }
  let renderer = windowRenderers.get(win);
  if (!renderer) {
    renderer = createMarkdownRenderer(win);
    windowRenderers.set(win, renderer);
  }
  return renderer(text, { allowRemoteImages });
}

function expandLoadedRemoteButtonsInHtml(win, html, loadedSet) {
  if (!loadedSet || !loadedSet.size || !html.includes("gb-remote-img-btn")) return html;
  const tpl = win.document.createElement("div");
  tpl.innerHTML = html;
  let changed = false;
  tpl.querySelectorAll(".gb-remote-img-btn").forEach((btn) => {
    const safeSrc = sanitizeImageSrc(btn.getAttribute("data-remote-img") || "");
    if (!safeSrc || !loadedSet.has(safeSrc)) return;
    const img = win.document.createElement("img");
    img.setAttribute("class", "gb-remote-img-loaded");
    img.setAttribute("src", safeSrc);
    img.setAttribute("alt", btn.getAttribute("data-remote-alt") || "外链图片");
    img.setAttribute("loading", "lazy");
    btn.replaceWith(img);
    changed = true;
  });
  return changed ? tpl.innerHTML : html;
}

export function renderMdCached(cacheKey, mdText, win = globalThis.window, opts = {}) {
  let targetWin = globalThis.window;
  let options = opts || {};
  if (win && typeof win === "object" && win.document && win.document.nodeType === 9) {
    targetWin = win;
  } else if (win && typeof win === "object") {
    options = win;
  }
  if (!targetWin || !targetWin.document || targetWin.document.nodeType !== 9) {
    throw new Error("renderMdCached 需要有效的 window.document");
  }

  let renderer = windowRenderers.get(targetWin);
  if (!renderer) {
    renderer = createMarkdownRenderer(targetWin);
    windowRenderers.set(targetWin, renderer);
  }

  let cache = windowCaches.get(targetWin);
  if (!cache) {
    cache = new Map();
    windowCaches.set(targetWin, cache);
  }
  let stats = windowCacheStats.get(targetWin);
  if (!stats) {
    stats = { hits: 0, misses: 0 };
    windowCacheStats.set(targetWin, stats);
  }

  const strText = String(mdText ?? "");
  const allowRemoteImages = Boolean(options.allowRemoteImages);
  const rawLoaded = options.loadedRemoteUrls;
  let loadedSet = null;
  if (rawLoaded instanceof Set || Array.isArray(rawLoaded)) {
    const normalized = new Set();
    for (const u of rawLoaded) {
      const safe = sanitizeImageSrc(u);
      if (safe) normalized.add(safe);
    }
    if (normalized.size) loadedSet = normalized;
  }

  const key = `${String(cacheKey ?? "")}|${allowRemoteImages ? 1 : 0}`;
  let baseHtml;
  const hit = cache.get(key);
  if (hit && hit.text === strText) {
    // 刷新 LRU 顺序
    cache.delete(key);
    cache.set(key, hit);
    stats.hits++;
    baseHtml = hit.html;
  } else {
    stats.misses++;
    baseHtml = renderer(strText, { allowRemoteImages });
    if (cache.has(key)) cache.delete(key);
    while (cache.size >= MAX_CACHE) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
    cache.set(key, { text: strText, html: baseHtml });
  }

  if (!allowRemoteImages && loadedSet && loadedSet.size && baseHtml.includes("gb-remote-img-btn")) {
    return expandLoadedRemoteButtonsInHtml(targetWin, baseHtml, loadedSet);
  }
  return baseHtml;
}

export function clearMdCache(win = globalThis.window) {
  if (!win) return;
  windowCaches.delete(win);
  windowCacheStats.delete(win);
}

export function getMdCacheStats(win = globalThis.window) {
  const cache = win ? windowCaches.get(win) : null;
  const stats = win ? windowCacheStats.get(win) : null;
  return {
    size: cache ? cache.size : 0,
    hits: stats ? stats.hits : 0,
    misses: stats ? stats.misses : 0,
    maxSize: MAX_CACHE,
  };
}

export function bindRemoteImageButtons(root, onLoadImage = null) {
  if (!root || typeof root.querySelectorAll !== "function") return;
  const doc = root.ownerDocument || globalThis.document;
  if (!doc) return;
  root.querySelectorAll(".gb-remote-img-btn").forEach((btn) => {
    if (btn.dataset.boundRemoteImg === "1") return;
    btn.dataset.boundRemoteImg = "1";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const safeSrc = sanitizeImageSrc(btn.getAttribute("data-remote-img") || "");
      if (!safeSrc) return;
      const img = doc.createElement("img");
      img.setAttribute("class", "gb-remote-img-loaded");
      img.setAttribute("src", safeSrc);
      img.setAttribute("alt", btn.getAttribute("data-remote-alt") || "外链图片");
      img.setAttribute("loading", "lazy");
      btn.replaceWith(img);
      if (typeof onLoadImage === "function") {
        onLoadImage(safeSrc);
      }
    });
  });
}
