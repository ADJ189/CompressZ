/**
 * workbench.ts — the compact home workbench.
 *
 * Owns the three pieces of home that are stateful:
 *   1. tool search/filter (client-side, no index, nothing leaves the device),
 *   2. pinned + recently-used tools (`cz-favourite-tools`, `cz-recent-tools`),
 *   3. the live processing-queue summary fed by the Adaptive Resource Guard.
 *
 * The static markup lives in `index.html` (`#tpl-home`) so the page is useful
 * before this module runs; every hook here is progressive enhancement.
 */
import {
  getResourceSnapshot,
  subscribeResource,
  type ResourceSnapshot,
} from './resourceManager';
import { getFavourites, getRecents, toggleFavourite } from './recents';

const MAX_RECENT = 5;

interface ToolMeta {
  route: string;
  category: string;
  icon: string;
  iconName: string;
  name: string;
  keywords: string;
  el: HTMLElement;
}

export function matchesWorkbenchTool(
  toolCategory: string,
  activeCategory: string,
  name: string,
  keywords: string,
  query: string,
): boolean {
  if (activeCategory && activeCategory !== 'all' && toolCategory !== activeCategory) {
    return false;
  }
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return name.toLowerCase().includes(q) || keywords.toLowerCase().includes(q);
}

function readTools(root: HTMLElement): ToolMeta[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>('[data-wb-tool]'),
  ).map((el) => ({
    route: el.dataset.nav ?? '',
    category: el.dataset.category ?? '',
    icon: el.dataset.icon ?? '•',
    iconName: el.dataset.iconName ?? 'tools',
    name: el.dataset.label ?? el.textContent?.trim() ?? '',
    keywords: (el.dataset.keywords ?? '').toLowerCase(),
    el,
  }));
}

let queueUnsub: (() => void) | null = null;

function renderQueue(host: HTMLElement, snapshot: ResourceSnapshot): void {
  host.innerHTML = '';

  const status = document.createElement('div');
  status.className = 'cz-wb-queue__status';

  const dot = document.createElement('span');
  dot.className = `cz-wb-queue__dot${snapshot.jobs.length ? ' is-active' : ''}`;
  dot.setAttribute('aria-hidden', 'true');

  const label = document.createElement('span');
  const running = snapshot.activeHeavy + snapshot.activeLight;
  label.textContent = snapshot.jobs.length
    ? `${running} running · ${snapshot.queued} queued · ${snapshot.estimateLabel} load`
    : 'Idle — nothing is being processed';

  status.append(dot, label);
  host.appendChild(status);

  if (snapshot.jobs.length) {
    const list = document.createElement('ul');
    list.className = 'cz-wb-queue__list';
    for (const job of snapshot.jobs.slice(0, 4)) {
      const item = document.createElement('li');
      item.className = 'cz-wb-queue__item';

      const name = document.createElement('span');
      name.className = 'cz-wb-queue__name';
      name.textContent = job.label;

      const state = document.createElement('span');
      state.className = `cz-wb-queue__state is-${job.state}`;
      state.textContent =
        job.state === 'running'
          ? `${job.workload} · running`
          : `${job.workload} · queued`;

      item.append(name, state);
      list.appendChild(item);
    }
    host.appendChild(list);
  }

  const hint = document.createElement('p');
  hint.className = 'cz-wb-queue__hint';
  hint.textContent = `${snapshot.modeLabel} · ${snapshot.concurrencyLabel}${
    snapshot.engineHint !== 'Idle' ? ` · ${snapshot.engineHint}` : ''
  }`;
  host.appendChild(hint);

  if (snapshot.pressureReason) {
    const pressure = document.createElement('p');
    pressure.className = 'cz-wb-queue__pressure';
    pressure.textContent = snapshot.pressureReason;
    host.appendChild(pressure);
  }
}

