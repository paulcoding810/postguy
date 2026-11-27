import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  FilePlusIcon,
  FolderIcon,
  FolderInputIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  HistoryIcon,
  LibraryIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlayIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  Trash2Icon,
  WorkflowIcon,
} from 'lucide-react';
import { usePendingSteps } from '@/features/flows/pending';
import * as React from 'react';
import { toast } from 'sonner';
import type { CollectionTreeNode } from '@postguy/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/menu';
import { confirm, prompt } from '@/components/dialogs';
import { EmptyState } from '@/components/ui/misc';
import { useMoveDialog } from './MoveDialog';
import { orderPatches, reorderIds, type Place } from './reorder';
import { keys } from '@/hooks/queries';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/utils';
import { isRequestTab, useTabs } from '@/stores/tabs';
import { useCollectionSettings } from './CollectionSettings';
import { useSpecDetail } from '@/features/openapi/ApiSpecList';
import { useUi } from '@/stores/ui';
import { downloadJson, downloadText } from './transfer';

const EXPANDED_KEY = 'postguy.tree.expanded';

function loadExpanded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}

type DragItem = { kind: 'request' | 'collection'; id: string };

export function useTreeActions() {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: keys.tree });
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await refresh();
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  return {
    newCollection: () =>
      run(async () => {
        const name = await prompt({ title: 'New collection', initial: 'My Collection', confirmLabel: 'Create' });
        if (name) await api('POST /collections', { body: { name, parentId: null } });
      }),
    newFolder: (parentId: string) =>
      run(async () => {
        const name = await prompt({ title: 'New folder', initial: 'New Folder', confirmLabel: 'Create' });
        if (name) await api('POST /collections', { body: { name, parentId } });
      }),
    newRequest: (collectionId: string) =>
      run(async () => {
        const saved = await api('POST /requests', {
          body: { collectionId, name: 'New Request', method: 'GET', url: '' },
        });
        useTabs.getState().openRequest(saved, { pin: true });
      }),
    renameCollection: (node: CollectionTreeNode) =>
      run(async () => {
        const name = await prompt({ title: 'Rename', initial: node.name });
        if (name) await api('PATCH /collections/:id', { params: { id: node.id }, body: { name } });
      }),
    deleteCollection: (node: CollectionTreeNode) =>
      run(async () => {
        const ok = await confirm({
          title: `Delete "${node.name}"?`,
          description: 'All folders, requests and response history inside it are deleted.',
          destructive: true,
          confirmLabel: 'Delete',
        });
        if (!ok) return;
        const ids = collectRequestIds(node);
        await api('DELETE /collections/:id', { params: { id: node.id } });
        ids.forEach((id) => useTabs.getState().onRequestDeleted(id));
      }),
    exportCollection: (node: CollectionTreeNode) =>
      run(async () => {
        const data = await api('GET /collections/:id/export', { params: { id: node.id } });
        await downloadJson(`${node.name}.postguy.json`, data);
      }),
    exportOpenApi: (node: CollectionTreeNode, format: 'json' | 'yaml') =>
      run(async () => {
        const data: unknown = await api('GET /collections/:id/export/openapi', { params: { id: node.id }, query: { format } });
        const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
        await downloadText(`${node.name}.openapi.${format}`, text, format === 'json' ? 'application/json' : 'application/yaml');
      }),
    flowFromFolder: (node: CollectionTreeNode) =>
      run(async () => {
        const requests = collectRequests(node);
        if (!requests.length) {
          toast.message('This folder has no requests yet');
          return;
        }
        const flows = await api('GET /flows');
        const runner = flows
          .filter((f) => f.collectionId === node.id && (f.settings.runsCollection || f.name === node.name))
          .sort((a, b) => Number(!!b.settings.runsCollection) - Number(!!a.settings.runsCollection) || b.updatedAt - a.updatedAt)[0];
        const flow = runner ?? (await api('POST /flows', { body: { name: node.name, collectionId: node.id } }));
        if (!runner || !runner.settings.runsCollection)
          await api('PATCH /flows/:id', { params: { id: flow.id }, body: { settings: { runsCollection: true, ...(!runner && { stopOnError: false }) } } });
        const present = runner ? new Set((await api('GET /flows/:id', { params: { id: flow.id } })).steps.map((st) => st.requestId)) : new Set<string | null>();
        const missing = requests.filter((r) => !present.has(r.id));
        usePendingSteps.getState().queue(flow.id, missing.map((r) => ({ kind: 'request' as const, requestId: r.id, name: r.name })), { run: true });
        await qc.invalidateQueries({ queryKey: ['flows'] });
        useTabs.getState().openFlow(flow);
        if (runner && missing.length) toast.message(`Added ${missing.length} new request${missing.length > 1 ? 's' : ''} from "${node.name}"`);
      }),
    renameRequest: (id: string, current: string) =>
      run(async () => {
        const name = await prompt({ title: 'Rename request', initial: current });
        if (!name) return;
        await api('PATCH /requests/:id', { params: { id }, body: { name } });
        useTabs.getState().onRequestRenamed(id, name);
      }),
    duplicateRequest: (id: string) =>
      run(async () => {
        const saved = await api('POST /requests/:id/duplicate', { params: { id }, body: {} });
        useTabs.getState().openRequest(saved, { pin: true });
      }),
    deleteRequest: (id: string, name: string) =>
      run(async () => {
        if (!(await confirm({ title: `Delete "${name}"?`, destructive: true, confirmLabel: 'Delete' }))) return;
        await api('DELETE /requests/:id', { params: { id } });
        useTabs.getState().onRequestDeleted(id);
      }),
    move: (item: DragItem, targetCollectionId: string) =>
      run(async () => {
        if (item.kind === 'request') {
          await api('PATCH /requests/:id', { params: { id: item.id }, body: { collectionId: targetCollectionId } });
          useTabs.getState().onRequestMoved(item.id, targetCollectionId);
        } else if (item.id !== targetCollectionId) {
          await api('PATCH /collections/:id', { params: { id: item.id }, body: { parentId: targetCollectionId } });
        }
      }),
    /** Puts a folder or collection before or after a sibling, moving it under that sibling's parent if needed. */
    placeFolder: (id: string, siblings: CollectionTreeNode[], parentId: string | null, targetId: string, place: Place) =>
      run(async () => {
        if (id === targetId) return;
        const moved = !siblings.some((c) => c.id === id);
        const ordered = reorderIds(siblings.map((c) => c.id), id, targetId, place);
        for (const p of orderPatches(ordered, siblings, moved ? id : undefined))
          await api('PATCH /collections/:id', { params: { id: p.id }, body: { sortOrder: p.sortOrder, ...(p.id === id && moved && { parentId }) } });
      }),
    placeRequest: (requestId: string, folder: CollectionTreeNode, targetId: string, place: Place) =>
      run(async () => {
        const moved = !folder.requests.some((r) => r.id === requestId);
        const ordered = reorderIds(folder.requests.map((r) => r.id), requestId, targetId, place);
        for (const p of orderPatches(ordered, folder.requests, moved ? requestId : undefined))
          await api('PATCH /requests/:id', { params: { id: p.id }, body: { sortOrder: p.sortOrder, ...(p.id === requestId && moved && { collectionId: folder.id }) } });
        if (moved) useTabs.getState().onRequestMoved(requestId, folder.id);
      }),
  };
}

