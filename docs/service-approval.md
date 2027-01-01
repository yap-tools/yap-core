# Service approval

A service written over MCP, or over REST with an OAuth token or a scoped access key, does not run until a person approves it. A service can send data out of the instance, and an agent can be steered by something it read, so the agent proposes and a person decides.

This sits on top of MCP authoring ([mcp-service-authoring.md](mcp-service-authoring.md)): the agent writes the settings, a person enters the secrets through a secret form, and a person approves the result through an approve page. The code is in `src/core/serviceApprovals.ts` (requests, the view, the decision), `src/core/services.ts` (setting and clearing the state), `src/core/runs.ts` (`prepareRun`, the gate) and `src/widgets/registry.ts` (the `service-approve` widget).

## The state

Two columns on the service: `approved_at` (when a person last approved it as it stands, or null) and `approved_by` (their user id). A service with `approved_at` null is *waiting*.

| Write | Effect |
|---|---|
| `create_service` over MCP | waiting |
| `update_service` over MCP that changes params, pins, actions, settings, `clear_runs_after`, or which secrets are set | waiting again |
| `update_service` over MCP that renames or re-describes it, or sends back what is stored | unchanged |
| A secret entered through a secret form (which needs the person's login) | unchanged |
| Create over REST (`POST /v1/bundles/:id/services`) with a full (unscoped) access key | approved, by the author |
| Update over REST with a full key that sends `config` | approved, by the author |
| Create, or update that sends `config`, over REST with an OAuth token or a scoped access key | waiting |
| Update over REST with an OAuth token or a scoped access key that changes params, pins, actions or `clear_runs_after` | waiting again (renaming or re-describing keeps it) |
| Update over REST with a full key, without `config` | unchanged |
| Services that existed before migration 0015 | approved (backfilled with their `updated_at`) |

A REST author with a full access key sends the whole config, secrets included, so their write is their approval. An OAuth token and a scoped access key are delegated credentials: they stand in for their user, at any role, and are never the user in person. Their REST writes are held to the MCP rule: a create, any write of the config, or a change to params, pins, actions or `clear_runs_after` waits for a person. The MCP comparison is of what an approval covers: params, pins, the allowlist, settings, `clear_runs_after` (when the content of its runs is cleared: [clearing-runs.md](clearing-runs.md)), and the list of set secret paths. Sending back exactly what `get_service` returned changes none of them. A secret dropped because the setting it is bound to moved (`boundTo`) changes the list, so that write also puts the service back to waiting. The drop itself does not depend on approval: it happens on every update, with a full key too ([service-config.md](service-config.md#when-a-destination-changes)).

Where key login is switched off, for the instance or for the person ([key-login.md](key-login.md)), every REST write comes from an OAuth token. So every service created over REST, or changed there in its config, params, pins, actions or `clear_runs_after`, then waits for the approve page, where a person signs in through the login provider.

A service whose config is one sealed secret ([mcp-service-authoring.md](mcp-service-authoring.md#services-with-a-sealed-config)) follows the same rules over REST: a token may change it, and it then waits. The approve page cannot show a sealed config, so `approval_request` refuses it; a REST write of its config with a full key approves it. With key login off for the instance there is no such key, so a service on a driver that publishes no config schema cannot be approved there: give the driver a schema. Where the driver has one and only the boot split failed, sending a valid config over REST splits it, and the page can then show it.

Listings say where a service stands: `approved` (true or false) in every service listing, including `load_bundle` and `get_service` for a runner, and `approvedAt` / `approvedBy` in the author's view (REST listing to `edit_services` holders, MCP `get_service`).

## The gate

`prepareRun` refuses a waiting service before it looks at anything else:

```
service "notify" is waiting for approval: it was written or changed by an agent or an app, and it does not run until a
person who holds edit_services on this bundle approves it (approval_request gives them the page)
```

The error is `forbidden` (403 over REST). Every run goes through `prepareRun` (`run_service`, `POST /v1/services/:id/run`, the `fire_hook` alias), and so does creating a schedule or changing what one runs. A schedule that already exists keeps its cron: while its service waits, each fire records the refusal in the schedule's `lastError` and starts no run. Once the service is approved again, the next fire runs.

## Asking for approval

`approval_request {id}` (MCP, `edit_services`), or `POST /v1/services/:id/approval-request` (REST, the same gate), reserves a row in `service_approvals` and returns:

```jsonc
{
  "request_id": "…",
  "service": { "id": "…", "name": "notify" },
  "expires_in": 600,
  "origin_url": "<BASE_URL>/w/service-approve?token=…"
}
```

with a `service-approve` widget pointer in `_meta` over MCP. The widget's data is `{ request_id, token }` and nothing else. A service that is approved already is refused (`invalid_request`). The page expires after `YAP_SECRET_REQUEST_TTL_SECONDS`, the same as a secret form, and takes one decision. Expired rows are swept when a new one is asked for.

The agent should enter the secrets first, so the page shows them as set.

## The page

The page shows the service as the server has it, never as the agent describes it:

1. **Where data goes**, first and boxed: the driver's `destinations` (below), with the service's pins filled in and what a run chooses named.
2. The driver, its description, and whether it writes items or files into the bundle.
3. The allowed actions, each with the parameters a run supplies.
4. Pinned parameters and their values.
5. The settings, as JSON.
6. When the params and result of its runs are cleared, or that they are not.
7. Which secret paths are set: names only.

Then the login and two buttons, Approve and Reject. The login is an access-key field, preceded by a "Continue with {provider}" link per login provider when the operator configured any ([oidc-login.md](oidc-login.md)). In a host's frame those links open a tab of their own, and the login and the decision happen there. After a provider login the page is rendered again with "Logged in as {name}" in place of the key field.

On its origin page the view is built at serve time. In a host's frame the widget's data came through the model, which could put anything in it, so the widget ignores everything but `request_id` and `token` and fetches the view itself:

```
POST /v1/service-approvals/:id/view     { "token": "…" }  →  { "view": {…}, "fingerprint": "…", "logins": { "providers": [{ "id", "label" }], "keyLogin": true } }
POST /v1/service-approvals/:id/decide   { "token": "…", "decision": "approve" | "reject",
                                          "access_key": "…" | "login_ticket": "…", "fingerprint": "…" }
                                        →  { "decision": "approved" | "rejected", "service": { "id", "name" } }
```

Both are public routes gated by the page's own signed token, sent in the body so it stays out of access logs. The widget sends them only to the instance its HTML was served by (`window.__YAP_BASE__`, baked in by the server), never to a URL from its data, so a steered agent cannot point the access-key field at a server of its own. The secret form follows the same rule (see below).

### Who may approve

- **A login, not the link.** Approve needs the person's login in the body: a user access key, or the `login_ticket` of a provider login made for this page. Both are checked by `identifyPerson` (`src/core/personLogin.ts`), the same step the OAuth consent screen, the connected-apps page and the secret form use. A ticket is good once, for this request only, and a body with both a key and a ticket is refused. For the access key, `pageLogin` (`src/core/keys.ts`) applies these rules: The sysadmin key is refused (an operator credential, not a person). An OAuth access token is refused, so an agent connected over OAuth, which holds a token and never the key, cannot approve its own service. A scoped access key is refused at any role, admin included ("This key is limited. Log in with a full key."), so an agent given a scoped key cannot approve its own service either. Where key login is switched off, for the instance or for the person ([key-login.md](key-login.md)), every key is refused and only the provider login remains; with it off for the instance the page shows no key field at all, and Approve appears on the page rendered after the provider login.
- **The right person.** The key's user must hold `edit_services` on the bundle, plus `edit_items` / `edit_files` for a driver that writes into it, as an author must: approving is vouching for the service.
- **Refusals leave the page open.** A missing or wrong key (401), a user without the capability (403) or a stale page (409) change nothing, and the same page can be used again. The service is checked against the fingerprint before the login, so a stale page does not spend a provider login. Any later refusal does spend it, and the person logs in again.

A provider login is the stronger proof that a person approved: an agent holding the person's access key could paste it, but it cannot easily get through their provider's login. Configuring a provider is how an operator closes most of the known limit below. Login methods live in one place (`identifyPerson`), so a new one reaches this page, the consent screen and the secret form together.

### Known limit

An agent that holds a full (unscoped) access key itself (a key pasted into its MCP configuration, a script that runs with one) can open the page and approve with that key, and enter secrets on a form with it. That is discouraged, not prevented. An app connected over OAuth with the role `manager` can reach the same place where key login is on: that role may manage its user's keys, so it can create a full key and use it. Connect an agent with `editor` or lower to rule that out. For an agent that works with a key, the way to prevent it is to give it a scoped key instead (`POST /v1/keys` with `{"scope": {"role": ...}}`): even a scoped `manager` key, which masks no capability, is refused here and on the secret form. Passkeys and a separate approval key were considered and not taken. The MCP help says this plainly. Switching key login off ([key-login.md](key-login.md)) closes this gap altogether: no key is accepted on the page.

### Approving what was shown

The view carries a fingerprint: a SHA-256 of the view (everything but the `approved` flag), in canonical JSON. Approve sends it back. The server builds the view again, compares, and refuses with 409 if they differ. It then writes the approval inside one transaction that also claims the page, and only onto the row it read (`updated_at` and the sealed config column unchanged), so a write landing in between fails the approval rather than approving something nobody saw.

A write that puts the service back to waiting also deletes its open approve pages, so a page opened before the change answers 401 like an expired one. A secret replaced through the form changes no fingerprint, so a page stays good across a rotation; a secret newly set or removed changes the set paths the page showed, so the person reloads it and sees the new list.

The update side has the matching guard: `update_service`, and a REST update with an OAuth token or a scoped key, decides whether a write keeps the approval against the row it read, and lands only on that row (`updated_at` and the sealed config column unchanged). A write in between (another update, a secret entered) fails it with 409, rather than letting a stale write keep an approval given to something else.

### Reject

Reject needs no login. It uses the page up and changes nothing else: the service stays off, and the page says so. To approve after a rejection, ask for a new page.

## Destinations

A driver says where its services send data in its config schema (`destinations`, see [driver-config-schema.md](driver-config-schema.md#destinations)): a setting (the http `url`, the mail `smtp` server) or a parameter (the mail `to` of `send`). `describeDestinations` turns them into what a person reads:

- a string setting with its `{{placeholders}}` filled from the service's pins; what is left is listed under `chosenPerRun`;
- a server block as `host:port (security)`;
- a parameter destination as the pinned value, or as chosen by whoever runs the service; one no allowed action takes is left out (a read-only mail service names no recipient);
- a setting that is not there (a mail service without `smtp`) is left out.

| Driver | Destinations |
|---|---|
| `http` | `url` |
| `mail` | `imap`, `smtp`, `oauth2.token_url`, and the `to`, `cc`, `bcc` of `send` |

An http pin can change the path or query on the approved host, never the host itself; the URL shown has the pins filled in, so the person sees the URL the service will call.

## The secret form needs the same login

The agent that asked for a secret form sees its token. If the token alone could save a secret, the agent could enter one itself, say a bearer token for its own account at the same API, into a service a person approved, and runs would send data into that account; since entering a secret keeps the approval, nothing would stop it. So saving a secret form needs the same login as approving: a user access key (`pageLogin`) or the ticket of a provider login made for this form (`identifyPerson`), whose user holds `edit_services` on the bundle. Every stored secret is then one a person entered, and keeping the approval across it is safe. Details in [mcp-service-authoring.md](mcp-service-authoring.md#rules).

## The secret form shows where its secrets go

The secret form uses the same helper for the settings each requested secret is bound to (`boundTo`): an http header shows the URL, a mail password the IMAP and SMTP servers (and `allow_plaintext_auth`). `secret_request`'s widget data carries them as `destinations`, and so does `POST /v1/secret-requests/:id/view {token}`, which the widget in a host's frame calls before showing anything. The form posts only to its own instance, like the approve page.
