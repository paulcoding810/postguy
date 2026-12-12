import { create } from 'zustand';
import { isRequestTab, useTabs, type Tab } from './tabs';

export type Place = { kind: 'request'; requestId: string } | { kind: 'flow'; flowId: string; name: string } | { kind: 'tab'; tabId: string };

const LIMIT = 50;

export function placeOf(tab: Tab | undefined): Place | null {
  if (!tab) return null;
  if (!isRequestTab(tab)) return { kind: 'flow', flowId: tab.flowId, name: tab.name };
  return tab.requestId ? { kind: 'request', requestId: tab.requestId } : { kind: 'tab', tabId: tab.id };
}

export function samePlace(a: Place | null | undefined, b: Place | null | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'request') return a.requestId === (b as typeof a).requestId;
  if (a.kind === 'flow') return a.flowId === (b as typeof a).flowId;
  return a.tabId === (b as typeof a).tabId;
}

export interface History {
  places: Place[];
  index: number;
}

/** Adds a visit after the current one, dropping what was ahead of it, as a browser does. */
export function visit(h: History, place: Place): History {
  if (samePlace(h.places[h.index], place)) return h;
  const places = [...h.places.slice(0, h.index + 1), place].slice(-LIMIT);
  return { places, index: places.length - 1 };
}

interface NavState extends History {
  moving: boolean;
  set: (h: Partial<NavState>) => void;
}

export const useNavigation = create<NavState>()((set) => ({ places: [], index: -1, moving: false, set: (h) => set(h) }));

/** Opens a place; false when it is gone (deleted request or flow, closed unsaved tab). */
export type Opener = (place: Place) => Promise<boolean>;

/** Moves back (-1) or forward (+1) to the nearest place that still opens, forgetting the ones that don't. */
export async function step(h: History, dir: -1 | 1, open: Opener): Promise<History> {
  const places = [...h.places];
  let index = h.index;
  let at = index + dir;
  while (at >= 0 && at < places.length) {
    if (await open(places[at]!)) return { places, index: at };
    places.splice(at, 1);
    if (at < index) index--;
    if (dir === -1) at--;
  }
  return { places, index };
}

export async function go(dir: -1 | 1, open: Opener): Promise<void> {
  const nav = useNavigation.getState();
  if (nav.moving) return;
  nav.set({ moving: true });
  try {
    nav.set(await step(nav, dir, open));
  } finally {
    useNavigation.getState().set({ moving: false });
  }
}

useTabs.subscribe((s, prev) => {
  const tab = s.tabs.find((t) => t.id === s.activeId);
  const place = placeOf(tab);
  if (!place || (s.activeId === prev.activeId && samePlace(place, placeOf(prev.tabs.find((t) => t.id === prev.activeId))))) return;
  const nav = useNavigation.getState();
  if (nav.moving) return;
  const current = nav.places[nav.index];
  if (s.activeId === prev.activeId && current?.kind === 'tab' && current.tabId === s.activeId) {
    nav.set({ places: nav.places.map((p, i) => (i === nav.index ? place : p)) });
    return;
  }
  nav.set(visit(nav, place));
});

const first = placeOf(useTabs.getState().tabs.find((t) => t.id === useTabs.getState().activeId));
if (first) useNavigation.setState({ places: [first], index: 0 });
