/**
 * Sidecar SDK v1.1 runtime plugin "Tickets" (`plugin.tickets`) — SERVER half (`server.ts`).
 *
 * Bundled to `dist/server.mjs` at install time and imported ONLY by the host's runtime server loader, and only while this
 * plugin's persisted lifecycle row is `enabled`. It runs in the Sidecar process with the application's own privileges — it
 * is trusted code, not a sandbox.
 *
 * What the host gives this file (SDK 1.1 runtime server contract):
 *  - `ctx.db.query(text, params)` — parameterized SQL against THIS plugin's private schema. The host sets `search_path` to
 *    `plg_<slug>_<hash>` for every statement, so every table name is UNQUALIFIED (`tickets`, never `public.tickets`).
 *    Writes are denied while the plugin is disabled, and a statement must contain exactly one SQL statement.
 *  - `ctx.actor` (`{ userId, securityLevel, displayName }`, established by the host — never by request input),
 *    `ctx.params` (`tickets/:id`), `ctx.query` (the query string, as strings), `ctx.body` (the parsed JSON body, write
 *    methods only), `ctx.method`, `ctx.path` and `ctx.host` (read-only tickets/contacts/kb plus `legacy.*` exports).
 *  - the `tickets-context` AI context provider is called as `read(actor, input, { db, store, host })`, also after migrations.
 *
 * A handler returns plain JSON (sent as `200`), or `{ status, body }` when the status matters. The host owns
 * authentication, the permission check (`apiRoutes[].requiresPermission`), the 15 s timeout, the CSRF/origin rules and the
 * migration run that happens BEFORE the first handler call — so the tables already exist here.
 *
 * Import rules of the runtime server bundler are strict on purpose: only RELATIVE files and `zod`. No `node:*`, no npm
 * packages, no dynamic `import()`, no `require`. Failures return a fixed `{ error: '<code>' }`, never driver text.
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Host-provided context (documented shape, narrowed defensively)             */
/* -------------------------------------------------------------------------- */

type SqlDatabase = {
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        params?: readonly unknown[],
    ): Promise<Row[]>;
};

/** The host-established actor: `{ userId, securityLevel, displayName }`. */
type Actor = { userId?: string; id?: string; displayName?: string; securityLevel?: string } | null | undefined;

/** The read-only legacy export used by `POST import-legacy` (administrators only, enforced by the host). */
type LegacyHostApi = {
    readonly legacy?: {
        readonly readTickets?: () => Promise<unknown>;
    };
};

type RouteContext = {
    readonly pluginId?: string;
    readonly method?: string;
    readonly path?: string;
    readonly params?: Record<string, string | undefined>;
    readonly query?: Record<string, string | undefined>;
    readonly body?: unknown;
    readonly actor?: Actor;
    readonly db?: SqlDatabase;
    readonly host?: LegacyHostApi | null;
};

