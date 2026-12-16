import * as React from 'react';
import type { KeyValue, RequestDefinition } from '@postguy/shared';
import { toast } from 'sonner';
import { ResizableGroup, ResizableHandle, ResizablePanel } from '@/components/ui/resizable';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useTree } from '@/hooks/queries';
import { isRequestTab, useTabs, type RequestTab } from '@/stores/tabs';
import { useSendRequest } from './actions';
import { TemplateProvider } from '@/features/template/TemplateProvider';
import { inheritedAuthSource, chainTo } from '@/features/collections/treeUtils';
import { ResponsePanel } from '@/features/response/ResponsePanel';
import { ScriptEditor, useRequestScriptTypes, type LastResponse } from '@/components/ScriptEditor';
import { AuthEditor } from './AuthEditor';
import { BodyEditor } from './BodyEditor';
import { DocsTab, useOperation } from './DocsTab';
import { useExamples } from '@/features/response/Examples';
import { KeyValueEditor } from './KeyValueEditor';
import { SettingsEditor } from './SettingsEditor';
import { UrlBar } from './UrlBar';

function count(list: KeyValue[]) {
  const n = list.filter((i) => i.enabled && i.key).length;
  return n ? <span className="text-[11px] text-muted-foreground">{n}</span> : null;
}

