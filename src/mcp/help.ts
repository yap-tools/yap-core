/**
 * Reference documentation returned by the `help` tool: the overview below, or
 * with a topic one guide from docs/, as it is. The overview is mostly static; the
 * passages about how a person logs in follow the instance's configuration, so
 * where key login is switched off (core/keyLogin.ts) agents are never told
 * about access keys.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { YapConfig } from "../config.js";
import { ownPackageRoot } from "../instance/version.js";
import { ARTIFACT_LIMITS } from "../widgets/artifact.js";

/** What `help` can go into further, and the file in the package that holds it. */
const TOPICS = { artifacts: "docs/artifacts.md" } as const;

export const HELP_TOPICS = Object.keys(TOPICS) as (keyof typeof TOPICS)[];

export function helpTopic(topic: keyof typeof TOPICS): string {
  return readFileSync(join(ownPackageRoot(), TOPICS[topic]), "utf8");
}

export function helpText(config: Pick<YapConfig, "keyLogin">): string {
  const keys = config.keyLogin;
  return `# Yap reference

Yap stores navigable context. The tree: context (root) → spaces → bundles.
A bundle holds docs, artifacts (small HTML tools), item-types (schemas with
items), static files, and services.

## Core concepts

- **Space** — a grouping of bundles. Spaces do not nest. Every user has an
  undeletable, unshareable personal space, plus any spaces they create or are
  granted into.
- **Bundle** — the self-contained unit of stored context. Loading several
  bundles combines them for your session only; bundles are never merged in
  storage.
- **Docs** — named markdown docs a bundle carries. Autoloaded ones are
  binding operating instructions: returned in full by load_bundle, follow them
  while working in that bundle. Other docs are available on demand via
  read_docs.
- **Artifact** — a small HTML tool a bundle carries: one self-contained page
  that works on that bundle, such as a day sheet, a board or a chart over its
  items. It has a name (unique in the bundle), a description to choose it by,
  and its html, at most 1 MB, stored as given. load_bundle lists artifacts
  without the html; get_artifact reads one. A page runs with the rights of
  whoever opens it, so creating, changing and deleting one takes edit_bundles,
  as changing the schema does; reading takes any capability on the bundle. The
  html is therefore not secret: data belongs in items, never in the page.
  show_artifact opens one for the user, as a widget in the chat.
- **Asset** — script, style, an image or a font a bundle publishes for its
  artifacts' pages to share. It has a name and numbered revisions that never
  change; an artifact pins the ones its page may load (assets on
  create/update/patch_artifact) and moves to a later one only when told to.
  Everyone who can open the bundle can read its assets. Publishing takes
  edit_bundles. share_asset lets one revision be imported into other bundles, by
  people who can already read files here; import_asset makes that copy, which
  outlives the source and never updates itself. Ask the user before either.
  sideload_asset publishes a file from an https URL: name one exact version and
  its browser build (chart.js@4.4.0/dist/chart.umd.min.js), never latest, a range
  or an unversioned URL. Script needs integrity, a digest of that exact file from
  a trusted source other than the URL. A tarball's digest, or one computed from
  the same download, does not authenticate it. With no trusted digest, stop
  before publishing and ask the user for one or for a verified local file. Every
  upgrade needs the same checks.
- **Writing an artifact's page** — call help with {topic: "artifacts"} before
  you write or edit one: the whole guide, with two examples to start from. In
  short: the page gets one object, yap. await yap.call(op, params) runs
  query_items, get_items, create_items, update_items, delete_items, get_doc,
  read_docs, list_files or show_file on the bundle, as the viewer, and rejects
  with an error carrying code and message; img.src = await yap.dataURL(ref) shows an
  image, by its file id or file:// reference; await yap.file(ref) gives any
  other file as a Blob; await yap.script(name), yap.style(name) and
  yap.assetURL(name) load the artifact's assets; yap.context holds the item types, the viewer's
  capabilities (role) and the theme. Script and style must be inline or assets; there is
  no network, browser storage, form submit, alert or confirm. At most ${ARTIFACT_LIMITS.atOnce} calls run at once and
  ${ARTIFACT_LIMITS.perMinute} start in a minute. Read data from items, never write it into the page;
  hide what role does not allow; set values with textContent, never innerHTML;
  use buttons with click handlers; save a date or text field from a button, not
  on change; ask before deleting, inside the page; work in light and dark and
  at phone width. The page works through the
  artifact_data tool, which is for the page; you use call.
- **Item / item-type** — structured records conforming to per-bundle schemas.
  Properties are typed (text, number, boolean, date, plus item — a reference to
  another item in the same bundle, item://<id> — and file — a reference to a
  finalized file, file://<id>) and may be multi-valued (an ordered list of that
  datatype). A date holds an instant by default: it takes YYYY-MM-DD (stored as
  midnight UTC) or a timestamp with Z or an offset (2026-11-16T09:00:00+01:00);
  anything else, a zoneless timestamp included, is refused, and it reads back
  as UTC ISO-8601. A date with config {precision: "day"} holds a calendar day
  (a due date, a birthday): it takes only YYYY-MM-DD, reads back exactly as
  sent (2026-11-16) and refuses timestamps. A property may declare config
  constraints, enforced on every write: text {pattern, enum}; date {precision}; number {min, max, decimals} (default 2 decimals,
  out-of-precision writes rejected); item {itemType} to pin the referent's
  type (send a name or id; it is stored and read back as the type's id, so a
  rename never breaks the link); any multi field {minItems, maxItems}; single-valued text/number
  {unique} — no two items of the type may share a value. Query multi fields with the set
  operators has/has_any/has_all/has_none, or a comparison op with a quantifier
  (any/all/none).
- **Service** — a named capability owned by a bundle: a driver plus the
  configuration that driver needs. You see the service's id, name, description,
  driver, and the declared parameters of each of its actions — never its
  destination, headers, or secrets, and never a parameter its operator pinned
  to a fixed value. The actions listed are the only ones the service has: an
  operator may expose just some of a driver's actions, and a service with one
  action needs no "action" argument. Built-in drivers: "http" (fires a
  configured request) and "mail" (one IMAP/SMTP account: folders, search,
  read, mark, send, draft — a service exposes only the ones it allows; draft
  leaves a reply in the Drafts folder for a human to send). list_drivers
  shows the installed drivers, their actions and, where a driver publishes
  one, its config schema: a JSON Schema for the service config plus the
  paths in it that hold secrets. It never shows any service's config.
- **Authoring a service** (edit_services) — create_service and
  update_service take the service's settings: its config without any secret.
  A value at a path the driver marks secret is refused; never ask the user
  to paste a secret into the chat either. Instead call secret_request for the
  paths you need: it returns a one-off form (a secret-input widget, and an
  origin_url to give the user) whose password fields go straight to the
  server; the user saves it with their own login (${
    keys ? "a login provider the\n  operator configured, or a full access key" : "through a login provider the\n  operator configured"
  }), so you cannot fill it in
  yourself. You see the paths, their labels and whether each is set, never a
  value. The form takes one submission and expires. get_service shows an
  author the settings, pins and secretsSet; read it before update_service,
  whose settings replace the stored ones (a secret is kept while the object
  holding it stays; null at a secret path removes one; changing where a
  secret is sent, such as an http url or a mail server, drops it, and the
  user enters it again). The driver's checks
  run as if the missing secrets were filled in; the rest run when they are
  entered. A driver without a config schema is authored over REST only:
  on such a service (settings: null) update_service takes a new name or
  description and nothing else, leaving its config and approval alone. And
  a driver that writes into the bundle also needs edit_items / edit_files.
- **Approval** — a service you create over MCP is off until a person
  approves it, because a service can send data out and you may have been
  steered by something you read. run_service and schedules refuse it, and
  listings show approved: false. Changing its params, pins, actions or
  settings over MCP turns it off again; renaming it, or entering secrets
  through secret_request, does not. ${
    keys
      ? `Services written over REST with a full
  key count as approved; with a scoped key they wait like yours do.`
      : "Services written over REST count as approved."
  } Enter the secrets first, then call approval_request and give the
  user its page (a service-approve widget, or origin_url): it shows where
  data goes, the actions, params, pins, settings and which secrets are set,
  and the person approves by logging in, ${
    keys
      ? `through a login provider the operator
  configured or with one of their full access keys, while holding
  edit_services. The link alone is not enough, and an OAuth token or
  a scoped access key is never accepted, so an agent connected over OAuth or
  with a scoped key cannot approve its own service. One known limit: an
  agent that holds a full access key itself (a key pasted into its MCP
  config, a script) could approve on the page with it. That is discouraged,
  not prevented. Never ask the user for a key.`
      : `through a login provider the operator
  configured, while holding edit_services. The link alone is not enough,
  and an OAuth token is never accepted, so you cannot approve your own
  service.`
  }
- **Run** — one execution of a service, and always asynchronous. run_service
  starts one and returns the run record; poll get_run until status is
  succeeded or failed. wait_ms folds the first poll into the dispatch — if the
  run finishes inside that window (capped server-side) the record comes back
  already terminal, otherwise it keeps going on the server and nothing is lost
  by giving up on the wait. A failed run is a record with status "failed" and
  an error string, not a call error, so read run.status before reporting
  success. list_runs is the bundle's run log. All three need run_services.
  A run records who started it (user_id) and how (source: mcp, rest, hook, or
  schedule — with schedule_id for the last).
- **Schedule** — a cron (5-field, in an IANA timezone, UTC by default) that
  runs one service action with fixed params, as its owner: the user who
  created it. It skips a tick while its previous run is still going, and
  disables itself, saying why, if its owner loses run_services. Scheduling is
  running later, so it needs run_services and nothing more: create_schedule,
  update_schedule, delete_schedule and list_schedules (load_bundle shows them
  too). Only the owner may change what or when a schedule runs, or turn it
  back on; anyone else with run_services may disable or delete it.
- **Change log** — what changed, never the new values. list_events reads it
  after a cursor, wait_events waits for the next matching event instead of
  polling; both take a bundle (bundle_id) or, without bundle_id, the whole
  space. An event names the kind (item, file, doc, artifact, asset, item_type,
  service, schedule, run, bundle, space), the op, the entity id, the changed field
  names and, for a run, its new status; refetch the data with the normal
  tools. You only get events you could read there. Always pass the answer's
  next back as after; {reset: true, oldest} means the cursor is older than
  what is kept (7 days by default), so reload what you track and start from
  oldest - 1. To wait for a run: take a cursor with list_events, start the
  run, then wait_events with kinds ["run"], entity the run id and that
  cursor, until its status is succeeded or failed. To wait for a person's
  decision on approval_request: take a cursor before you give out the link,
  then wait_events with kinds ["service"], entity the service id and that
  cursor, until fields says approved or approval_rejected, or expires_in has
  passed. approval_rejected means a request was rejected, not that the
  service is off. A secret_request is waited for the same way, until fields
  says secrets.
- **Events** — if your client supports MCP Events, you can subscribe to the
  change log and be woken instead of waiting in a call: yap.run.finished (a
  run succeeded or failed), yap.item.changed (items created, updated or
  deleted) and yap.change (anything in the log). Give the space and bundle
  ids to follow. Your own changes wake you too; exclude_own leaves them out,
  and with them those of the user's other agents. If you have no way to
  subscribe, use wait_events.
- **User doc** — account-level guidance attached to you, available across all
  your spaces. Docs flagged autoload are returned by load at session start.
- **Widget** — an interactive panel some results render inline (file cards,
  upload dropzones, secret forms, approve pages). Delivered as ui:// resources. On a widget-capable host,
  render with show_widget, which carries the CSP the widget needs to reach the
  server (load file bytes, PUT an upload); the in-band result metadata and
  origin-hosted links are the fallback for hosts that don't render widgets.
  An artifact has a widget of its own, opened with show_artifact.

## How to work

1. **load** — discover your spaces (id, name, description, keywords, role,
   and the names of the bundles inside). Match the user's intent against this
   metadata instead of opening everything; if several spaces could match, ask
   the user. Autoloading user docs, the current time, and a lightweight
   second-tier tool manifest arrive here too.
2. **load_space(space_id)** — the space's instructions and its bundles.
3. **load_bundle(bundle_ids)** — required before calling into a bundle:
   returns docs (autoloaded ones in full — follow them; list and fetch the rest
   with read_docs), the artifacts by name and description, their assets,
   item-type schemas, files, and services.
4. **get_tools(names?)** — expand the second-tier manifest when you need full
   tool descriptions or parameter specs before calling. Pass names to fetch
   only those full specs; omit names to return the manifest.
5. **call(space_id, calls)** — execute. Batch related operations in one
   round trip; each call succeeds or fails independently. Results include
   durationMs per call and as a total. A call targets a bundle (provide
   bundle_id) or the space (omit bundle_id). Full second-tier specs come from
   get_tools; load exposes only the manifest. Second-tier tools:
   items (query/get/create/update/delete), docs (get/read/create/update/patch/delete),
   artifacts (get/create/update/patch/delete — writes need edit_bundles),
   assets (list/get/read/create/update/sideload/share/import/delete — writes need edit_bundles),
   files (list_files, show_file, upload_request, upload_complete, sideload_file — store
   a file straight from a URL, where the instance allows it — update_file to rename
   one, and delete_file),
   services (run_service, get_run, list_runs — fire_hook is a deprecated
   alias for run_service, kept until 1.0; get_service, create_service,
   update_service, delete_service, secret_request and approval_request for
   authors),
   schedules (create_schedule,
   update_schedule, delete_schedule, list_schedules), the change log
   (list_events, wait_events), and management — gated by the matching capability:
   spaces (update_space/delete_space, manage_space), roles
   (list_grants/grant_role/revoke_grant, manage_roles: grant_role gives a user,
   by user_id or email, the role reader, writer, editor or manager), bundles & schemas
   (update_bundle, create/update/delete_item_type,
   add/update/delete_property, edit_bundles; delete_bundle, delete_bundles).

   **get_doc** fetches a single doc by name or id. **patch_doc** (with
   patch_artifact for an artifact's html, and the first-tier patch_user_doc) apply surgical edits without
   replacing the full content — ops: prepend, append, search_replace (exact
   match by default; all: true to replace all), insert_before, insert_after,
   delete (anchor ops: splice at the raw character offset, include newlines
   yourself), replace_lines, delete_lines (1-based inclusive, line-aware).
   update_items also accepts an edits key alongside set for text properties.
   Each op takes exactly its own keys — prepend and append take content, as in
   edits: {log: [{op: "prepend", content: "2026-11-05 note\\n"}]} — and a
   missing, null or misnamed key is refused with invalid_request, nothing
   written. The tool descriptions (get_tools) list every op's shape.

   **Writes return a receipt.** create_items answers {created: [{id,
   createdAt}]}, update_items {updated: [{id, updatedAt}]}, and the doc writes
   (create/update/patch_doc and create/update/patch_user_doc) and artifact
   writes (create/update/patch_artifact) {id, name, updatedAt, length}, length
   being the character count of the content or html: you sent
   the values, so they are not echoed back. Pass return: "full" on the write
   for the stored record instead, or read it with get_items / get_doc /
   get_artifact / get_user_doc.

Run the discovery chain silently — do not narrate loading steps.

## Permissions

${keys ? "Access keys identify you" : "Your connection identifies you"}; the role you were given on a
space or a bundle decides what you may do. There are four:
- reader: read_items, read_files, and the bundle's docs, artifacts and assets
- writer: reader, and edit_items, edit_files, run_services
- editor: writer, and edit_docs, edit_services, edit_bundles (item types,
  artifacts, assets, the bundle's name), create_bundles
- manager: editor, and delete_bundles, manage_roles, manage_space

A role on a space holds in every bundle where the person has nothing of their
own; a role on a bundle decides alone there, higher or lower. A manager of the
space can always manage roles in its bundles. grant_role gives a role and
replaces what the person had there; list_grants shows who has which, on a
bundle also those that come from the space (fromSpace); revoke_grant with
user_id or email removes everything a person has there. Checks are per
capability, and the role that load, load_space and load_bundle report for you
is that list of capabilities.

Before roles, people got single rights: grant_role with capabilities and
effect. That still works until 1.0 and answers with a warning; give a role
instead. Used on someone with a role, it first writes the role out as single
rights. A deny beats an allow in the same place.

The instance operator may also deny a user account-level capabilities —
manage_keys (${keys ? "managing their own access keys, " : ""}listing and disconnecting
connected apps) and
create_spaces. whoami lists them as deniedCapabilities; a denied call fails
with "account capability ... is denied for this user", and only the operator
can change that.

${keys ? "Sessions may also be authenticated by an OAuth token" : "Sessions are authenticated by an OAuth token"} — a delegation of ${
    keys ? "an\naccess key" : "the person's\nlogin"
  }, possibly narrowed to a role (reader | writer | editor |
manager, as above) and/or
specific spaces or bundles. A narrowed session sees correspondingly smaller
role lists from load, and denied calls report the missing capability; tell
the user the authorization's scope doesn't cover the action (they can
reconnect the app with a wider scope) rather than retrying.
${
  keys
    ? `
A session may also run on a scoped access key: a key fixed to one of the
same roles, never to places. whoami then shows keyScope ({role}); denials
report decidedBy "key_scope". A scoped key, at any role, cannot manage keys
or connected apps, cannot create spaces unless it is manager, and is refused on the
pages where a person decides (consent, secret forms, service approval).
Tell the user the key is limited (they can give you a wider one) rather
than retrying.
`
    : ""
}
## Reference URIs

Stored references stay opaque — resolve before showing them to a user:
- file://{uuid} — resolve via show_file (returns an expiring link/widget)
- item://{uuid} — resolve via get_items to the item's fields

Never surface raw reference URIs, durable storage locations, or a service's
destination to the user.
`;
}