/** A handler may answer with plain JSON (200) or with `{ status, body }`. */
const ok = (body: unknown, status = 200) => ({ status, body });
const fail = (status: number, code: string) => ({ status, body: { error: code } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `ctx` is typed `unknown` by the host, so every field is narrowed instead of assumed. */
const asContext = (value: unknown): RouteContext => (isRecord(value) ? (value as RouteContext) : {});

/** Stable, opaque ids. Imported legacy ids are UUIDs, which this pattern also accepts. */
const ROW_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const asRowId = (value: unknown): string | null =>
    typeof value === 'string' && ROW_ID.test(value) ? value : null;

/** The acting user as the host established it (never from request input). */
const actorLabel = (actor: Actor): string => {
    const name = typeof actor?.displayName === 'string' ? actor.displayName.trim().slice(0, 80) : '';
    if (name) return name;
    const id = actor?.userId ?? actor?.id;
    return typeof id === 'string' && id.length > 0 ? id.slice(0, 64) : 'System';
};

/** Fixed, non-secret failure classification for a raw driver error (driver text never escapes). */
const sqlErrorCode = (error: unknown): string => {
    if (!isRecord(error)) return '';
    return typeof error.code === 'string' ? error.code : '';
};

/* -------------------------------------------------------------------------- */
/* Shapes                                                                    */
/* -------------------------------------------------------------------------- */

const STATUSES = ['new', 'in_progress', 'waiting', 'done'] as const;
type TicketStatus = (typeof STATUSES)[number];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
type TicketPriority = (typeof PRIORITIES)[number];
const TYPES = ['standard', 'internal'] as const;
type TicketType = (typeof TYPES)[number];

/** `all` and `open` are read-only views; they are never written to a row. */
const FILTERS = ['all', 'open', ...STATUSES] as const;
type StatusFilter = (typeof FILTERS)[number];

const asFilter = (value: unknown): StatusFilter | null =>
    typeof value === 'string' && (FILTERS as readonly string[]).includes(value) ? (value as StatusFilter) : null;
const asPriority = (value: unknown): TicketPriority | null =>
    typeof value === 'string' && (PRIORITIES as readonly string[]).includes(value) ? (value as TicketPriority) : null;

const MAX_TITLE = 200;
const MAX_REQUESTER = 120;
const MAX_EMAIL = 200;
const MAX_NOTE = 5_000;
const MAX_TIME_NOTE = 500;
const MAX_TAGS = 20;
const MAX_TAG = 40;
const MAX_LIST = 200;
const MAX_IMPORT_TICKETS = 2_000;
const MAX_IMPORT_NOTES = 20_000;
const MAX_IMPORT_TIME = 20_000;
const IMPORT_CHUNK = 50;
const MAX_DURATION_SECONDS = 7 * 24 * 60 * 60;
const MAX_TICKET_ATTEMPTS = 5;

const TICKET_COLUMNS = `id, ticket_number, title, type, status, priority, requester_name, requester_email,
    contact_id, tags,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
    CASE WHEN closed_at IS NULL THEN NULL
         ELSE to_char(closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS closed_at`;

const NOTE_COLUMNS = `id, ticket_id, content, author, is_internal, author_agent_id,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at`;

const TIME_COLUMNS = `id, ticket_id,
    to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS start_at,
    CASE WHEN end_at IS NULL THEN NULL
         ELSE to_char(end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS end_at,
    duration_seconds, note,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at_iso`;

const tagListSchema = z.array(z.string().trim().min(1).max(MAX_TAG)).max(MAX_TAGS);

const emailSchema = z.string().trim().max(MAX_EMAIL).refine(
    value => value.length === 0 || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
    'Expected an e-mail address.',
);

const createSchema = z.object({
    title: z.string().trim().min(1).max(MAX_TITLE),
    type: z.enum(TYPES).optional(),
    status: z.enum(STATUSES).optional(),
    priority: z.enum(PRIORITIES).optional(),
    requesterName: z.string().trim().max(MAX_REQUESTER).optional(),
    requesterEmail: emailSchema.optional(),
    contactId: z.string().trim().max(64).optional(),
    tags: tagListSchema.optional(),
}).strict();

const updateSchema = z.object({
    title: z.string().trim().min(1).max(MAX_TITLE).optional(),
    type: z.enum(TYPES).optional(),
    status: z.enum(STATUSES).optional(),
    priority: z.enum(PRIORITIES).optional(),
    requesterName: z.string().trim().max(MAX_REQUESTER).nullable().optional(),
    requesterEmail: z.union([emailSchema, z.literal(''), z.null()]).optional(),
    contactId: z.string().trim().max(64).nullable().optional(),
    tags: tagListSchema.optional(),
}).strict();

const addNoteSchema = z.object({
    content: z.string().trim().min(1).max(MAX_NOTE),
    isInternal: z.boolean().optional(),
}).strict();

const addTimeSchema = z.object({
    startAt: z.string().trim().max(40).optional(),
    endAt: z.string().trim().max(40).optional(),
    durationSeconds: z.number().int().min(1).max(MAX_DURATION_SECONDS).optional(),
    note: z.string().trim().max(MAX_TIME_NOTE).optional(),
}).strict();

/** Normalises stored JSON text (or an array/committed string) to a short, de-duplicated string list. */
const normaliseTags = (value: unknown): string[] => {
    const raw = typeof value === 'string' ? String(value).replace(/^\[|\]$/g, '').split(',') : Array.isArray(value) ? value : [];
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const entry of raw) {
        if (typeof entry !== 'string') continue;
        const tag = entry.replace(/^"|"$/g, '').trim().slice(0, MAX_TAG);
        const key = tag.toLowerCase();
        if (tag.length === 0 || seen.has(key)) continue;
        seen.add(key);
        tags.push(tag);
        if (tags.length >= MAX_TAGS) break;
    }
    return tags;
};

const withTags = (row: Record<string, unknown>): Record<string, unknown> => ({ ...row, tags: normaliseTags(row.tags) });

/** A bounded read of one query-string value. */
const queryText = (ctx: RouteContext, key: string, max: number): string => {
    const raw = ctx.query?.[key];
    return typeof raw === 'string' ? raw.trim().slice(0, max).toLowerCase() : '';
};

const queryLimit = (ctx: RouteContext): number => {
    const raw = Number.parseInt(queryText(ctx, 'limit', 8), 10);
    return Number.isFinite(raw) ? Math.min(MAX_LIST, Math.max(1, raw)) : MAX_LIST;
};

const isViewer = (actor: Actor): boolean => actor?.securityLevel === 'viewer';

const newId = (): string => {
    const source = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
    return source.toLowerCase();
};

/** `T-` plus 6 random alphanumerics. Collisions are retried by `createTicket`/import. */
const newTicketNumber = (): string => {
    const raw = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '')
        : Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    return `T-${raw.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase()}`;
};

