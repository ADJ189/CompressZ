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

function planStripStitch(
  items: readonly StitchInputDim[],
  horizontal: boolean,
  safeGap: number,
  matchCrossAxis: boolean,
): StitchPlan {
  const targetCross = matchCrossAxis
    ? Math.max(...items.map((it) => (horizontal ? it.height : it.width)))
    : 0;
  let mainCursor = 0;
  let maxCross = 0;
  const placements: StitchPlacement[] = [];

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const refDim = horizontal ? it.height : it.width;
    const scale = matchCrossAxis && refDim > 0 ? targetCross / refDim : 1;
    const w = Math.max(1, Math.round(it.width * scale));
    const h = Math.max(1, Math.round(it.height * scale));
    placements.push({
      index: i,
      x: horizontal ? mainCursor : 0,
      y: horizontal ? 0 : mainCursor,
      width: w,
      height: h,
    });
    mainCursor += (horizontal ? w : h) + (i < items.length - 1 ? safeGap : 0);
    const cross = horizontal ? h : w;
    if (cross > maxCross) maxCross = cross;
  }

  return {
    canvasWidth: horizontal ? mainCursor : maxCross,
    canvasHeight: horizontal ? maxCross : mainCursor,
    placements,
  };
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

  if (direction === "horizontal" || direction === "vertical") {
    return planStripStitch(items, direction === "horizontal", safeGap, matchCrossAxis);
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

const PRESET_GROUPS: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string, number, number]>]> = [
  ["Instagram", [
    ["ig-square", "Post Square (1:1)", 1080, 1080],
    ["ig-portrait", "Post Portrait (4:5)", 1080, 1350],
    ["ig-landscape", "Post Landscape (1.91:1)", 1080, 566],
    ["ig-story", "Story / Reel (9:16)", 1080, 1920],
    ["ig-profile", "Profile Avatar", 320, 320],
  ]],
  ["YouTube", [
    ["yt-thumb", "Video Thumbnail (16:9)", 1280, 720],
    ["yt-banner", "Channel Banner", 2560, 1440],
    ["yt-shorts", "Shorts Cover", 1080, 1920],
    ["yt-avatar", "Channel Avatar", 800, 800],
  ]],
  ["X / Twitter", [
    ["x-post", "Single Image Post", 1600, 900],
    ["x-square", "Square Card", 1200, 1200],
    ["x-header", "Profile Header (3:1)", 1500, 500],
    ["x-avatar", "Profile Photo", 400, 400],
  ]],
  ["TikTok", [
    ["tt-video", "Vertical Video Cover", 1080, 1920],
    ["tt-avatar", "Profile Avatar", 200, 200],
  ]],
  ["LinkedIn", [
    ["li-post", "Feed Image", 1200, 627],
    ["li-square", "Feed Square", 1200, 1200],
    ["li-company-banner", "Company Cover", 1128, 191],
    ["li-personal-banner", "Personal Background", 1584, 396],
    ["li-avatar", "Profile Photo", 400, 400],
  ]],
  ["Facebook", [
    ["fb-feed", "Feed Post", 1200, 630],
    ["fb-story", "Story", 1080, 1920],
    ["fb-cover", "Page Cover", 851, 315],
    ["fb-event", "Event Banner", 1920, 1005],
    ["fb-avatar", "Profile Picture", 320, 320],
  ]],
  ["Pinterest", [
    ["pin-standard", "Standard Pin (2:3)", 1000, 1500],
    ["pin-long", "Long Pin (1:2.1)", 1000, 2100],
    ["pin-square", "Square Pin", 1000, 1000],
  ]],
  ["Discord", [
    ["dc-avatar", "User Avatar", 512, 512],
    ["dc-banner", "Profile Banner", 600, 240],
    ["dc-server-icon", "Server Icon", 512, 512],
    ["dc-server-banner", "Server Banner", 960, 540],
    ["dc-emoji", "Custom Emoji", 128, 128],
    ["dc-sticker", "Sticker", 320, 320],
  ]],
  ["Twitch", [
    ["tw-offline", "Offline Screen", 1920, 1080],
    ["tw-banner", "Profile Banner", 1200, 480],
    ["tw-emote-lg", "Emote Large", 112, 112],
  ]],
  ["Slack", [["sl-emoji", "Custom Emoji", 128, 128]]],
  ["Web & SEO", [
    ["web-og", "OpenGraph Meta (1200x630)", 1200, 630],
    ["web-twitter-lg", "Summary Large Card", 1200, 600],
    ["web-hero-hd", "Full HD Hero (1080p)", 1920, 1080],
    ["web-hero-4k", "4K UHD Wallpaper", 3840, 2160],
  ]],
  ["Icons", [
    ["web-apple-touch", "Apple Touch Icon", 180, 180],
    ["web-pwa-192", "PWA Icon 192px", 192, 192],
    ["web-pwa-512", "PWA Icon 512px", 512, 512],
    ["web-favicon-32", "Favicon 32px", 32, 32],
  ]],
  ["App Stores", [
    ["ios-icon-1024", "iOS App Store Icon", 1024, 1024],
    ["ios-iphone-67", 'iPhone 6.7" Screenshot', 1290, 2796],
    ["ios-ipad-13", 'iPad 13" Screenshot', 2064, 2752],
    ["gp-icon-512", "Google Play Icon", 512, 512],
    ["gp-feature", "Google Play Feature", 1024, 500],
  ]],
  ["GitHub", [["gh-social", "Repo Social Preview", 1280, 640]]],
  ["Product Hunt", [
    ["ph-gallery", "Gallery Slide", 1270, 760],
    ["ph-thumb", "Product Thumbnail", 240, 240],
  ]],
  ["Substack", [["sub-cover", "Publication Cover", 1456, 819]]],
  ["Medium", [["med-header", "Article Banner", 1400, 788]]],
  ["Print (150 DPI)", [
    ["print-a4-150", "A4 Portrait", 1240, 1754],
    ["print-letter-150", "US Letter Portrait", 1275, 1650],
  ]],
  ["Print (300 DPI)", [
    ["print-4x6-300", "4x6 Photo Print", 1200, 1800],
    ["print-5x7-300", "5x7 Photo Print", 1500, 2100],
    ["print-square-8", "8x8 Square Album", 2400, 2400],
  ]],
];

