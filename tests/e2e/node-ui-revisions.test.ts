/**
 * Revisions to the Nodes tab and Edit content: components listed, previewed and chosen in the Components node;
 * layouts adjusted in the Layout node (preview and inspector); resizing the selected part with corner and side
 * handles in Edit content.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Page } from 'playwright';
import { componentFrames, createProject, getDoc, openEditor, settle, startHarness, type Harness } from './harness.js';
import { graphIdle, graphOfPage, nodeEl, openNodes, resultsOfPage, selectNode } from './nodes-harness.js';
import { PX_PER_MM } from '../../src/model/geometry.js';
import type { EditorDocument } from '../../src/model/types.js';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
}, 120_000);
afterAll(async () => h?.close());

const centre = async (page: Page, sel: string) => {
  const b = (await (await page.waitForSelector(sel)).boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};

async function dragBy(page: Page, from: { x: number; y: number }, dx: number, dy: number) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(from.x + (dx * i) / 8, from.y + (dy * i) / 8);
  await page.mouse.up();
}

const layoutDoc = async (page: Page, id: string) => (await graphOfPage(page)).nodes.find((n) => n.id === id)!.config as { linked: boolean; document: EditorDocument | null };

describe('Components node: list, preview and choose', () => {
  it('lists every component; ticks choose what is passed on; a name or a click on the page previews it', async () => {
    const id = await createProject(h, { type: 'fixture', name: '03-bootstrap' });
    const { page, errors } = await openEditor(h, id, { width: 1920, height: 1080 });
    await openNodes(page);
    await selectNode(page, 'components');
    await page.waitForSelector('.nodes-app [data-testid="component-list"] li');
    const rows = await page.$$eval('.nodes-app [data-testid="component-list"] li .link', (els) => els.map((e) => e.textContent));
    expect(rows.length).toBe(23);
    expect(rows[0]).toBe('Whole page');
    // None, then two.
    await page.click('.nodes-app [data-testid="component-list"] button:has-text("None")');
    await graphIdle(page);
    expect((await resultsOfPage(page)).components!.items).toEqual([]);
    for (const name of [rows[1], rows[3]]) await page.check(`.nodes-app input[aria-label="Pass on ${name}"]`);
    await graphIdle(page);
    const r = (await resultsOfPage(page)).components!;
    expect(r.items).toHaveLength(2);
    expect(r.info).toMatchObject({ components: 2, of: 23 });
    expect(await nodeEl(page, 'components').textContent()).toContain('2 of 23 components');
    // The Layout after it only gets those two (the linked one's library comes from them).
    // Preview one by its name, then go back to the page.
    await page.click(`.nodes-app [data-testid="component-list"] li .link:text-is("${rows[3]}")`);
    await page.waitForSelector('.nodes-app .preview iframe[title="Component preview"]');
    expect(await page.textContent('.nodes-app [data-testid="focus-name"]')).toBe(rows[3]);
    await page.click('.nodes-app .preview button:has-text("Show the page")');
    // Click a card on the page preview: it is previewed on its own.
    const frame = (await (await page.waitForSelector('.nodes-app .preview iframe[title="Components on the page"]')).contentFrame())!;
    expect(await frame.$$eval('[data-ve-outline]', (els) => els.length)).toBe(2);
    await (await frame.$$('.card'))[2]!.click({ position: { x: 2, y: 2 } });
    await page.waitForSelector('.nodes-app .preview iframe[title="Component preview"]');
    expect(await page.textContent('.nodes-app [data-testid="focus-name"]')).toContain('Cheese');
    // All again.
    await page.click('.nodes-app [data-testid="component-list"] button:has-text("All")');
    await graphIdle(page);
    expect((await resultsOfPage(page)).components!.items).toHaveLength(23);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('unticked components are not passed on: a layout leaves their frames out, and ticking brings them back', async () => {
    const id = await createProject(h, { type: 'fixture', name: '03-bootstrap' });
    const { page, errors } = await openEditor(h, id, { width: 1920, height: 1080 });
    await openNodes(page);
    // Linked layout: the project's one frame (the whole page) goes when the whole page is unticked.
    await selectNode(page, 'components');
    await page.uncheck('.nodes-app input[aria-label="Pass on Whole page"]');
    await graphIdle(page);
    let lay = (await resultsOfPage(page)).layout!;
    expect(lay.pages!.document.placements).toHaveLength(0);
    expect(lay.info).toMatchObject({ frames: 0, hidden: 1 });
    expect(await nodeEl(page, 'layout').textContent()).toContain('1 left out');
    // The Export after it gets no frames either; the project's own pages keep theirs.
    expect((await getDoc(page)).placements).toHaveLength(1);
    await page.check('.nodes-app input[aria-label="Pass on Whole page"]');
    await graphIdle(page);
    lay = (await resultsOfPage(page)).layout!;
    expect(lay.pages!.document.placements).toHaveLength(1);
    // A separate layout with two frames: untick one component, its frame is left out (kept in the layout).
    await selectNode(page, 'layout');
    await page.click('.nodes-app .inspector button:has-text("Make a separate layout")');
    await graphIdle(page);
    const options = await page.$$eval('.nodes-app select[aria-label="Component to place"] option', (o) => o.map((x) => ({ v: (x as HTMLOptionElement).value, t: x.textContent })).filter((x) => x.v && x.v !== 'page'));
    await page.selectOption('.nodes-app select[aria-label="Component to place"]', options[0]!.v);
    await page.click('.nodes-app [data-testid="layout-frames"] button:has-text("Place")');
    await graphIdle(page);
    expect((await resultsOfPage(page)).layout!.pages!.document.placements).toHaveLength(2);
    await selectNode(page, 'components');
    const name = (await page.$$eval('.nodes-app [data-testid="component-list"] li', (lis, v) => lis.map((li) => ({ id: li.getAttribute('data-id'), name: li.querySelector('.link')?.textContent })).find((x) => x.id === v)?.name, options[0]!.v))!;
    expect(name).toBeTruthy();
    await page.uncheck(`.nodes-app input[aria-label="Pass on ${name}"]`);
    await graphIdle(page);
    const out = (await resultsOfPage(page)).layout!.pages!.document.placements;
    expect(out.map((p) => p.componentId)).toEqual(['page']);
    expect((await layoutDoc(page, 'layout')).document!.placements).toHaveLength(2);
    expect(errors).toEqual([]);
    await page.close();
  }, 180_000);
});

describe('Layout node: adjust the pages from the Nodes tab', () => {
  it('a separate layout: drag and resize frames in the preview, change them in the inspector, place components, add pages; undo', async () => {
    const id = await createProject(h, { type: 'fixture', name: '01-static' });
    const { page, errors } = await openEditor(h, id, { width: 1920, height: 1080 });
    await openNodes(page);
    await selectNode(page, 'layout');
    await page.click('.nodes-app .inspector button:has-text("Make a separate layout")');
    await graphIdle(page);
    // Put the whole page in a smaller frame first, from the inspector.
    await page.click('.nodes-app [data-testid="layout-frames"] .frames-list .link');
    await page.waitForSelector('.nodes-app [data-testid="frame-fields"]');
    await page.selectOption('.nodes-app [data-testid="frame-fields"] select >> nth=0', 'scale');
    await page.fill('.nodes-app input[aria-label="Frame w (mm)"]', '100');
    await page.locator('.nodes-app input[aria-label="Frame w (mm)"]').blur();
    await graphIdle(page);
    let pl = (await layoutDoc(page, 'layout')).document!.placements[0]!;
    expect(pl).toMatchObject({ fit: 'scale', wMm: 100 });
    // Drag it in the preview: 30 screen px right and 20 down.
    const scale = await page.evaluate(() => {
      const f = document.querySelector<HTMLIFrameElement>('.nodes-app .preview iframe[title="Page 1"]')!;
      return f.getBoundingClientRect().width / f.offsetWidth;
    });
    const k = PX_PER_MM * scale;
    await dragBy(page, await centre(page, `.nodes-app .layout-frame[data-frame="${pl.id}"]`), 30, 20);
    await graphIdle(page);
    let moved = (await layoutDoc(page, 'layout')).document!.placements[0]!;
    expect(moved.xMm - pl.xMm).toBeCloseTo(30 / k, 0);
    expect(moved.yMm - pl.yMm).toBeCloseTo(20 / k, 0);
    // Resize from the bottom-right handle.
    await dragBy(page, await centre(page, `.nodes-app .layout-frame[data-frame="${pl.id}"] [data-frame-handle="se"]`), 40, 0);
    await graphIdle(page);
    const resized = (await layoutDoc(page, 'layout')).document!.placements[0]!;
    expect(resized.wMm - moved.wMm).toBeCloseTo(40 / k, 0);
    expect(resized.xMm).toBeCloseTo(moved.xMm, 1);
    // Place a component from the node's inputs, and add a page.
    const options = await page.$$eval('.nodes-app select[aria-label="Component to place"] option', (o) => o.map((x) => (x as HTMLOptionElement).value).filter(Boolean));
    await page.selectOption('.nodes-app select[aria-label="Component to place"]', options[1]!);
    await page.click('.nodes-app [data-testid="layout-frames"] button:has-text("Place")');
    await page.click('.nodes-app [data-testid="layout-frames"] button:has-text("Add page")');
    await graphIdle(page);
    let d = (await layoutDoc(page, 'layout')).document!;
    expect(d.placements).toHaveLength(2);
    expect(d.pages).toHaveLength(2);
    expect(await page.$$('.nodes-app .preview iframe[title^="Page "]')).toHaveLength(2);
    // Move the new frame to page 2 from the inspector.
    await page.selectOption('.nodes-app [data-testid="frame-fields"] select >> nth=1', d.pages[1]!.id);
    await graphIdle(page);
    d = (await layoutDoc(page, 'layout')).document!;
    expect(d.placements[1]!.pageId).toBe(d.pages[1]!.id);
    // Undo, step by step: page move, add page, place.
    await page.click('.nodes-app button:has-text("Undo")');
    await page.click('.nodes-app button:has-text("Undo")');
    await page.click('.nodes-app button:has-text("Undo")');
    d = (await layoutDoc(page, 'layout')).document!;
    expect(d.placements).toHaveLength(1);
    expect(d.pages).toHaveLength(1);
    // The Editor tab shows the same.
    await selectNode(page, 'layout');
    await page.click('.nodes-app .inspector button:has-text("Edit pages")');
    await page.waitForSelector('[data-testid="page-frame-1"]');
    expect((await getDoc(page)).placements[0]).toMatchObject({ wMm: resized.wMm, xMm: resized.xMm });
    pl = moved = resized;
    expect(errors).toEqual([]);
    await page.close();
  }, 180_000);

  it('the linked layout adjusts the project’s own pages (one undo step in the shared history)', async () => {
    const id = await createProject(h, { type: 'fixture', name: '01-static' });
    const { page, errors } = await openEditor(h, id, { width: 1920, height: 1080 });
    const before = (await getDoc(page)).placements[0]!;
    await openNodes(page);
    await selectNode(page, 'layout');
    await page.click('.nodes-app [data-testid="layout-frames"] .frames-list .link');
    await page.fill('.nodes-app input[aria-label="Frame y (mm)"]', '50');
    await page.locator('.nodes-app input[aria-label="Frame y (mm)"]').blur();
    await page.click('[role="tab"]:has-text("Editor")');
    await page.waitForSelector('[data-testid="page-frame-1"]');
    expect((await getDoc(page)).placements[0]!.yMm).toBe(50);
    await page.click('button[aria-label="Undo"]');
    expect((await getDoc(page)).placements[0]!.yMm).toBe(before.yMm);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
});

describe('Edit content: resize the selected part', () => {
  it('corner and side handles appear on the selected part; dragging resizes it, as one undo step', async () => {
    const id = await createProject(h, { type: 'fixture', name: '01-static' });
    const { page, errors } = await openEditor(h, id, { width: 2200, height: 1400 });
    await page.selectOption('select[aria-label="Zoom"]', '1');
    await page.click('[data-placement-box="pl-page"]', { position: { x: 30, y: 30 } });
    await page.click('button:has-text("Edit content")');
    await page.waitForSelector('text=Editing content', { timeout: 10_000 });
    await settle(page);
    const img = async () => (await (await componentFrames(page))[0]!.$('.hero img'))!;
    await (await img()).click({ force: true });
    await page.waitForSelector('[data-testid="content-resize"]', { timeout: 10_000 });
    expect(await page.$$('[data-testid="content-resize"] [data-content-handle]')).toHaveLength(8);
    const box0 = (await (await img()).boundingBox())!;
    const handleBox = (await page.$('[data-testid="content-resize"]'))!;
    const hb = (await handleBox.boundingBox())!;
    expect(Math.abs(hb.width - box0.width)).toBeLessThan(2);
    // Bottom-right: 40 px wider, 30 px taller (zoom 100 %: screen px are CSS px).
    await dragBy(page, await centre(page, '[data-content-handle="se"]'), 40, 30);
    await page.waitForFunction(() => (window as unknown as { __ve: { getDoc(): { overrides: unknown[] } } }).__ve.getDoc().overrides.length === 2, undefined, { timeout: 10_000 });
    await settle(page);
    const d = await getDoc(page);
    const props = d.overrides.map((o) => (o.type === 'style' ? `${o.prop}:${o.value}` : o.type)).sort();
    expect(props).toEqual([`height:${Math.round(box0.height + 30)}px`, `width:${Math.round(box0.width + 40)}px`]);
    const box1 = (await (await img()).boundingBox())!;
    expect(box1.width).toBeCloseTo(box0.width + 40, 0);
    expect(box1.height).toBeCloseTo(box0.height + 30, 0);
    // The left handle keeps the right edge where it is (a margin moves the left edge).
    await page.waitForSelector('[data-testid="content-resize"]');
    await dragBy(page, await centre(page, '[data-content-handle="w"]'), 20, 0);
    await page.waitForFunction(() => (window as unknown as { __ve: { getDoc(): { overrides: unknown[] } } }).__ve.getDoc().overrides.length === 3, undefined, { timeout: 10_000 });
    await settle(page);
    const box2 = (await (await img()).boundingBox())!;
    expect(box2.x + box2.width).toBeCloseTo(box1.x + box1.width, 0);
    expect(box2.width).toBeCloseTo(box1.width - 20, 0);
    // One undo step per resize; "Reset size" removes them all.
    await page.click('button[aria-label="Undo"]');
    expect((await getDoc(page)).overrides).toHaveLength(2);
    await page.click('button:has-text("Reset size, scale and position")');
    expect((await getDoc(page)).overrides).toHaveLength(0);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
  it('Scale: the handles scale the part and its contents from the opposite corner; Shift keeps proportions', async () => {
    const id = await createProject(h, { type: 'fixture', name: '01-static' });
    const { page, errors } = await openEditor(h, id, { width: 2200, height: 1400 });
    await page.selectOption('select[aria-label="Zoom"]', '1');
    await page.click('[data-placement-box="pl-page"]', { position: { x: 30, y: 30 } });
    await page.click('button:has-text("Edit content")');
    await page.waitForSelector('text=Editing content', { timeout: 10_000 });
    await settle(page);
    const h1 = async () => (await (await componentFrames(page))[0]!.$('.hero h1'))!;
    const box0 = (await (await h1()).boundingBox())!;
    await (await h1()).click({ position: { x: 5, y: 5 } });
    await page.waitForSelector('[data-testid="content-resize"]', { timeout: 10_000 });
    // The toggle beside the handles.
    await page.click('[data-testid="content-mode"] button:has-text("Scale")');
    expect(await page.getAttribute('[data-testid="content-mode"] button:has-text("Scale")', "aria-checked")).toBe("true");
    expect(await page.isChecked('input[name="content-mode"] >> nth=1')).toBe(true);
    const overrides = () => page.evaluate(() => (window as unknown as { __ve: { getDoc(): EditorDocument } }).__ve.getDoc().overrides);
    // Right side: wider only, from the left edge; the width (and the text's wrapping) doesn't change.
    await dragBy(page, await centre(page, '[data-content-handle="e"]'), box0.width / 2, 0);
    await page.waitForFunction(() => (window as unknown as { __ve: { getDoc(): { overrides: unknown[] } } }).__ve.getDoc().overrides.length === 2, undefined, { timeout: 10_000 });
    await settle(page);
    const props = Object.fromEntries((await overrides()).map((o) => (o.type === 'style' ? [o.prop, o.value] : [o.type, ''])));
    expect(props['transform-origin']).toBe('0% 50%');
    const [sx, sy] = props.scale!.split(' ').map(Number);
    expect(sx).toBeCloseTo(1.5, 1);
    expect(sy).toBe(1);
    const box1 = (await (await h1()).boundingBox())!;
    expect(box1.x).toBeCloseTo(box0.x, 0);
    expect(box1.width).toBeCloseTo(box0.width * sx!, -1);
    expect(box1.height).toBeCloseTo(box0.height, 0);
    // The handles follow the scaled part.
    expect((await (await page.$('[data-testid="content-resize"]'))!.boundingBox())!.width).toBeCloseTo(box1.width, -1);
    // Reset, then a corner with Shift: the same factor both ways, from the top-left.
    await page.click('button:has-text("Reset size, scale and position")');
    await settle(page);
    await page.waitForTimeout(200);
    await page.keyboard.down('Shift');
    await dragBy(page, await centre(page, '[data-content-handle="se"]'), 10, 60);
    await page.keyboard.up('Shift');
    await page.waitForFunction(() => (window as unknown as { __ve: { getDoc(): { overrides: unknown[] } } }).__ve.getDoc().overrides.length === 2, undefined, { timeout: 10_000 });
    const props2 = Object.fromEntries((await overrides()).map((o) => (o.type === 'style' ? [o.prop, o.value] : [o.type, ''])));
    expect(props2['transform-origin']).toBe('0% 0%');
    expect(props2.scale).not.toContain(' ');
    expect(Number(props2.scale)).toBeGreaterThan(1.1);
    // One undo step.
    await page.click('button[aria-label="Undo"]');
    expect(await overrides()).toHaveLength(0);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Move: dragging the part moves it anywhere in the frame (nothing around it moves); Shift keeps to one direction', async () => {
    const id = await createProject(h, { type: 'fixture', name: '01-static' });
    const { page, errors } = await openEditor(h, id, { width: 2200, height: 1400 });
    await page.selectOption('select[aria-label="Zoom"]', '1');
    await page.click('[data-placement-box="pl-page"]', { position: { x: 30, y: 30 } });
    await page.click('button:has-text("Edit content")');
    await page.waitForSelector('text=Editing content', { timeout: 10_000 });
    await settle(page);
    const el = async (sel: string) => (await (await componentFrames(page))[0]!.$(sel))!;
    const img0 = (await (await el('.hero img')).boundingBox())!;
    const h10 = (await (await el('.hero h1')).boundingBox())!;
    await (await el('.hero img')).click({ force: true });
    await page.waitForSelector('[data-testid="content-resize"]', { timeout: 10_000 });
    await page.click('[data-testid="content-mode"] button:has-text("Move")');
    expect(await page.$$('[data-testid="content-resize"] [data-content-handle]')).toHaveLength(0);
    const overrides = () => page.evaluate(() => (window as unknown as { __ve: { getDoc(): EditorDocument } }).__ve.getDoc().overrides);
    await dragBy(page, await centre(page, '[data-testid="content-move"]'), -300, 120);
    await page.waitForFunction(() => (window as unknown as { __ve: { getDoc(): { overrides: unknown[] } } }).__ve.getDoc().overrides.length === 1, undefined, { timeout: 10_000 });
    await settle(page);
    expect((await overrides())[0]).toMatchObject({ type: 'style', prop: 'translate', value: '-300px 120px' });
    const img1 = (await (await el('.hero img')).boundingBox())!;
    expect(img1.x - img0.x).toBeCloseTo(-300, 0);
    expect(img1.y - img0.y).toBeCloseTo(120, 0);
    // The headline beside it stays where it was.
    expect((await (await el('.hero h1')).boundingBox())!).toEqual(h10);
    // The box follows; a second move adds to the first, and Shift keeps it horizontal.
    await page.waitForTimeout(200);
    expect((await (await page.$('[data-testid="content-resize"]'))!.boundingBox())!.x).toBeCloseTo(img1.x, 0);
    await page.keyboard.down('Shift');
    await dragBy(page, await centre(page, '[data-testid="content-move"]'), 50, 10);
    await page.keyboard.up('Shift');
    await page.waitForFunction(() => (window as unknown as { __ve: { getDoc(): { overrides: Array<{ value?: string }> } } }).__ve.getDoc().overrides[0]?.value === '-250px 120px', undefined, { timeout: 10_000 });
    // Undo goes back one move; reset clears it.
    await page.click('button[aria-label="Undo"]');
    expect((await overrides())[0]).toMatchObject({ value: '-300px 120px' });
    await page.click('button:has-text("Reset size, scale and position")');
    expect(await overrides()).toHaveLength(0);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
});