/** Bounded ISO timestamp, or `null` when the value is not a usable date. */
const timestamp = (value: unknown): string | null => {
    if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
    return null;
};

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');

/* -------------------------------------------------------------------------- */
/* Routes (ids match `apiRoutes[].id` in sidecar.plugin.json, exactly)         */
/* -------------------------------------------------------------------------- */

/**
 * GET tickets — list/filter by `?status=` (`all` | `open` | `new` | `in_progress` | `waiting` | `done`), `?priority=` and
 * `?search=` (title, number, requester). Returns the rows, the per-status counts for the filter tabs and the actor's
 * security level so the page can render a read-only UI for viewers.
 */
const listTickets = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const requested = asFilter(queryText(ctx, 'status', 20)) ?? 'all';
    const priority = asPriority(queryText(ctx, 'priority', 20));
    const search = queryText(ctx, 'search', 80) || queryText(ctx, 'q', 80);
    const limit = queryLimit(ctx);

    const where: string[] = [];
    const params: unknown[] = [];
    if (requested === 'open') where.push(`status <> 'done'`);
    else if (requested !== 'all') {
        params.push(requested);
        where.push(`status = $${params.length}`);
    }
    if (priority) {
        params.push(priority);
        where.push(`priority = $${params.length}`);
    }
    if (search.length > 0) {
        params.push(`%${search}%`);
        where.push(`(title ILIKE $${params.length} OR ticket_number ILIKE $${params.length}
            OR requester_name ILIKE $${params.length} OR requester_email ILIKE $${params.length})`);
    }
    params.push(limit);

    try {
        const rows = await database.query(
            `SELECT ${TICKET_COLUMNS} FROM tickets${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}
              ORDER BY updated_at DESC, id ASC LIMIT $${params.length}`,
            params,
        );
        const counted = await database.query(
            `SELECT status, count(*)::int AS total FROM tickets GROUP BY status`,
        );
        const counts = { new: 0, in_progress: 0, waiting: 0, done: 0 };
        for (const row of counted) {
            const status = row.status;
            if (status === 'new' || status === 'in_progress' || status === 'waiting' || status === 'done') {
                counts[status] = Number(row.total ?? 0);
            }
        }
        return ok({
            items: rows.map(withTags),
            counts,
            securityLevel: typeof ctx.actor?.securityLevel === 'string' ? ctx.actor.securityLevel : 'viewer',
        });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** POST tickets — create one ticket. The ticket number is generated and re-generated on a unique conflict. */
const createTicket = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const parsed = createSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const input = parsed.data;
    const tags = normaliseTags(input.tags);
    const requesterEmail = input.requesterEmail && input.requesterEmail.length > 0 ? input.requesterEmail : null;

    for (let attempt = 0; attempt < MAX_TICKET_ATTEMPTS; attempt += 1) {
        try {
            const rows = await database.query(
                `INSERT INTO tickets (id, ticket_number, title, type, status, priority, requester_name,
                        requester_email, contact_id, tags, closed_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb,
                         CASE WHEN $5 = 'done' THEN now() ELSE NULL END)
                 RETURNING ${TICKET_COLUMNS}`,
                [
                    newId(),
                    newTicketNumber(),
                    input.title,
                    input.type ?? 'standard',
                    input.status ?? 'new',
                    input.priority ?? 'normal',
                    input.requesterName && input.requesterName.length > 0 ? input.requesterName : null,
                    requesterEmail,
                    input.contactId && input.contactId.length > 0 ? input.contactId : null,
                    JSON.stringify(tags),
                ],
            );
            return ok({ item: rows[0] ? withTags(rows[0]) : null }, 201);
        } catch (error) {
            if (sqlErrorCode(error) === '23505') continue;
            return fail(503, 'unavailable');
        }
    }
    return fail(503, 'conflict');
};

/** GET tickets/:id — one ticket with its notes (oldest first) and time entries (newest first). */
const getTicket = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asRowId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(`SELECT ${TICKET_COLUMNS} FROM tickets WHERE id = $1`, [id]);
        if (!rows[0]) return fail(404, 'not_found');
        const notes = await database.query(
            `SELECT ${NOTE_COLUMNS} FROM ticket_notes WHERE ticket_id = $1 ORDER BY created_at ASC, id ASC LIMIT 500`,
            [id],
        );
        const entries = await database.query(
            `SELECT ${TIME_COLUMNS} FROM ticket_time_entries WHERE ticket_id = $1 ORDER BY start_at DESC, id DESC LIMIT 500`,
            [id],
        );
        return ok({
            item: withTags(rows[0]),
            notes,
            timeEntries: entries,
            securityLevel: typeof ctx.actor?.securityLevel === 'string' ? ctx.actor.securityLevel : 'viewer',
        });
    } catch {
        return fail(503, 'unavailable');
    }
};

/**
 * PATCH tickets/:id — update any editable field. Moving a ticket to `done` stamps `closed_at = now()`, moving it anywhere
 * else clears it, and every update refreshes `updated_at`.
 */
