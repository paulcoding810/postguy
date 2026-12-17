# Claude (MCP)

Claude Code can use Postguy through the Model Context Protocol (MCP): find and send your requests, read variables, history and flow runs, run flows, and create or change requests. Claude reaches Postguy only while the app is open.

## Setting it up

1. Open **Settings → Claude (MCP)**: the robot icon in the top bar, <kbd>⌘,</kbd>, or <kbd>⌘K</kbd> → *Claude (MCP) settings*.
2. Turn it on and choose what Claude may do.
3. Run the command shown there once in a terminal. It looks like this:

   ```sh
   claude mcp add postguy -- node /path/to/postguy-mcp.mjs --data-dir /path/to/app-data
   ```

The command starts a small bridge that finds the running app through the `server.json` file in its data folder. Copy the exact command from the app, because the paths depend on your install.

## What Claude can do

MCP is off by default. Once it's on, Claude may only read until you also allow **Send requests**, **Edit** and **Delete**. Delete needs Edit too. Every tool call checks the switches as they are at that moment.

| Permission | Tools |
| --- | --- |
| Read | `list_requests`, `list_folders`, `get_request`, `list_environments`, `get_variables`, `list_history`, `get_history_entry`, `list_flows`, `get_flow`, `get_flow_run`, `get_example`, `decode_jwt` |
| Send requests | `send_request`, `run_flow` |
| Edit | `create_request`, `update_request`, `create_folder`, `rename_folder`, `move`, `import_curl`, `import_collection`, `set_variable`, `create_environment`, `clone_environment`, `set_active_environment`, `create_flow`, `update_flow`, `save_example`, `rename_example`, `restore_change` |
| Delete | `delete_request`, `delete_folder` (a folder or collection with up to 50 requests), `delete_example` |