/** Requests in the order the sidebar shows them: sub-folders first, then the folder's own. */
function collectRequests(node: CollectionTreeNode): CollectionTreeNode['requests'] {
  return [...node.children.flatMap(collectRequests), ...node.requests];
}

function collectRequestIds(node: CollectionTreeNode): string[] {
  return [...node.requests.map((r) => r.id), ...node.children.flatMap(collectRequestIds)];
}

function matches(node: CollectionTreeNode, q: string): boolean {
  if (!q) return true;
  if (node.name.toLowerCase().includes(q)) return true;
  if (node.requests.some((r) => r.name.toLowerCase().includes(q) || r.url.toLowerCase().includes(q))) return true;
  return node.children.some((c) => matches(c, q));
}

export function CollectionTree({ tree, filter }: { tree: CollectionTreeNode[]; filter: string }) {
  const [expanded, setExpanded] = React.useState(loadExpanded);
  const actions = useTreeActions();
  const q = filter.trim().toLowerCase();

  const toggle = (id: string, open?: boolean) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (open ?? !next.has(id)) next.add(id);
      else next.delete(id);
      try {
        localStorage.setItem(EXPANDED_KEY, JSON.stringify([...next]));
      } catch {
        /* storage unavailable */
      }
      return next;
    });

  const [topDrop, setTopDrop] = React.useState(false);
  const shown = tree.filter((n) => matches(n, q));
  if (q && !shown.length)
    return (
      <EmptyState icon={<SearchIcon className="size-6" />} title="No matches">
        No collection, folder or request matches "{filter.trim()}".
      </EmptyState>
    );

  return (
    <div className="py-1" role="tree">
      {shown.map((n) => (
        <FolderNode key={n.id} node={n} siblings={tree} parentId={null} depth={0} expanded={expanded} toggle={toggle} actions={actions} q={q} />
      ))}
      <div
        aria-label="Drop here to make it a top-level collection"
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('application/x-postguy-folder')) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          setTopDrop(true);
        }}
        onDragLeave={() => setTopDrop(false)}
        onDrop={(e) => {
          setTopDrop(false);
          const id = e.dataTransfer.getData('application/x-postguy-folder');
          if (!id || !tree.length) return;
          e.preventDefault();
          void actions.placeFolder(id, tree, null, tree[tree.length - 1]!.id, 'after');
        }}
        className={cn('mx-2 mt-1 flex h-10 items-center justify-center rounded-md text-[11px] text-muted-foreground', topDrop && 'border border-dashed border-primary bg-primary/10 text-primary')}
      >
        {topDrop && 'Drop to make it a top-level collection'}
      </div>
    </div>
  );
}

