import { toast } from 'sonner';
import { api, ApiError, errorMessage } from '@/lib/api';
import { go, type Opener } from '@/stores/navigation';
import { isRequestTab, useTabs } from '@/stores/tabs';

const gone = (e: unknown) => e instanceof ApiError && e.status === 404;

const openPlace: Opener = async (place) => {
  const tabs = useTabs.getState();
  if (place.kind === 'tab') {
    if (!tabs.tabs.some((t) => t.id === place.tabId)) return false;
    tabs.activate(place.tabId);
    return true;
  }
  if (place.kind === 'flow') {
    const open = tabs.tabs.find((t) => t.kind === 'flow' && t.flowId === place.flowId);
    if (open) {
      tabs.activate(open.id);
      return true;
    }
    try {
      tabs.openFlow(await api('GET /flows/:id', { params: { id: place.flowId } }));
      return true;
    } catch (e) {
      if (gone(e)) return false;
      throw e;
    }
  }
  const open = tabs.tabs.find((t) => isRequestTab(t) && t.requestId === place.requestId);
  if (open) {
    tabs.activate(open.id);
    return true;
  }
  try {
    tabs.openRequest(await api('GET /requests/:id', { params: { id: place.requestId } }));
    return true;
  } catch (e) {
    if (gone(e)) return false;
    throw e;
  }
};

const move = (dir: -1 | 1) => go(dir, openPlace).catch((e) => toast.error(errorMessage(e)));
export const goBack = () => move(-1);
export const goForward = () => move(1);
