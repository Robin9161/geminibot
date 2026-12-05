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

export function bindRemoteImageButtons(root) {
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
    });
  });
}
