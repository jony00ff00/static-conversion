import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as RPointerEvent } from 'react';
import { api, type ProjectPayload } from './api.js';
import { clientBaseUrl, frozenForPane, liveUrl, makeHtmlFor, pageHtml, parse } from './render.js';
import { composeOverflowHtml, type Pad } from '../compose/page.js';
import { homeHref } from './nav.js';
import { IS_STATIC } from '../static/env.js';
import { NodesTab } from './nodes/NodesTab.js';
import { useProjectGraph } from './nodes/graph-session.js';
import { editorStore as graphStoreRef, useEditor as useGraph } from './nodes/store.js';

/** The open graph store (a live binding: it is replaced when a project's graph opens). */
const graphStore = () => graphStoreRef;
import { undoLog } from './undo-log.js';
import { exportNodePages } from './nodes/export.js';
import { emptyLayout, refreshLayout, type PagesValue } from '../graph/index.js';
import type { LayoutConfig } from '../graph/nodes/layout.js';
import type { ComposeExtras } from './render.js';
import { autoPaginateDoc, reflowChainDoc } from '../flow/paginate.js';
import { measureFlowInBrowser } from '../static/capture.js';
import type { NodesHost } from './nodes/host.js';
import { hashString } from '../graph/hash.js';
import type { ProjectSnapshot } from '../graph/values.js';
import { buildTree, commonAncestor, defFromItem, flattenTree, type TreeItem } from '../compose/tree.js';
import { ownText } from '../compose/isolate.js';
import { contentRectMm, gridColumnsMm, mmToPx, PX_PER_MM, pxToMm, pxToPt, trimMm, type Rect } from '../model/geometry.js';
import * as ops from '../model/ops.js';
import { snapMove, snapResize, snapTargets } from '../model/snap.js';
import type { ComponentDef, EditorDocument, Override, Placement, SetupStep } from '../model/types.js';
import { describeStep } from '../render/steps.js';

type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
type Drag =
  | { kind: 'move'; ids: string[]; startX: number; startY: number; dx: number; dy: number }
  | { kind: 'resize'; id: string; handle: Handle; startX: number; startY: number; rect: Rect }
  /** Resize or crop a group as one: `rects` previews every member. */
  | { kind: 'gresize'; ids: string[]; handle: Handle; startX: number; startY: number; from: Rect; rect: Rect; mode: ops.GroupResizeMode; rects: Record<string, Rect> }
  | { kind: 'margin'; side: 'top' | 'right' | 'bottom' | 'left'; startX: number; startY: number; value: number; orig: number }
  | { kind: 'guide'; id: string; axis: 'x' | 'y'; start: number; pos: number }
  | { kind: 'place'; def: ComponentDef; label: string; x: number; y: number };

const SNAP_PX = 6; // snap distance on screen
const r2 = (n: number) => Math.round(n * 100) / 100;

declare global {
  interface Window {
    __ve?: Record<string, unknown>;
  }
}

/** Rect of an element in viewport coordinates, through nested (scaled) iframes. */
function viewportRect(el: Element): Rect | null {
  let r = el.getBoundingClientRect();
  let x = r.left;
  let y = r.top;
  let w = r.width;
  let h = r.height;
  let win = el.ownerDocument.defaultView;
  while (win && win.frameElement) {
    const fe = win.frameElement as HTMLIFrameElement;
    const fr = fe.getBoundingClientRect();
    const sx = fe.offsetWidth ? fr.width / fe.offsetWidth : 1;
    const sy = fe.offsetHeight ? fr.height / fe.offsetHeight : 1;
    void sy;
    // Content starts inside the iframe's border.
    x = fr.left + (fe.clientLeft + x) * sx;
    y = fr.top + (fe.clientTop + y) * sx;
    w *= sx;
    h *= sx;
    win = fe.ownerDocument.defaultView;
    if (win === window) break;
  }
  void r;
  return { x, y, w, h };
}

/** Deepest stamped element at a viewport point inside a page iframe (through component frames). */
function wpIdAtPoint(pageFrame: HTMLIFrameElement, cx: number, cy: number): string | null {
  const doc = pageFrame.contentDocument;
  if (!doc) return null;
  const fr = pageFrame.getBoundingClientRect();
  const zoom = fr.width / pageFrame.offsetWidth;
  const px = (cx - fr.left) / zoom;
  const py = (cy - fr.top) / zoom;
  const hits = doc.elementsFromPoint(px, py).filter((e): e is HTMLIFrameElement => e.tagName === 'IFRAME');
  for (const inner of hits) {
    const ir = inner.getBoundingClientRect();
    const s = inner.offsetWidth ? ir.width / inner.offsetWidth : 1;
    const idoc = inner.contentDocument;
    if (!idoc) continue;
    const el = idoc.elementFromPoint((px - ir.left) / s, (py - ir.top) / s);
    const stamped = el?.closest('[data-wp-id]');
    if (stamped && stamped.tagName !== 'HTML' && stamped.tagName !== 'BODY') return stamped.getAttribute('data-wp-id');
  }
  return null;
}

function innerDocs(pageFrame: HTMLIFrameElement | null, placementId?: string): Document[] {
  const doc = pageFrame?.contentDocument;
  if (!doc) return [];
  const sel = placementId ? `[data-placement="${placementId}"] iframe.ve-inner` : 'iframe.ve-inner';
  return Array.from(doc.querySelectorAll<HTMLIFrameElement>(sel))
    .map((f) => f.contentDocument)
    .filter((d): d is Document => !!d);
}

function minFontPt(def: ComponentDef, p: Placement): number | null {
  if (def.minFontPx == null) return null;
  const scale = p.fit === 'scale' ? mmToPx(p.wMm) / def.widthPx : p.fit === 'crop' ? p.cropScale ?? 1 : 1;
  return Math.round(pxToPt(def.minFontPx * scale) * 10) / 10;
}

