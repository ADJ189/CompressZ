# ACCESSIBILITY.md — Accessibility Standards & Features for CompressZ

CompressZ is built to be operable by keyboard, assistive technologies, and users with visual, motor, or motion sensitivities, while keeping 100% of file processing private and local in the browser.

---

## 1. Conformance Target & Automated Gates

- **Target Standard**: **WCAG 2.2 Level AA** across navigation, forms, tool pickers, queues, and status feedback.
- **Touch Target Ergonomics**: All interactive shell controls (header actions, theme toggle, navigation pills, habit chips, and upload/modal close buttons) on coarse-pointer / touch devices (`@media (pointer: coarse)`) enforce at least a `44px × 44px` minimum hit target (via explicit sizing or extended pseudo-element tap area).
- **Automated CI Gates**:
  - **Lighthouse CI** ([`lighthouserc.json`](lighthouserc.json)): Enforces `categories:accessibility >= 0.90` as a hard error on CI runs.
  - **Theme & Contrast Audit** ([`e2e/theme-contrast.spec.ts`](e2e/theme-contrast.spec.ts)): Verifies `>= 4.5:1` contrast ratio across all **8** `light`/`dark` × color-scheme (`polished`, `origin`, `lime`, `soft-rose`) active highlights, secondary body/description copy, and dark/high-contrast `ShortcutsDialog` modals (`data-high-contrast="true"`).
  - **Dark & High-Contrast Mode Optimization**: Dark theme (`[data-theme="dark"]` & OS `prefers-color-scheme: dark`) and `High-Contrast Accents` (`data-high-contrast="true"`) use dedicated dark-surface semantic badge inks, `#b4b4be` secondary text (`> 8:1` on `#131317`), boosted borders (`#4e4e62` / `#63637a`), and high-visibility emerald `#6ee7b7` focus outlines.
  - **Mobile & Viewport Overflow Audit** ([`e2e/mobile-audit.spec.ts`](e2e/mobile-audit.spec.ts)): Verifies zero horizontal scroll overflow (`overflow-x: clip`) across `360px`, `375px`, and `768px` viewports on core routes.

---

## 2. Built-In User Controls (Settings → Appearance)

Users can adjust visual ergonomics live in **Settings → Appearance** ([`src/app/SettingsDialog.svelte`](src/app/SettingsDialog.svelte), persisted in `cz-settings-v2` via [`src/lib/settings.ts`](src/lib/settings.ts)):

| Preference | DOM Attribute | Behavior |
| :--- | :--- | :--- |
| **Reduce Transparency** | `data-reduce-transparency="true"` | Disables translucent `backdrop-filter` glassmorphism across headers, bars, and modals in favor of solid high-legibility surfaces. |
| **High-Contrast Accents** | `data-high-contrast="true"` | Boosts accent foreground/border contrast and active selection emphasis across all color schemes. |
| **Density** (`comfortable` / `compact`) | `data-density` | Adjusts spacing and row height while preserving readable `>= 12px` minimum typography (`STANDARDS.md`). |
| **Zen Compact Chrome** | `data-zen-compact="true"` | Hides persistent top chrome (`Ctrl/Cmd + \`) while keeping a floating accessible control bar (`Show Bar`, `Tools`, `Full Screen`). |
| **Workspace Width** | `data-workspace-width` | Toggles standard vs. fullscreen canvas width (`Alt + Shift + F`). |

---

## 3. Motion & Vestibular Safety (`prefers-reduced-motion`)

- All CSS transitions and keyframe animations across `src/style.css`, `src/styles/workbench.css`, and Svelte components include explicit `@media (prefers-reduced-motion: reduce)` fallbacks.
- Imperative animations in [`src/lib/motion.ts`](src/lib/motion.ts) (Web Animations API) inspect `window.matchMedia("(prefers-reduced-motion: reduce)")` on every call and apply final `opacity` / `transform` states immediately without motion.
- Route loading skeletons (`ToolLoadingView.svelte`) and startup `#splash` transitions automatically convert shimmer sweeps and pulse animations into static, calm indicators when reduced motion is enabled.

---

## 4. Keyboard Navigation & Focus Management

- **Skip Link**: First tab stop in [`src/app/AppShell.svelte`](src/app/AppShell.svelte) is `"Skip to content"` targeting `#page-view`.
- **Visible Focus Rings**: All interactive controls provide high-contrast `:focus-visible` outlines (`outline: 2px solid var(--accent)`).
- **Modal Dialogs & Mega Menu**:
  - Declare `role="dialog"` and `aria-modal="true"` with `aria-labelledby` / `aria-label`.
  - Trap `Tab` / `Shift+Tab` inside every modal dialog (`ToolsDialog`, `ToolsMegaMenu`, `SettingsDialog`, `ShortcutsDialog`), excluding hidden/`aria-hidden` descendants and elements without layout boxes, close cleanly on `Escape`, and restore focus to the triggering element on close or unmount.
  - `ToolsDialog` synchronizes keyboard `ArrowUp`/`ArrowDown` highlight selection with `aria-activedescendant` and item focus, and ignores `Enter` while IME composition (`isComposing`) is active.
  - On touch devices (`pointer: coarse`), opening tool search dialogs focuses the container rather than forcing the virtual keyboard open unexpectedly.
- **Tablists (`Home`, `HubHeader`, `StudioShell`)**:
  - Implement roving `tabindex` (`0` on active tab, `-1` on inactive tabs) with `ArrowLeft`, `ArrowRight`, `Home`, and `End` keyboard navigation.
- **Global Keyboard Shortcuts**:
  - `Ctrl/Cmd + K` — Open/close Tools Palette (with Spotlight `ArrowUp` / `ArrowDown` / `Enter` selection).
  - `Ctrl/Cmd + U` — Open Universal File Upload router.
  - `Ctrl/Cmd + \` — Toggle Zen Compact Chrome.
  - `Alt + Shift + F` — Toggle Fullscreen Workspace width.
  - `?` — Open Keyboard Shortcuts reference modal (when focus is not inside a text input).

---

## 5. Screen Reader Landmarks & Live Status Regions

- Semantic page landmarks: `<header>`, `<nav aria-label="Tool navigation">`, `<main id="page-view">`, and `<footer>`.
- **Live Regions (`aria-live="polite"`)**:
  - Global toast host (`#toast` in `AppShell.svelte`), route loading status (`ToolLoadingView.svelte`), file progress bars (`ProgressStatus.svelte`), and passphrase strength feedback (`PassphraseMeter.svelte`) announce state changes without stealing focus.
  - Engine fallbacks and diagnostic errors surface through accessible `WarningBanner.svelte` disclosures (`role="status"` / `role="alert"`) and expandable `<details>` engine logs rather than silent failures.

---

## 6. Known Limitations & Reporting Issues

- **Canvas-Heavy Editors**: Interactive pixel/PDF editors (`PdfCanvasEditor.svelte`, `PdfCropEditor.svelte`, `SignaturePad.svelte`, `ImageStudio.svelte`) rely primarily on pointer/touch drawing for freehand ink, crop boxes, and warp handles; button/input controls in their inspector toolbars remain keyboard-accessible.
- **Reporting Accessibility Bugs**: If you encounter a keyboard trap, missing label, low contrast issue, or screen reader barrier, please open an issue at <https://github.com/ADJ189/compressz/issues> with the route URL, browser/screen-reader version, and steps to reproduce.