const updateTicket = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asRowId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');
    const parsed = updateSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const input = parsed.data;
    const keys = Object.keys(input);
    if (keys.length === 0) return fail(400, 'invalid_request');

    const hasRequesterName = input.requesterName !== undefined;
    const hasRequesterEmail = input.requesterEmail !== undefined;
    const hasContact = input.contactId !== undefined;

    try {
        const rows = await database.query(
            `UPDATE tickets SET
                title = COALESCE($2, title),
                type = COALESCE($3, type),
                status = COALESCE($4, status),
                priority = COALESCE($5, priority),
                requester_name = CASE WHEN $6::boolean THEN $7 ELSE requester_name END,
                requester_email = CASE WHEN $8::boolean THEN $9 ELSE requester_email END,
                contact_id = CASE WHEN $10::boolean THEN $11 ELSE contact_id END,
                tags = COALESCE($12::jsonb, tags),
                closed_at = CASE
                    WHEN $4::text IS NULL THEN closed_at
                    WHEN $4 = 'done' THEN now()
                    ELSE NULL
                END,
                updated_at = now()
              WHERE id = $1
              RETURNING ${TICKET_COLUMNS}`,
            [
                id,
                input.title ?? null,
                input.type ?? null,
                input.status ?? null,
                input.priority ?? null,
                hasRequesterName,
                hasRequesterName ? (input.requesterName && input.requesterName.length > 0 ? input.requesterName : null) : null,
                hasRequesterEmail,
                hasRequesterEmail ? (input.requesterEmail && input.requesterEmail.length > 0 ? input.requesterEmail : null) : null,
                hasContact,
                hasContact ? (input.contactId && input.contactId.length > 0 ? input.contactId : null) : null,
                input.tags === undefined ? null : JSON.stringify(normaliseTags(input.tags)),
            ],
        );
        return rows[0] ? ok({ item: withTags(rows[0]) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/** DELETE tickets/:id — remove one ticket (its notes and time entries cascade). */
const deleteTicket = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asRowId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    try {
        const rows = await database.query('DELETE FROM tickets WHERE id = $1 RETURNING id', [id]);
        return rows[0] ? ok({ deleted: String(rows[0].id ?? id) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/**
 * POST tickets/:id/notes — append one note thread entry. The author is the host-established actor.
 * Human note creation never accepts `authorAgentId`/`author_agent_id` (`.strict()` rejects them and the INSERT leaves
 * `author_agent_id` and `idempotency_key` NULL).
 */
const addNote = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const ticketId = asRowId(ctx.params?.id);
    if (!ticketId) return fail(400, 'invalid_request');
    const parsed = addNoteSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(
            `INSERT INTO ticket_notes (id, ticket_id, content, author, is_internal)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING ${NOTE_COLUMNS}`,
            [newId(), ticketId, parsed.data.content, actorLabel(ctx.actor), parsed.data.isInternal ?? true],
        );
        if (!rows[0]) return fail(503, 'unavailable');
        await database.query('UPDATE tickets SET updated_at = now() WHERE id = $1', [ticketId]);
        return ok({ item: rows[0] }, 201);
    } catch (error) {
        return sqlErrorCode(error) === '23503' ? fail(404, 'not_found') : fail(503, 'unavailable');
    }
};

/** DELETE tickets/:id/notes/:noteId — remove one note of this ticket only. */
const deleteNote = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const ticketId = asRowId(ctx.params?.id);
    const noteId = asRowId(ctx.params?.noteId);
    if (!ticketId || !noteId) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(
            'DELETE FROM ticket_notes WHERE id = $1 AND ticket_id = $2 RETURNING id',
            [noteId, ticketId],
        );
        return rows[0] ? ok({ deleted: String(rows[0].id ?? noteId) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

type NormalisedTime = { startAt: string; endAt: string; durationSeconds: number };

/** Resolves a logged-time request into a start/end pair and a positive duration. */
const normaliseTime = (input: z.infer<typeof addTimeSchema>, now: Date): NormalisedTime | null => {
    const start = timestamp(input.startAt);
    const end = timestamp(input.endAt);
    if (input.startAt !== undefined && start === null) return null;
    if (input.endAt !== undefined && end === null) return null;
    if (start && end) {
        const seconds = Math.round((Date.parse(end) - Date.parse(start)) / 1000);
        if (seconds <= 0 || seconds > MAX_DURATION_SECONDS) return null;
        return { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString(), durationSeconds: seconds };
    }
    const explicit = input.durationSeconds;
    if (explicit !== undefined) {
        const endAt = end ?? now.toISOString();
        return {
            startAt: start ?? new Date(Date.parse(endAt) - explicit * 1000).toISOString(),
            endAt,
            durationSeconds: explicit,
        };
    }
    if (start) {
        const seconds = Math.round((now.getTime() - Date.parse(start)) / 1000);
        if (seconds <= 0 || seconds > MAX_DURATION_SECONDS) return null;
        return { startAt: start, endAt: now.toISOString(), durationSeconds: seconds };
    }
    return null;
};

/** POST tickets/:id/time — log a time entry (`durationSeconds` or an explicit `startAt`/`endAt` pair). */
const addTime = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const ticketId = asRowId(ctx.params?.id);
    if (!ticketId) return fail(400, 'invalid_request');
    const parsed = addTimeSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const entry = normaliseTime(parsed.data, new Date());
    if (!entry) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(
            `INSERT INTO ticket_time_entries (id, ticket_id, start_at, end_at, duration_seconds, note)
             VALUES ($1, $2, $3::timestamptz, $4::timestamptz, $5, $6)
             RETURNING ${TIME_COLUMNS}`,
            [
                newId(),
                ticketId,
                entry.startAt,
                entry.endAt,
                entry.durationSeconds,
                parsed.data.note && parsed.data.note.length > 0 ? parsed.data.note : null,
            ],
        );
        if (!rows[0]) return fail(503, 'unavailable');
        await database.query('UPDATE tickets SET updated_at = now() WHERE id = $1', [ticketId]);
        return ok({ item: rows[0] }, 201);
    } catch (error) {
        return sqlErrorCode(error) === '23503' ? fail(404, 'not_found') : fail(503, 'unavailable');
    }
};

/** DELETE tickets/:id/time/:entryId — remove one time entry of this ticket only. */
const deleteTime = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const ticketId = asRowId(ctx.params?.id);
    const entryId = asRowId(ctx.params?.entryId);
    if (!ticketId || !entryId) return fail(400, 'invalid_request');

    try {
        const rows = await database.query(
            'DELETE FROM ticket_time_entries WHERE id = $1 AND ticket_id = $2 RETURNING id',
            [entryId, ticketId],
        );
        return rows[0] ? ok({ deleted: String(rows[0].id ?? entryId) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

type Counts = { new: number; in_progress: number; waiting: number; done: number; open: number };

/** Counts of every lifecycle status plus `open` (everything not `done`). */
const readCounts = async (database: SqlDatabase): Promise<Counts> => {
    const counted = await database.query(`SELECT status, count(*)::int AS total FROM tickets GROUP BY status`);
    const counts = { new: 0, in_progress: 0, waiting: 0, done: 0 };
    for (const row of counted) {
        const status = row.status;
        if (status === 'new' || status === 'in_progress' || status === 'waiting' || status === 'done') {
            counts[status] = Number(row.total ?? 0);
        }
    }
    return { ...counts, open: counts.new + counts.in_progress + counts.waiting };
};

/** GET stats — dashboard summary: the status counts and the six most recently updated tickets. */
const ticketStats = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    try {
        const counts = await readCounts(database);
        const recent = await database.query(
            `SELECT ${TICKET_COLUMNS} FROM tickets ORDER BY updated_at DESC, id ASC LIMIT 6`,
        );
        return ok({ counts, recent: recent.map(withTags) });
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* One-time legacy import (administrators only)                                */
/* -------------------------------------------------------------------------- */

type NormalisedTicket = {
    id: string;
    ticketNumber: string;
    title: string;
    type: TicketType;
    status: TicketStatus;
    priority: TicketPriority;
    requesterName: string | null;
    requesterEmail: string | null;
    contactId: string | null;
    tags: string[];
    createdAt: string | null;
    updatedAt: string | null;
    closedAt: string | null;
};

type NormalisedNote = { id: string; ticketId: string; content: string; author: string; isInternal: boolean; createdAt: string | null };
type NormalisedTimeEntry = { id: string; ticketId: string; startAt: string; endAt: string | null; durationSeconds: number | null; note: string | null; createdAt: string | null };

const asStatus = (value: unknown): TicketStatus =>
    typeof value === 'string' && (STATUSES as readonly string[]).includes(value) ? (value as TicketStatus) : 'new';
const asPriorityValue = (value: unknown): TicketPriority =>
    typeof value === 'string' && (PRIORITIES as readonly string[]).includes(value) ? (value as TicketPriority) : 'normal';
const asType = (value: unknown): TicketType => (value === 'internal' ? 'internal' : 'standard');

const optionalText = (value: unknown, max: number): string | null => {
    const trimmed = text(value, max).trim();
    return trimmed.length > 0 ? trimmed : null;
};

/** A deterministic fallback number for a legacy ticket that lost its own, so a re-import stays idempotent. */
const fallbackTicketNumber = (id: string): string => {
    const suffix = id.replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase();
    return `T-${suffix.length > 0 ? suffix : id.slice(0, 6).toUpperCase()}`;
};

/** Maps one legacy ticket row; unreadable rows are skipped, never guessed. */
const normaliseLegacyTicket = (value: unknown): NormalisedTicket | null => {
    if (!isRecord(value)) return null;
    const id = asRowId(value.id);
    if (!id) return null;
    const title = text(value.title, MAX_TITLE).trim();
    if (title.length === 0) return null;
    const number = optionalText(value.ticketNumber ?? value.ticket_number, 32);
    return {
        id,
        ticketNumber: number ?? fallbackTicketNumber(id),
        title,
        type: asType(value.type),
        status: asStatus(value.status),
        priority: asPriorityValue(value.priority),
        requesterName: optionalText(value.requesterName ?? value.requester_name, MAX_REQUESTER),
        requesterEmail: optionalText(value.requesterEmail ?? value.requester_email, MAX_EMAIL),
        contactId: optionalText(value.contactId ?? value.contact_id, 64),
        tags: normaliseTags(value.tags),
        createdAt: timestamp(value.createdAt ?? value.created_at),
        updatedAt: timestamp(value.updatedAt ?? value.updated_at),
        closedAt: timestamp(value.closedAt ?? value.closed_at),
    };
};

/** Maps one legacy note row that belongs to an imported ticket. */
const normaliseLegacyNote = (value: unknown, ticketIds: ReadonlySet<string>): NormalisedNote | null => {
    if (!isRecord(value)) return null;
    const id = asRowId(value.id);
    const ticketId = asRowId(value.ticketId ?? value.ticket_id);
    const content = text(value.content, 20_000).trim();
    if (!id || !ticketId || content.length === 0 || !ticketIds.has(ticketId)) return null;
    return {
        id,
        ticketId,
        content,
        author: optionalText(value.author, 80) ?? 'System',
        isInternal: value.isInternal !== false && value.is_internal !== false,
        createdAt: timestamp(value.createdAt ?? value.created_at),
    };
};

/** Maps one legacy time-entry row that belongs to an imported ticket. */
const normaliseLegacyTimeEntry = (value: unknown, ticketIds: ReadonlySet<string>): NormalisedTimeEntry | null => {
    if (!isRecord(value)) return null;
    const id = asRowId(value.id);
    const ticketId = asRowId(value.ticketId ?? value.ticket_id);
    const startAt = timestamp(value.startAt ?? value.start_at);
    if (!id || !ticketId || startAt === null || !ticketIds.has(ticketId)) return null;
    const endAt = timestamp(value.endAt ?? value.end_at);
    const rawDuration = value.durationSeconds ?? value.duration_seconds;
    const durationSeconds = typeof rawDuration === 'number' && Number.isFinite(rawDuration)
        ? Math.max(0, Math.min(MAX_DURATION_SECONDS, Math.round(rawDuration)))
        : endAt
            ? Math.max(0, Math.min(MAX_DURATION_SECONDS, Math.round((Date.parse(endAt) - Date.parse(startAt)) / 1000)))
            : null;
    return {
        id,
        ticketId,
        startAt,
        endAt,
        durationSeconds,
        note: optionalText(value.note, MAX_TIME_NOTE),
        createdAt: timestamp(value.createdAt ?? value.created_at),
    };
};

/** Inserts one chunk of ticket rows. A unique conflict falls back to row-by-row `ON CONFLICT DO NOTHING`. */
const insertTicketChunk = async (database: SqlDatabase, chunk: readonly NormalisedTicket[]): Promise<number> => {
    const values = chunk.map((_, index) => {
        const base = index * 13;
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7},
            $${base + 8}, $${base + 9}, $${base + 10}::jsonb, COALESCE($${base + 11}::timestamptz, now()),
            COALESCE($${base + 12}::timestamptz, now()), $${base + 13}::timestamptz)`;
    }).join(', ');
    const params = chunk.flatMap(ticket => [
        ticket.id,
        ticket.ticketNumber,
        ticket.title,
        ticket.type,
        ticket.status,
        ticket.priority,
        ticket.requesterName,
        ticket.requesterEmail,
        ticket.contactId,
        JSON.stringify(ticket.tags),
        ticket.createdAt,
        ticket.updatedAt,
        ticket.closedAt,
    ]);
    const sql = `INSERT INTO tickets (id, ticket_number, title, type, status, priority, requester_name,
            requester_email, contact_id, tags, created_at, updated_at, closed_at)
        VALUES ${values}
        ON CONFLICT (id) DO NOTHING
        RETURNING id`;
    try {
        const rows = await database.query(sql, params);
        return rows.length;
    } catch (error) {
        if (sqlErrorCode(error) !== '23505') throw error;
        // A `ticket_number` that appeared after the pre-check: insert that row alone, skipping any conflict.
        let inserted = 0;
        for (const ticket of chunk) {
            const rows = await database.query(
                `INSERT INTO tickets (id, ticket_number, title, type, status, priority, requester_name,
                        requester_email, contact_id, tags, created_at, updated_at, closed_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb,
                         COALESCE($11::timestamptz, now()), COALESCE($12::timestamptz, now()), $13::timestamptz)
                 ON CONFLICT DO NOTHING
                 RETURNING id`,
                [
                    ticket.id,
                    ticket.ticketNumber,
                    ticket.title,
                    ticket.type,
                    ticket.status,
                    ticket.priority,
                    ticket.requesterName,
                    ticket.requesterEmail,
                    ticket.contactId,
                    JSON.stringify(ticket.tags),
                    ticket.createdAt,
                    ticket.updatedAt,
                    ticket.closedAt,
                ],
            );
            inserted += rows.length;
        }
        return inserted;
    }
};

const chunked = <T,>(rows: readonly T[], size: number): T[][] => {
    const chunks: T[][] = [];
    for (let start = 0; start < rows.length; start += size) chunks.push(rows.slice(start, start + size));
    return chunks;
};

/**
 * POST import-legacy — copies the legacy platform Tickets module into this plugin once. Ticket rows use
 * `ON CONFLICT (id) DO NOTHING` (and fall back to `ON CONFLICT DO NOTHING` for a ticket-number collision), notes and time
 * entries are filtered against the tickets that actually exist, so a repeated import inserts nothing twice.
 */
const importLegacy = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    if (ctx.actor?.securityLevel !== 'administrator') return fail(403, 'forbidden');
    const reader = ctx.host?.legacy?.readTickets;
    if (typeof reader !== 'function') return fail(503, 'unavailable');

    const body = isRecord(ctx.body) ? ctx.body : {};
    let cursor: string | null = typeof body.afterTicketId === 'string' && body.afterTicketId.length > 0 ? body.afterTicketId : null;
    let importedTickets = 0;
    let importedNotes = 0;
    let importedTimeEntries = 0;
    let stillTruncated = false;

    try {
        for (let pageIndex = 0; pageIndex < 40; pageIndex++) {
            let exported: unknown;
            try {
                exported = await (reader as (opts?: { afterTicketId?: string }) => Promise<unknown>)(
                    cursor ? { afterTicketId: cursor } : undefined,
                );
            } catch (error) {
                const code = isRecord(error) ? error.code : undefined;
                return code === 'forbidden' ? fail(403, 'forbidden') : fail(503, 'unavailable');
            }
            const source = isRecord(exported) ? exported : {};
            const rawTickets = Array.isArray(source.tickets) ? source.tickets : [];
            const rawNotes = Array.isArray(source.notes) ? source.notes : [];
            const rawTime = Array.isArray(source.timeEntries) ? source.timeEntries : [];

            const tickets: NormalisedTicket[] = [];
            for (const entry of rawTickets) {
                const ticket = normaliseLegacyTicket(entry);
                if (ticket) tickets.push(ticket);
            }

            const ids = tickets.map(ticket => ticket.id);
            const numbers = tickets.map(ticket => ticket.ticketNumber);
            const takenIds = new Set<string>();
            const takenNumbers = new Set<string>();
            if (ids.length > 0) {
                const taken = await database.query(
                    `SELECT id, ticket_number FROM tickets WHERE id = ANY($1::text[]) OR ticket_number = ANY($2::text[])`,
                    [ids, numbers],
                );
                for (const row of taken) {
                    if (typeof row.id === 'string') takenIds.add(row.id);
                    if (typeof row.ticket_number === 'string') takenNumbers.add(row.ticket_number);
                }
            }
            const pending = tickets.filter(ticket => !takenIds.has(ticket.id) && !takenNumbers.has(ticket.ticketNumber));
            for (const chunk of chunked(pending, IMPORT_CHUNK)) importedTickets += await insertTicketChunk(database, chunk);

            const present = new Set<string>();
            if (ids.length > 0) {
                const presentRows = await database.query(
                    `SELECT id FROM tickets WHERE id = ANY($1::text[])`,
                    [ids],
                );
                for (const row of presentRows) if (typeof row.id === 'string') present.add(row.id);
            }

            const notes: NormalisedNote[] = [];
            for (const entry of rawNotes) {
                const note = normaliseLegacyNote(entry, present);
                if (note) notes.push(note);
            }
            const existingNotes = new Set<string>();
            if (notes.length > 0) {
                const rows = await database.query(
                    `SELECT id FROM ticket_notes WHERE id = ANY($1::text[])`,
                    [notes.map(note => note.id)],
                );
                for (const row of rows) if (typeof row.id === 'string') existingNotes.add(row.id);
            }
            const pendingNotes = notes.filter(note => !existingNotes.has(note.id));
            for (const chunk of chunked(pendingNotes, IMPORT_CHUNK)) {
                const values = chunk.map((_, index) => {
                    const base = index * 6;
                    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5},
                        COALESCE($${base + 6}::timestamptz, now()))`;
                }).join(', ');
                const params = chunk.flatMap(note => [
                    note.id, note.ticketId, note.content, note.author, note.isInternal, note.createdAt,
                ]);
                const rows = await database.query(
                    `INSERT INTO ticket_notes (id, ticket_id, content, author, is_internal, created_at)
                     VALUES ${values}
                     ON CONFLICT (id) DO NOTHING
                     RETURNING id`,
                    params,
                );
                importedNotes += rows.length;
            }

            const entries: NormalisedTimeEntry[] = [];
            for (const entry of rawTime) {
                const normalised = normaliseLegacyTimeEntry(entry, present);
                if (normalised) entries.push(normalised);
            }
            const existingEntries = new Set<string>();
            if (entries.length > 0) {
                const rows = await database.query(
                    `SELECT id FROM ticket_time_entries WHERE id = ANY($1::text[])`,
                    [entries.map(entry => entry.id)],
                );
                for (const row of rows) if (typeof row.id === 'string') existingEntries.add(row.id);
            }
            const pendingEntries = entries.filter(entry => !existingEntries.has(entry.id));
            for (const chunk of chunked(pendingEntries, IMPORT_CHUNK)) {
                const values = chunk.map((_, index) => {
                    const base = index * 7;
                    return `($${base + 1}, $${base + 2}, $${base + 3}::timestamptz, $${base + 4}::timestamptz,
                        $${base + 5}, $${base + 6}, COALESCE($${base + 7}::timestamptz, now()))`;
                }).join(', ');
                const params = chunk.flatMap(entry => [
                    entry.id, entry.ticketId, entry.startAt, entry.endAt,
                    entry.durationSeconds, entry.note, entry.createdAt,
                ]);
                const rows = await database.query(
                    `INSERT INTO ticket_time_entries (id, ticket_id, start_at, end_at, duration_seconds, note, created_at)
                     VALUES ${values}
                     ON CONFLICT (id) DO NOTHING
                     RETURNING id`,
                    params,
                );
                importedTimeEntries += rows.length;
            }

            const nextCursor = typeof source.nextAfterTicketId === 'string' && source.nextAfterTicketId.length > 0
                ? source.nextAfterTicketId : null;
            if (source.truncated !== true || !nextCursor || nextCursor === cursor) {
                cursor = null;
                stillTruncated = false;
                break;
            }
            cursor = nextCursor;
            stillTruncated = true;
        }

        return ok({ importedTickets, importedNotes, importedTimeEntries, truncated: stillTruncated, nextAfterTicketId: cursor });
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* AI context provider                                                        */
/* -------------------------------------------------------------------------- */

const ticketsContextProvider = {
    id: 'tickets-context',
    label: 'Tickets',
    scope: 'custom' as const,
    description: 'Metadata-only summary of open ticket counts.',
    /** Validated by the host BEFORE `read` runs; this provider takes no input. */
    inputSchema: z.object({}).strict(),
    /**
     * Bounded, non-secret projection: status counts and the five most recently updated ticket titles. Requesters, e-mail
     * addresses and notes never leave the plugin. Authorisation is decided from the host-established actor, and any
     * failure degrades to a fixed reason instead of leaking driver text.
     */
    async read(actor: Actor, _input: unknown, ctx?: RouteContext) {
        const id = actor?.userId ?? actor?.id;
        if (typeof id !== 'string' || id.length === 0) {
            return { data: { available: false, reason: 'unauthenticated' } };
        }
        const database = ctx?.db;
        if (!database) return { data: { available: false, reason: 'unavailable' } };
        try {
            const counts = await readCounts(database);
            const recent = await database.query(
                `SELECT ticket_number, title, status, priority, updated_at FROM tickets
                  ORDER BY updated_at DESC, id ASC LIMIT 5`,
            );
            return {
                data: {
                    available: true,
                    counts,
                    recent: recent.map(row => ({
                        ticketNumber: text(row.ticket_number, 32),
                        title: text(row.title, MAX_TITLE),
                        status: asStatus(row.status),
                        priority: asPriorityValue(row.priority),
                        updatedAt: timestamp(row.updated_at),
                    })).filter(ticket => ticket.title.length > 0),
                },
                sources: [{ type: 'plugin', label: 'Tickets', ref: 'plugin.tickets' }],
            };
        } catch {
            return { data: { available: false, reason: 'unavailable' } };
        }
    },
};

/** SDK 1.1 server entry: route ids MUST match `apiRoutes[].id`; method, path and permission come from the manifest. */
export const routes = [
    { id: 'list-tickets', handler: listTickets },
    { id: 'create-ticket', handler: createTicket },
    { id: 'get-ticket', handler: getTicket },
    { id: 'update-ticket', handler: updateTicket },
    { id: 'delete-ticket', handler: deleteTicket },
    { id: 'add-note', handler: addNote },
    { id: 'delete-note', handler: deleteNote },
    { id: 'add-time', handler: addTime },
    { id: 'delete-time', handler: deleteTime },
    { id: 'ticket-stats', handler: ticketStats },
    { id: 'import-legacy', handler: importLegacy },
];

export const aiContextProviders = [ticketsContextProvider];

export default { routes, aiContextProviders };
