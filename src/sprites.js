import { escapeHtml, sanitizeCssClassList, sanitizeHexColor } from "./ui/markdown.js";

export const AVATAR_SHAPES = [
  { id: "clover", label: "四叶草" },
  { id: "star", label: "星芒" },
  { id: "pumpkin", label: "南瓜" },
  { id: "flower", label: "花朵" },
  { id: "sparkle", label: "闪耀" },
  { id: "cloud", label: "云朵" },
  { id: "heart", label: "爱心" },
  { id: "teardrop", label: "水滴" },
  { id: "blob", label: "果冻" },
  { id: "square", label: "方糖" },
  { id: "hex", label: "六棱" },
  { id: "tablet", label: "胶囊" },
];

export const AVATAR_COLORS = [
  "#10b981",
  "#ec4899",
  "#6366f1",
  "#f97316",
  "#3b82f6",
  "#eab308",
  "#ef4444",
  "#8b5cf6",
  "#14b8a6",
  "#64748b",
];

const SHAPE_PATHS = {
  square: `<rect x="6" y="6" width="36" height="36" rx="12" />`,
  tablet: `<rect x="5" y="9" width="38" height="30" rx="15" />`,
  blob: `<path d="M25 5C35 5 43 12 43 23C43 35 35 43 23 43C12 43 5 35 6 24C7 13 15 5 25 5Z" />`,
  teardrop: `<path d="M24 4C24 4 41 18 41 29C41 38.4 33.4 44 24 44C14.6 44 7 38.4 7 29C7 18 24 4 24 4Z" />`,
  heart: `<path d="M24 42C24 42 6 31 6 17.5C6 11 11 6.5 16.8 6.5C20.4 6.5 22.8 8.4 24 10.8C25.2 8.4 27.6 6.5 31.2 6.5C37 6.5 42 11 42 17.5C42 31 24 42 24 42Z" />`,
  hex: `<path d="M21 5.5Q24 4 27 5.5L39.5 12.5Q42 14 42 17V31Q42 34 39.5 35.5L27 42.5Q24 44 21 42.5L8.5 35.5Q6 34 6 31V17Q6 14 8.5 12.5Z" />`,
  star: `<path d="M24 4.5L29.4 14.6L40.7 16.6L32.7 24.9L34.4 36.2L24 31.1L13.6 36.2L15.3 24.9L7.3 16.6L18.6 14.6Z" stroke-linejoin="round" />`,
  sparkle: `<path d="M24 4C26.5 15.5 32.5 21.5 44 24C32.5 26.5 26.5 32.5 24 44C21.5 32.5 15.5 26.5 4 24C15.5 21.5 21.5 15.5 24 4Z" />`,
  cloud: `<path d="M15 39H34C39.5 39 43 35.2 43 30.3C43 26 39.9 22.4 35.7 21.8C34.5 14.5 28.2 9 20.8 9C13.1 9 7 15.1 7 22.6C4.6 24.3 3.5 27.1 3.5 30.2C3.5 35.2 8.5 39 15 39Z" />`,
  clover: `<path d="M24 11C24 6.5 28 4 32 6C36 8 36.5 13 33 16C36 13 41 14 42.5 18.5C44 23 40 27 35.5 26.5C40 27 43 31.5 40.5 36C38 40.5 32.5 40.5 29.5 36.5C31 41 27.5 44.5 23.5 44C19.5 43.5 17.5 39.5 19 36C16 40 10 40 7.5 35.5C5 31 8 26.5 12.5 26C8 26 4.5 22 6 17.5C7.5 13 12.5 12.5 15.5 15.5C12.5 12.5 13.5 7.5 17.5 5.5C21.5 3.5 24 6.5 24 11Z" />`,
  flower: `<path d="M24 6C27.5 6 30 8.8 29.8 12.2C32.8 10.4 36.7 11.6 38.2 14.8C39.7 18 37.8 21.6 34.6 22.8C38 24 39.7 27.7 38.1 30.9C36.5 34.1 32.6 35.2 29.6 33.4C30 36.8 27.4 39.8 24 39.8C20.6 39.8 18 36.8 18.4 33.4C15.4 35.2 11.5 34.1 9.9 30.9C8.3 27.7 10 24 13.4 22.8C10.2 21.6 8.3 18 9.8 14.8C11.3 11.6 15.2 10.4 18.2 12.2C18 8.8 20.5 6 24 6Z" />`,
  pumpkin: `<path d="M21.5 7.5C21.5 5.5 23 4 25 4.5C26 4.8 26.2 6.2 25.8 8C30.5 7.5 36 10 39.5 15C43 20 43 28.5 39.5 34.5C36 40 30.5 42 26.5 40.5C25 41.8 23 41.8 21.5 40.5C17.5 42 12 40 8.5 34.5C5 28.5 5 20 8.5 15C12 10 17.5 7.5 21.5 8Z" />`,
};