/**
 * 61 Social, Web, App Store, Icon, and Print size presets modeled after ImageToolbox.
 */
export const SOCIAL_EXPORT_PRESETS: readonly SocialExportPreset[] = PRESET_GROUPS.flatMap(
  ([platform, entries]) => entries.map(([id, name, width, height]) => ({ id, platform, name, width, height })),
);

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

const CODE_THEME_TUPLES: ReadonlyArray<readonly [string, string, string, string, string, string, string, string, string, string, string, string]> = [
  ["midnight-prism", "Midnight Prism", "#1d2671", "#c33764", "#0f172a", "#e2e8f0", "#64748b", "#c084fc", "#86efac", "#64748b", "#fbbf24", "#38bdf8"],
  ["nord-frost", "Nord Frost", "#3b82f6", "#14b8a6", "#2e3440", "#eceff4", "#7b88a1", "#81a1c1", "#a3be8c", "#616e88", "#b48ead", "#88c0d0"],
  ["tokyo-night", "Tokyo Night", "#312e81", "#7c3aed", "#1a1b26", "#c0caf5", "#565f89", "#bb9af7", "#9ece6a", "#565f89", "#ff9e64", "#2ac3de"],
  ["solarized-light", "Daylight Paper", "#fde68a", "#fca5a5", "#fdf6e3", "#334155", "#94a3b8", "#859900", "#2aa198", "#93a1a1", "#d33682", "#268bd2"],
  ["emerald-noir", "Emerald Noir", "#064e3b", "#0284c7", "#0b1215", "#d1fae5", "#4b636e", "#34d399", "#fde047", "#52796f", "#fb923c", "#67e8f9"],
  ["crimson-ember", "Crimson Ember", "#7f1d1d", "#ea580c", "#181014", "#fef2f2", "#7f5b64", "#fb7185", "#fdba74", "#7f5b64", "#facc15", "#93c5fd"],
  ["monochrome-ink", "Monochrome Ink", "#e2e8f0", "#94a3b8", "#111827", "#f9fafb", "#6b7280", "#ffffff", "#d1d5db", "#6b7280", "#e5e7eb", "#f3f4f6"],
  ["cobalt-studio", "Cobalt Studio", "#0f172a", "#1d4ed8", "#101e36", "#e0f2fe", "#6482a8", "#ff9d00", "#3ad900", "#0088ff", "#ff628c", "#80ffbb"],
];

export const CODE_THEMES: readonly CodeTheme[] = CODE_THEME_TUPLES.map(
  ([id, name, g1, g2, cardBg, fg, muted, keyword, strColor, comment, numColor, typeColor]) => ({
    id,
    name,
    bg: `linear-gradient(135deg, ${g1}, ${g2})`,
    cardBg,
    fg,
    muted,
    keyword,
    string: strColor,
    comment,
    number: numColor,
    type: typeColor,
    operator: typeColor,
  }),
);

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
