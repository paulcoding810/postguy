import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import GraphqlWorker from 'monaco-graphql/esm/graphql.worker.js?worker';
import { initializeMode } from 'monaco-graphql/esm/initialize.js';
import { jsonProblems } from './jsonLint';
import { openExternal } from './openExternal';

self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    if (label === 'json') return new JsonWorker();
    if (label === 'typescript' || label === 'javascript') return new TsWorker();
    if (label === 'graphql') return new GraphqlWorker();
    return new EditorWorker();
  },
};

monaco.editor.defineTheme('postguy-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: { 'editor.background': '#1b1b1f', 'editorGutter.background': '#1b1b1f', 'editor.lineHighlightBackground': '#ffffff08' },
});
monaco.editor.defineTheme('postguy-light', {
  base: 'vs',
  inherit: true,
  rules: [],
  colors: { 'editor.background': '#ffffff', 'editor.lineHighlightBackground': '#00000006' },
});

monaco.typescript.javascriptDefaults.setCompilerOptions({
  target: monaco.typescript.ScriptTarget.ES2020,
  lib: ['es2020'],
  allowNonTsExtensions: true,
  checkJs: true,
  noLib: false,
});
monaco.typescript.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false, diagnosticCodesToIgnore: [1108, 2304] });
monaco.typescript.javascriptDefaults.setEagerModelSync(true);

monaco.json.jsonDefaults.setDiagnosticsOptions({ validate: false });

const JSON_OWNER = 'postguy-json';
function lintJson(model: monaco.editor.ITextModel) {
  if (model.isDisposed()) return;
  const problems = model.getLanguageId() === 'json' ? jsonProblems(model.getValue()) : [];
  monaco.editor.setModelMarkers(
    model,
    JSON_OWNER,
    problems.map((p) => {
      const start = model.getPositionAt(p.offset);
      const end = model.getPositionAt(p.offset + p.length);
      return { severity: monaco.MarkerSeverity.Error, message: p.message, startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column };
    }),
  );
}
monaco.editor.onDidCreateModel((model) => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const later = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => lintJson(model), 250);
  };
  lintJson(model);
  model.onDidChangeContent(later);
  model.onDidChangeLanguage(() => lintJson(model));
  model.onWillDispose(() => timer && clearTimeout(timer));
});

let skipLinksUntil = 0;
/** Keeps Monaco from opening a link under the pointer, for a ⌘-click that opened the variable popup instead. */
export function skipNextLinkOpen() {
  skipLinksUntil = Date.now() + 1000;
}

monaco.editor.registerLinkOpener({
  open(uri) {
    if (Date.now() < skipLinksUntil) {
      skipLinksUntil = 0;
      return true;
    }
    if (!['http', 'https', 'mailto'].includes(uri.scheme)) return false;
    void openExternal(uri.toString(true));
    return true;
  },
});

/** GraphQL completion, hover and validation; each query editor gets its schema with `setGraphqlSchema`. */
const graphqlApi = initializeMode();
const graphqlSchemas = new Map<string, unknown>();

/** Gives the query editor at `uri` a schema (an introspection result), or takes it away. */
export function setGraphqlSchema(uri: string, introspection: unknown | null) {
  if (introspection) graphqlSchemas.set(uri, introspection);
  else graphqlSchemas.delete(uri);
  graphqlApi.setSchemaConfig(
    [...graphqlSchemas].map(([fileUri, schema]) => ({ uri: `${fileUri}#schema`, fileMatch: [fileUri], introspectionJSON: schema as never })),
  );
}

loader.config({ monaco });

export { monaco };
