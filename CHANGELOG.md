# Changelog

What changed in each Postguy release, newest first. Add to **Unreleased** as you go; before tagging, rename it to the new version (see [Releasing](docs/reference/releasing.md)). The section for a version becomes its GitHub release notes and the notes in the in-app update message.

## Unreleased

## 0.3.0 – 2026-12-12

Claude can build and edit flows, agents working in parallel keep their own logins, Back up now, and security fixes for Claude.

### Upgrading
- If you let Claude use Postguy, update: this release closes two ways Claude could work out a secret it isn't shown.
- In scripts, setting a variable to `undefined` or `null` now keeps it, secret or not, with an empty value, as in Postman. Before, it deleted the variable, and a later write brought it back as a plain one. To remove a variable, use `pm.environment.unset(…)` or the new `env.unset(…)`.

### Added
- **Back up now** in Settings → Data writes a complete copy of your data, safe while the app runs.
- Claude (MCP) can now:
  - create and change flows (`create_flow`, `update_flow`); its edits show in Activity and can be undone;
  - send with variables for that call only, including a token taken from an earlier response without seeing it, so several Claude sessions can each act as their own user;
  - pick parts of a JSON response with `select`, to keep large responses small;
  - run a flow with `inputs`;
  - send several files under one form field, and knows the Upload folder's path, so it copies files there instead of asking.
- An open flow shows changes made outside its window, for example by Claude, instead of keeping and later saving back the old steps.
- JSON bodies accept `{{variables}}` as values instead of marking them as errors.
- Releases publish by themselves once every installer is built, and update the Homebrew cask.

### Fixed
- Claude can no longer work out a secret through a JSONPath filter in `select` or a `fromHistory` path, or read a token's earlier value after a login replaced it.
- A script that set a secret to `undefined`, for example through a wrong path in the response, no longer turns it into a plain variable Claude can read.
- Restoring a deleted request links it only to the flow steps that used it, not to other flows' steps.
- Undoing Claude's flow edit works after a request the old version used was deleted, and says how to link it again.
- `update_flow` matches steps by name, never gives a new step another step's id or script, places new steps where they don't cover others, and warns when one is left unconnected. A step's name no longer stops a flow from being saved.
- Renaming a flow or toggling Stop on error no longer makes the editor show a false "changed outside" notice and clear undo.
- Postman requests without a query list keep the parameters written in their URL.
- The body mode row keeps its height in JSON mode.
- "Run folder" is described correctly in the docs: it saves a flow and reuses it next time.

## 0.2.0 – 2026-11-30

GraphQL, an Activity timeline, Homebrew, more for Claude (MCP), and security fixes for Claude.

### Upgrading
- If you let Claude use Postguy, update: this release closes several ways Claude could be led to send a secret to a host you don't use.
- Claude now has to name the environment it sends with or writes to, so switching the active one never redirects it. To let it fall back to the active environment, turn off **Settings → Claude → Must name the environment**.

### Added
- **GraphQL** requests: a query editor with completion and checks from the endpoint's schema, variables, operation name, a Format button, GraphQL errors shown above the response, and GraphQL from Postman collections and pasted cURL.
- **Activity**: one timeline of requests sent, changes and flow runs, saying who did each (you, Claude, a script…), with filters, diffs and undo. Changes to environment variables and switching environment are recorded too.
- `pm.sendRequest` (with a callback or `await`) and `fetch` in scripts, sent like any request and shown in history; **Copy as fetch** next to Copy as cURL.
- Install on macOS with Homebrew: `brew install --cask paulcoding810/tap/postguy`.
- A **Mark secret** badge on variables that look like credentials but aren't marked secret.
- A clear button, and Escape, in the sidebar filter.
- Claude (MCP) can now:
  - create, rename and move folders and collections, and move up to 50 requests and folders at once, undone in one step;
  - create environments and clone one into another, with secret values left for you to fill in;
  - edit a request's scripts, try scripts without saving them, and read script logs;
  - upload files in form-data and binary bodies, only from an **Upload folder** you choose in Settings → Claude.

