export interface CollageSlot {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
  cornerRadius: number;
}

export interface CollageOptions {
  count: number;
  canvasWidth: number;
  canvasHeight: number;
  padding?: number;
  spacing?: number;
  cornerRadius?: number;
  columns?: number;
}

export function planCollageLayout(opts: CollageOptions): CollageSlot[] {
  const count = Math.max(1, Math.min(36, Math.round(opts.count)));
  const W = Math.max(64, Math.round(opts.canvasWidth));
  const H = Math.max(64, Math.round(opts.canvasHeight));
  const pad = Math.max(0, Math.round(opts.padding ?? 16));
  const gap = Math.max(0, Math.round(opts.spacing ?? 12));
  const radius = Math.max(0, Math.round(opts.cornerRadius ?? 12));

  const cols = opts.columns && opts.columns > 0
    ? Math.min(count, Math.round(opts.columns))
    : Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);

  const innerW = Math.max(16, W - pad * 2);
  const innerH = Math.max(16, H - pad * 2 - gap * (rows - 1));
  const rowH = innerH / rows;
  const slots: CollageSlot[] = [];

  for (let r = 0; r < rows; r++) {
    const startIdx = r * cols;
    const rowItems = Math.min(cols, count - startIdx);
    const availW = innerW - gap * (rowItems - 1);
    const cellW = availW / rowItems;
    const y = Math.round(pad + r * (rowH + gap));
    const h = Math.max(1, Math.round(rowH));

    for (let c = 0; c < rowItems; c++) {
      slots.push({
        index: startIdx + c,
        x: Math.round(pad + c * (cellW + gap)),
        y,
        width: Math.max(1, Math.round(cellW)),
        height: h,
        cornerRadius: radius,
      });
    }
  }
  return slots;
}

export interface StitchInputDim {
  width: number;
  height: number;
}

export type StitchDirection = "horizontal" | "vertical" | "grid";

