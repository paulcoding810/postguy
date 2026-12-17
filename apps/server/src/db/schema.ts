import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type {
  Auth,
  Body,
  CollectionKind,
  EnvironmentKind,
  ExampleRequest,
  ExecutionStatus,
  ExecutionStep,
  FlowHandle,
  FlowSettings,
  FlowStepKind,
  StepLog,
  StepOverrides,
  StepResponse,
  StepStatus,
  ValidationResult,
  HttpMethod,
  JsonSchema,
  KeyValue,
  OpenApiSourceType,
  PathEntry,
  RequestSettings,
  ScriptRun,
  Timing,
  VariableScope,
} from '@postguy/shared';

const id = () => text('id').primaryKey();
const createdAt = () => integer('created_at').notNull().default(sql`(unixepoch() * 1000)`);
const updatedAt = () => integer('updated_at').notNull().default(sql`(unixepoch() * 1000)`);
const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>();

export const collections = sqliteTable(
  'collections',
  {
    id: id(),
    parentId: text('parent_id').references((): AnySQLiteColumn => collections.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<CollectionKind>().notNull(),
    name: text('name').notNull(),
    description: text('description'),
    auth: json<Auth>('auth_json').notNull().default({ type: 'none' }),
    sortOrder: integer('sort_order').notNull().default(0),
    openapiSpecId: text('openapi_spec_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('collections_parent_idx').on(t.parentId, t.sortOrder)],
);

export const requests = sqliteTable(
  'requests',
  {
    id: id(),
    collectionId: text('collection_id')
      .notNull()
      .references(() => collections.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    method: text('method').$type<HttpMethod>().notNull(),
    url: text('url').notNull().default(''),
    params: json<KeyValue[]>('params_json').notNull().default([]),
    pathParams: json<KeyValue[]>('path_params_json').notNull().default([]),
    headers: json<KeyValue[]>('headers_json').notNull().default([]),
    auth: json<Auth>('auth_json').notNull().default({ type: 'inherit' }),
    body: json<Body>('body_json').notNull().default({ mode: 'none' }),
    settings: json<RequestSettings>('settings_json').notNull().default({}),
    openapiOperationId: text('openapi_operation_id'),
    openapiFingerprint: text('openapi_fingerprint'),
    latestSuccessSnapshotId: text('latest_success_snapshot_id'),
    pinnedSnapshotId: text('pinned_snapshot_id'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('requests_collection_idx').on(t.collectionId, t.sortOrder),
    index('requests_operation_idx').on(t.openapiOperationId),
  ],
);

export const environments = sqliteTable('environments', {
  id: id(),
  kind: text('kind').$type<EnvironmentKind>().notNull(),
  name: text('name').notNull(),
  isActive: integer('is_active', { mode: 'boolean' }).notNull().default(false),
  sortOrder: integer('sort_order').notNull().default(0),
  /** Claude (MCP) may not use this environment at all. */
  mcpBlocked: integer('mcp_blocked', { mode: 'boolean' }).notNull().default(false),
  /** Claude (MCP) may read this environment's secret values. */
  mcpRevealSecrets: integer('mcp_reveal_secrets', { mode: 'boolean' }).notNull().default(false),
  createdAt: createdAt(),
});

export const variables = sqliteTable(
  'variables',
  {
    id: id(),
    scope: text('scope').$type<VariableScope>().notNull(),
    ownerId: text('owner_id').notNull(),
    key: text('key').notNull(),
    value: text('value').notNull().default(''),
    isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('variables_owner_key_uq').on(t.scope, t.ownerId, t.key)],
);

export const requestHistory = sqliteTable(
  'request_history',
  {
    id: id(),
    requestId: text('request_id').references(() => requests.id, { onDelete: 'set null' }),
    environmentId: text('environment_id').references(() => environments.id, { onDelete: 'set null' }),
    method: text('method').notNull(),
    url: text('url').notNull(),
    request: json<{ headers: Record<string, string>; body: string | null }>('request_json').notNull(),
    /** The saved request's definition as sent, templates unfilled, so an example can keep the request that produced it. */
    definition: json<ExampleRequest>('definition_json'),
    status: integer('status'),
    statusText: text('status_text'),
    responseHeaders: json<Record<string, string>>('response_headers_json').notNull().default({}),
    responseBody: text('response_body'),
    truncated: integer('truncated', { mode: 'boolean' }).notNull().default(false),
    bodySize: integer('body_size').notNull().default(0),
    contentType: text('content_type'),
    timing: json<Timing>('timing_json').notNull(),
    error: text('error'),
    /** Who sent it: null for the app, 'mcp' for Claude. */
    source: text('source').$type<'mcp' | 'script'>(),
    createdAt: createdAt(),
  },
  (t) => [
    index('history_request_idx').on(t.requestId, t.createdAt),
    index('history_created_idx').on(t.createdAt),
  ],
);

export const openapiSpecs = sqliteTable('openapi_specs', {
  id: id(),
  collectionId: text('collection_id')
    .notNull()
    .unique()
    .references(() => collections.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  sourceType: text('source_type').$type<OpenApiSourceType>().notNull(),
  sourceUrl: text('source_url'),
  currentVersionId: text('current_version_id'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const openapiVersions = sqliteTable(
  'openapi_versions',
  {
    id: id(),
    specId: text('spec_id')
      .notNull()
      .references(() => openapiSpecs.id, { onDelete: 'cascade' }),
    label: text('label').notNull(),
    rawText: text('raw_text').notNull(),
    model: text('model_json', { mode: 'json' }).notNull(),
    hash: text('hash').notNull(),
    importedAt: integer('imported_at').notNull(),
  },
  (t) => [index('openapi_versions_spec_idx').on(t.specId, t.importedAt)],
);

export const responseSchemas = sqliteTable('response_schemas', {
  id: id(),
  hash: text('hash').notNull().unique(),
  schema: json<JsonSchema>('schema_json').notNull(),
  firstSeenAt: integer('first_seen_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull(),
  seenCount: integer('seen_count').notNull().default(1),
});

export const graphqlSchemas = sqliteTable('graphql_schemas', {
  requestId: text('request_id')
    .primaryKey()
    .references(() => requests.id, { onDelete: 'cascade' }),
  /** The introspection result's `data` (`{ __schema }`). */
  schema: json<unknown>('schema_json').notNull(),
  url: text('url').notNull(),
  fetchedAt: integer('fetched_at').notNull(),
});

export const responseExamples = sqliteTable(
  'response_examples',
  {
    id: id(),
    requestId: text('request_id')
      .notNull()
      .references(() => requests.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: integer('status'),
    statusText: text('status_text'),
    headers: json<Record<string, string>>('headers_json').notNull(),
    contentType: text('content_type'),
    body: text('body').notNull(),
    bodyEncoding: text('body_encoding').$type<'utf8' | 'base64'>().notNull(),
    request: json<ExampleRequest>('request_json').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('examples_request_idx').on(t.requestId, t.sortOrder)],
);

export const responseSnapshots = sqliteTable(
  'response_snapshots',
  {
    id: id(),
    requestId: text('request_id')
      .notNull()
      .references(() => requests.id, { onDelete: 'cascade' }),
    historyId: text('history_id').references(() => requestHistory.id, { onDelete: 'set null' }),
    schemaId: text('schema_id')
      .notNull()
      .references(() => responseSchemas.id),
    status: integer('status').notNull(),
    isSuccess: integer('is_success', { mode: 'boolean' }).notNull(),
    body: text('body_json').notNull(),
    contentHash: text('content_hash').notNull(),
    paths: json<PathEntry[]>('paths_json').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('snapshots_request_idx').on(t.requestId, t.isSuccess, t.createdAt)],
);

export const flows = sqliteTable('flows', {
  id: id(),
  collectionId: text('collection_id').references(() => collections.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  description: text('description'),
  settings: json<FlowSettings>('settings_json').notNull().default({ stopOnError: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const flowSteps = sqliteTable(
  'flow_steps',
  {
    id: text('id').notNull(),
    flowId: text('flow_id')
      .notNull()
      .references(() => flows.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind').$type<FlowStepKind>().notNull(),
    requestId: text('request_id').references(() => requests.id, { onDelete: 'set null' }),
    overrides: json<StepOverrides>('overrides_json').notNull().default({}),
    expression: text('expression').notNull().default(''),
    failOnHttpError: integer('fail_on_http_error', { mode: 'boolean' }).notNull().default(true),
    breakpoint: integer('breakpoint', { mode: 'boolean' }).notNull().default(false),
    position: json<{ x: number; y: number }>('position_json').notNull(),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.flowId, t.id] }), index('flow_steps_request_idx').on(t.requestId)],
);

export const flowConnections = sqliteTable(
  'flow_connections',
  {
    id: text('id').notNull(),
    flowId: text('flow_id')
      .notNull()
      .references(() => flows.id, { onDelete: 'cascade' }),
    sourceStepId: text('source_step_id').notNull(),
    targetStepId: text('target_step_id').notNull(),
    handle: text('handle').$type<FlowHandle>().notNull().default('out'),
  },
  (t) => [primaryKey({ columns: [t.flowId, t.id] })],
);

export const flowExecutions = sqliteTable(
  'flow_executions',
  {
    id: id(),
    flowId: text('flow_id')
      .notNull()
      .references(() => flows.id, { onDelete: 'cascade' }),
    environmentId: text('environment_id').references(() => environments.id, { onDelete: 'set null' }),
    status: text('status').$type<ExecutionStatus>().notNull(),
    trigger: text('trigger').$type<'run' | 'rerun'>().notNull().default('run'),
    runtime: json<Record<string, unknown>>('runtime_json').notNull().default({}),
    pausedStepId: text('paused_step_id'),
    error: text('error'),
    /** 'mcp' when Claude ran it. */
    source: text('source').$type<'mcp'>(),
    startedAt: integer('started_at').notNull(),
    finishedAt: integer('finished_at'),
  },
  (t) => [index('flow_executions_flow_idx').on(t.flowId, t.startedAt)],
);

export const flowExecutionSteps = sqliteTable(
  'flow_execution_steps',
  {
    id: id(),
    executionId: text('execution_id')
      .notNull()
      .references(() => flowExecutions.id, { onDelete: 'cascade' }),
    stepId: text('step_id').notNull(),
    stepName: text('step_name').notNull(),
    attempt: integer('attempt').notNull().default(1),
    status: text('status').$type<StepStatus>().notNull(),
    handle: text('handle').$type<FlowHandle>(),
    request: json<ExecutionStep['request']>('request_json'),
    response: json<StepResponse>('response_json'),
    validation: json<ValidationResult>('validation_json'),
    scripts: json<ScriptRun[]>('scripts_json'),
    historyId: text('history_id').references(() => requestHistory.id, { onDelete: 'set null' }),
    logs: json<StepLog[]>('logs_json').notNull().default([]),
    error: text('error'),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
  },
  (t) => [index('flow_exec_steps_exec_idx').on(t.executionId, t.stepId, t.attempt)],
);

export const scripts = sqliteTable(
  'scripts',
  {
    id: id(),
    ownerType: text('owner_type').$type<'request' | 'flow_step' | 'collection'>().notNull(),
    ownerId: text('owner_id').notNull(),
    phase: text('phase').$type<'pre' | 'post'>().notNull(),
    source: text('source').notNull().default(''),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('scripts_owner_phase_uq').on(t.ownerType, t.ownerId, t.phase)],
);

export const cookies = sqliteTable(
  'cookies',
  {
    id: id(),
    /** The environment id, or '' for the workspace jar used when no environment is active. */
    jar: text('jar').notNull().default(''),
    name: text('name').notNull(),
    value: text('value').notNull(),
    domain: text('domain').notNull(),
    path: text('path').notNull(),
    hostOnly: integer('host_only', { mode: 'boolean' }).notNull().default(true),
    secure: integer('secure', { mode: 'boolean' }).notNull().default(false),
    httpOnly: integer('http_only', { mode: 'boolean' }).notNull().default(false),
    sameSite: text('same_site'),
    expiresAt: integer('expires_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [uniqueIndex('cookies_jar_key_uq').on(t.jar, t.domain, t.path, t.name)],
);

/** App-wide settings as JSON values, one row per key. */
export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: json<unknown>('value').notNull(),
  updatedAt: updatedAt(),
});

/** Edits to collections, folders, requests and collection variables, for history and restore. */
export const changeLog = sqliteTable(
  'change_log',
  {
    id: id(),
    /** The top-level collection; kept as plain text so entries outlive a deleted collection. */
    rootId: text('root_id').notNull(),
    entityType: text('entity_type').$type<'request' | 'collection' | 'variables' | 'environment' | 'active-environment' | 'flow' | 'example'>().notNull(),
    entityId: text('entity_id').notNull(),
    label: text('label').notNull(),
    action: text('action').$type<'create' | 'update' | 'delete'>().notNull(),
    source: text('source').$type<'app' | 'api' | 'mcp' | 'sync' | 'import'>().notNull(),
    before: json<unknown>('before_json'),
    after: json<unknown>('after_json'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('change_log_root_idx').on(t.rootId, t.updatedAt), index('change_log_entity_idx').on(t.entityId, t.updatedAt)],
);