function hashSeed(str) {
  let h = 0;
  const s = String(str || "gb");
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function renderSpriteAvatar({
  shape = "blob",
  emoji = "",
  color = "#10b981",
  size = 34,
  working = false,
  seed = "bot",
  extraClass = "",
}) {
  const safeColor = sanitizeHexColor(color, "#10b981");
  const safeSize = Math.max(12, Math.min(256, Math.round(Number(size) || 34)));
  const safeExtraClass = escapeHtml(sanitizeCssClassList(extraClass));
  const h = hashSeed(seed);
  const delay = ((h % 37) * 0.13).toFixed(2);
  const gradId = `spg-${h}-${safeSize}`;
  const stateCls = [working ? "gb-sprite working" : "gb-sprite idle", safeExtraClass].filter(Boolean).join(" ");

  const rawEmoji = String(emoji ?? "").trim();
  if (rawEmoji) {
    const safeEmoji = escapeHtml(rawEmoji.slice(0, 32));
    return `<div class="${stateCls} gb-sprite-emoji" style="width:${safeSize}px;height:${safeSize}px;background:${safeColor}22;border:1px solid ${safeColor}44;font-size:${Math.round(safeSize * 0.52)}px;animation-delay:-${delay}s;">
      <span>${safeEmoji}</span>
      ${working ? `<span class="gb-live-dot"></span>` : ""}
    </div>`;
  }

  const bodySvg = Object.hasOwn(SHAPE_PATHS, shape) ? SHAPE_PATHS[shape] : SHAPE_PATHS.blob;
  return `<div class="${stateCls}" style="width:${safeSize}px;height:${safeSize}px;animation-delay:-${delay}s;">
    <svg viewBox="0 0 48 48" width="${safeSize}" height="${safeSize}" aria-hidden="true">
      <defs>
        <linearGradient id="${gradId}" x1="15%" y1="8%" x2="85%" y2="92%">
          <stop offset="0%" stop-color="${safeColor}" stop-opacity="0.96" />
          <stop offset="100%" stop-color="${safeColor}" stop-opacity="0.72" />
        </linearGradient>
      </defs>
      <g class="gb-sp-body" fill="url(#${gradId})" stroke="rgba(255,255,255,0.22)" stroke-width="1.4">
        ${bodySvg}
      </g>
      <g class="gb-sp-eyes" style="animation-delay:-${delay}s;">
        <ellipse class="gb-sp-pupil" cx="19" cy="24.5" rx="2.5" ry="3.2" fill="#111318" />
        <ellipse class="gb-sp-pupil" cx="29" cy="24.5" rx="2.5" ry="3.2" fill="#111318" />
        <circle class="gb-sp-glint" cx="19.9" cy="23.3" r="0.95" fill="#ffffff" />
        <circle class="gb-sp-glint" cx="29.9" cy="23.3" r="0.95" fill="#ffffff" />
      </g>
    </svg>
    ${working ? `<span class="gb-live-dot"></span>` : ""}
  </div>`;
}
