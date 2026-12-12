import { beforeEach, describe, expect, it } from 'vitest';
import type { SavedRequest } from '@postguy/shared';
import { go, step, useNavigation, visit, type History, type Place } from './navigation';
import { blankRequest, useTabs } from './tabs';

const req = (id: string): Place => ({ kind: 'request', requestId: id });
const saved = (id: string): SavedRequest => ({ ...blankRequest(id), id, collectionId: 'c', sortOrder: 0, createdAt: 0, updatedAt: 0 }) as unknown as SavedRequest;

describe('navigation history', () => {
  it('adds visits like a browser: going somewhere new drops what was ahead', () => {
    let h: History = { places: [], index: -1 };
    for (const id of ['a', 'b', 'c']) h = visit(h, req(id));
    expect(visit(h, req('c'))).toBe(h);
    h = { ...h, index: 0 };
    h = visit(h, req('d'));
    expect(h).toEqual({ places: [req('a'), req('d')], index: 1 });
  });

  it('skips and forgets places that no longer open, in both directions', async () => {
    const h: History = { places: [req('a'), req('gone'), req('b'), req('gone2'), req('c')], index: 2 };
    const open = async (p: Place) => p.kind === 'request' && !p.requestId.startsWith('gone');
    expect(await step(h, -1, open)).toEqual({ places: [req('a'), req('b'), req('gone2'), req('c')], index: 0 });
    expect(await step(h, 1, open)).toEqual({ places: [req('a'), req('gone'), req('b'), req('c')], index: 3 });
    expect(await step({ places: [req('gone'), req('b')], index: 1 }, -1, open)).toEqual({ places: [req('b')], index: 0 });
  });
});

describe('recording where you go', () => {
  beforeEach(() => {
    useTabs.setState({ tabs: [], activeId: null });
    useNavigation.setState({ places: [], index: -1, moving: false });
  });

  it('records requests opened in the preview tab, so Back returns to one it replaced', async () => {
    const tabs = useTabs.getState();
    tabs.openRequest(saved('a'));
    tabs.openRequest(saved('b'));
    expect(useTabs.getState().tabs).toHaveLength(1);
    expect(useNavigation.getState()).toMatchObject({ places: [req('a'), req('b')], index: 1 });

    const opened: Place[] = [];
    await go(-1, async (p) => {
      opened.push(p);
      if (p.kind === 'request') useTabs.getState().openRequest(saved(p.requestId));
      return true;
    });
    expect(opened).toEqual([req('a')]);
    expect(useNavigation.getState()).toMatchObject({ places: [req('a'), req('b')], index: 0 });
  });

  it('turns an unsaved tab into its request once saved, instead of adding a second stop', () => {
    const id = useTabs.getState().newRequest();
    expect(useNavigation.getState().places).toEqual([{ kind: 'tab', tabId: id }]);
    useTabs.getState().markSaved(id, saved('new'));
    expect(useNavigation.getState()).toMatchObject({ places: [req('new')], index: 0 });
  });
});