export function RequestEditor({ tab }: { tab: RequestTab }) {
  const updateDraft = useTabs((s) => s.updateDraft);
  const send = useSendRequest();
  const tree = useTree();
  const set = <K extends keyof RequestDefinition>(key: K, value: RequestDefinition[K]) =>
    updateDraft(tab.id, (d) => ({ ...d, [key]: value }));
  const { draft } = tab;
  const breadcrumb = chainTo(tree.data, tab.collectionId).map((c) => c.name);
  const preTypes = useRequestScriptTypes(tab.collectionId, tab.requestId, 'pre', draft.name);
  const postTypes = useRequestScriptTypes(tab.collectionId, tab.requestId, 'post', draft.name);
  const operation = useOperation(tab.requestId);
  const examples = useExamples(tab.requestId);
  const hasDocs = !!operation.data?.operation || !!examples.data?.length;
  const dot = <span className="size-1.5 rounded-full bg-success" />;
  const nameFocused = React.useRef(false);
  const [section, setSection] = React.useState('params');
  const [added, setAdded] = React.useState<{ text: string; key: number } | null>(null);

  const addPostScript = (code: string, message: string) => {
    const current = useTabs.getState().tabs.find((t) => t.id === tab.id);
    const post = current && isRequestTab(current) ? current.draft.scripts.post : draft.scripts.post;
    const next = post.trim() ? `${post.replace(/\n*$/, '\n')}${code}` : code;
    updateDraft(tab.id, (d) => ({ ...d, scripts: { ...d.scripts, post: next } }));
    setSection('post');
    setAdded({ text: code, key: Date.now() });
    toast.success(message, { description: code.trim() });
  };
  const lastResponse = (): LastResponse | null => {
    const r = tab.response;
    if (!r || r.bodyEncoding !== 'utf8') return null;
    let body: unknown;
    try {
      body = JSON.parse(r.body);
    } catch {
      body = r.body;
    }
    return { status: r.status ?? undefined, contentType: r.contentType, body };
  };

  return (
    <TemplateProvider draft={draft} collectionId={tab.collectionId} requestId={tab.requestId}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex items-center gap-1 px-3 pt-2 text-xs text-muted-foreground">
          {breadcrumb.length ? breadcrumb.join(' / ') : <span className="italic">Unsaved request</span>}
          <span>/</span>
          <input
            aria-label="Request name"
            value={draft.name}
            onChange={(e) => set('name', e.target.value)}
            onFocus={(e) => {
              e.target.select();
              nameFocused.current = true;
            }}
            onMouseUp={(e) => {
              if (nameFocused.current) e.preventDefault();
              nameFocused.current = false;
            }}
            onBlur={() => (nameFocused.current = false)}
            className="min-w-24 flex-1 bg-transparent font-medium text-foreground outline-none"
          />
        </div>
        <UrlBar tab={tab} />
        <ResizableGroup id="request-response" orientation="vertical" className="min-h-0 flex-1">
          <ResizablePanel id="request" defaultSize="45%" minSize="15%">
            <Tabs value={section} onValueChange={setSection} className="flex h-full min-h-0 flex-col">
              <TabsList>
                <TabsTrigger value="params">Params {count([...draft.params, ...draft.pathParams])}</TabsTrigger>
                <TabsTrigger value="headers">Headers {count(draft.headers)}</TabsTrigger>
                <TabsTrigger value="auth">
                  Auth {draft.auth.type !== 'inherit' && draft.auth.type !== 'none' && <span className="size-1.5 rounded-full bg-success" />}
                </TabsTrigger>
                <TabsTrigger value="body">
                  Body {draft.body.mode !== 'none' && <span className="size-1.5 rounded-full bg-success" />}
                </TabsTrigger>
                <TabsTrigger value="pre">Pre-request {draft.scripts.pre.trim() && dot}</TabsTrigger>
                <TabsTrigger value="post">Post-response {draft.scripts.post.trim() && dot}</TabsTrigger>
                <TabsTrigger value="docs">Docs {hasDocs && dot}</TabsTrigger>
                <TabsTrigger value="settings">Settings</TabsTrigger>
              </TabsList>
              <TabsContent value="params" className="overflow-auto">
                <div className="px-3 pt-3 pb-1 text-[11px] font-semibold text-muted-foreground uppercase">Query params</div>
                <KeyValueEditor label="Query param" items={draft.params} onChange={(v) => set('params', v)} />
                {draft.pathParams.length > 0 && (
                  <>
                    <div className="px-3 pt-4 pb-1 text-[11px] font-semibold text-muted-foreground uppercase">Path variables</div>
                    <KeyValueEditor
                      label="Path variable"
                      fixedKeys
                      showDescription
                      items={draft.pathParams}
                      onChange={(v) => set('pathParams', v)}
                    />
                  </>
                )}
              </TabsContent>
              <TabsContent value="headers" className="overflow-auto">
                <KeyValueEditor label="Header" items={draft.headers} onChange={(v) => set('headers', v)} />
              </TabsContent>
              <TabsContent value="auth" className="overflow-auto">
                <AuthEditor
                  auth={draft.auth}
                  onChange={(v) => set('auth', v)}
                  inheritedFrom={inheritedAuthSource(tree.data, tab.collectionId)}
                  tokenContext={{ collectionId: tab.collectionId, requestId: tab.requestId }}
                />
              </TabsContent>
              <TabsContent value="body">
                <BodyEditor
                  body={draft.body}
                  onChange={(v) => set('body', v)}
                  editorPath={`body-${tab.id}.json`}
                  graphql={{
                    draft: () => {
                      const t = useTabs.getState().tabs.find((x) => x.id === tab.id);
                      return t && isRequestTab(t) ? t.draft : draft;
                    },
                    collectionId: tab.collectionId,
                    requestId: tab.requestId,
                  }}
                />
              </TabsContent>
              <TabsContent value="pre">
                <ScriptEditor
                  phase="pre"
                  value={draft.scripts.pre}
                  onChange={(v) => set('scripts', { ...draft.scripts, pre: v })}
                  types={preTypes}
                  path={`file:///pre-${tab.id}.js`}
                />
              </TabsContent>
              <TabsContent value="post">
                <ScriptEditor
                  phase="post"
                  value={draft.scripts.post}
                  onChange={(v) => set('scripts', { ...draft.scripts, post: v })}
                  types={postTypes}
                  path={`file:///post-${tab.id}.js`}
                  lastResponse={lastResponse}
                  highlight={added}
                />
              </TabsContent>
              <TabsContent value="docs" className="overflow-auto">
                <DocsTab requestId={tab.requestId} />
              </TabsContent>
              <TabsContent value="settings" className="overflow-auto">
                <SettingsEditor settings={draft.settings} onChange={(v) => set('settings', v)} />
              </TabsContent>
            </Tabs>
          </ResizablePanel>
          <ResizableHandle orientation="vertical" />
          <ResizablePanel id="response" defaultSize="55%" minSize="15%">
            <ResponsePanel
              response={tab.response}
              sending={tab.sending}
              requestId={tab.requestId}
              requestName={tab.requestId ? (tab.saved?.name ?? tab.draft.name) : null}
              hasCollection={!!tab.collectionId}
              onAddScript={addPostScript}
              graphql={(tab.sentDraft ?? draft).body.mode === 'graphql'}
              exampleRequest={() => {
                const d = useTabs.getState().tabs.find((t) => t.id === tab.id);
                const cur = (d && isRequestTab(d) ? (d.sentDraft ?? d.draft) : null) ?? draft;
                return { method: cur.method, url: cur.url, params: cur.params, headers: cur.headers, body: cur.body };
              }}
              onUseRequest={(r, name) => {
                const previous = draft;
                updateDraft(tab.id, (d) => ({ ...d, method: r.method as RequestDefinition['method'], url: r.url, params: r.params, headers: r.headers, body: r.body }));
                toast.success(`Filled from example “${name}”`, { action: { label: 'Undo', onClick: () => updateDraft(tab.id, () => previous) } });
              }}
              onResend={() => {
                const latest = useTabs.getState().tabs.find((t) => t.id === tab.id);
                if (isRequestTab(latest)) void send(latest);
              }}
            />
          </ResizablePanel>
        </ResizableGroup>
      </div>
    </TemplateProvider>
  );
}