Everything Claude sends, changes or runs is labelled **Claude** in [Activity](/guide/history#activity). Choose *Claude* there to review what it did, and undo any change from the same place. Batch actions, like moving 20 requests, show as one row you can expand.

`move` takes up to 50 requests and folders at once and moves all of them or none; items already in that place are left alone; `restore_change` takes a list of change ids to put a whole batch back. Moving a request into another collection can change the auth and variables it uses; `move` tells Claude when the auth type or the resolved host changes, or a `{{variable}}` is no longer defined, so it can tell you.

`create_environment` makes a new environment, optionally with variables (secret ones included) and made active. `clone_environment` copies another environment's variables into a new one, for example "like Preprod but another host". Non-secret values are copied, unless Claude asks for keys only. Secret values are left empty for you to fill in, since Claude never sees them.

Claude can only delete what can be brought back: requests, folders, collections and examples. Each deletion returns a change id that `restore_change` undoes, and you can bring it back yourself from Change history or **Recently deleted**. Environments, flows and history can't be deleted by Claude.

## Sending and running flows

- `send_request` takes `variables` for that call only, e.g. `{"auth_token": "…"}`. They come before every other scope and are never saved, so several Claude sessions sharing an environment can each act as a different user, even when a login script keeps rewriting the environment's token. Overriding a variable doesn't get around the secret host lock below.
- A `variables` value can also come from a response Postguy already has: `{"auth_token": {"fromHistory": "<historyId>", "path": "$.data.access_token"}}`. Postguy reads it from that history entry, so Claude never sees it, and treats it as a secret: masked everywhere and only sent to hosts your saved requests already use. With `auth_token` marked secret, each session logs in, keeps the `historyId` of its own login, and passes it on every call. Entries from an environment that isn't available to Claude can't be used.
- `send_request` takes `select`, a list of JSONPath queries such as `["$.lists[*].id", "$.total"]`. The body then holds only `{query: matches}`, which keeps large responses small. Paths for `select` and `fromHistory` can't use filters or expressions (`?()`), since a filter could test a secret Claude may not read. Secrets in the matches are still masked. An error response (status 400 or above) comes back whole, with a note, so the error message is never lost.
- `create_flow` builds a flow from saved requests and conditions. Without connections the steps run as a chain, in order. `update_flow` changes one: given steps replace all steps. A step that keeps its id, or without an id keeps its name, is the same step and keeps the scripts and overrides Claude leaves out; any other step gets a new id. Connections left out are kept, so a step Claude adds stays unconnected until it passes connections, and the reply's `issues` says so. New steps are placed where they don't cover existing ones on the canvas. Both show in Activity as Claude's change. Undo an edit with `restore_change`, or from Activity; a flow Claude created you delete yourself, since Claude can't delete flows.
- `save_example` keeps a response as a named example on its saved request, from the `historyId` a send returned, together with the request that produced it as Claude sent it, changes included. Postguy copies it on the server, so a large response costs Claude nothing, and secret values in it become their `{{variables}}`, or `••••••` for ones no longer in use. Only complete text responses of saved requests can be kept this way. `get_request` lists a request's examples, `get_example` shows one (its request, and its response or parts of it with `select`), `rename_example` renames it, and with **Delete** `delete_example` removes it, undoable like any deletion.
- `run_flow` takes `inputs`, variables for that run only. Steps read them as `{{name}}`, or with `flow.get("name")` in scripts. A flow runs once at a time: a second `run_flow` on the same flow is refused until the first one ends, and the refusal tells Claude to wait or to copy the flow. For runs that may overlap, later steps should read a login token from the login step's response, such as `{{Login.data.access_token}}`, or keep it with `flow.set` in a step script, rather than through the environment: the environment is shared, so the last login would win for every run.

## Secrets stay hidden

- Secret values are masked in everything Claude reads, including response bodies that echo them back. Earlier values stay masked too, after a login script replaces a token or a secret is deleted.
- `decode_jwt` returns a token's claims, never the token itself.
- Claude writes `{{name}}`, and Postguy fills in the value when sending.
- Scripts that run when Claude sends see secret values as `••••••`, so a script can't hand a secret on in another form. A script that signs requests with a secret only works when you send it yourself.

## Secrets only go where they already go

A request that would carry a secret is refused unless its host is one your saved requests already use. So a prompt injection hidden in a response can't make Claude send your token somewhere else. This covers requests a script sends and OAuth 2.0 token requests too. A host Claude adds, by saving a request or variable that points at it or by a script saving one while Claude sends, stays untrusted until you send there yourself.

## Which environment Claude uses

**Must name the environment** is on by default: `send_request`, `run_flow` and `set_variable` on an environment only work when Claude names the environment. Switching the active environment in Postguy then never redirects a Claude session that's already working. Turn it off to let Claude fall back to the active environment.

## Scripts

Claude reads a request's scripts with `get_request`. With **Edit** it changes them through `update_request` (`scripts: { pre, post }`; a script it leaves out stays as it is). `send_request` also takes scripts to try once without saving them; that needs **Edit** too, because a script can save variables. Variables a script saves while Claude sends show in Activity as Claude's change, and can be undone. The reply has the test results, script errors and `console.log` output, with secrets masked. Scripts Claude runs see secret values as `••••••`.

## Uploading files

`send_request` can send form-data bodies with file fields (`files`; a list of paths sends several files under one field name, e.g. `{"files": ["a.jpg", "b.pdf"]}`) and binary bodies (`file`), but only files inside the **Upload folder** you choose in **Settings → Claude**. Paths are checked after symlinks are followed, relative paths are read from that folder, and the exact file that passed the check is the one sent. Claude can't save a request that points at a file outside the folder either, and an import Claude runs has such file paths cleared. With no folder chosen, Claude can't upload anything. Claude is told the folder's path, so it copies a file there first instead of asking you where to put it.

## Per environment

In the environment manager, each environment has two **Claude** switches:

- **Can use this environment**: turn it off to keep the environment away from Claude entirely.
- **May see secret values**: for throwaway local environments, where masking only gets in the way.