export interface StitchPlacement {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface StitchPlan {
  canvasWidth: number;
  canvasHeight: number;
  placements: StitchPlacement[];
}

export function planStitchLayout(
  items: readonly StitchInputDim[],
  direction: StitchDirection,
  gap = 0,
  matchCrossAxis = true,
  gridCols = 2,
): StitchPlan {
  if (items.length === 0) return { canvasWidth: 0, canvasHeight: 0, placements: [] };
  const safeGap = Math.max(0, Math.round(gap));

  if (direction === "horizontal") {
    const targetH = matchCrossAxis
      ? Math.max(...items.map((it) => it.height))
      : 0;
    let x = 0;
    let maxH = 0;
    const placements: StitchPlacement[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const scale = matchCrossAxis && it.height > 0 ? targetH / it.height : 1;
      const w = Math.max(1, Math.round(it.width * scale));
      const h = Math.max(1, Math.round(it.height * scale));
      placements.push({ index: i, x, y: 0, width: w, height: h });
      x += w + (i < items.length - 1 ? safeGap : 0);
      if (h > maxH) maxH = h;
    }
    return { canvasWidth: x, canvasHeight: maxH, placements };
  }

  if (direction === "vertical") {
    const targetW = matchCrossAxis
      ? Math.max(...items.map((it) => it.width))
      : 0;
    let y = 0;
    let maxW = 0;
    const placements: StitchPlacement[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const scale = matchCrossAxis && it.width > 0 ? targetW / it.width : 1;
      const w = Math.max(1, Math.round(it.width * scale));
      const h = Math.max(1, Math.round(it.height * scale));
      placements.push({ index: i, x: 0, y, width: w, height: h });
      y += h + (i < items.length - 1 ? safeGap : 0);
      if (w > maxW) maxW = w;
    }
    return { canvasWidth: maxW, canvasHeight: y, placements };
  }

  // Grid stitch
  const cols = Math.max(1, Math.min(items.length, Math.round(gridCols)));
  const cellW = Math.max(...items.map((it) => it.width));
  const cellH = Math.max(...items.map((it) => it.height));
  const rows = Math.ceil(items.length / cols);
  const placements: StitchPlacement[] = items.map((it, i) => {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const scale = Math.min(cellW / Math.max(1, it.width), cellH / Math.max(1, it.height));
    const w = matchCrossAxis ? Math.round(it.width * scale) : it.width;
    const h = matchCrossAxis ? Math.round(it.height * scale) : it.height;
    return {
      index: i,
      x: c * (cellW + safeGap) + Math.round((cellW - w) / 2),
      y: r * (cellH + safeGap) + Math.round((cellH - h) / 2),
      width: w,
      height: h,
    };
  });
  return {
    canvasWidth: cols * cellW + (cols - 1) * safeGap,
    canvasHeight: rows * cellH + (rows - 1) * safeGap,
    placements,
  };
}

export type StackBlendMode = "source-over" | "multiply" | "screen" | "overlay" | "difference" | "lighten" | "darken";

export interface ImageStackLayerSpec {
  id: string;
  name: string;
  opacity: number; // 0..1
  blendMode: StackBlendMode;
  offsetX: number;
  offsetY: number;
  scale: number;
  visible: boolean;
}

export interface SocialExportPreset {
  id: string;
  platform: string;
  name: string;
  width: number;
  height: number;
}

/**
 * 61 Social, Web, App Store, Icon, and Print size presets modeled after ImageToolbox.
 */
export const SOCIAL_EXPORT_PRESETS: readonly SocialExportPreset[] = [
  { id: "ig-square", platform: "Instagram", name: "Post Square (1:1)", width: 1080, height: 1080 },
  { id: "ig-portrait", platform: "Instagram", name: "Post Portrait (4:5)", width: 1080, height: 1350 },
  { id: "ig-landscape", platform: "Instagram", name: "Post Landscape (1.91:1)", width: 1080, height: 566 },
  { id: "ig-story", platform: "Instagram", name: "Story / Reel (9:16)", width: 1080, height: 1920 },
  { id: "ig-profile", platform: "Instagram", name: "Profile Avatar", width: 320, height: 320 },
  { id: "yt-thumb", platform: "YouTube", name: "Video Thumbnail (16:9)", width: 1280, height: 720 },
  { id: "yt-banner", platform: "YouTube", name: "Channel Banner", width: 2560, height: 1440 },
  { id: "yt-shorts", platform: "YouTube", name: "Shorts Cover", width: 1080, height: 1920 },
  { id: "yt-avatar", platform: "YouTube", name: "Channel Avatar", width: 800, height: 800 },
  { id: "x-post", platform: "X / Twitter", name: "Single Image Post", width: 1600, height: 900 },
  { id: "x-square", platform: "X / Twitter", name: "Square Card", width: 1200, height: 1200 },
  { id: "x-header", platform: "X / Twitter", name: "Profile Header (3:1)", width: 1500, height: 500 },
  { id: "x-avatar", platform: "X / Twitter", name: "Profile Photo", width: 400, height: 400 },
  { id: "tt-video", platform: "TikTok", name: "Vertical Video Cover", width: 1080, height: 1920 },
  { id: "tt-avatar", platform: "TikTok", name: "Profile Avatar", width: 200, height: 200 },
  { id: "li-post", platform: "LinkedIn", name: "Feed Image", width: 1200, height: 627 },
  { id: "li-square", platform: "LinkedIn", name: "Feed Square", width: 1200, height: 1200 },
  { id: "li-company-banner", platform: "LinkedIn", name: "Company Cover", width: 1128, height: 191 },
  { id: "li-personal-banner", platform: "LinkedIn", name: "Personal Background", width: 1584, height: 396 },
  { id: "li-avatar", platform: "LinkedIn", name: "Profile Photo", width: 400, height: 400 },
  { id: "fb-feed", platform: "Facebook", name: "Feed Post", width: 1200, height: 630 },
  { id: "fb-story", platform: "Facebook", name: "Story", width: 1080, height: 1920 },
  { id: "fb-cover", platform: "Facebook", name: "Page Cover", width: 851, height: 315 },
  { id: "fb-event", platform: "Facebook", name: "Event Banner", width: 1920, height: 1005 },
  { id: "fb-avatar", platform: "Facebook", name: "Profile Picture", width: 320, height: 320 },
  { id: "pin-standard", platform: "Pinterest", name: "Standard Pin (2:3)", width: 1000, height: 1500 },
  { id: "pin-long", platform: "Pinterest", name: "Long Pin (1:2.1)", width: 1000, height: 2100 },
  { id: "pin-square", platform: "Pinterest", name: "Square Pin", width: 1000, height: 1000 },
  { id: "dc-avatar", platform: "Discord", name: "User Avatar", width: 512, height: 512 },
  { id: "dc-banner", platform: "Discord", name: "Profile Banner", width: 600, height: 240 },
  { id: "dc-server-icon", platform: "Discord", name: "Server Icon", width: 512, height: 512 },
  { id: "dc-server-banner", platform: "Discord", name: "Server Banner", width: 960, height: 540 },
  { id: "dc-emoji", platform: "Discord", name: "Custom Emoji", width: 128, height: 128 },
  { id: "dc-sticker", platform: "Discord", name: "Sticker", width: 320, height: 320 },
  { id: "tw-offline", platform: "Twitch", name: "Offline Screen", width: 1920, height: 1080 },
  { id: "tw-banner", platform: "Twitch", name: "Profile Banner", width: 1200, height: 480 },
  { id: "tw-emote-lg", platform: "Twitch", name: "Emote Large", width: 112, height: 112 },
  { id: "sl-emoji", platform: "Slack", name: "Custom Emoji", width: 128, height: 128 },
  { id: "web-og", platform: "Web & SEO", name: "OpenGraph Meta (1200x630)", width: 1200, height: 630 },
  { id: "web-twitter-lg", platform: "Web & SEO", name: "Summary Large Card", width: 1200, height: 600 },
  { id: "web-hero-hd", platform: "Web & SEO", name: "Full HD Hero (1080p)", width: 1920, height: 1080 },
  { id: "web-hero-4k", platform: "Web & SEO", name: "4K UHD Wallpaper", width: 3840, height: 2160 },
  { id: "web-apple-touch", platform: "Icons", name: "Apple Touch Icon", width: 180, height: 180 },
  { id: "web-pwa-192", platform: "Icons", name: "PWA Icon 192px", width: 192, height: 192 },
  { id: "web-pwa-512", platform: "Icons", name: "PWA Icon 512px", width: 512, height: 512 },
  { id: "web-favicon-32", platform: "Icons", name: "Favicon 32px", width: 32, height: 32 },
  { id: "ios-icon-1024", platform: "App Stores", name: "iOS App Store Icon", width: 1024, height: 1024 },
  { id: "ios-iphone-67", platform: "App Stores", name: "iPhone 6.7\" Screenshot", width: 1290, height: 2796 },
  { id: "ios-ipad-13", platform: "App Stores", name: "iPad 13\" Screenshot", width: 2064, height: 2752 },
  { id: "gp-icon-512", platform: "App Stores", name: "Google Play Icon", width: 512, height: 512 },
  { id: "gp-feature", platform: "App Stores", name: "Google Play Feature", width: 1024, height: 500 },
  { id: "gh-social", platform: "GitHub", name: "Repo Social Preview", width: 1280, height: 640 },
  { id: "ph-gallery", platform: "Product Hunt", name: "Gallery Slide", width: 1270, height: 760 },
  { id: "ph-thumb", platform: "Product Hunt", name: "Product Thumbnail", width: 240, height: 240 },
  { id: "sub-cover", platform: "Substack", name: "Publication Cover", width: 1456, height: 819 },
  { id: "med-header", platform: "Medium", name: "Article Banner", width: 1400, height: 788 },
  { id: "print-a4-150", platform: "Print (150 DPI)", name: "A4 Portrait", width: 1240, height: 1754 },
  { id: "print-letter-150", platform: "Print (150 DPI)", name: "US Letter Portrait", width: 1275, height: 1650 },
  { id: "print-4x6-300", platform: "Print (300 DPI)", name: "4x6 Photo Print", width: 1200, height: 1800 },
  { id: "print-5x7-300", platform: "Print (300 DPI)", name: "5x7 Photo Print", width: 1500, height: 2100 },
  { id: "print-square-8", platform: "Print (300 DPI)", name: "8x8 Square Album", width: 2400, height: 2400 },
];

export type CodeLanguage = "typescript" | "javascript" | "python" | "rust" | "html" | "css" | "json" | "sql" | "bash";

export type TokenKind = "plain" | "keyword" | "string" | "comment" | "number" | "type" | "operator";

export interface CodeToken {
  text: string;
  kind: TokenKind;
}

export interface CodeTheme {
  id: string;
  name: string;
  bg: string;
  cardBg: string;
  fg: string;
  muted: string;
  keyword: string;
  string: string;
  comment: string;
  number: string;
  type: string;
  operator: string;
}

export const CODE_THEMES: readonly CodeTheme[] = [
  {
    id: "midnight-prism",
    name: "Midnight Prism",
    bg: "linear-gradient(135deg, #1d2671, #c33764)",
    cardBg: "#0f172a",
    fg: "#e2e8f0",
    muted: "#64748b",
    keyword: "#c084fc",
    string: "#86efac",
    comment: "#64748b",
    number: "#fbbf24",
    type: "#38bdf8",
    operator: "#f472b6",
  },
  {
    id: "nord-frost",
    name: "Nord Frost",
    bg: "linear-gradient(135deg, #3b82f6, #14b8a6)",
    cardBg: "#2e3440",
    fg: "#eceff4",
    muted: "#7b88a1",
    keyword: "#81a1c1",
    string: "#a3be8c",
    comment: "#616e88",
    number: "#b48ead",
    type: "#88c0d0",
    operator: "#81a1c1",
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    bg: "linear-gradient(135deg, #312e81, #7c3aed)",
    cardBg: "#1a1b26",
    fg: "#c0caf5",
    muted: "#565f89",
    keyword: "#bb9af7",
    string: "#9ece6a",
    comment: "#565f89",
    number: "#ff9e64",
    type: "#2ac3de",
    operator: "#89ddff",
  },
  {
    id: "solarized-light",
    name: "Daylight Paper",
    bg: "linear-gradient(135deg, #fde68a, #fca5a5)",
    cardBg: "#fdf6e3",
    fg: "#334155",
    muted: "#94a3b8",
    keyword: "#859900",
    string: "#2aa198",
    comment: "#93a1a1",
    number: "#d33682",
    type: "#268bd2",
    operator: "#cb4b16",
  },
  {
    id: "emerald-noir",
    name: "Emerald Noir",
    bg: "linear-gradient(135deg, #064e3b, #0284c7)",
    cardBg: "#0b1215",
    fg: "#d1fae5",
    muted: "#4b636e",
    keyword: "#34d399",
    string: "#fde047",
    comment: "#52796f",
    number: "#fb923c",
    type: "#67e8f9",
    operator: "#a78bfa",
  },
  {
    id: "crimson-ember",
    name: "Crimson Ember",
    bg: "linear-gradient(135deg, #7f1d1d, #ea580c)",
    cardBg: "#181014",
    fg: "#fef2f2",
    muted: "#7f5b64",
    keyword: "#fb7185",
    string: "#fdba74",
    comment: "#7f5b64",
    number: "#facc15",
    type: "#93c5fd",
    operator: "#f43f5e",
  },
  {
    id: "monochrome-ink",
    name: "Monochrome Ink",
    bg: "linear-gradient(135deg, #e2e8f0, #94a3b8)",
    cardBg: "#111827",
    fg: "#f9fafb",
    muted: "#6b7280",
    keyword: "#ffffff",
    string: "#d1d5db",
    comment: "#6b7280",
    number: "#e5e7eb",
    type: "#f3f4f6",
    operator: "#9ca3af",
  },
  {
    id: "cobalt-studio",
    name: "Cobalt Studio",
    bg: "linear-gradient(135deg, #0f172a, #1d4ed8)",
    cardBg: "#101e36",
    fg: "#e0f2fe",
    muted: "#6482a8",
    keyword: "#ff9d00",
    string: "#3ad900",
    comment: "#0088ff",
    number: "#ff628c",
    type: "#80ffbb",
    operator: "#ffee80",
  },
];

const KEYWORDS_BY_LANG: Record<CodeLanguage, Set<string>> = {
  typescript: new Set(["const", "let", "var", "function", "return", "import", "from", "export", "type", "interface", "async", "await", "if", "else", "for", "while", "switch", "case", "new", "class", "extends", "true", "false", "null", "undefined"]),
  javascript: new Set(["const", "let", "var", "function", "return", "import", "from", "export", "async", "await", "if", "else", "for", "while", "switch", "case", "new", "class", "extends", "true", "false", "null", "undefined"]),
  python: new Set(["def", "class", "return", "import", "from", "as", "if", "elif", "else", "for", "while", "in", "with", "async", "await", "try", "except", "True", "False", "None", "lambda", "yield"]),
  rust: new Set(["fn", "let", "mut", "const", "struct", "enum", "impl", "trait", "pub", "use", "mod", "match", "if", "else", "for", "while", "loop", "return", "async", "await", "true", "false", "Some", "None", "Ok", "Err"]),
  html: new Set(["<!DOCTYPE", "html", "head", "body", "div", "span", "script", "style", "meta", "link", "section", "main", "button"]),
  css: new Set(["@media", "@import", "@keyframes", "color", "background", "display", "flex", "grid", "padding", "margin", "border", "border-radius", "font-family", "var"]),
  json: new Set(["true", "false", "null"]),
  sql: new Set(["SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "JOIN", "ON", "GROUP", "BY", "ORDER", "LIMIT", "AS", "AND", "OR", "NOT", "NULL", "CREATE", "TABLE"]),
  bash: new Set(["if", "then", "else", "fi", "for", "do", "done", "echo", "export", "cd", "ls", "grep", "curl", "npm", "git"]),
};

/**
 * Zero-dependency lexer returning line-by-line syntax-highlighted tokens.
 */
export function tokenizeCodeSnippet(code: string, lang: CodeLanguage): CodeToken[][] {
  const kwSet = KEYWORDS_BY_LANG[lang] ?? KEYWORDS_BY_LANG.typescript;
  const lineCommentPrefix = lang === "python" || lang === "bash" ? "#" : lang === "sql" ? "--" : "//";

  return code.split(/\r?\n/).map((line) => {
    const tokens: CodeToken[] = [];
    let i = 0;

    while (i < line.length) {
      if (line.startsWith(lineCommentPrefix, i)) {
        tokens.push({ text: line.slice(i), kind: "comment" });
        break;
      }
      const ch = line[i];
      if (ch === '"' || ch === "'" || ch === "`") {
        const quote = ch;
        let j = i + 1;
        while (j < line.length) {
          if (line[j] === "\\" && j + 1 < line.length) {
            j += 2;
            continue;
          }
          if (line[j] === quote) {
            j++;
            break;
          }
          j++;
        }
        tokens.push({ text: line.slice(i, j), kind: "string" });
        i = j;
        continue;
      }

      if (/\d/.test(ch)) {
        let j = i + 1;
        while (j < line.length && /[\d._xXa-fA-F]/.test(line[j])) j++;
        tokens.push({ text: line.slice(i, j), kind: "number" });
        i = j;
        continue;
      }

      if (/[A-Za-z_$@#]/.test(ch)) {
        let j = i + 1;
        while (j < line.length && /[A-Za-z0-9_$-]/.test(line[j])) j++;
        const word = line.slice(i, j);
        const matchWord = lang === "sql" ? word.toUpperCase() : word;
        if (kwSet.has(matchWord)) {
          tokens.push({ text: word, kind: "keyword" });
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) {
          tokens.push({ text: word, kind: "type" });
        } else {
          tokens.push({ text: word, kind: "plain" });
        }
        i = j;
        continue;
      }

      if (/[+\-*/=<>!&|^~?:]/.test(ch)) {
        tokens.push({ text: ch, kind: "operator" });
        i++;
        continue;
      }

      let j = i + 1;
      while (j < line.length && !/[A-Za-z0-9_"'`$@#+\-*/=<>!&|^~?:]/.test(line[j]) && !line.startsWith(lineCommentPrefix, j)) {
        j++;
      }
      tokens.push({ text: line.slice(i, j), kind: "plain" });
      i = j;
    }
    return tokens;
  });
}

function escapeXml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * Generates a standalone vector SVG social code-snippet card ready for preview or raster export.
 */
export function renderCodePreviewSvg(
  code: string,
  lang: CodeLanguage,
  themeId: string,
  title = "snippet.ts",
  showLineNumbers = true,
  padding = 40,
): string {
  const theme = CODE_THEMES.find((t) => t.id === themeId) ?? CODE_THEMES[0];
  const rows = tokenizeCodeSnippet(code, lang);
  const maxCols = Math.max(28, ...rows.map((r) => r.reduce((s, t) => s + t.text.length, 0)));
  const charW = 8.4;
  const lineH = 22;
  const gutter = showLineNumbers ? 44 : 16;
  const cardW = Math.min(1200, Math.max(420, Math.round(gutter + maxCols * charW + 32)));
  const cardH = Math.max(180, 56 + rows.length * lineH + 24);
  const svgW = cardW + padding * 2;
  const svgH = cardH + padding * 2;

  const gradColors = theme.bg.match(/#[0-9a-fA-F]{3,8}/g) ?? ["#1d2671", "#c33764"];
  const c1 = gradColors[0];
  const c2 = gradColors[1] ?? gradColors[0];

  const colorFor = (kind: TokenKind): string => {
    switch (kind) {
      case "keyword": return theme.keyword;
      case "string": return theme.string;
      case "comment": return theme.comment;
      case "number": return theme.number;
      case "type": return theme.type;
      case "operator": return theme.operator;
      default: return theme.fg;
    }
  };

  const linesXml = rows.map((tokens, idx) => {
    const y = padding + 64 + idx * lineH;
    const lnXml = showLineNumbers
      ? `<text x="${padding + 18}" y="${y}" fill="${theme.muted}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13">${idx + 1}</text>`
      : "";
    const tspans = tokens
      .map((t) => `<tspan fill="${colorFor(t.kind)}">${escapeXml(t.text)}</tspan>`)
      .join("");
    return `${lnXml}<text x="${padding + gutter}" y="${y}" xml:space="preserve" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="14">${tspans}</text>`;
  }).join("\n  ");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}">
  <defs>
    <linearGradient id="czCodeBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${c1}" />
      <stop offset="100%" stop-color="${c2}" />
    </linearGradient>
    <filter id="czShadow" x="-10%" y="-10%" width="120%" height="125%">
      <feDropShadow dx="0" dy="18" stdDeviation="16" flood-color="#000000" flood-opacity="0.38" />
    </filter>
  </defs>
  <rect width="${svgW}" height="${svgH}" fill="url(#czCodeBg)" />
  <rect x="${padding}" y="${padding}" width="${cardW}" height="${cardH}" rx="14" fill="${theme.cardBg}" filter="url(#czShadow)" />
  <circle cx="${padding + 22}" cy="${padding + 22}" r="6" fill="#ff5f56" />
  <circle cx="${padding + 42}" cy="${padding + 22}" r="6" fill="#ffbd2e" />
  <circle cx="${padding + 62}" cy="${padding + 22}" r="6" fill="#27c93f" />
  <text x="${padding + cardW / 2}" y="${padding + 26}" text-anchor="middle" fill="${theme.muted}" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="600">${escapeXml(title)}</text>
  ${linesXml}
</svg>`;
}
