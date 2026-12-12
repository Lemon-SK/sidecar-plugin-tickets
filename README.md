# Sidecar plugin — "Tickets" (`plugin.tickets`)

A standalone **Sidecar SDK v1.1 runtime plugin**: a private database schema, a server half behind
`/api/p/plugin.tickets/...`, a full-screen helpdesk queue at `/p/plugin.tickets`, a dashboard summary widget and an AI
context provider. Nothing in this folder depends on the host app's source: it is installed as a folder, bundled by the
host, and uninstalled the same way — no rebuild, no restart, no registry entry.

| File | Purpose |
| --- | --- |
| `sidecar.plugin.json` | Manifest: id `plugin.tickets`, version `1.0.3`, `sidecarCompat: ^1.1.0`, permissions (`read`, `write`), storage (`schema`, no `kv`), the `tickets-home` page, eleven `apiRoutes`, and the declarative `nav` + `dashboardWidgets` extensions plus the `tickets-context` AI provider declaration. |
| `migrations/0001_init.sql` | The plugin's base schema: `tickets`, `ticket_notes`, `ticket_time_entries` and their indexes. Unqualified SQL only — the host applies it inside `plg_tickets_<hash>`. |
| `migrations/0002_ingestion_dedup.sql` | Adds `source` / `external_ticket_id` (and unique index) on `tickets` plus `source` / `external_event_id` (and unique index) on `ticket_notes` for idempotent bearer-token ingestion. |
| `server.ts` | The SERVER half, bundled to `dist/server.mjs`: all eleven route handlers (`ctx.db`, `ctx.actor`, `ctx.host.legacy.readTickets`) and the `tickets-context` AI context provider. Imports only `zod`. |
| `index.tsx` | The CLIENT half, bundled to `dist/client.mjs`: `TicketsPage` (queue filters, search, `?ticket=<id>` deep-linking, split detail view, notes thread, time tracking, create/delete, admin paginated legacy import) and `TicketsSummaryWidget`. Imports only `react`; icons are inline SVG. |

## Install

1. Sign in as an administrator and open **Settings → Modules**.
2. Install **Tickets** with one click from **Available to Install** (built-in catalog), or choose **Install Plugin → Local folder / Git repo** and point it at this repository.
3. The install compiles both halves, validates `migrations/*.sql`, and seeds the plugin **disabled**.
4. Enable it in the lifecycle card. The tables are created the first time the plugin's database is opened.
5. Open **Tickets** in the navigation, or go to `/p/plugin.tickets` (supports `?ticket=<id>` deep links).

## Table contract

The host's ticket bridge (AI tools, n8n sync, bearer ingestion bridge, plugin host API) reads/writes `tickets` and
`ticket_notes` in the plugin's schema and expects these exact column names: `id`, `ticket_number`, `title`, `type`,
`status`, `priority`, `requester_name`, `contact_id`, `created_at`, `updated_at`, `closed_at`, plus `source` and
`external_ticket_id` (unique index) on `tickets`, and `source` / `external_event_id` (unique index) on `ticket_notes`
from `migrations/0002_ingestion_dedup.sql`. `requester_email` and `tags` are additional columns used by this plugin's UI.
Notes live in `ticket_notes` and logged time in `ticket_time_entries`; both cascade on ticket delete.

## API

All routes are same-origin, session-authorised, and gated by `requiresPermission` before the handler runs.

| Method | Path | Permission | Behaviour |
| --- | --- | --- | --- |
| `GET` | `tickets` | `read` | List/filter with `?status=` (`all` \| `open` \| `new` \| `in_progress` \| `waiting` \| `done`), `?priority=`, `?search=` and `?limit=`. Returns `{ items, counts, securityLevel }`. |
| `POST` | `tickets` | `write` | Create a ticket. The number is generated as `T-XXXXXX`; a unique conflict is retried. |
| `GET` | `tickets/:id` | `read` | One ticket with its notes (oldest first) and time entries (newest first). |
| `PATCH` | `tickets/:id` | `write` | Update title, type, status, priority, requester, contact or tags. Moving to `done` stamps `closed_at`; any other status clears it; `updated_at` always refreshes. |
| `DELETE` | `tickets/:id` | `write` | Delete one ticket (notes and time entries cascade). |
| `POST` | `tickets/:id/notes` | `write` | Append a note (public or internal). The author is the host-established actor. |
| `DELETE` | `tickets/:id/notes/:noteId` | `write` | Delete one note of that ticket. |
| `POST` | `tickets/:id/time` | `write` | Log time from `durationSeconds` or an explicit `startAt`/`endAt` pair, with an optional note. |
| `DELETE` | `tickets/:id/time/:entryId` | `write` | Delete one time entry of that ticket. |
| `GET` | `stats` | `read` | `{ counts: { new, in_progress, waiting, done, open }, recent: [six most recently updated tickets] }`. |
| `POST` | `import-legacy` | `manage_settings` | One-time copy of the legacy platform tickets. Administrators only. |

Errors are fixed codes (`invalid_request`, `not_found`, `forbidden`, `unavailable`, `conflict`), never driver text.

## Import legacy tickets

`POST /api/p/plugin.tickets/import-legacy` accepts an optional `{ afterTicketId }` keyset cursor and calls the host's
read-only export `ctx.host.legacy.readTickets(cursor ? { afterTicketId: cursor } : undefined)` (administrators only).
Each request consumes up to 40 pages (500 tickets per page) and inserts rows idempotently:

- tickets use `ON CONFLICT (id) DO NOTHING`, with a row-by-row `ON CONFLICT DO NOTHING` fallback if a `ticket_number`
  collides with a ticket created in the meantime;
- notes and time entries are filtered to tickets that actually exist in this plugin, then inserted with
  `ON CONFLICT (id) DO NOTHING`.

The response is `{ importedTickets, importedNotes, importedTimeEntries, truncated, nextAfterTicketId }`, so running the
import twice is safe. Legacy ids and timestamps are preserved. The page exposes the same operation as **Import legacy
tickets** to administrators only and loops over `nextAfterTicketId` until `truncated === false`.

## AI context

`tickets-context` (declared in `extensionPoints.aiContextProviders`, implemented in `server.ts`) returns a bounded,
metadata-only projection: the status counts plus up to five `{ ticketNumber, title, status, priority, updatedAt }`
records. Requesters, e-mail addresses and notes never leave the plugin. It authorises against the host-established actor
and degrades to a fixed reason (`unauthenticated`, `unavailable`) instead of throwing.

## Storage

- **Schema** (`ctx.db`): `tickets`, `ticket_notes`, `ticket_time_entries`. Every statement is parameterized and targets
  unqualified table names. The host sets `search_path` for the plugin's own schema and denies writes while disabled.
- **KV** (`ctx.store`): not used by this version.

## Remove

**Remove from disk** in **Settings → Modules** disables the plugin and deletes the folder, keeping plugin data by
default. To also drop the schema, check the purge option and type `plugin.tickets` or `Tickets` exactly — that is
irreversible.

## Honest limits

- A plugin is trusted code: `permissions` is review metadata, not a sandbox.
- Import is a copy, not a sync: later edits in the legacy tickets module are not reflected here.
- The host-supplied page props are `{ subpath, apiBase }`; the read-only UI for viewers is driven by the actor security
  level the plugin's own API reports (and an optional `actor` prop when hand-mounted), never by client-side claims.
