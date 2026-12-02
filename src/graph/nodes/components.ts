import type { NodeDefinition, NodeOutput } from '../graph.js';
import { libraryComponents } from '../components.js';
import type { CaptureValue, ComponentSet, LibrarySettings } from '../values.js';

/**
 * `linked`: the Editor tab's component library settings (and content edits).
 * `only`: the components chosen in the inspector (ids); absent or null: all of them.
 */
export interface ComponentsConfig extends LibrarySettings {
  linked: boolean;
  only?: string[] | null;
}

export const components: NodeDefinition<ComponentsConfig> = {
  type: 'components',
  label: 'Components',
  description: 'The component library: the whole page, then each part found at this level of detail',
  inputs: [{ name: 'capture', type: 'capture', label: 'Capture' }],
  outputs: [{ name: 'components', type: 'components', label: 'Components' }],
  defaultConfig: () => ({ linked: false, granularity: 2, split: [], promoted: [], demoted: [], merged: [] }),
  dependencies: (config, ctx) =>
    config.linked && ctx.project ? { d: ctx.project.document.decomposition, o: ctx.project.document.overrides } : undefined,
  async evaluate(inputs, config, ctx): Promise<NodeOutput> {
    const capture = inputs.capture as CaptureValue;
    let lib: LibrarySettings = config;
    let overrides: ComponentSet['overrides'] = [];
    if (config.linked && ctx.project && capture.key === ctx.project.capture.key) {
      const { rules: _r, ...rest } = ctx.project.document.decomposition;
      void _r;
      lib = rest;
      overrides = ctx.project.document.overrides;
    }
    const all = libraryComponents(capture, lib);
    const chosen = config.only ? new Set(config.only) : null;
    const items = chosen ? all.filter((c) => chosen.has(c.id)) : all;
    const ids = new Set(items.map((c) => c.id));
    const withheld = all.filter((c) => !ids.has(c.id)).map((c) => c.id);
    const set: ComponentSet = { capture, items, overrides: overrides.filter((o) => ids.has(o.componentId)), ...(withheld.length > 0 && { withheld }) };
    const gone = chosen ? [...chosen].filter((id) => !all.some((c) => c.id === id)).length : 0;
    return {
      // `all`: every component at this level of detail (not a port: for choosing in the inspector).
      outputs: { components: set, all },
      warnings: gone ? [`${gone} chosen component(s) are no longer on the page at this level of detail`] : [],
      info: { components: items.length, ...(chosen && { of: all.length }), detail: lib.granularity },
    };
  },
};