### Fixed
- Claude can no longer get a secret past the host lock or masking: through an edit that failed after saving, an OAuth 2.0 token request, a script passing the secret on or vouching for a new host, or a secret that was URL-encoded. Scripts Claude runs see secrets as ••••••, scripts Claude supplies need the Edit permission, and variables they save show in Activity and can be undone.
- Claude's uploads read exactly the file the upload folder allows, and Claude can't save a request that points at a file outside it.
- Importing an exported globals file keeps the secret values you already have.
- The variable popup no longer offers to add, and so overwrite, a variable whose value points at a missing one.
- Restoring an edit from change history no longer brings back examples or flow links you removed since.
- OpenAPI sync keeps a request on its path when only its operationId moved, creates the new endpoint, and keeps path values typed into a moved URL.
- GraphQL variables with a bare reference, like `{"id": {{userId}}}`, are sent as an object; `pm.sendRequest` handles GraphQL variables given as a string and sets the Content-Type from `options.raw.language`.
- `setTimeout` in scripts waits its delay, and its callback can await, send requests and chain promises.
- Fetching a GraphQL schema no longer runs collection or folder post-response scripts.
- Pasting a GraphQL cURL command keeps variables given as a string, and a body with `extensions` stays JSON.
- Activity's Load older no longer skips entries from the same millisecond, and shows them in the order they happened.
- Copy as cURL keeps `;` in form values and file paths; Copy as fetch keeps integers too big for JavaScript.
- Sidebar drag and drop works in the macOS app, with drop lines to reorder folders and collections; drop below the tree to make a folder a top-level collection.
- Requests in the sidebar line up with the folders beside them.
- ⌘-clicking a `{{variable}}` inside a URL in the body editor opens only the variable popup.
- Text fields no longer autocorrect, auto-capitalise or spell-check what you type.

## 0.1.0

The first release of Postguy, a local-first API workspace.

### Requests and responses
- Send requests with params, headers, auth (bearer, basic, API key, OAuth 2.0 with PKCE sign-in) and JSON, text, form, URL-encoded or file bodies.
- Responses as Pretty, Raw or a fast, filterable Tree; cookies kept in a jar; history of everything you send.
- Save responses as named **examples** on a request, and fill the editor from them.
- Edit `{{variables}}` in place: hover to change a value, ⌘-click to edit straight away.

### Remembering and reusing data
- Every JSON response of a saved request is remembered, so `{{Login.data.access_token}}` reads a value from another request, with autocomplete.
- Variables in globals, environments, collections, folders, flows and requests, with clear precedence.
- From the Tree view, save a value as a variable or add a test for it in one click.

### Automation
- **Flows** chain requests on a canvas, with mapped inputs, conditions, breakpoints, undo and run reports.
- Pre-request and post-response **scripts** in a sandbox, with Postman's `pm.*` API so imported scripts keep working.
- **Claude (MCP)**: let Claude Code find, send, edit and delete requests. Off by default, with secrets masked and only sent to hosts you use yourself; anything Claude deletes can be brought back.

### Bringing work in and out
- Import Postman collections and environments, OpenAPI 2.0/3.0/3.1, HAR recordings and cURL commands. Pasted cURL uses your variables in place of matching values.
- Sync collections with new versions of an OpenAPI spec without losing your edits.
- Export collections, OpenAPI specs, Postman environments and cURL; secrets are never included.

### Safety
- Change history for every collection: see what changed and who changed it, restore earlier versions and bring back deleted requests, folders and collections.
- Secret variables and credentials are masked everywhere.
- Signed in-app updates, with a backup of your data before an update changes it.

### Settings
- One **Settings** screen (⌘,) for theme, updates, default timeout, redirects and TLS checks for all requests, Claude (MCP), and where your data and backups are.