export function Editor({ projectId }: { projectId: string }) {
  const [project, setProject] = useState<ProjectPayload | null>(null);
  const [projectFrozen, setFrozen] = useState('');
  const historyRef = useRef<ops.History | null>(null);
  const [projectDoc, setDoc] = useState<EditorDocument | null>(null);
  /** Which pages the Editor tab edits: the project's own ('project'), or a Layout node's (its id). */
  const [target, setTarget] = useState<string>('project');
  const [selection, setSelection] = useState<string[]>([]);
  const [libSel, setLibSel] = useState<string[]>([]);
  const [selWpId, setSelWpId] = useState<string | null>(null);
  const [hoverWpId, setHoverWpId] = useState<string | null>(null);
  const [webMode, setWebMode] = useState<'frozen' | 'live'>('frozen');
  /** Editor (the pages, as before) or Nodes (the project as a node graph). */
  const [tab, setTab] = useState<'editor' | 'nodes'>('editor');
  const [pendingSteps, setPendingSteps] = useState<SetupStep[]>([]);
  const [zoom, setZoom] = useState(0.75);
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const setDrag = useCallback((v: Drag | null | ((d: Drag | null) => Drag | null)) => {
    const next = typeof v === 'function' ? v(dragRef.current) : v;
    dragRef.current = next;
    setDragState(next);
  }, []);
  const [contentEdit, setContentEdit] = useState<string | null>(null);
  const [contentTarget, setContentTarget] = useState<string | null>(null);
  const [proof, setProof] = useState<Record<string, { url: string; opacity: number; diff: boolean }>>({});
  const [overflow, setOverflow] = useState<Record<string, boolean>>({});
  /** Measured content height (CSS px) of reflow frames, for the overflow view. */
  const [contentH, setContentH] = useState<Record<string, number>>({});
  const [showOverflow, setShowOverflow] = useState(true);
  const [groupMode, setGroupMode] = useState<ops.GroupResizeMode>('scale');
  const liveFrame = useRef<HTMLIFrameElement | null>(null);
  const [busy, setBusy] = useState('');
  const [toast, setToast] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const [hl, setHl] = useState<{ web: Rect | null; print: Rect[] }>({ web: null, print: [] });
  const [snapName, setSnapName] = useState('');
  const webFrame = useRef<HTMLIFrameElement>(null);
  const pageFrames = useRef<Record<string, HTMLIFrameElement | null>>({});
  const saveTimer = useRef<number | undefined>(undefined);
  const [frameTick, setFrameTick] = useState(0);
  const webScroll = useRef<HTMLDivElement>(null);
  const [webW, setWebW] = useState(600);
  useEffect(() => {
    const el = webScroll.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWebW(el.clientWidth - 18));
    ro.observe(el);
    return () => ro.disconnect();
  });

  /* ----------------------------------------------------------- loading */

  const loadProject = useCallback(async () => {
    const [p, f] = await Promise.all([api.load(projectId), api.frozen(projectId)]);
    setProject(p);
    setFrozen(f);
    historyRef.current = new ops.History(p.document);
    setDoc(p.document);
  }, [projectId]);

  useEffect(() => {
    loadProject().catch((e) => setToast({ kind: 'error', text: String(e) }));
  }, [loadProject]);

  const projectBaseUrl = project ? clientBaseUrl(projectId, project.analysis.baseUrl) : '';

  const persist = useCallback(
    (d: EditorDocument) => {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        api.save(projectId, d).catch((e) => setToast({ kind: 'error', text: `Save failed: ${e.message}` }));
      }, 300);
    },
    [projectId],
  );

  const docRef = useRef<EditorDocument | null>(null);
  const commit = useCallback(
    (op: (d: EditorDocument) => EditorDocument) => {
      try {
        if (target !== 'project') {
          // A Layout node's pages: the change goes into the graph (one undo step there).
          const cur = docRef.current;
          if (!cur) return;
          const next = op(cur);
          if (next === cur) return;
          graphStore().getState().updateConfig<LayoutConfig>(target, (c) => ({ ...c, linked: false, document: next }), { group: false });
          return;
        }
        const h = historyRef.current;
        if (!h) return;
        const before = h.present;
        const next = h.apply(op);
        if (next === before) return;
        undoLog.record('editor');
        setDoc(next);
        persist(next);
      } catch (e) {
        setToast({ kind: 'error', text: (e as Error).message });
      }
    },
    [persist, target],
  );

  /** A change to the project's own pages, whatever the Editor tab shows (for linked Layout nodes in the Nodes tab). */
  const commitProject = useCallback(
    (op: (d: EditorDocument) => EditorDocument) => {
      try {
        const h = historyRef.current;
        if (!h) return;
        const before = h.present;
        const next = h.apply(op);
        if (next === before) return;
        undoLog.record('editor');
        setDoc(next);
        persist(next);
      } catch (e) {
        setToast({ kind: 'error', text: (e as Error).message });
      }
    },
    [persist],
  );

  const replaceDoc = useCallback(
    (d: EditorDocument) => {
      commit(() => d);
    },
    [commit],
  );

  // The Editor's own steps in the shared undo history (see undo-log.ts).
  useEffect(() => {
    undoLog.register('editor', {
      undo: () => {
        const h = historyRef.current;
        if (!h?.canUndo) return;
        const d = h.undo();
        setDoc(d);
        persist(d);
      },
      redo: () => {
        const h = historyRef.current;
        if (!h?.canRedo) return;
        const d = h.redo();
        setDoc(d);
        persist(d);
      },
    });
  });
  const undo = () => undoLog.undo();
  const redo = () => undoLog.redo();
  const logState = useSyncExternalStore((fn) => undoLog.subscribe(fn), () => `${undoLog.canUndo} ${undoLog.canRedo}`);
  const [canUndo, canRedo] = logState.split(' ').map((x) => x === 'true');

  const recapture = async (patch: Partial<EditorDocument>, label = 'Re-capturing…') => {
    if (!projectDoc) return;
    setBusy(label);
    try {
      await api.save(projectId, projectDoc);
      const p = await api.recapture(projectId, patch);
      const f = await api.frozen(projectId);
      setProject(p);
      setFrozen(f);
      historyRef.current = new ops.History(p.document);
      setDoc(p.document);
      if (p.presetReport) setToast({ kind: 'info', text: `Presets: ${p.presetReport.hidden} hidden, ${p.presetReport.expanded} expanded, ${p.presetReport.links} link URLs added.` });
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy('');
    }
  };

  // What nodes linked to the Editor tab see: this document and the project page's capture.
  const frozenKey = useMemo(() => (projectFrozen ? hashString(projectFrozen) : ''), [projectFrozen]);
  const snapshot = useMemo<ProjectSnapshot | null>(
    () =>
      project && projectDoc && projectFrozen
        ? {
            title: project.meta.title,
            document: projectDoc,
            capture: {
              sourceId: 'main',
              key: `main:${frozenKey}`,
              settings: { captureWidthPx: project.analysis.captureWidthPx, presets: projectDoc.presets, setupSteps: projectDoc.setupSteps, rules: projectDoc.decomposition.rules },
              analysis: project.analysis,
              frozenHtml: projectFrozen,
              bodyWpId: project.bodyWpId,
              baseUrl: projectBaseUrl,
            },
          }
        : null,
    [project, projectDoc, projectFrozen, frozenKey, projectBaseUrl],
  );
  const nodesHost = useMemo<NodesHost | null>(
    () =>
      projectDoc && project
        ? {
            projectId,
            document: projectDoc,
            mainEntry: (project.meta.source as unknown as { entry?: string }).entry ?? 'index.html',
            openEditor: (layoutId?: string) => {
              setTarget(layoutId ?? 'project');
              setTab('editor');
            },
            recaptureProject: (patch) => recapture(patch, 'Capturing…'),
            editProjectDocument: commitProject,
          }
        : null,
    [projectId, projectDoc, project], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // The project's graph: open with the project, so the Editor tab can edit Layout nodes and both tabs share undo.
  const graphReady = useProjectGraph(projectId, snapshot);
  const isLayout = target !== 'project' && graphReady;
  const layoutCfgDoc = useGraph((s) => (isLayout ? ((s.graph.nodes.find((n) => n.id === target)?.config as LayoutConfig | undefined)?.document ?? null) : null));
  const layoutExists = useGraph((s) => s.graph.nodes.some((n) => n.id === target && n.type === 'layout'));
  const layoutPages = useGraph((s) => (isLayout && s.results[target]?.status === 'ok' ? (s.results[target]!.outputs.pages as PagesValue) : undefined));
  const setupConnected = useGraph((s) => s.graph.edges.some((e) => e.target === target && e.targetPort === 'setup'));
  const layouts = useGraph((s) => s.graph.nodes.filter((n) => n.type === 'layout' && !(n.config as LayoutConfig).linked).map((n) => ({ id: n.id, label: n.name?.trim() || n.id })).sort((a, b) => a.label.localeCompare(b.label)).map((l) => `${l.id}\u0000${l.label}`).join('\u0001'));
  // A Layout node's pages have no live page of their own.
  useEffect(() => {
    if (target !== 'project') setWebMode('frozen');
  }, [target]);
  // Back to the project's pages if the Layout node goes away.
  useEffect(() => {
    if (target !== 'project' && graphReady && !layoutExists) setTarget('project');
  }, [target, graphReady, layoutExists]);
  const layoutDoc = useMemo(() => {
    if (!isLayout || !layoutPages) return null;
    const base = layoutCfgDoc ?? emptyLayout(setupConnected ? layoutPages.document.pageSetup : undefined, layoutPages.capture.settings.captureWidthPx);
    return refreshLayout(base, layoutPages.available, setupConnected ? layoutPages.document.pageSetup : undefined).document;
  }, [isLayout, layoutPages, layoutCfgDoc, setupConnected]);
  const layoutCapture = isLayout ? layoutPages?.capture : undefined;
  // What the Editor shows and edits: the project's pages and capture, or the Layout node's.
  const doc = isLayout ? layoutDoc : projectDoc;
  docRef.current = doc;
  const frozen = layoutCapture ? layoutCapture.frozenHtml : projectFrozen;
  const baseUrl = layoutCapture ? layoutCapture.baseUrl : projectBaseUrl;
  const analysis = layoutCapture ? layoutCapture.analysis : project?.analysis;
  const bodyWpId = layoutCapture ? layoutCapture.bodyWpId : project?.bodyWpId ?? '';
  const extras = useMemo<ComposeExtras | undefined>(
    () =>
      layoutPages
        ? { captures: Object.fromEntries(Object.entries(layoutPages.captures).map(([k, c]) => [k, { frozenHtml: c.frozenHtml, baseUrl: c.baseUrl }])), overrides: layoutPages.overrides }
        : undefined,
    [layoutPages],
  );

  /* -------------------------------------------------------- derived data */

  const tree = useMemo((): TreeItem[] => {
    if (!project || !doc || !analysis) return [];
    if (!isLayout || !layoutPages) return buildTree(analysis.nodes, doc.decomposition);
    // A Layout node's library: what comes into it, as it comes (components chosen upstream).
    return layoutPages.available.map((def) => {
      const cap = (def.captureKey && layoutPages.captures[def.captureKey]) || layoutPages.capture;
      const node = cap.analysis.nodes.find((n) => n.wpId === def.rootWpId) ?? { wpId: def.rootWpId, parentWpId: null, depth: 1, tag: 'body', kind: def.kind, name: def.name, score: 1, bbox: { x: 0, y: 0, w: def.widthPx, h: def.heightPx }, bg: def.bg, repeatKey: null, minFontPx: def.minFontPx, atomic: false };
      return { node, children: [], label: def.name, repeatCount: 1, def };
    });
  }, [project, doc?.decomposition, analysis, isLayout, layoutPages]); // eslint-disable-line react-hooks/exhaustive-deps
  const flat = useMemo(() => flattenTree(tree), [tree]);
  const pageSrc = useMemo(() => {
    if (!project || !doc || !frozen) return {} as Record<string, string>;
    const out: Record<string, string> = {};
    for (const pg of doc.pages) out[pg.id] = pageHtml(projectId, frozen, baseUrl, doc, pg.id, extras);
    return out;
  }, [project, doc, frozen, baseUrl, projectId, extras]);
  // Dimmed view of content that runs off the page or out of its frame (editor only).
  const overflowSrc = useMemo(() => {
    if (!project || !doc || !frozen || !showOverflow) return {} as Record<string, { html: string; pad: Pad } | null>;
    const htmlFor = makeHtmlFor(projectId, frozen, baseUrl, doc, extras);
    const out: Record<string, { html: string; pad: Pad } | null> = {};
    for (const pg of doc.pages) out[pg.id] = composeOverflowHtml(doc, pg.id, htmlFor, contentH);
    return out;
  }, [project, doc, frozen, baseUrl, projectId, contentH, showOverflow, extras]);
  const webSrc = useMemo(() => (frozen && baseUrl ? frozenForPane(frozen, baseUrl) : ''), [frozen, baseUrl]);
  const inMargin = useMemo(() => new Set(doc ? ops.placementsInMargin(doc) : []), [doc]);

  /* ------------------------------------------------------ linked selection */

  const computeHighlights = useCallback(() => {
    const id = selWpId ?? hoverWpId;
    if (!id) return setHl({ web: null, print: [] });
    const wd = webFrame.current?.contentDocument;
    const wel = webMode === 'frozen' ? wd?.querySelector(`[data-wp-id="${id}"]`) : null;
    const web = wel ? viewportRect(wel) : null;
    const print: Rect[] = [];
    for (const f of Object.values(pageFrames.current)) {
      for (const idoc of innerDocs(f)) {
        const el = idoc.querySelector(`[data-wp-id="${id}"]`);
        if (!el || el.closest('[data-ve-hide]')) continue;
        const r = viewportRect(el);
        // Only highlight what is visible inside the frame (not content cut off below it).
        const frameEl = idoc.defaultView?.frameElement?.closest('.ve-frame');
        const clip = frameEl ? viewportRect(frameEl) : null;
        if (!r || r.w <= 0 || r.h <= 0) continue;
        if (clip && (r.x >= clip.x + clip.w || r.x + r.w <= clip.x || r.y >= clip.y + clip.h || r.y + r.h <= clip.y)) continue;
        if (clip) {
          // Highlight only the part that is visible in the frame.
          const x = Math.max(r.x, clip.x);
          const y = Math.max(r.y, clip.y);
          print.push({ x, y, w: Math.min(r.x + r.w, clip.x + clip.w) - x, h: Math.min(r.y + r.h, clip.y + clip.h) - y });
        } else print.push(r);
      }
    }
    setHl({ web, print });
  }, [selWpId, hoverWpId, webMode]);

  useEffect(() => {
    computeHighlights();
  }, [computeHighlights, frameTick, zoom, doc]);

  useEffect(() => {
    const on = () => computeHighlights();
    addEventListener('scroll', on, true);
    addEventListener('resize', on);
    return () => {
      removeEventListener('scroll', on, true);
      removeEventListener('resize', on);
    };
  }, [computeHighlights]);

  const selectWp = (id: string | null, scroll = true) => {
    setSelWpId(id);
    if (id && scroll && webMode === 'frozen') {
      const el = webFrame.current?.contentDocument?.querySelector(`[data-wp-id="${id}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    }
  };

  // Web pane (frozen): hover and click map to data-wp-id.
  const onWebLoad = () => {
    const d = webFrame.current?.contentDocument;
    if (!d) return;
    d.addEventListener('mousemove', (e) => {
      const el = (e.target as Element).closest?.('[data-wp-id]');
      setHoverWpId(el && el.tagName !== 'HTML' && el.tagName !== 'BODY' ? el.getAttribute('data-wp-id') : null);
    });
    d.addEventListener('mouseleave', () => setHoverWpId(null));
    // The frozen page is a picture of the site: links and forms must not navigate it.
    d.addEventListener('click', (e) => e.preventDefault(), true);
    d.addEventListener('submit', (e) => e.preventDefault(), true);
    d.addEventListener('dragstart', (e) => e.preventDefault(), true);
    d.addEventListener('pointerdown', (e) => {
      const el = (e.target as Element).closest?.('[data-wp-id]');
      if (!el || el.tagName === 'HTML' || el.tagName === 'BODY') return;
      e.preventDefault(); // no text selection or native drag in the frozen page
      const wp = el.getAttribute('data-wp-id');
      selectWp(wp, false);
      startWebDrag(e as PointerEvent, wp!);
    });
    // Mark elements that differ in print.
    markOverridden();
    setFrameTick((t) => t + 1);
  };

  const markOverridden = useCallback(() => {
    const d = webFrame.current?.contentDocument;
    if (!d || !doc) return;
    d.querySelectorAll('[data-ve-overridden-src]').forEach((e) => e.removeAttribute('data-ve-overridden-src'));
    for (const o of doc.overrides) d.querySelector(`[data-wp-id="${o.target}"]`)?.setAttribute('data-ve-overridden-src', '');
  }, [doc]);
  useEffect(() => markOverridden(), [markOverridden]);

  // Live pane: record clicks, ticks, choices and scrolling for "Capture this state".
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (e.data?.type !== 've-step' || e.source !== liveFrame.current?.contentWindow) return;
      const step = e.data.step as SetupStep;
      if (!step || !['click', 'check', 'select', 'scroll'].includes(step.action)) return;
      setPendingSteps((s) => {
        const last = s[s.length - 1];
        // Scrolling the same thing again, or re-setting the same control: keep only where it ended up.
        const same =
          last &&
          last.action === step.action &&
          last.selector === step.selector &&
          (step.action === 'scroll' || step.action === 'check' || step.action === 'select');
        return same ? [...s.slice(0, -1), step] : [...s, step];
      });
    };
    addEventListener('message', on);
    return () => removeEventListener('message', on);
  }, []);

  /* ------------------------------------------------------------- dragging */

  const nodeFor = (wp: string) => {
    if (!project) return null;
    const byId = new Map(analysis!.nodes.map((n) => [n.wpId, n]));
    let n = byId.get(wp);
    if (n) return n;
    // Walk up the frozen DOM to the nearest analysed component.
    const d = parse(frozen);
    for (let e = d.querySelector(`[data-wp-id="${wp}"]`)?.parentElement; e; e = e.parentElement) {
      n = byId.get(e.getAttribute('data-wp-id') ?? '');
      if (n) return n;
    }
    return null;
  };

  const startWebDrag = (e: PointerEvent, wp: string) => {
    const n = nodeFor(wp);
    if (!n) return;
    const item = flat.find((i) => i.node.wpId === n.wpId) ?? { node: n, children: [], label: n.name, repeatCount: 1 };
    const fr = webFrame.current!.getBoundingClientRect();
    const sx = fr.width / webFrame.current!.offsetWidth;
    const start = { x: fr.left + e.clientX * sx, y: fr.top + e.clientY * sx };
    const def = (item as TreeItem).def ?? defFromItem(item as TreeItem);
    const move = (ev: PointerEvent) => {
      const x = fr.left + ev.clientX * sx;
      const y = fr.top + ev.clientY * sx;
      if (Math.hypot(x - start.x, y - start.y) > 6) setDrag({ kind: 'place', def, label: item.label, x, y });
    };
    const up = (ev: PointerEvent) => {
      webFrame.current?.contentDocument?.removeEventListener('pointermove', move);
      webFrame.current?.contentDocument?.removeEventListener('pointerup', up);
      void ev;
    };
    webFrame.current?.contentDocument?.addEventListener('pointermove', move);
    webFrame.current?.contentDocument?.addEventListener('pointerup', up);
  };

  // Global pointer tracking while placing (drag from web pane or library onto a page).
  useEffect(() => {
    if (drag?.kind !== 'place') return;
    const move = (e: PointerEvent) => setDrag((d) => (d?.kind === 'place' ? { ...d, x: e.clientX, y: e.clientY } : d));
    // Drop at a point in this window's coordinates (also used when the release
    // is delivered to the web pane, which keeps the mouse while the button is down).
    const dropAt = (cx: number, cy: number) => {
      const d = dragRef.current;
      if (d?.kind !== 'place') return;
      setDrag(null);
      const target = document.elementsFromPoint(cx, cy).find((el) => (el as HTMLElement).dataset?.pageDrop);
      if (!target || !doc) return;
      const pageId = (target as HTMLElement).dataset.pageDrop!;
      const r = target.getBoundingClientRect();
      const s = PX_PER_MM * zoom;
      const xMm = r2((cx - r.left) / s);
      const yMm = r2((cy - r.top) / s);
      commit((x) => ops.placeComponent(x, d.def, pageId, { xMm, yMm }));
    };
    const up = (e: PointerEvent) => dropAt(e.clientX, e.clientY);
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    // Also listen inside the web frame (pointer captured there while dragging out).
    const wd = webFrame.current?.contentDocument;
    const fr = webFrame.current?.getBoundingClientRect();
    const sx = fr && webFrame.current ? fr.width / webFrame.current.offsetWidth : 1;
    const wmove = (e: PointerEvent) => fr && setDrag((d) => (d?.kind === 'place' ? { ...d, x: fr.left + e.clientX * sx, y: fr.top + e.clientY * sx } : d));
    const wup = (e: PointerEvent) => (fr ? dropAt(fr.left + e.clientX * sx, fr.top + e.clientY * sx) : setDrag(null));
    wd?.addEventListener('pointermove', wmove);
    wd?.addEventListener('pointerup', wup);
    return () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      wd?.removeEventListener('pointermove', wmove);
      wd?.removeEventListener('pointerup', wup);
    };
  }, [drag?.kind === 'place', zoom, doc]); // eslint-disable-line react-hooks/exhaustive-deps

  const s = PX_PER_MM * zoom;

  const onBoxDown = (e: RPointerEvent, p: Placement, pageFrame: HTMLIFrameElement | null) => {
    if (contentEdit === p.id) return;
    e.stopPropagation();
    const ids = e.shiftKey ? Array.from(new Set([...selection, p.id])) : selection.includes(p.id) ? selection : [p.id];
    setSelection(ids);
    if (pageFrame) {
      const wp = wpIdAtPoint(pageFrame, e.clientX, e.clientY);
      if (wp) selectWp(wp);
    }
    if (p.locked) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    setDrag({ kind: 'move', ids: doc ? ops.withGroup(doc, ids) : ids, startX: e.clientX, startY: e.clientY, dx: 0, dy: 0 });
  };

  const onHandleDown = (e: RPointerEvent, p: Placement, handle: Handle) => {
    e.stopPropagation();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    setSelection([p.id]);
    setDrag({ kind: 'resize', id: p.id, handle, startX: e.clientX, startY: e.clientY, rect: { x: p.xMm, y: p.yMm, w: p.wMm, h: p.hMm } });
  };

  /** The selected group, when the selection is exactly one group on one page. */
  const selectedGroup = (): Placement[] => {
    if (!doc || !selection.length) return [];
    const ids = ops.withGroup(doc, selection);
    const ms = doc.placements.filter((p) => ids.includes(p.id));
    const g = ms[0]?.groupId;
    return ms.length > 1 && g && ms.every((p) => p.groupId === g && p.pageId === ms[0]!.pageId) ? ms : [];
  };

  const onGroupHandleDown = (e: RPointerEvent, members: Placement[], handle: Handle) => {
    e.stopPropagation();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const from = ops.boundsOf(members);
    setDrag({ kind: 'gresize', ids: members.map((p) => p.id), handle, startX: e.clientX, startY: e.clientY, from, rect: from, mode: groupMode, rects: {} });
  };

  const targetsFor = (pageId: string, exclude: string[]) =>
    doc
      ? snapTargets(doc.pageSetup, {
          guides: doc.guides,
          grid: doc.showGrid,
          others: doc.placements.filter((x) => x.pageId === pageId && !exclude.includes(x.id)).map((x) => ({ x: x.xMm, y: x.yMm, w: x.wMm, h: x.hMm })),
        })
      : [];

  const draftRect = (p: Placement): Rect => {
    if (drag?.kind === 'move' && drag.ids.includes(p.id)) return { x: p.xMm + drag.dx, y: p.yMm + drag.dy, w: p.wMm, h: p.hMm };
    if (drag?.kind === 'resize' && drag.id === p.id) return drag.rect;
    if (drag?.kind === 'gresize' && drag.rects[p.id]) return drag.rects[p.id]!;
    return { x: p.xMm, y: p.yMm, w: p.wMm, h: p.hMm };
  };

  const onOverlayMove = (e: RPointerEvent, pageId: string) => {
    if (!drag || !doc) return;
    if (drag.kind === 'move') {
      const moving = doc.placements.filter((p) => drag.ids.includes(p.id));
      const rawDx = (e.clientX - drag.startX) / s;
      const rawDy = (e.clientY - drag.startY) / s;
      const x = Math.min(...moving.map((p) => p.xMm)) + rawDx;
      const y = Math.min(...moving.map((p) => p.yMm)) + rawDy;
      const w = Math.max(...moving.map((p) => p.xMm + p.wMm)) - Math.min(...moving.map((p) => p.xMm));
      const h = Math.max(...moving.map((p) => p.yMm + p.hMm)) - Math.min(...moving.map((p) => p.yMm));
      const snapped = e.altKey ? { rect: { x, y, w, h } } : snapMove({ x, y, w, h }, targetsFor(pageId, drag.ids), SNAP_PX / s);
      setDrag({ ...drag, dx: rawDx + (snapped.rect.x - x), dy: rawDy + (snapped.rect.y - y) });
    } else if (drag.kind === 'resize') {
      const p = doc.placements.find((x) => x.id === drag.id)!;
      const dx = (e.clientX - drag.startX) / s;
      const dy = (e.clientY - drag.startY) / s;
      const hd = drag.handle;
      let { xMm: x, yMm: y, wMm: w, hMm: h } = p;
      if (hd.includes('w')) (x += dx), (w -= dx);
      if (hd.includes('e')) w += dx;
      if (hd.includes('n')) (y += dy), (h -= dy);
      if (hd.includes('s')) h += dy;
      const r = e.altKey
        ? { x, y, w: Math.max(1, w), h: Math.max(1, h) }
        : snapResize({ x, y, w, h }, { left: hd.includes('w'), right: hd.includes('e'), top: hd.includes('n'), bottom: hd.includes('s') }, targetsFor(pageId, [p.id]), SNAP_PX / s);
      setDrag({ ...drag, rect: r });
    } else if (drag.kind === 'gresize') {
      const f = drag.from;
      const dx = (e.clientX - drag.startX) / s;
      const dy = (e.clientY - drag.startY) / s;
      const hd = drag.handle;
      let { x, y, w, h } = f;
      if (hd.includes('w')) (x += dx), (w -= dx);
      if (hd.includes('e')) w += dx;
      if (hd.includes('n')) (y += dy), (h -= dy);
      if (hd.includes('s')) h += dy;
      let r: Rect;
      if (e.shiftKey && hd.length === 2) {
        // Shift on a corner keeps the group's proportions.
        const k = Math.max(w / f.w, h / f.h);
        r = { x: hd.includes('w') ? f.x + f.w - f.w * k : x, y: hd.includes('n') ? f.y + f.h - f.h * k : y, w: f.w * k, h: f.h * k };
      } else if (e.altKey) {
        r = { x, y, w, h };
      } else {
        r = snapResize({ x, y, w, h }, { left: hd.includes('w'), right: hd.includes('e'), top: hd.includes('n'), bottom: hd.includes('s') }, targetsFor(pageId, drag.ids), SNAP_PX / s);
      }
      if (r.w < 1 || r.h < 1) return;
      let preview: EditorDocument;
      try {
        preview = ops.resizeGroup(doc, drag.ids, r, drag.mode);
      } catch {
        return; // e.g. a crop that would remove an item: stop at the last valid box
      }
      const rects: Record<string, Rect> = {};
      for (const p of preview.placements) if (drag.ids.includes(p.id)) rects[p.id] = { x: p.xMm, y: p.yMm, w: p.wMm, h: p.hMm };
      setDrag({ ...drag, rect: r, rects });
    } else if (drag.kind === 'margin') {
      const d = drag.side === 'top' || drag.side === 'bottom' ? (e.clientY - drag.startY) / s : (e.clientX - drag.startX) / s;
      const sign = drag.side === 'bottom' || drag.side === 'right' ? -1 : 1;
      setDrag({ ...drag, value: Math.max(0, Math.round((drag.orig + sign * d) * 2) / 2) });
    } else if (drag.kind === 'guide') {
      const d = drag.axis === 'x' ? e.clientX : e.clientY;
      setDrag({ ...drag, pos: r2(drag.start + (d - (drag.axis === 'x' ? 0 : 0)) / s - drag.start + drag.start) });
    }
  };

  const onOverlayUp = () => {
    // Read the live drag from the ref: several handlers may see the same
    // pointerup, and only the first may commit it.
    const d = dragRef.current;
    if (!d || !doc) return;
    dragRef.current = null;
    setDrag(null);
    if (d.kind === 'move' && (Math.abs(d.dx) > 0.001 || Math.abs(d.dy) > 0.001)) commit((x) => ops.movePlacements(x, d.ids, r2(d.dx), r2(d.dy)));
    if (d.kind === 'resize') commit((x) => ops.setPlacementRect(x, d.id, { x: r2(d.rect.x), y: r2(d.rect.y), w: r2(d.rect.w), h: r2(d.rect.h) }));
    if (d.kind === 'gresize' && Object.keys(d.rects).length)
      commit((x) => ops.resizeGroup(x, d.ids, { x: r2(d.rect.x), y: r2(d.rect.y), w: r2(d.rect.w), h: r2(d.rect.h) }, d.mode));
    if (d.kind === 'margin' && d.value !== d.orig) commit((x) => ops.setMargins(x, { ...x.pageSetup.marginsMm, [d.side]: d.value }));
  };

  /* ---------------------------------------------------------- content mode */

  const editableLeaves = (idoc: Document) =>
    Array.from(idoc.querySelectorAll<HTMLElement>('body [data-wp-id]')).filter(
      (el) => !el.closest('[data-ve-hide]') && el.children.length === 0 && (el.textContent ?? '').trim().length > 0,
    );

  const originalText = useCallback(
    (wp: string) => {
      const el = parse(frozen).querySelector(`[data-wp-id="${wp}"]`);
      return el ? ownText(el) : '';
    },
    [frozen],
  );

  const wireContentMode = useCallback(() => {
    if (!contentEdit || !doc) return;
    const p = doc.placements.find((x) => x.id === contentEdit);
    if (!p) return;
    const frame = pageFrames.current[p.pageId] ?? null;
    for (const idoc of innerDocs(frame, p.id)) {
      if ((idoc as Document & { __veWired?: boolean }).__veWired) continue;
      (idoc as Document & { __veWired?: boolean }).__veWired = true;
      const style = idoc.createElement('style');
      style.textContent = '[contenteditable]{outline:1px dashed rgba(37,99,235,.5);cursor:text}[contenteditable]:focus{outline:2px solid #2563eb}[data-ve-target]{outline:2px solid #f59e0b!important}';
      idoc.head.appendChild(style);
      for (const el of editableLeaves(idoc)) {
        el.setAttribute('contenteditable', 'plaintext-only');
        el.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') e.preventDefault();
        });
        el.addEventListener('focusout', () => {
          const wp = el.getAttribute('data-wp-id')!;
          const value = ownText(el);
          const original = originalText(wp);
          const current = doc.overrides.find((o) => o.type === 'text' && o.target === wp && o.componentId === p.componentId) as Extract<Override, { type: 'text' }> | undefined;
          if (value === (current?.value ?? original)) return;
          commit((x) => ops.setOverride(x, { id: ops.newId('ov'), componentId: p.componentId, type: 'text', target: wp, value, original }));
        });
      }
      idoc.addEventListener('pointerdown', (e) => {
        const el = (e.target as Element).closest?.('[data-wp-id]');
        if (!el || el.tagName === 'HTML' || el.tagName === 'BODY') return;
        idoc.querySelectorAll('[data-ve-target]').forEach((x) => x.removeAttribute('data-ve-target'));
        el.setAttribute('data-ve-target', '');
        setContentTarget(el.getAttribute('data-wp-id'));
        selectWp(el.getAttribute('data-wp-id'), true);
      });
    }
  }, [contentEdit, doc, commit, originalText]); // eslint-disable-line react-hooks/exhaustive-deps

  const onPageLoad = (pageId: string) => {
    const f = pageFrames.current[pageId];
    if (!f || !doc) return;
    // Overflow flags (reflow frames whose content is taller than the frame).
    const flags: Record<string, boolean> = {};
    const heights: Record<string, number> = {};
    for (const p of doc.placements.filter((x) => x.pageId === pageId && x.fit === 'reflow' && !x.chainId)) {
      const idoc = innerDocs(f, p.id)[0];
      if (!idoc) continue;
      const root = idoc.querySelector('[data-ve-root]') as HTMLElement | null;
      const h = root ? root.getBoundingClientRect().height : idoc.documentElement.scrollHeight;
      flags[p.id] = h > mmToPx(p.hMm) + 0.5;
      heights[p.id] = Math.ceil(h);
    }
    for (const c of doc.chains) for (const sl of c.slices) if (sl.overflow) flags[sl.placementId] = true;
    setOverflow((o) => ({ ...o, ...flags }));
    setContentH((o) => (Object.entries(heights).every(([k, v]) => o[k] === v) ? o : { ...o, ...heights }));
    setFrameTick((t) => t + 1);
    wireContentMode();
  };
  useEffect(() => wireContentMode(), [wireContentMode]);

  const contentPlacement = doc?.placements.find((p) => p.id === contentEdit);
  // While editing content, that page takes clicks directly (overlay steps aside).
  const contentPage = contentPlacement?.pageId ?? null;
  const targetEl = useMemo(() => {
    if (!contentTarget) return null;
    return parse(frozen).querySelector(`[data-wp-id="${contentTarget}"]`);
  }, [contentTarget, frozen]);

  /* ------------------------------------------- content mode: resize the selected element */

  /** The selected element (Edit content), inside its frame. */
  const contentEl = (): HTMLElement | null => {
    if (!contentPlacement || !contentTarget) return null;
    for (const d of innerDocs(pageFrames.current[contentPlacement.pageId] ?? null, contentPlacement.id)) {
      const el = d.querySelector<HTMLElement>(`[data-wp-id="${contentTarget}"]`);
      if (el) return el;
    }
    return null;
  };
  type ContentDrag = {
    /** 'move': dragging the part itself (Move). */
    handle: Handle | 'move';
    /** resize: width/height (the layout around it follows); scale: the part and its contents grow or shrink (CSS scale), nothing around it moves. */
    mode: 'resize' | 'scale' | 'move';
    /** The element's own translate at the start (move), CSS px. */
    etx: number;
    ety: number;
    /** The element's own scale at the start. */
    esx: number;
    esy: number;
    /** Shift held: a corner keeps the proportions while scaling (as for groups); a move keeps to one direction. */
    keep: boolean;
    sx: number;
    sy: number;
    box: Rect;
    /** Screen px per CSS px of the element. */
    scale: number;
    /** Border-box size and margins at the start, CSS px. */
    w: number;
    h: number;
    ml: number;
    mt: number;
    /** Padding + border, to turn a border-box size into a CSS width/height (content-box elements). */
    padX: number;
    padY: number;
    inline: boolean;
    dx: number;
    dy: number;
  };
  const [contentBox, setContentBox] = useState<Rect | null>(null);
  const [handleMode, setHandleMode] = useState<'resize' | 'scale' | 'move'>('resize');
  const [contentDrag, setContentDragState] = useState<ContentDrag | null>(null);
  // The latest drag, for the pointer handlers (state in their closures is from when the drag began).
  const contentDragRef = useRef<ContentDrag | null>(null);
  const setContentDrag = (d: ContentDrag | null) => {
    contentDragRef.current = d;
    setContentDragState(d);
  };
  const measureContent = useCallback(() => {
    const el = contentEl();
    setContentBox(el ? viewportRect(el) : null);
  }, [contentPlacement?.id, contentPlacement?.pageId, contentTarget]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    measureContent();
    // Again once the page has re-rendered after an edit, and whenever anything scrolls or the window changes.
    const t = window.setTimeout(measureContent, 120);
    addEventListener('scroll', measureContent, true);
    addEventListener('resize', measureContent);
    return () => {
      window.clearTimeout(t);
      removeEventListener('scroll', measureContent, true);
      removeEventListener('resize', measureContent);
    };
  }, [measureContent, frameTick, zoom, doc]);
  const startContentResize = (e: RPointerEvent, handle: Handle | 'move') => {
    const el = contentEl();
    if (!el || !contentBox) return;
    e.preventDefault();
    e.stopPropagation();
    // Over the page (an iframe) the pointer's events would go to the page: keep them on the handle.
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    const cs = el.ownerDocument.defaultView!.getComputedStyle(el);
    const px = (v: string) => parseFloat(v) || 0;
    const contentBoxSizing = cs.boxSizing !== 'border-box';
    const sc = (cs.scale && cs.scale !== 'none' ? cs.scale : '1').split(/\s+/).map(Number);
    const esx = sc[0] || 1;
    const esy = sc[1] || esx;
    const tr = (cs.translate && cs.translate !== 'none' ? cs.translate : '0px').split(/\s+/).map(px);
    setContentDrag({
      handle,
      mode: handle === 'move' ? 'move' : handleMode === 'move' ? 'resize' : handleMode,
      etx: tr[0] ?? 0,
      ety: tr[1] ?? 0,
      esx,
      esy,
      keep: e.shiftKey,
      sx: e.clientX,
      sy: e.clientY,
      box: contentBox,
      scale: el.offsetWidth ? contentBox.w / (el.offsetWidth * esx) : 1,
      w: el.offsetWidth,
      h: el.offsetHeight,
      ml: px(cs.marginLeft),
      mt: px(cs.marginTop),
      padX: contentBoxSizing ? px(cs.paddingLeft) + px(cs.paddingRight) + px(cs.borderLeftWidth) + px(cs.borderRightWidth) : 0,
      padY: contentBoxSizing ? px(cs.paddingTop) + px(cs.paddingBottom) + px(cs.borderTopWidth) + px(cs.borderBottomWidth) : 0,
      inline: cs.display === 'inline',
      dx: 0,
      dy: 0,
    });
  };
  /** New border-box size and margins for the drag so far (CSS px). */
  const contentSize = (d: ContentDrag) => {
    const dx = d.dx / d.scale;
    const dy = d.dy / d.scale;
    const w = Math.max(4, Math.round(d.handle.includes('e') ? d.w + dx : d.handle.includes('w') ? d.w - dx : d.w));
    const h = Math.max(4, Math.round(d.handle.includes('s') ? d.h + dy : d.handle.includes('n') ? d.h - dy : d.h));
    return { w, h, ml: Math.round(d.ml + (d.w - w)), mt: Math.round(d.mt + (d.h - h)) };
  };
  /** The part's new translate for a move so far (CSS px; nothing around it moves, its old place stays). */
  const contentMove = (d: ContentDrag) => {
    let dx = d.dx / d.scale;
    let dy = d.dy / d.scale;
    if (d.keep) Math.abs(dx) >= Math.abs(dy) ? (dy = 0) : (dx = 0);
    const tx = Math.round(d.etx + dx);
    const ty = Math.round(d.ety + dy);
    return { dx: (tx - d.etx) * d.scale, dy: (ty - d.ety) * d.scale, tx, ty, value: `${tx}px ${ty}px` };
  };
  /** Scale factors for a scale drag so far, relative to the start, and the new scale (sx, sy) with its origin. */
  const contentScale = (d: ContentDrag) => {
    const hd = d.handle;
    const bw = d.w * d.esx * d.scale;
    const bh = d.h * d.esy * d.scale;
    let fx = hd.includes('e') ? (bw + d.dx) / bw : hd.includes('w') ? (bw - d.dx) / bw : 1;
    let fy = hd.includes('s') ? (bh + d.dy) / bh : hd.includes('n') ? (bh - d.dy) / bh : 1;
    if (hd.length === 2 && d.keep) fx = fy = Math.max(fx, fy);
    fx = Math.max(0.05, fx);
    fy = Math.max(0.05, fy);
    const r = (v: number) => Math.round(v * 1000) / 1000;
    const sx = r(d.esx * fx);
    const sy = r(d.esy * fy);
    const ox = hd.includes('e') ? '0%' : hd.includes('w') ? '100%' : '50%';
    const oy = hd.includes('s') ? '0%' : hd.includes('n') ? '100%' : '50%';
    return { fx, fy, sx, sy, value: sx === sy ? `${sx}` : `${sx} ${sy}`, origin: `${ox} ${oy}` };
  };
  useEffect(() => {
    if (!contentDrag) return;
    const move = (e: PointerEvent) => {
      const cur = contentDragRef.current;
      if (!cur) return;
      const next = { ...cur, dx: e.clientX - cur.sx, dy: e.clientY - cur.sy, keep: e.shiftKey };
      setContentDrag(next);
      // Show the new size at once; the edit is saved on release.
      const el = contentEl();
      if (!el) return;
      if (next.mode === 'move') {
        el.style.setProperty('translate', contentMove(next).value, 'important');
        return;
      }
      if (next.mode === 'scale') {
        const k = contentScale(next);
        el.style.setProperty('transform-origin', k.origin, 'important');
        el.style.setProperty('scale', k.value, 'important');
        return;
      }
      const z = contentSize(next);
      const hd = next.handle;
      if (next.inline) el.style.setProperty('display', 'inline-block', 'important');
      if (hd.includes('e') || hd.includes('w')) el.style.setProperty('width', `${z.w - next.padX}px`, 'important');
      if (hd.includes('n') || hd.includes('s')) el.style.setProperty('height', `${z.h - next.padY}px`, 'important');
      if (hd.includes('w')) el.style.setProperty('margin-left', `${z.ml}px`, 'important');
      if (hd.includes('n')) el.style.setProperty('margin-top', `${z.mt}px`, 'important');
    };
    const up = () => {
      const d = contentDragRef.current;
      setContentDrag(null);
      if (!d) return;
      if (!contentPlacement || !contentTarget || (Math.abs(d.dx) < 1 && Math.abs(d.dy) < 1)) return measureContent();
      const z = contentSize({ ...d });
      const hd = d.handle;
      const props: Array<[string, string]> = [];
      if (d.mode === 'move') {
        props.push(['translate', contentMove(d).value]);
      } else if (d.mode === 'scale') {
        const k = contentScale(d);
        props.push(['transform-origin', k.origin], ['scale', k.value]);
      } else {
      if (d.inline) props.push(['display', 'inline-block']);
      if (hd.includes('e') || hd.includes('w')) props.push(['width', `${z.w - d.padX}px`]);
      if (hd.includes('n') || hd.includes('s')) props.push(['height', `${z.h - d.padY}px`]);
      if (hd.includes('w')) props.push(['margin-left', `${z.ml}px`]);
      if (hd.includes('n')) props.push(['margin-top', `${z.mt}px`]);
      }
      const cid = contentPlacement.componentId;
      // One step in the undo history for the whole resize.
      commit((doc0) => props.reduce((acc, [prop, value]) => ops.setOverride(acc, { id: ops.newId('ov'), componentId: cid, type: 'style', target: contentTarget, prop, value }), doc0));
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up, { once: true });
    return () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
    };
  }, [contentDrag?.handle, contentDrag?.sx, contentDrag?.sy]); // eslint-disable-line react-hooks/exhaustive-deps
  const resizeOverrides = doc
    ? doc.overrides.filter((o) => o.type === 'style' && o.target === contentTarget && o.componentId === contentPlacement?.componentId && ['width', 'height', 'margin-left', 'margin-top', 'display', 'scale', 'transform-origin', 'translate'].includes(o.prop))
    : [];

  const setStyleOverride = (prop: string, value: string) => {
    if (!contentPlacement || !contentTarget) return;
    if (!value) {
      const o = doc!.overrides.find((x) => x.type === 'style' && x.target === contentTarget && x.prop === prop && x.componentId === contentPlacement.componentId);
      if (o) commit((d) => ops.revertOverride(d, o.id));
      return;
    }
    commit((d) => ops.setOverride(d, { id: ops.newId('ov'), componentId: contentPlacement.componentId, type: 'style', target: contentTarget, prop, value }));
  };

  // Snap each page to whole screen pixels: a page at a fractional position
  // would anti-alias every edge differently from the export and the Proof.
  useEffect(() => {
    const snap = () => {
      document.querySelectorAll<HTMLElement>('.page').forEach((el) => {
        el.style.translate = '';
        const r = el.getBoundingClientRect();
        const fx = r.left - Math.round(r.left);
        const fy = r.top - Math.round(r.top);
        if (Math.abs(fx) > 0.001 || Math.abs(fy) > 0.001) el.style.translate = `${-fx}px ${-fy}px`;
      });
    };
    snap();
    const pane = document.querySelector('.print-pane');
    pane?.addEventListener('scroll', snap);
    addEventListener('resize', snap);
    return () => {
      pane?.removeEventListener('scroll', snap);
      removeEventListener('resize', snap);
    };
  });

  /* ----------------------------------------------------------------- keys */

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (tab === 'nodes') return; // the Nodes tab has its own shortcuts and undo
      const t = e.target as HTMLElement;
      if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selection.length) {
        commit((d) => ops.deletePlacements(d, selection));
        setSelection([]);
      } else if (e.key === 'Escape') {
        setContentEdit(null);
        setContentTarget(null);
      } else if (e.key.startsWith('Arrow') && selection.length) {
        e.preventDefault();
        const step = e.shiftKey ? 1 : 0.1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        commit((d) => ops.movePlacements(d, selection, dx, dy));
      }
    };
    addEventListener('keydown', on);
    return () => removeEventListener('keydown', on);
  });

  /* ----------------------------------------------------------------- tests */

  useEffect(() => {
    window.__ve = {
      getDoc: () => docRef.current,
      getSelection: () => selection,
      getHighlights: () => hl,
      getSelectedWpId: () => selWpId,
      selectWp: (id: string) => selectWp(id),
      setZoom,
      commit,
      ops,
      history: historyRef.current,
      projectId,
    };
  });

  if (!project || !doc) return <main className="loading">{toast ? <p role="alert">{toast.text}</p> : 'Loading…'}</main>;

  const t = trimMm(doc.pageSetup);
  const c = contentRectMm(doc.pageSetup);
  const sel = doc.placements.find((p) => p.id === selection[selection.length - 1]);
  const selDef = sel ? doc.components[sel.componentId] : undefined;
  const groupSel = selectedGroup();
  const groupBox = groupSel.length ? ops.boundsOf(groupSel) : null;
  const margins = drag?.kind === 'margin' ? { ...doc.pageSetup.marginsMm, [drag.side]: drag.value } : doc.pageSetup.marginsMm;
  const cDraft = drag?.kind === 'margin' ? contentRectMm({ ...doc.pageSetup, marginsMm: margins }) : c;

  const placeItem = (item: TreeItem) => {
    const pageId = sel?.pageId ?? doc.pages[0]!.id;
    const merged = item.mergedId ? doc.decomposition.merged.find((m) => m.id === item.mergedId) : undefined;
    commit((d) => ops.placeComponent(d, item.def ?? defFromItem(item, merged), pageId, { xMm: c.x, yMm: c.y }));
  };

  const decomp = (patch: Partial<EditorDocument['decomposition']>) => commit((d) => ({ ...d, decomposition: { ...d.decomposition, ...patch } }));

  const selectorFor = (wp: string) => {
    const el = parse(frozen).querySelector(`[data-wp-id="${wp}"]`);
    if (!el) return null;
    const cls = Array.from(el.classList).filter((x) => /^[A-Za-z][\w-]*$/.test(x)).slice(0, 2);
    return el.tagName.toLowerCase() + cls.map((x) => `.${x}`).join('');
  };

  /** Flow layout measured in this browser, for a Layout node's pages (the server only knows the project's own). */
  const measureHere = (def: ComponentDef, widthPx: number) => measureFlowInBrowser(makeHtmlFor(projectId, frozen, baseUrl, doc, extras)(def, widthPx), widthPx);

  const flowOntoPages = async () => {
    if (!sel) return;
    setBusy('Flowing onto pages…');
    try {
      const base = ops.deletePlacements(doc, [sel.id]);
      const r = isLayout
        ? await autoPaginateDoc(base, sel.componentId, sel.pageId, measureHere)
        : (await api.save(projectId, doc), await api.paginate(projectId, sel.componentId, sel.pageId, base));
      replaceDoc(r.document);
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy('');
    }
  };

  const linkSelected = async () => {
    try {
      const next = ops.linkFrames(doc, selection);
      const chainId = next.chains[next.chains.length - 1]!.id;
      setBusy('Linking frames…');
      const r = isLayout ? await reflowChainDoc(next, chainId, measureHere) : await api.reflowChain(projectId, chainId, next);
      replaceDoc(r.document);
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy('');
    }
  };

  const doProof = async (pageId: string) => {
    if (proof[pageId]) {
      URL.revokeObjectURL(proof[pageId]!.url);
      const { [pageId]: _gone, ...rest } = proof;
      void _gone;
      return setProof(rest);
    }
    setBusy('Rendering proof…');
    try {
      await api.save(projectId, doc);
      const blob = await api.proof(projectId, pageId);
      setProof((p) => ({ ...p, [pageId]: { url: URL.createObjectURL(blob), opacity: 0.5, diff: false } }));
    } finally {
      setBusy('');
    }
  };

  const exportPdf = async () => {
    if (isLayout) return exportLayout();
    setBusy('Exporting PDF…');
    try {
      await api.save(projectId, doc);
      const blob = await api.exportPdf(projectId);
      if (!blob) return; // static build: the print dialog was opened instead
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${project.meta.title.replace(/[^\w-]+/g, '-') || 'export'}.pdf`;
      a.click();
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy('');
    }
  };

  /** A Layout node's pages: exported through the graph (milestone N5). */
  const exportLayout = async () => {
    setBusy('Exporting PDF…');
    try {
      await exportNodePages(projectId, target, 'pdf', layouts.split('\u0001').find((l) => l.startsWith(`${target}\u0000`))?.split('\u0000')[1] ?? 'layout');
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy('');
    }
  };

  const libItem = (item: TreeItem, depth = 0): JSX.Element => {
    const on = libSel.includes(item.node.wpId);
    return (
      <li key={item.mergedId ?? item.node.wpId}>
        <div
          className={`lib-item${on ? ' on' : ''}${selWpId === item.node.wpId ? ' current' : ''}`}
          style={{ paddingLeft: 6 + depth * 12 }}
          data-wp={item.node.wpId}
          role="button"
          tabIndex={0}
          aria-pressed={on}
          onClick={(e) => {
            setLibSel(e.ctrlKey || e.metaKey ? (on ? libSel.filter((x) => x !== item.node.wpId) : [...libSel, item.node.wpId]) : [item.node.wpId]);
            selectWp(item.node.wpId);
          }}
          onPointerDown={(e) => {
            const start = { x: e.clientX, y: e.clientY };
            const def = item.def ?? defFromItem(item, item.mergedId ? doc.decomposition.merged.find((m) => m.id === item.mergedId) : undefined);
            const mv = (ev: PointerEvent) => {
              if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 6) {
                removeEventListener('pointermove', mv);
                setDrag({ kind: 'place', def, label: item.label, x: ev.clientX, y: ev.clientY });
              }
            };
            addEventListener('pointermove', mv);
            addEventListener('pointerup', () => removeEventListener('pointermove', mv), { once: true });
          }}
        >
          <span className={`kind k-${item.node.kind}`}>{item.node.kind}</span>
          <span className="lib-name">{item.label}</span>
          {item.repeatCount > 1 && <span className="badge" title="Repeated">×{item.repeatCount}</span>}
          <span className="lib-actions">
            <button aria-label={`Place ${item.label}`} title="Place on page" onClick={(e) => (e.stopPropagation(), placeItem(item))}>＋</button>
            {!isLayout && (item.children.length > 0 || analysis!.nodes.some((n) => n.parentWpId === item.node.wpId)) ? (
              <button aria-label={`Split ${item.label}`} title="Split into parts" onClick={(e) => (e.stopPropagation(), decomp({ split: [...doc.decomposition.split, item.node.wpId] }))}>⇲</button>
            ) : null}
            {!isLayout && <button aria-label={`Remove ${item.label} from library`} title="Not a component" onClick={(e) => (e.stopPropagation(), decomp({ demoted: [...doc.decomposition.demoted, item.node.wpId] }))}>×</button>}
          </span>
        </div>
        {item.children.length > 0 && <ul className="plain">{item.children.map((ch) => libItem(ch, depth + 1))}</ul>}
      </li>
    );
  };

  const selNode = selWpId ? analysis!.nodes.find((n) => n.wpId === selWpId) : undefined;
  const libItemsSel = flat.filter((i) => libSel.includes(i.node.wpId));

  const tabs = (
    <div role="tablist" aria-label="View" className="view-tabs">
      <button role="tab" aria-selected={tab === 'editor'} onClick={() => setTab('editor')}>Editor</button>
      <button role="tab" aria-selected={tab === 'nodes'} onClick={() => setTab('nodes')}>Nodes</button>
    </div>
  );

  if (tab === 'nodes' && nodesHost) {
    return (
      <div className="editor nodes-mode">
        <header className="toolbar">
          <a href={homeHref()} className="brand">Static Conversion</a>
          <strong className="title">{project.meta.title}</strong>
          {tabs}
          {busy && <span role="status" className="status">{busy}</span>}
        </header>
        <NodesTab host={nodesHost} ready={graphReady} />
        {toast && <div role={toast.kind === 'error' ? 'alert' : 'status'} className={`toast ${toast.kind}`} onClick={() => setToast(null)}>{toast.text}</div>}
      </div>
    );
  }

  return (
    <div className="editor" onPointerUp={() => drag?.kind !== 'place' && onOverlayUp()}>
      <header className="toolbar">
        <a href={homeHref()} className="brand">Static Conversion</a>
        <strong className="title">{project.meta.title}</strong>
        {tabs}
        <button onClick={undo} disabled={!canUndo} aria-label="Undo">↶ Undo</button>
        <button onClick={redo} disabled={!canRedo} aria-label="Redo">↷ Redo</button>
        {layouts && (
          <label>
            Pages
            <select aria-label="Pages to edit" value={isLayout ? target : 'project'} onChange={(e) => (setSelection([]), setContentEdit(null), setTarget(e.target.value))}>
              <option value="project">Project pages</option>
              {layouts.split('\u0001').map((l) => {
                const [id, label] = l.split('\u0000') as [string, string];
                return <option key={id} value={id}>Layout: {label}</option>;
              })}
            </select>
          </label>
        )}
        {!isLayout && (
          <label>
            Detail
            <input type="range" min={1} max={4} value={doc.decomposition.granularity} aria-label="Component granularity" onChange={(e) => decomp({ granularity: Number(e.target.value) })} />
          </label>
        )}
        <label>
          Zoom
          <select aria-label="Zoom" value={String(zoom)} onChange={(e) => setZoom(Number(e.target.value))}>
            {[0.5, 0.75, 1, 1.5, 2, 4].map((z) => (
              <option key={z} value={String(z)}>{z * 100}%</option>
            ))}
          </select>
        </label>
        <label>
          <input type="checkbox" checked={doc.showGrid} onChange={(e) => commit((d) => ({ ...d, showGrid: e.target.checked }))} /> Grid
        </label>
        <label title="Show content that runs off the page or out of its frame, dimmed (never exported)">
          <input type="checkbox" checked={showOverflow} aria-label="Show overflow" onChange={(e) => setShowOverflow(e.target.checked)} /> Overflow
        </label>
        <button onClick={exportPdf} className="primary">{IS_STATIC ? 'Print / Save PDF' : 'Export PDF'}</button>
        {busy && <span role="status" className="status">{busy}</span>}
      </header>

      <aside className="library" aria-label="Components">
        <h2>Components</h2>
        {isLayout && <p className="muted small" data-testid="layout-library">What comes into this Layout node. Choose components in the Nodes tab.</p>}
        <div className="lib-tools">
          {!isLayout && <button disabled={libItemsSel.length < 2} onClick={() => {
            const nodes = libItemsSel.map((i) => i.node);
            const root = commonAncestor(nodes, analysis!.nodes) ?? nodes[0]!.parentWpId ?? bodyWpId;
            decomp({ merged: [...doc.decomposition.merged, { id: ops.newId('merge'), rootWpId: root, wpIds: nodes.map((n) => n.wpId) }] });
            setLibSel([]);
          }}>Merge</button>}
          {!isLayout && <button disabled={!libItemsSel[0]?.node.repeatKey} onClick={() => setLibSel(flat.filter((i) => i.node.repeatKey && i.node.repeatKey === libItemsSel[0]!.node.repeatKey).map((i) => i.node.wpId))}>Select similar</button>}
          <button disabled={!libItemsSel.length} onClick={() => libItemsSel.forEach(placeItem)}>Place selected</button>
          {!isLayout && <button disabled={!doc.decomposition.split.length && !doc.decomposition.demoted.length && !doc.decomposition.merged.length && !doc.decomposition.promoted.length} onClick={() => decomp({ split: [], demoted: [], merged: [], promoted: [] })}>Reset edits</button>}
        </div>
        <ul className="plain tree">{tree.map((i) => libItem(i))}</ul>
        {!isLayout && selWpId && !flat.some((i) => i.node.wpId === selWpId) && (
          <div className="card">
            <p>Selected element isn't a component.</p>
            {selNode && <button onClick={() => decomp({ promoted: [...doc.decomposition.promoted, selWpId], demoted: doc.decomposition.demoted.filter((x) => x !== selWpId) })}>Make it a component</button>}
          </div>
        )}
        {!isLayout && selWpId && (
          <div className="rules">
            <button onClick={() => { const sl = selectorFor(selWpId); if (sl) recapture({ decomposition: { ...doc.decomposition, rules: [...doc.decomposition.rules, { selector: sl, action: 'component' }] } }); }}>Always a component</button>
            <button onClick={() => { const sl = selectorFor(selWpId); if (sl) recapture({ decomposition: { ...doc.decomposition, rules: [...doc.decomposition.rules, { selector: sl, action: 'ignore' }] } }); }}>Never a component</button>
          </div>
        )}
        {!isLayout && doc.decomposition.rules.length > 0 && (
          <div>
            <h3>Saved rules</h3>
            <ul className="plain">
              {doc.decomposition.rules.map((r, i) => (
                <li key={i}>
                  <code>{r.selector}</code> → {r.action}{' '}
                  <button aria-label={`Delete rule ${r.selector}`} onClick={() => recapture({ decomposition: { ...doc.decomposition, rules: doc.decomposition.rules.filter((_, j) => j !== i) } })}>×</button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {!isLayout && (
          <>
        <h3>Print presets</h3>
        {(['hideChrome', 'expandInteractive', 'printMedia', 'linkUrls'] as const).map((k) => (
          <label key={k} className="row">
            <input type="checkbox" checked={doc.presets[k]} onChange={(e) => recapture({ presets: { ...doc.presets, [k]: e.target.checked } })} />
            {{ hideChrome: 'Hide sticky bars and cookie banners', expandInteractive: 'Expand tabs, accordions and carousels', printMedia: "Use the site's print styles", linkUrls: 'Show link addresses' }[k]}
          </label>
        ))}
        <label className="row">
          Capture width (px)
          <input type="number" aria-label="Capture width" defaultValue={doc.captureWidthPx} min={200} max={4000} onBlur={(e) => Number(e.target.value) !== doc.captureWidthPx && recapture({ captureWidthPx: Number(e.target.value) })} />
        </label>
          </>
        )}
      </aside>

      <section className="web-pane" aria-label="Web page">
        <div className="pane-head">
          <div role="tablist" aria-label="Web view">
            <button role="tab" aria-selected={webMode === 'frozen'} onClick={() => setWebMode('frozen')}>Frozen</button>
            <button role="tab" aria-selected={webMode === 'live'} disabled={!project.liveAvailable || isLayout} onClick={() => setWebMode('live')}>Live</button>
          </div>
          {webMode === 'live' && (
            <>
              <details className="steps">
                <summary className="muted" data-testid="recorded-steps">{pendingSteps.length} recorded step{pendingSteps.length === 1 ? '' : 's'}</summary>
                <ol>{pendingSteps.map((st, i) => <li key={i}>{describeStep(st)}</li>)}</ol>
              </details>
              {pendingSteps.length > 0 && <button onClick={() => setPendingSteps([])}>Discard</button>}
              <button className="primary" onClick={() => { const steps = [...doc.setupSteps, ...pendingSteps]; setPendingSteps([]); setWebMode('frozen'); recapture({ setupSteps: steps }, 'Capturing this state…'); }}>Capture this state</button>
            </>
          )}
          {!isLayout && webMode === 'frozen' && doc.setupSteps.length > 0 && (
            <button title={doc.setupSteps.map(describeStep).join('\n')} onClick={() => recapture({ setupSteps: [] })}>Clear {doc.setupSteps.length} recorded step(s)</button>
          )}
        </div>
        <div className="web-scroll" ref={webScroll}>
          {(() => {
            const ws = Math.min(1, webW / doc.captureWidthPx);
            const h = webMode === 'frozen' ? Math.max(analysis!.documentHeightPx, 400) : 900;
            return (
              <div style={{ width: doc.captureWidthPx * ws, height: h * ws, position: 'relative' }}>
                {webMode === 'frozen' ? (
                  <iframe
                    ref={webFrame}
                    title="Frozen web page"
                    className="web-frame"
                    sandbox="allow-same-origin"
                    srcDoc={webSrc}
                    onLoad={onWebLoad}
                    style={{ width: doc.captureWidthPx, height: h, transform: `scale(${ws})`, transformOrigin: '0 0' }}
                  />
                ) : (
                  <iframe ref={liveFrame} title="Live web page" className="web-frame live" sandbox={IS_STATIC ? 'allow-scripts allow-forms allow-same-origin' : 'allow-scripts allow-forms'} src={liveUrl(projectId, (project.meta.source as unknown as { entry?: string }).entry ?? 'index.html')} style={{ width: doc.captureWidthPx, height: h, transform: `scale(${ws})`, transformOrigin: '0 0' }} />
                )}
              </div>
            );
          })()}
        </div>
        {analysis!.warnings.length > 0 && (
          <details className="warnings">
            <summary>{analysis!.warnings.length} capture warning(s)</summary>
            <ul>{analysis!.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
          </details>
        )}
      </section>

      <section className="print-pane" aria-label="Print pages" onPointerMove={(e) => drag && drag.kind !== 'place' && onOverlayMove(e, sel?.pageId ?? doc.pages[0]!.id)}>
        <div className="pane-head">
          <span>A4 {doc.pageSetup.orientation} · margins {margins.top}/{margins.right}/{margins.bottom}/{margins.left} mm</span>
          <button onClick={() => commit((d) => ops.addPage(d))}>Add page</button>
          <button onClick={() => commit((d) => ops.setOrientation(d, d.pageSetup.orientation === 'portrait' ? 'landscape' : 'portrait'))}>Rotate pages</button>
          <button onClick={() => commit((d) => ops.addGuide(d, 'x', c.x + c.w / 2))}>+ Vertical guide</button>
          <button onClick={() => commit((d) => ops.addGuide(d, 'y', c.y + c.h / 2))}>+ Horizontal guide</button>
        </div>
        {doc.pages.map((pg, pi) => {
          const placements = doc.placements.filter((p) => p.pageId === pg.id).sort((a, b) => a.z - b.z);
          const pf = proof[pg.id];
          const ov = overflowSrc[pg.id];
          const pad = ov?.pad ?? { l: 0, t: 0, r: 0, b: 0 };
          return (
            <div key={pg.id} className="page-wrap" style={{ margin: `${12 + pad.t * zoom}px 16px ${20 + pad.b * zoom}px ${16 + pad.l * zoom}px` }}>
              <div className="page-head">
                <span>Page {pi + 1}</span>
                {!IS_STATIC && !isLayout && <button onClick={() => doProof(pg.id)} aria-pressed={!!pf}>{pf ? 'Hide proof' : 'Proof'}</button>}
                {pf && (
                  <>
                    <label>Opacity <input type="range" min={0} max={1} step={0.05} value={pf.opacity} onChange={(e) => setProof((p) => ({ ...p, [pg.id]: { ...pf, opacity: Number(e.target.value) } }))} /></label>
                    <label><input type="checkbox" checked={pf.diff} onChange={(e) => setProof((p) => ({ ...p, [pg.id]: { ...pf, diff: e.target.checked } }))} /> Difference</label>
                  </>
                )}
                {doc.pages.length > 1 && <button onClick={() => commit((d) => ops.removePage(d, pg.id))} aria-label={`Delete page ${pi + 1}`}>Delete page</button>}
              </div>
              <div className="ruler-row">
                <div className="ruler-corner" />
                <svg className="ruler ruler-x" data-testid="ruler-x" width={t.width * s} height={18} aria-hidden="true">
                  {Array.from({ length: Math.floor(t.width) + 1 }, (_, i) => (
                    <line key={i} x1={i * s} x2={i * s} y1={18} y2={i % 10 === 0 ? 4 : i % 5 === 0 ? 10 : 14} data-mm={i} />
                  ))}
                  {Array.from({ length: Math.floor(t.width / 10) + 1 }, (_, i) => (
                    <text key={i} x={i * 10 * s + 2} y={10}>{i * 10}</text>
                  ))}
                </svg>
              </div>
              <div className="page-row">
                <svg className="ruler ruler-y" width={18} height={t.height * s} aria-hidden="true">
                  {Array.from({ length: Math.floor(t.height) + 1 }, (_, i) => (
                    <line key={i} y1={i * s} y2={i * s} x1={18} x2={i % 10 === 0 ? 4 : i % 5 === 0 ? 10 : 14} />
                  ))}
                </svg>
                <div className="page-stage">
                {ov && (
                  <iframe
                    title={`Overflow beyond page ${pi + 1}`}
                    className="overflow-frame"
                    data-testid={`overflow-frame-${pi + 1}`}
                    aria-hidden="true"
                    tabIndex={-1}
                    sandbox="allow-same-origin"
                    srcDoc={ov.html}
                    style={{
                      left: -pad.l * zoom,
                      top: -pad.t * zoom,
                      width: Math.ceil(mmToPx(t.width) + pad.l + pad.r),
                      height: Math.ceil(mmToPx(t.height) + pad.t + pad.b),
                      transform: zoom === 1 ? undefined : `scale(${zoom})`,
                    }}
                  />
                )}
                <div className="page" data-page-id={pg.id} style={{ width: t.width * s, height: t.height * s }}>
                  <iframe
                    ref={(el) => {
                      pageFrames.current[pg.id] = el;
                    }}
                    title={`Page ${pi + 1}`}
                    className="page-frame"
                    data-testid={`page-frame-${pi + 1}`}
                    sandbox="allow-same-origin"
                    srcDoc={pageSrc[pg.id]}
                    onLoad={() => onPageLoad(pg.id)}
                    style={{ width: Math.ceil(mmToPx(t.width)), height: Math.ceil(mmToPx(t.height)), transform: zoom === 1 ? undefined : `scale(${zoom})`, pointerEvents: contentPage === pg.id ? 'auto' : 'none' }}
                  />
                  {pf && <img className="proof" src={pf.url} alt={`Server proof of page ${pi + 1}`} style={{ width: t.width * s, height: t.height * s, opacity: pf.opacity, mixBlendMode: pf.diff ? 'difference' : 'normal' }} />}
                  <div
                    className="overlay"
                    data-page-drop={pg.id}
                    style={{ pointerEvents: contentPage === pg.id ? 'none' : undefined }}
                    onPointerDown={(e) => {
                      if (e.target === e.currentTarget) {
                        setSelection([]);
                        setContentEdit(null);
                        setContentTarget(null);
                        const f = pageFrames.current[pg.id];
                        if (f) selectWp(wpIdAtPoint(f, e.clientX, e.clientY));
                      }
                    }}
                    onPointerMove={(e) => drag && drag.kind !== 'place' && onOverlayMove(e, pg.id)}
                    onPointerUp={onOverlayUp}
                  >
                    <div className="content-box" style={{ left: cDraft.x * s, top: cDraft.y * s, width: cDraft.w * s, height: cDraft.h * s }} />
                    {(['top', 'right', 'bottom', 'left'] as const).map((side) => {
                      const style =
                        side === 'top' ? { left: 0, right: 0, top: cDraft.y * s - 3, height: 6 } :
                        side === 'bottom' ? { left: 0, right: 0, top: (cDraft.y + cDraft.h) * s - 3, height: 6 } :
                        side === 'left' ? { top: 0, bottom: 0, left: cDraft.x * s - 3, width: 6 } :
                        { top: 0, bottom: 0, left: (cDraft.x + cDraft.w) * s - 3, width: 6 };
                      return (
                        <div
                          key={side}
                          className={`margin-handle m-${side}`}
                          data-testid={`margin-${side}`}
                          role="slider"
                          aria-label={`${side} margin`}
                          aria-valuenow={margins[side]}
                          style={style}
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            (e.target as Element).setPointerCapture?.(e.pointerId);
                            setDrag({ kind: 'margin', side, startX: e.clientX, startY: e.clientY, value: doc.pageSetup.marginsMm[side], orig: doc.pageSetup.marginsMm[side] });
                          }}
                        />
                      );
                    })}
                    {doc.showGrid && gridColumnsMm(doc.pageSetup).map((col, i) => (
                      <div key={i} className="grid-col" style={{ left: col.x * s, top: c.y * s, width: col.w * s, height: c.h * s }} />
                    ))}
                    {doc.guides.map((g) => (
                      <div
                        key={g.id}
                        className={`guide g-${g.axis}`}
                        style={g.axis === 'x' ? { left: g.posMm * s, top: 0, bottom: 0 } : { top: g.posMm * s, left: 0, right: 0 }}
                        title={`${g.posMm} mm (double-click to remove)`}
                        onDoubleClick={() => commit((d) => ops.removeGuide(d, g.id))}
                      />
                    ))}
                    {placements.map((p) => {
                      const r = draftRect(p);
                      const isSel = selection.includes(p.id);
                      const def = doc.components[p.componentId];
                      return (
                        <div
                          key={p.id}
                          className={`box${isSel ? ' sel' : ''}${p.locked ? ' locked' : ''}${contentEdit === p.id ? ' editing' : ''}`}
                          data-placement-box={p.id}
                          aria-label={`${def?.name ?? p.componentId} frame`}
                          style={{ left: r.x * s, top: r.y * s, width: r.w * s, height: r.h * s, transform: p.rotationDeg ? `rotate(${p.rotationDeg}deg)` : undefined, pointerEvents: contentEdit === p.id ? 'none' : undefined }}
                          onPointerDown={(e) => onBoxDown(e, p, pageFrames.current[pg.id] ?? null)}
                          onDoubleClick={() => {
                            setContentEdit(p.id);
                            setSelection([p.id]);
                          }}
                        >
                          {inMargin.has(p.id) && <span className="warn-badge" title="Extends into the margin">!</span>}
                          {overflow[p.id] && <span className="overflow-badge" title="Content doesn't fit this frame" data-testid={`overflow-${p.id}`}>+</span>}
                          {p.chainId && <span className="chain-badge" title="Linked frame">⛓</span>}
                          {isSel && !p.locked && contentEdit !== p.id && !groupSel.length &&
                            (['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as Handle[]).map((h) => (
                              <span key={h} className={`handle h-${h}`} data-handle={h} onPointerDown={(e) => onHandleDown(e, p, h)} />
                            ))}
                        </div>
                      );
                    })}
                    {groupSel.length > 0 && groupSel[0]!.pageId === pg.id && contentEdit === null && (() => {
                      const gb = drag?.kind === 'gresize' ? drag.rect : ops.boundsOf(groupSel);
                      const mode = drag?.kind === 'gresize' ? drag.mode : groupMode;
                      return (
                        <div
                          className={`group-box mode-${mode}`}
                          data-testid="group-box"
                          aria-label={`Group of ${groupSel.length} (${mode === 'crop' ? 'crop' : 'resize'})`}
                          style={{ left: gb.x * s, top: gb.y * s, width: gb.w * s, height: gb.h * s }}
                        >
                          {!groupSel.some((p) => p.locked) &&
                            (['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as Handle[]).map((h) => (
                              <span key={h} className={`handle h-${h}`} data-group-handle={h} onPointerDown={(e) => onGroupHandleDown(e, groupSel, h)} />
                            ))}
                        </div>
                      );
                    })()}
                  </div>
                </div>
                </div>
              </div>
            </div>
          );
        })}
      </section>

      <aside className="inspector" aria-label="Inspector">
        <h2>Page setup</h2>
        <div className="margins">
          {(['top', 'right', 'bottom', 'left'] as const).map((k) => (
            <label key={k}>
              {k}
              <input
                type="number"
                step={0.5}
                min={0}
                aria-label={`${k} margin (mm)`}
                key={`${k}-${doc.pageSetup.marginsMm[k]}`}
                defaultValue={doc.pageSetup.marginsMm[k]}
                onBlur={(e) => Number(e.target.value) !== doc.pageSetup.marginsMm[k] && commit((d) => ops.setMargins(d, { ...d.pageSetup.marginsMm, [k]: Number(e.target.value) }))}
              />
            </label>
          ))}
        </div>

        {groupBox && (
          <div className="group-tools" data-testid="group-tools">
            <h2>Group of {groupSel.length}</h2>
            <div className="seg" role="radiogroup" aria-label="Group handles">
              <label><input type="radio" name="group-mode" checked={groupMode === 'scale'} onChange={() => setGroupMode('scale')} /> Resize</label>
              <label><input type="radio" name="group-mode" checked={groupMode === 'crop'} onChange={() => setGroupMode('crop')} /> Crop</label>
            </div>
            <p className="muted small">
              {groupMode === 'scale'
                ? 'Handles scale everything in the group. Hold Shift on a corner to keep proportions.'
                : 'Handles trim the group: content stays where it is and the parts outside the box are hidden.'}
            </p>
            <div className="fields">
              {(['x', 'y', 'w', 'h'] as const).map((k) => (
                <label key={k}>
                  {k.toUpperCase()}
                  <input
                    type="number"
                    step={0.1}
                    aria-label={`Group ${k} (mm)`}
                    key={`g-${k}-${r2(groupBox[k])}`}
                    defaultValue={r2(groupBox[k])}
                    onBlur={(e) => {
                      const v = Number(e.target.value);
                      if (!Number.isFinite(v) || v === r2(groupBox[k])) return;
                      commit((d) => ops.resizeGroup(d, groupSel.map((p) => p.id), { ...groupBox, [k]: v }, k === 'x' || k === 'y' ? 'scale' : groupMode));
                    }}
                  />
                </label>
              ))}
            </div>
          </div>
        )}

        {sel && selDef && (
          <>
            <h2>{selDef.name}</h2>
            <div className="fields">
              {(['xMm', 'yMm', 'wMm', 'hMm'] as const).map((k) => (
                <label key={k}>
                  {k[0]!.toUpperCase()}
                  <input
                    type="number"
                    step={0.1}
                    aria-label={`${k[0]} (mm)`}
                    key={`${sel.id}-${k}-${sel[k]}`}
                    defaultValue={r2(sel[k])}
                    onBlur={(e) => {
                      const v = Number(e.target.value);
                      if (v === r2(sel[k])) return;
                      commit((d) => ops.setPlacementRect(d, sel.id, { x: k === 'xMm' ? v : sel.xMm, y: k === 'yMm' ? v : sel.yMm, w: k === 'wMm' ? v : sel.wMm, h: k === 'hMm' ? v : sel.hMm }));
                    }}
                  />
                </label>
              ))}
              <label>
                Rotate
                <input type="number" step={1} aria-label="Rotation (degrees)" key={`${sel.id}-rot-${sel.rotationDeg}`} defaultValue={sel.rotationDeg} onBlur={(e) => commit((d) => ops.updatePlacement(d, sel.id, { rotationDeg: Number(e.target.value) }))} />
              </label>
              <label>
                Fit
                <select aria-label="Fit" value={sel.fit} disabled={!!sel.chainId} onChange={(e) => commit((d) => ops.updatePlacement(d, sel.id, { fit: e.target.value as Placement['fit'] }))}>
                  <option value="reflow">Reflow</option>
                  <option value="scale">Scale</option>
                  <option value="crop">Crop</option>
                </select>
              </label>
              <label className="row">
                <input type="checkbox" checked={sel.locked} onChange={(e) => commit((d) => ops.updatePlacement(d, sel.id, { locked: e.target.checked }))} /> Locked
              </label>
            </div>
            <p className="readout" data-testid="point-size">Smallest text on paper: {minFontPt(selDef, sel) ?? '–'} pt</p>
            {inMargin.has(sel.id) && <p className="warn">This frame extends into the margin.</p>}
            {overflow[sel.id] && <p className="warn">Content doesn't fit this frame.</p>}
            <div className="btns">
              {(['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom'] as ops.Align[]).map((a) => (
                <button key={a} onClick={() => commit((d) => ops.align(d, selection, a))} aria-label={`Align ${a}`}>{{ left: '⇤', hcenter: '↔', right: '⇥', top: '⤒', vcenter: '↕', bottom: '⤓' }[a]}</button>
              ))}
              <button disabled={selection.length < 3} onClick={() => commit((d) => ops.distribute(d, selection, 'x'))}>Distribute ↔</button>
              <button disabled={selection.length < 3} onClick={() => commit((d) => ops.distribute(d, selection, 'y'))}>Distribute ↕</button>
              <button onClick={() => commit((d) => ops.bringToFront(d, selection))}>Front</button>
              <button onClick={() => commit((d) => ops.sendToBack(d, selection))}>Back</button>
              <button disabled={selection.length < 2} onClick={() => commit((d) => ops.group(d, selection))}>Group</button>
              <button disabled={!sel.groupId} onClick={() => commit((d) => ops.ungroup(d, selection))}>Ungroup</button>
              <button onClick={() => (commit((d) => ops.deletePlacements(d, selection)), setSelection([]))}>Delete</button>
            </div>
            <div className="btns">
              <button onClick={flowOntoPages} disabled={!!sel.chainId}>Flow onto pages</button>
              <button onClick={linkSelected} disabled={selection.length < 2}>Link frames</button>
              {sel.chainId && <button onClick={() => commit((d) => ops.unlinkChain(d, sel.chainId!))}>Unlink</button>}
              <button onClick={() => { setContentEdit(sel.id); }}>Edit content</button>
            </div>
          </>
        )}

        {contentPlacement && (
          <div className="content-tools">
            <h2>Editing content</h2>
            <p className="muted">Click text to edit it, or click a part and resize, scale or move it with the box around it. Press Esc or Done to finish.</p>
            <div className="seg" role="radiogroup" aria-label="Content handles">
              <label><input type="radio" name="content-mode" checked={handleMode === 'resize'} onChange={() => setHandleMode('resize')} /> Resize</label>
              <label><input type="radio" name="content-mode" checked={handleMode === 'scale'} onChange={() => setHandleMode('scale')} /> Scale</label>
              <label><input type="radio" name="content-mode" checked={handleMode === 'move'} onChange={() => setHandleMode('move')} /> Move</label>
            </div>
            <p className="muted small">
              {handleMode === 'resize'
                ? 'Resize changes the width and height; text rewraps and what follows moves.'
                : handleMode === 'scale'
                ? 'Scale makes the part and everything in it, text included, larger or smaller; nothing around it moves. Hold Shift on a corner to keep proportions.'
                : 'Move: drag the part anywhere in the frame, out of its place in the layout; nothing around it moves. Hold Shift to keep to one direction.'}
            </p>
            {resizeOverrides.length > 0 && (
              <button onClick={() => commit((d) => resizeOverrides.reduce((acc, o) => ops.revertOverride(acc, o.id), d))}>Reset size, scale and position</button>
            )}
            <button className="primary" onClick={() => { (document.activeElement as HTMLElement | null)?.blur?.(); pageFrames.current[contentPlacement.pageId]?.contentDocument?.querySelectorAll('iframe.ve-inner').forEach((f) => ((f as HTMLIFrameElement).contentDocument?.activeElement as HTMLElement | null)?.blur?.()); setTimeout(() => { setContentEdit(null); setContentTarget(null); }, 0); }}>Done editing</button>
            {contentTarget && targetEl && (
              <>
                <p>
                  Selected: <code>{targetEl.tagName.toLowerCase()}</code>
                </p>
                <button
                  onClick={() => commit((d) => ops.setOverride(d, { id: ops.newId('ov'), componentId: contentPlacement.componentId, type: 'visibility', target: contentTarget, hidden: true }))}
                >
                  Hide element
                </button>
                <div className="fields">
                  {[
                    ['font-size', 'Font size'],
                    ['line-height', 'Line height'],
                    ['letter-spacing', 'Letter spacing'],
                    ['font-weight', 'Weight'],
                    ['color', 'Colour'],
                    ['background-color', 'Background'],
                  ].map(([prop, label]) => {
                    const cur = doc.overrides.find((o) => o.type === 'style' && o.target === contentTarget && o.prop === prop) as Extract<Override, { type: 'style' }> | undefined;
                    return (
                      <label key={prop}>
                        {label}
                        <input aria-label={label} key={`${contentTarget}-${prop}-${cur?.value}`} defaultValue={cur?.value ?? ''} placeholder="(as web)" onBlur={(e) => e.target.value !== (cur?.value ?? '') && setStyleOverride(prop!, e.target.value.trim())} />
                      </label>
                    );
                  })}
                </div>
                {targetEl.tagName === 'IMG' && (
                  <div className="fields">
                    <label>
                      Replace image
                      <input
                        type="file"
                        accept="image/*"
                        aria-label="Replace image"
                        onChange={async (e) => {
                          const f = e.target.files?.[0];
                          if (!f) return;
                          const src = await new Promise<string>((res) => {
                            const r = new FileReader();
                            r.onload = () => res(String(r.result));
                            r.readAsDataURL(f);
                          });
                          const cur = doc.overrides.find((o) => o.type === 'asset' && o.target === contentTarget) as Extract<Override, { type: 'asset' }> | undefined;
                          commit((d) => ops.setOverride(d, { ...(cur ?? {}), id: ops.newId('ov'), componentId: contentPlacement.componentId, type: 'asset', target: contentTarget, src }));
                        }}
                      />
                    </label>
                    {(['focalX', 'focalY'] as const).map((k) => {
                      const cur = doc.overrides.find((o) => o.type === 'asset' && o.target === contentTarget) as Extract<Override, { type: 'asset' }> | undefined;
                      return (
                        <label key={k}>
                          {k === 'focalX' ? 'Focus X %' : 'Focus Y %'}
                          <input type="range" min={0} max={100} aria-label={k} value={cur?.[k] ?? 50} onChange={(e) => commit((d) => ops.setOverride(d, { ...(cur ?? { objectFit: 'cover' }), id: ops.newId('ov'), componentId: contentPlacement.componentId, type: 'asset', target: contentTarget, [k]: Number(e.target.value) } as Override))} />
                        </label>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <h2>Print changes ({doc.overrides.length})</h2>
        <ul className="plain overrides">
          {doc.overrides.map((o) => (
            <li key={o.id} data-override={o.id}>
              <span>
                {doc.components[o.componentId]?.name}: {o.type === 'text' ? `text “${o.value.slice(0, 30)}”` : o.type === 'style' ? `${o.prop}: ${o.value}` : o.type === 'visibility' ? 'hidden' : 'image'}
              </span>
              <button aria-label="Revert change" onClick={() => commit((d) => ops.revertOverride(d, o.id))}>Revert</button>
            </li>
          ))}
        </ul>
        {doc.overrides.length > 0 && <button onClick={() => commit((d) => ops.revertAllOverrides(d))}>Revert all</button>}

        {!isLayout && <>
        <h2>Snapshots</h2>
        <div className="row">
          <input aria-label="Snapshot name" placeholder="Name" value={snapName} onChange={(e) => setSnapName(e.target.value)} />
          <button onClick={async () => { await api.save(projectId, doc); const sn = await api.snapshot(projectId, snapName); setProject({ ...project, snapshots: [...project.snapshots, sn] }); setSnapName(''); }}>Save</button>
        </div>
        <ul className="plain">
          {project.snapshots.map((sn) => (
            <li key={sn.id}>
              {sn.name} <button onClick={async () => replaceDoc((await api.restore(projectId, sn.id)).document)}>Restore</button>
            </li>
          ))}
        </ul>
        </>}
      </aside>

      {hl.web && <div className="hl hl-web" data-testid="hl-web" style={{ left: hl.web.x, top: hl.web.y, width: hl.web.w, height: hl.web.h }} />}
      {hl.print.map((r, i) => (
        <div key={i} className="hl hl-print" data-testid="hl-print" style={{ left: r.x, top: r.y, width: r.w, height: r.h }} />
      ))}
      {contentPlacement && contentTarget && contentBox && (() => {
        const b = contentDrag?.mode === 'move'
          ? (() => {
              const m = contentMove(contentDrag);
              return { ...contentDrag.box, x: contentDrag.box.x + m.dx, y: contentDrag.box.y + m.dy };
            })()
          : contentDrag?.mode === 'scale'
          ? (() => {
              const k = contentScale(contentDrag);
              const B = contentDrag.box;
              const w = B.w * k.fx;
              const h = B.h * k.fy;
              const hd = contentDrag.handle;
              const x = hd.includes('w') ? B.x + B.w - w : hd.includes('e') ? B.x : B.x + (B.w - w) / 2;
              const y = hd.includes('n') ? B.y + B.h - h : hd.includes('s') ? B.y : B.y + (B.h - h) / 2;
              return { x, y, w, h };
            })()
          : contentDrag
          ? (() => {
              const z = contentSize(contentDrag);
              const sc = contentDrag.scale;
              const x = contentDrag.handle.includes('w') ? contentDrag.box.x + contentDrag.box.w - z.w * sc : contentDrag.box.x;
              const y = contentDrag.handle.includes('n') ? contentDrag.box.y + contentDrag.box.h - z.h * sc : contentDrag.box.y;
              return { x, y, w: z.w * sc, h: z.h * sc };
            })()
          : contentBox;
        return (
          <div className={`content-resize${handleMode === 'move' ? ' is-move' : ''}`} data-testid="content-resize" style={{ left: b.x, top: b.y, width: b.w, height: b.h }}>
            {handleMode === 'move' && <span className="content-move" data-testid="content-move" title="Drag to move" onPointerDown={(e) => startContentResize(e, 'move')} />}
            {handleMode !== 'move' && (['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as Handle[]).map((hd) => (
              <span key={hd} className={`handle h-${hd}`} data-content-handle={hd} onPointerDown={(e) => startContentResize(e, hd)} />
            ))}
            {!contentDrag && (
              <span className={`content-mode${b.y < 40 ? ' below' : ''}`} role="radiogroup" aria-label="Resize, scale or move" data-testid="content-mode">
                {(['resize', 'scale', 'move'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={handleMode === m}
                    className={handleMode === m ? 'on' : ''}
                    title={
                      m === 'resize'
                        ? 'Handles change the width and height; text rewraps'
                        : m === 'scale'
                        ? 'Handles make the part and its contents larger or smaller; Shift on a corner keeps proportions'
                        : 'Drag the part anywhere in the frame; Shift keeps to one direction'
                    }
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => setHandleMode(m)}
                  >
                    {m === 'resize' ? 'Resize' : m === 'scale' ? 'Scale' : 'Move'}
                  </button>
                ))}
              </span>
            )}
            {contentDrag && (
              <span className="content-size">
                {contentDrag.mode === 'move'
                  ? (() => {
                      const m = contentMove(contentDrag);
                      return `${m.tx >= 0 ? '+' : ''}${m.tx}, ${m.ty >= 0 ? '+' : ''}${m.ty} px`;
                    })()
                  : contentDrag.mode === 'scale'
                  ? (() => {
                      const k = contentScale(contentDrag);
                      return k.sx === k.sy ? `${Math.round(k.sx * 100)} %` : `${Math.round(k.sx * 100)} % × ${Math.round(k.sy * 100)} %`;
                    })()
                  : `${contentSize(contentDrag).w} × ${contentSize(contentDrag).h} px`}
              </span>
            )}
          </div>
        );
      })()}
      {drag?.kind === 'place' && (
        <div className="drag-ghost" style={{ left: drag.x + 8, top: drag.y + 8 }}>
          {drag.label}
        </div>
      )}
      {toast && (
        <div className={`toast ${toast.kind}`} role={toast.kind === 'error' ? 'alert' : 'status'} onClick={() => setToast(null)}>
          {toast.text}
        </div>
      )}
    </div>
  );
}

export { pxToMm };