/** Wire the home workbench. Safe to call on every visit; replaces listeners. */
export function mountWorkbench(root: HTMLElement): () => void {
  // One mount per rendered host. A late dynamic-import callback must not wire
  // the same markup twice (duplicate star/queue handlers).
  if (root.dataset.wbMounted === '1') return () => {
    queueUnsub?.();
    queueUnsub = null;
  };
  root.dataset.wbMounted = '1';

  const tools = readTools(root);
  const byRoute = new Map(tools.map((tool) => [tool.route, tool]));

  const pinnedHost = root.querySelector<HTMLElement>('#wb-pinned');
  const queueHost = root.querySelector<HTMLElement>('#wb-queue');

  // ── Favourites ───────────────────────────────────────────────
  for (const tool of tools) {
    const star = tool.el.querySelector<HTMLButtonElement>('[data-wb-fav]');
    if (!star) continue;
    const sync = () => {
      const on = getFavourites().includes(tool.route);
      star.classList.toggle('is-on', on);
      star.setAttribute('aria-pressed', String(on));
      star.setAttribute('aria-label', `${on ? 'Unpin' : 'Pin'} ${tool.name}`);
      star.textContent = on ? '★' : '☆';
    };
    sync();
    star.addEventListener('click', (event) => {
      // The card is already a [data-nav] target, and the router's delegated
      // handler ignores events whose default was prevented.
      event.preventDefault();
      event.stopPropagation();
      toggleFavourite(tool.route);
      sync();
      renderPinned();
    });
  }

  // ── Pinned + recent ──────────────────────────────────────────
  function createChipVectorIcon(iconName: string): SVGSVGElement {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '13');
    svg.setAttribute('height', '13');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.1');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const path = document.createElementNS(ns, 'path');
    const D_MAP: Record<string, string> = {
      image: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5zm4.5 4.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM21 15l-5-5L5 21',
      svg: 'M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5',
      pdf: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M9 15h6',
      video: 'M23 7l-7 5 7 5V7zM1 5h15a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H1V5z',
      audio: 'M12 2v20M17 5v14M7 8v8M2 11v2M22 11v2',
      gif: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
      annotate: 'M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z',
      split: 'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM20 4L8.12 15.88M14.47 14.48L20 20',
      merge: 'M8 7v10a4 4 0 0 0 8 0V5a2.5 2.5 0 0 0-5 0v11a1 1 0 0 0 2 0V7',
      security: 'M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zm2 0V7a5 5 0 0 1 10 0v4',
      vault: 'M12 2l8 4v6c0 5-3.5 9.5-8 10-4.5-.5-8-5-8-10V6l8-4zm0 7a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
      repair: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 5v10M7 12h10',
      convert: 'M21 7H7a4 4 0 0 0-4 4v1M18 4l3 3-3 3M3 17h14a4 4 0 0 0 4-4v-1M6 20l-3-3 3-3',
      archive: 'M21 8v13H3V8M1 3h22v5H1V3zm9 9h4',
      ocr: 'M4 7V4h3M17 4h3v3M4 17v3h3M20 17v3h-3M9 12h6M12 9v6',
      handwriting: 'M12 19l7-7 3 3-7 7-3 0 0-3zM18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z',
      'ai-vision': 'M12 3l1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8L12 3z',
      studio: 'M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z',
      collage: 'M3 3h8v10H3V3zm10 0h8v6h-8V3zm0 8h8v10h-8V11zM3 15h8v6H3v-6z',
      palette: 'M12 2a10 10 0 1 0 0 20c1.5 0 2-1 2-2 0-.6-.2-1-.5-1.4-.3-.4-.5-.8-.5-1.4 0-1.1.9-2 2-2h2.3A4.7 4.7 0 0 0 22 10.5C22 5.8 17.5 2 12 2z',
      utilities: 'M8 9l-4 3 4 3M16 9l4 3-4 3M13 6l-2 12',
      'vector-trace': 'M4 18C6 9 18 15 20 6M2.5 16.5h3v3h-3zM18.5 4.5h3v3h-3zM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
      word: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zm-5 14l2-6 2 6 2-6',
      excel: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zm-5 8l6 6m0-6l-6 6',
      ppt: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zm-2 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
      office: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM8 13h8M8 17h5',
      html: 'M8 7l-5 5 5 5M16 7l5 5-5 5M14 5l-4 14',
      'images-to-pdf': 'M3 5h14v14H3zM7 15l3-3 2.5 2.5L15 12l2 2M17 9h2a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-1',
      qr: 'M3 3h7v7H3V3zm11 0h7v7h-7V3zM3 14h7v7H3v-7zm11 0h3v3h-3v-3zm4 4h3v3h-3v-3z',
      compare: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm8-2v20',
      metadata: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 10v4m0-8h.01',
      markdown: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm3 11V9l2.5 3L12 9v6',
    };
    path.setAttribute('d', D_MAP[iconName] ?? 'M4 4h6v6H4V4zm10 0h6v6h-6V4zM4 14h6v6H4v-6zm10 0h6v6h-6v-6z');
    svg.appendChild(path);
    return svg;
  }

  function chip(route: string, kind: 'fav' | 'recent'): HTMLElement | null {
    const tool = byRoute.get(route);
    if (!tool) return null;
    const el = document.createElement('button');
    el.type = 'button';
    el.className = `cz-wb-chip is-${kind}`;
    el.dataset.nav = route;
    const iconSpan = document.createElement('span');
    iconSpan.className = 'cz-wb-chip__icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.appendChild(createChipVectorIcon(tool.iconName));
    const nameSpan = document.createElement('span');
    nameSpan.textContent = tool.name;
    el.append(iconSpan, nameSpan);
    return el;
  }

  function renderPinned() {
    if (!pinnedHost) return;
    pinnedHost.innerHTML = '';

    const favourites = getFavourites();
    const recents = getRecents()
      .filter((r) => !favourites.includes(r))
      .slice(0, MAX_RECENT);
    const shown = [
      ...favourites.map((r) => chip(r, 'fav')),
      ...recents.map((r) => chip(r, 'recent')),
    ].filter((el): el is HTMLElement => el !== null);

    if (!shown.length) {
      const hint = document.createElement('p');
      hint.className = 'cz-wb-empty';
      hint.textContent =
        'Pin a tool with ☆ and it will stay here. Recently used tools appear automatically.';
      pinnedHost.appendChild(hint);
      return;
    }

    pinnedHost.append(...shown);
  }

  renderPinned();

  // ── Live queue ───────────────────────────────────────────────
  if (queueHost) {
    queueUnsub?.();
    const paint = () => renderQueue(queueHost, getResourceSnapshot());
    paint();
    queueUnsub = subscribeResource(paint);
  }

  return () => {
    queueUnsub?.();
    queueUnsub = null;
  };
}
