/**
 * Adjusting a Layout node's pages from the Nodes tab. A linked Layout's pages are the project's (changed through the
 * Editor tab's history); a separate Layout's live in its config (changed through the graph's). Both are one step in
 * the shared undo history.
 */
import type { EditorDocument } from '../../model/types.js';
import type { LayoutConfig } from '../../graph/nodes/layout.js';
import type { PagesValue } from './engine.js';
import { useHost } from './host.js';
import { editorStore, useEditor } from './store.js';

export interface LayoutEditing {
  /** The pages as drawn (components refreshed from the inputs). */
  doc: EditorDocument;
  pages: PagesValue;
  linked: boolean;
  edit(op: (d: EditorDocument) => EditorDocument): void;
}

export function useLayoutEditing(nodeId: string): LayoutEditing | null {
  const host = useHost();
  const linked = useEditor((s) => (s.graph.nodes.find((n) => n.id === nodeId)?.config as LayoutConfig | undefined)?.linked ?? false);
  const pages = useEditor((s) => (s.results[nodeId]?.status === 'ok' ? (s.results[nodeId]!.outputs.pages as PagesValue) : undefined));
  if (!pages) return null;
  const doc = linked ? host.document : pages.document;
  const edit = (op: (d: EditorDocument) => EditorDocument) => {
    try {
      if (linked) return host.editProjectDocument(op);
      editorStore.getState().updateConfig<LayoutConfig>(nodeId, (c) => ({ ...c, document: op(c.document ? { ...c.document, components: { ...c.document.components, ...pages.document.components } } : pages.document) }), { group: false });
    } catch (e) {
      editorStore.getState().notify('error', (e as Error).message);
    }
  };
  return { doc, pages, linked, edit };
}