/** Where a drop on a folder row lands: next to it (top or bottom edge, folders only) or inside it. */
type FolderDrop = Place | 'into';

function FolderNode({
  node,
  siblings,
  parentId,
  depth,
  expanded,
  toggle,
  actions,
  q,
}: {
  node: CollectionTreeNode;
  siblings: CollectionTreeNode[];
  parentId: string | null;
  depth: number;
  expanded: Set<string>;
  toggle: (id: string, open?: boolean) => void;
  actions: ReturnType<typeof useTreeActions>;
  q: string;
}) {
  const isOpen = q ? true : expanded.has(node.id);
  const [drop, setDrop] = React.useState<FolderDrop | null>(null);
  const openSettings = useCollectionSettings((s) => s.open);
  const Icon = node.kind === 'collection' ? LibraryIcon : isOpen ? FolderOpenIcon : FolderIcon;

  const menuItems = (Item: typeof ContextMenuItem, Sep: typeof ContextMenuSeparator) => (
    <>
      <Item onSelect={() => actions.newRequest(node.id)}>
        <FilePlusIcon /> New request
      </Item>
      <Item onSelect={() => actions.newFolder(node.id)}>
        <FolderPlusIcon /> New folder
      </Item>
      <Item onSelect={() => actions.flowFromFolder(node)}>
        <PlayIcon /> Run {node.kind === 'collection' ? 'collection' : 'folder'}
      </Item>
      {node.openapiSpecId && (
        <Item
          onSelect={() => {
            useUi.getState().setSidebar('apis');
            useSpecDetail.getState().open(node.openapiSpecId!, 'sync');
          }}
        >
          <RefreshCwIcon /> Update from spec…
        </Item>
      )}
      <Sep />
      <Item onSelect={() => openSettings(node.id)}>
        <SettingsIcon /> Settings, auth & variables
      </Item>
      <Item onSelect={() => actions.renameCollection(node)}>
        <PencilIcon /> Rename
      </Item>
      <Item onSelect={() => useMoveDialog.getState().open({ kind: 'collection', id: node.id, name: node.name, parentId: node.parentId })}>
        <FolderInputIcon /> Move to…
      </Item>
      <Item onSelect={() => openSettings(node.id, 'history', node.kind === 'folder' ? node.id : null)}>
        <HistoryIcon /> {node.kind === 'folder' ? 'Show history' : 'Change history'}
      </Item>
      {node.kind === 'collection' && (
        <>
          <Item onSelect={() => actions.exportCollection(node)}>
            <DownloadIcon /> Export collection
          </Item>
          <Item onSelect={() => actions.exportOpenApi(node, 'yaml')}>
            <DownloadIcon /> Export as OpenAPI (YAML)
          </Item>
          <Item onSelect={() => actions.exportOpenApi(node, 'json')}>
            <DownloadIcon /> Export as OpenAPI (JSON)
          </Item>
        </>
      )}
      <Sep />
      <Item variant="destructive" onSelect={() => actions.deleteCollection(node)}>
        <Trash2Icon /> Delete
      </Item>
    </>
  );

  return (
    <div role="treeitem" aria-expanded={isOpen}>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            draggable
            onDragStart={(e) => {
              e.stopPropagation();
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('application/x-postguy', JSON.stringify({ kind: 'collection', id: node.id }));
              e.dataTransfer.setData('application/x-postguy-folder', node.id);
            }}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes('application/x-postguy')) return;
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = 'move';
              const box = e.currentTarget.getBoundingClientRect();
              const y = (e.clientY - box.top) / box.height;
              const folder = e.dataTransfer.types.includes('application/x-postguy-folder');
              // An open folder's bottom edge borders its own contents, so a drop there goes inside.
              const below = folder && y > 0.7 && !(isOpen && (node.children.length || node.requests.length));
              setDrop(folder && y < 0.3 ? 'before' : below ? 'after' : 'into');
            }}
            onDragLeave={() => setDrop(null)}
            onDrop={(e) => {
              const where = drop;
              setDrop(null);
              const raw = e.dataTransfer.getData('application/x-postguy');
              if (!raw || !where) return;
              e.preventDefault();
              e.stopPropagation();
              const item = JSON.parse(raw) as DragItem;
              if (item.kind === 'collection' && where !== 'into') return void actions.placeFolder(item.id, siblings, parentId, node.id, where);
              if (item.id === node.id) return;
              void actions.move(item, node.id);
              toggle(node.id, true);
            }}
            onClick={() => toggle(node.id)}
            style={{ paddingLeft: 6 + depth * 12 }}
            className={cn(
              'group relative flex h-7 cursor-pointer items-center gap-1 pr-1 text-[13px] select-none hover:bg-accent',
              drop === 'into' && 'bg-primary/15 ring-1 ring-primary ring-inset',
            )}
          >
            {(drop === 'before' || drop === 'after') && (
              <span className={cn('pointer-events-none absolute inset-x-0 h-0.5 bg-primary', drop === 'before' ? 'top-0' : 'bottom-0')} />
            )}
            <ChevronRightIcon className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-90')} />
            <Icon className={cn('size-3.5 shrink-0', node.kind === 'collection' ? 'text-primary' : 'text-muted-foreground')} />
            <span className={cn('truncate', node.kind === 'collection' && 'font-medium')}>{node.name}</span>
            {node.openapiSpecId && <span className="rounded bg-info/15 px-1 text-[10px] text-info">API</span>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
                <Button variant="ghost" size="icon-xs" className="ml-auto opacity-0 group-hover:opacity-100" aria-label="Folder actions">
                  <MoreHorizontalIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" onClick={(e) => e.stopPropagation()}>
                {menuItems(DropdownMenuItem as typeof ContextMenuItem, DropdownMenuSeparator as typeof ContextMenuSeparator)}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>{menuItems(ContextMenuItem, ContextMenuSeparator)}</ContextMenuContent>
      </ContextMenu>
      {isOpen && (
        <div role="group">
          {node.children
            .filter((c) => matches(c, q))
            .map((c) => (
              <FolderNode key={c.id} node={c} siblings={node.children} parentId={node.id} depth={depth + 1} expanded={expanded} toggle={toggle} actions={actions} q={q} />
            ))}
          {node.requests
            .filter((r) => !q || r.name.toLowerCase().includes(q) || r.url.toLowerCase().includes(q) || node.name.toLowerCase().includes(q))
            .map((r) => (
              <RequestRow key={r.id} request={r} folder={node} depth={depth + 1} actions={actions} />
            ))}
          {node.children.length === 0 && node.requests.length === 0 && (
            <div style={{ paddingLeft: 54 + depth * 12 }} className="py-1 text-xs text-muted-foreground">
              Empty.{' '}
              <button type="button" className="text-primary hover:underline" onClick={() => actions.newRequest(node.id)}>
                Add a request
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RequestRow({
  request,
  folder,
  depth,
  actions,
}: {
  request: CollectionTreeNode['requests'][number];
  folder: CollectionTreeNode;
  depth: number;
  actions: ReturnType<typeof useTreeActions>;
}) {
  const active = useTabs((s) => {
    const t = s.tabs.find((x) => x.id === s.activeId);
    return isRequestTab(t) && t.requestId === request.id;
  });
  const [dropAt, setDropAt] = React.useState<Place | null>(null);
  const index = folder.requests.findIndex((r) => r.id === request.id);
  const open = async (pin: boolean) => {
    try {
      const saved = await api('GET /requests/:id', { params: { id: request.id } });
      useTabs.getState().openRequest(saved, { pin });
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="treeitem"
          draggable
          onDragStart={(e) => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('application/x-postguy', JSON.stringify({ kind: 'request', id: request.id }));
            e.dataTransfer.setData('application/x-postguy-request', request.id);
          }}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes('application/x-postguy-request')) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = 'move';
            const box = e.currentTarget.getBoundingClientRect();
            setDropAt(e.clientY < box.top + box.height / 2 ? 'before' : 'after');
          }}
          onDragLeave={() => setDropAt(null)}
          onDrop={(e) => {
            const id = e.dataTransfer.getData('application/x-postguy-request');
            const place = dropAt;
            setDropAt(null);
            if (!id || !place) return;
            e.preventDefault();
            e.stopPropagation();
            void actions.placeRequest(id, folder, request.id, place);
          }}
          onClick={() => open(false)}
          onDoubleClick={() => open(true)}
          // Same indent as a folder at this depth: the method takes the place of its chevron and icon, so names line up.
          style={{ paddingLeft: 6 + depth * 12 }}
          className={cn('group relative flex h-7 cursor-pointer items-center gap-1 pr-1 text-[13px] select-none hover:bg-accent', active && 'bg-accent')}
        >
          {dropAt && <span className={cn('pointer-events-none absolute inset-x-0 h-0.5 bg-primary', dropAt === 'before' ? 'top-0' : 'bottom-0')} />}
          <span className={cn('w-8 shrink-0 text-right font-mono text-[10px] font-bold', `method-${request.method}`)}>
            {request.method === 'DELETE' ? 'DEL' : request.method === 'OPTIONS' ? 'OPT' : request.method}
          </span>
          <span className="truncate">{request.name}</span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => open(true)}>Open in tab</ContextMenuItem>
        <ContextMenuItem onSelect={() => useMoveDialog.getState().open({ kind: 'request', id: request.id, name: request.name, parentId: folder.id })}>
          <FolderInputIcon /> Move to…
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => useCollectionSettings.getState().open(folder.id, 'history', request.id)}>
          <HistoryIcon /> Show history
        </ContextMenuItem>
        <ContextMenuItem disabled={index <= 0} onSelect={() => actions.placeRequest(request.id, folder, folder.requests[index - 1]!.id, 'before')}>
          <ArrowUpIcon /> Move up
        </ContextMenuItem>
        <ContextMenuItem disabled={index >= folder.requests.length - 1} onSelect={() => actions.placeRequest(request.id, folder, folder.requests[index + 1]!.id, 'after')}>
          <ArrowDownIcon /> Move down
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => actions.renameRequest(request.id, request.name)}>
          <PencilIcon /> Rename
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => actions.duplicateRequest(request.id)}>
          <CopyIcon /> Duplicate
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onSelect={() => actions.deleteRequest(request.id, request.name)}>
          <Trash2Icon /> Delete
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
