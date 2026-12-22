/**
 * Sidecar SDK v1.1 runtime plugin "Tickets" (`plugin.tickets`) — CLIENT half (`index.tsx`).
 *
 * Bundled to `dist/client.mjs` at install time and imported in the browser from this app's own
 * `/api/plugins/plugin.tickets/assets/client.mjs`. The installer rewrites `react` and `react/jsx-runtime` to shims, so the
 * components share the host's single React instance — but the bundle may import ONLY `react`: no app modules, no
 * `node:*`, no npm packages. Icons are therefore small inline SVGs instead of `lucide-react`.
 *
 * Two contributions:
 *  - `pages`: the full-screen ticket queue mounted at `/p/plugin.tickets` (it receives `{ subpath, apiBase }`);
 *  - `dashboardWidgets`: a compact open-ticket summary card on the dashboard.
 *
 * Every data call is a same-origin `fetch` against `/api/p/plugin.tickets/...`, i.e. this plugin's own `server.ts` behind the
 * host's permission gate (`requiresPermission` in the manifest). The server owns authorisation; the UI renders a read-only
 * variant when the host-established actor is a viewer, and only administrators see the legacy import action.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

type TicketStatus = 'new' | 'in_progress' | 'waiting' | 'done';
type TicketPriority = 'low' | 'normal' | 'high' | 'urgent';
type TicketType = 'standard' | 'internal';
type StatusFilter = 'all' | 'open' | TicketStatus;

type Ticket = {
    id: string;
    ticket_number: string;
    title: string;
    type: TicketType;
    status: TicketStatus;
    priority: TicketPriority;
    requester_name: string;
    requester_email: string;
    contact_id: string;
    tags: string[];
    created_at: string;
    updated_at: string;
    closed_at: string | null;
};

type TicketNote = {
    id: string;
    ticket_id: string;
    content: string;
    author: string;
    is_internal: boolean;
    created_at: string;
    authorAgentId: string | null;
    authorName: string | null;
};

type AgentMeta = {
    displayName: string;
    accentColor: string;
    hasAvatar: boolean;
    hasPortrait: boolean;
    assetsUpdatedAt: string | null;
};

type BuiltInAgent = { displayName: string; accentColor: string };

type TimeEntry = {
    id: string;
    ticket_id: string;
    start_at: string;
    end_at: string | null;
    duration_seconds: number | null;
    note: string;
    created_at: string;
};

type TicketDetail = {
    item: Ticket;
    notes: TicketNote[];
    timeEntries: TimeEntry[];
    securityLevel: string;
};

type Counts = { new: number; in_progress: number; waiting: number; done: number };
type StatsPayload = { counts: Counts & { open: number }; recent: Ticket[] };

type TicketForm = {
    title: string;
    type: TicketType;
    status: TicketStatus;
    priority: TicketPriority;
    requesterName: string;
    requesterEmail: string;
    tags: string;
};

/** Both host-supplied props are optional so a hand-mounted component still works in a standalone bundle. */
type PageProps = { subpath?: string; apiBase?: string; actor?: { securityLevel?: string } };
type WidgetProps = { accountDisplayName?: string };

const DEFAULT_API_BASE = '/api/p/plugin.tickets';

const STATUS_VALUES: readonly TicketStatus[] = ['new', 'in_progress', 'waiting', 'done'];
const PRIORITY_VALUES: readonly TicketPriority[] = ['low', 'normal', 'high', 'urgent'];
const TYPE_VALUES: readonly TicketType[] = ['standard', 'internal'];

const STATUS_LABELS: Record<TicketStatus, string> = {
    new: 'New',
    in_progress: 'In Progress',
    waiting: 'Waiting',
    done: 'Done',
};
const PRIORITY_LABELS: Record<TicketPriority, string> = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' };
const TYPE_LABELS: Record<TicketType, string> = { standard: 'Standard', internal: 'Internal' };

const STATUS_BADGES: Record<TicketStatus, string> = {
    new: 'bg-blue-600 text-white',
    in_progress: 'bg-emerald-600 text-white',
    waiting: 'bg-amber-900 text-amber-100',
    done: 'bg-zinc-800 text-zinc-300',
};
const PRIORITY_BADGES: Record<TicketPriority, string> = {
    low: 'bg-zinc-800 text-zinc-300',
    normal: 'dark:bg-zinc-700 text-zinc-100',
    high: 'bg-amber-900 text-amber-100',
    urgent: 'bg-red-600 text-white',
};

const FILTERS: readonly { id: StatusFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'open', label: 'Open' },
    { id: 'new', label: 'New' },
    { id: 'in_progress', label: 'In progress' },
    { id: 'waiting', label: 'Waiting' },
    { id: 'done', label: 'Done' },
];

const CARD = 'app-panel';
const SUB_CARD = 'app-panel-muted';
const INPUT = 'app-control w-full px-3 py-2 text-sm';
const SELECT = 'app-control h-10 w-full min-w-0 px-3 text-sm';
const LABEL = 'text-xs font-medium text-zinc-700 dark:text-zinc-300';
const PRIMARY_BUTTON = 'app-primary-button app-touch-target';
const SECONDARY_BUTTON = 'app-secondary-button app-touch-target';
const DANGER_BUTTON = 'app-danger-button app-touch-target';

const BUILTIN_AGENTS: Record<string, BuiltInAgent> = {
    dispatcher: { displayName: 'Dispatcher', accentColor: '#8c7ab1' },
    patch: { displayName: 'Patch', accentColor: '#d48a3a' },
    ledger: { displayName: 'Ledger', accentColor: '#8e7bb6' },
    mote: { displayName: 'Mote', accentColor: '#a9cdbf' },
    spark: { displayName: 'Spark', accentColor: '#f1c44f' },
    scribe: { displayName: 'Scribe', accentColor: '#c36a87' },
};
const AGENT_ACCENT_PATTERN = /^#[0-9a-f]{6}$/i;
const DEFAULT_AGENT_ACCENT = '#71717a';
const AI_AGENTS_ENDPOINT = '/api/p/plugin.ai/agents';

const humaniseAgentId = (value: string): string => {
    const words = value.trim().split(/[-_\s]+/).filter(Boolean);
    if (words.length === 0) return 'AI';
    return words.map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
};

const builtInAgent = (id: string): BuiltInAgent | undefined => BUILTIN_AGENTS[id.trim().toLowerCase()];

const ERROR_COPY: Record<string, string> = {
    missing_title: 'A title is required.',
    invalid_request: 'That request was not valid. Check the fields and try again.',
    not_found: 'That record no longer exists.',
    forbidden: 'You do not have permission to do that.',
    unavailable: 'The ticket service is unavailable right now.',
    conflict: 'A ticket number collision occurred. Please try again.',
    route_not_found: 'The ticket service could not be reached.',
    handler_missing: 'The ticket service is not ready yet.',
    plugin_handler_error: 'The ticket service could not complete that request.',
};

const errorCopy = (code: string): string => ERROR_COPY[code] ?? 'Something went wrong. Please try again.';

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const asText = (value: unknown, fallback = '', max = 20_000): string =>
    typeof value === 'string' ? value.slice(0, max) : fallback;

const asStatus = (value: unknown): TicketStatus =>
    typeof value === 'string' && (STATUS_VALUES as readonly string[]).includes(value) ? (value as TicketStatus) : 'new';
const asPriority = (value: unknown): TicketPriority =>
    typeof value === 'string' && (PRIORITY_VALUES as readonly string[]).includes(value) ? (value as TicketPriority) : 'normal';
const asType = (value: unknown): TicketType => (value === 'internal' ? 'internal' : 'standard');

const asCount = (value: unknown): number => {
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
};

const asTags = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    const tags: string[] = [];
    for (const entry of value) {
        if (typeof entry !== 'string') continue;
        const tag = entry.trim().slice(0, 40);
        if (tag.length > 0) tags.push(tag);
        if (tags.length >= 20) break;
    }
    return tags;
};

const asOptionalText = (value: unknown, max: number): string | null => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed.slice(0, max) : null;
};

/** Reads `GET /api/p/plugin.ai/agents` items (including disabled agents) into a by-id map. */
const parseAgentList = (value: unknown): Record<string, AgentMeta> => {
    const result: Record<string, AgentMeta> = {};
    if (!isRecord(value) || !Array.isArray(value.items)) return result;
    for (const entry of value.items) {
        if (!isRecord(entry) || typeof entry.id !== 'string') continue;
        const id = entry.id.trim();
        if (id.length === 0) continue;
        const builtin = builtInAgent(id);
        const assets = Array.isArray(entry.availableAssets)
            ? entry.availableAssets.filter((slot): slot is string => typeof slot === 'string')
            : [];
        const displayName = typeof entry.displayName === 'string' && entry.displayName.trim().length > 0
            ? entry.displayName.trim().slice(0, 80)
            : '';
        const accentColor = typeof entry.accentColor === 'string' && AGENT_ACCENT_PATTERN.test(entry.accentColor)
            ? entry.accentColor
            : builtin?.accentColor ?? DEFAULT_AGENT_ACCENT;
        const hasAvatar = typeof entry.hasAvatar === 'boolean' ? entry.hasAvatar : assets.includes('avatar');
        const hasPortrait = typeof entry.hasPortrait === 'boolean' ? entry.hasPortrait : assets.includes('portrait');
        const assetsUpdatedAt = typeof entry.assetsUpdatedAt === 'string'
            ? entry.assetsUpdatedAt
            : typeof entry.assets_updated_at === 'string' ? entry.assets_updated_at : null;
        result[id] = { displayName, accentColor, hasAvatar, hasPortrait, assetsUpdatedAt };
    }
    return result;
};

/** Defensive read of the plugin's own API: an unexpected shape yields `null`, never a crash. */
const parseTicket = (value: unknown): Ticket | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.title !== 'string') return null;
    const ticketNumber = asText(value.ticket_number, '', 32);
    return {
        id: value.id,
        ticket_number: ticketNumber.length > 0 ? ticketNumber : value.id.slice(0, 12),
        title: value.title.slice(0, 200),
        type: asType(value.type),
        status: asStatus(value.status),
        priority: asPriority(value.priority),
        requester_name: asText(value.requester_name, '', 120),
        requester_email: asText(value.requester_email, '', 200),
        contact_id: asText(value.contact_id, '', 64),
        tags: asTags(value.tags),
        created_at: asText(value.created_at, '', 40),
        updated_at: asText(value.updated_at, '', 40),
        closed_at: typeof value.closed_at === 'string' ? value.closed_at.slice(0, 40) : null,
    };
};

const parseNote = (value: unknown): TicketNote | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.content !== 'string') return null;
    return {
        id: value.id,
        ticket_id: asText(value.ticket_id, '', 64),
        content: value.content.slice(0, 20_000),
        author: asText(value.author, 'System', 80),
        is_internal: value.is_internal !== false,
        created_at: asText(value.created_at, '', 40),
        authorAgentId: asOptionalText(value.author_agent_id, 80) ?? asOptionalText(value.authorAgentId, 80),
        authorName: asOptionalText(value.author_name, 80) ?? asOptionalText(value.authorName, 80),
    };
};

const parseTimeEntry = (value: unknown): TimeEntry | null => {
    if (!isRecord(value) || typeof value.id !== 'string') return null;
    const duration = value.duration_seconds;
    return {
        id: value.id,
        ticket_id: asText(value.ticket_id, '', 64),
        start_at: asText(value.start_at, '', 40),
        end_at: typeof value.end_at === 'string' ? value.end_at.slice(0, 40) : null,
        duration_seconds: typeof duration === 'number' && Number.isFinite(duration) ? Math.max(0, Math.trunc(duration)) : null,
        note: asText(value.note, '', 500),
        created_at: asText(value.created_at_iso, asText(value.created_at, '', 40), 40),
    };
};

const parseCounts = (value: unknown): Counts => {
    const source = isRecord(value) ? value : {};
    return {
        new: asCount(source.new),
        in_progress: asCount(source.in_progress),
        waiting: asCount(source.waiting),
        done: asCount(source.done),
    };
};

const parseDetail = (value: unknown): TicketDetail | null => {
    if (!isRecord(value)) return null;
    const item = parseTicket(value.item);
    if (!item) return null;
    const notes = Array.isArray(value.notes)
        ? value.notes.map(parseNote).filter((note): note is TicketNote => note !== null)
        : [];
    const timeEntries = Array.isArray(value.timeEntries)
        ? value.timeEntries.map(parseTimeEntry).filter((entry): entry is TimeEntry => entry !== null)
        : [];
    return {
        item,
        notes,
        timeEntries,
        securityLevel: typeof value.securityLevel === 'string' ? value.securityLevel : 'viewer',
    };
};

/* -------------------------------------------------------------------------- */
/* Fetch + formatting helpers                                                 */
/* -------------------------------------------------------------------------- */

type JsonResult = { ok: true; body: unknown } | { ok: false; error: string };
type FetchOptions = { signal?: AbortSignal; method?: string; body?: unknown };

/** One same-origin JSON call to this plugin's own API. Never throws; a transport failure becomes `unavailable`. */
const requestJson = async (url: string, options: FetchOptions = {}): Promise<JsonResult> => {
    try {
        const headers: Record<string, string> = { accept: 'application/json' };
        if (options.body !== undefined) headers['content-type'] = 'application/json';
        const response = await fetch(url, {
            method: options.method ?? 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers,
            signal: options.signal,
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
        });
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok) {
            return { ok: false, error: isRecord(body) && typeof body.error === 'string' ? body.error : 'unavailable' };
        }
        return { ok: true, body };
    } catch {
        return { ok: false, error: 'unavailable' };
    }
};

const asDate = (value: string): Date | null => {
    if (value.length === 0) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
};

const formatWhen = (value: string): string => {
    const date = asDate(value);
    if (!date) return '—';
    const delta = Date.now() - date.getTime();
    if (delta < 60_000) return 'just now';
    if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
    if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
    if (delta < 7 * 86_400_000) return `${Math.floor(delta / 86_400_000)}d ago`;
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
};

const formatMoment = (value: string): string => {
    const date = asDate(value);
    return date ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
};

const localMinute = (date: Date) =>
    new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

const timeRangeFormat = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

const formatTimeRange = (entry: TimeEntry) => {
    const start = asDate(entry.start_at);
    const end = entry.end_at ? asDate(entry.end_at) : null;
    if (!start) return '—';
    if (!end || end < start) return timeRangeFormat.format(start);
    return timeRangeFormat.formatRange(start, end);
};

const formatDuration = (seconds: number | null): string => {
    if (seconds === null || seconds <= 0) return '0m';
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
    if (hours > 0) return `${hours}h`;
    if (minutes > 0) return `${minutes}m`;
    return `${seconds}s`;
};

const parseTagsInput = (value: string): string[] => {
    const tags: string[] = [];
    for (const part of value.split(',')) {
        const tag = part.trim().slice(0, 40);
        if (tag.length > 0 && !tags.includes(tag)) tags.push(tag);
        if (tags.length >= 20) break;
    }
    return tags;
};

/* -------------------------------------------------------------------------- */
/* Small presentational pieces                                                */
/* -------------------------------------------------------------------------- */

// Native modality keeps focus inside the editor and makes the page inert.
const EditorDialog = ({ labelledBy, busy, dismiss, children }: {
    labelledBy: string;
    busy: boolean;
    dismiss: () => void;
    children: ReactNode;
}) => {
    const ref = useRef<HTMLDialogElement>(null);
    useEffect(() => {
        const dialog = ref.current!;
        const opener = document.activeElement;
        dialog.showModal();
        dialog.querySelector<HTMLElement>('input, button[data-cancel]')?.focus();
        return () => {
            dialog.close();
            if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
        };
    }, []);

    return (
        <dialog
            ref={ref}
            aria-labelledby={labelledBy}
            aria-busy={busy}
            className="fixed inset-0 w-full bg-black/70 p-4 backdrop-blur-sm"
            style={{ height: '100dvh', maxHeight: 'none', maxWidth: 'none', color: 'inherit', overscrollBehavior: 'contain' }}
            onCancel={event => { event.preventDefault(); if (!busy) dismiss(); }}
            onClick={event => { if (!busy && event.target === event.currentTarget) dismiss(); }}
        >
            <div className="flex h-full items-center justify-center" style={{ pointerEvents: 'none' }}>
                <div className="app-panel w-full max-w-lg overflow-y-auto p-5"
                    style={{ maxHeight: '100%', pointerEvents: 'auto', overscrollBehavior: 'contain', overflowWrap: 'anywhere' }}>
                    <fieldset className="min-w-0" disabled={busy}>{children}</fieldset>
                </div>
            </div>
        </dialog>
    );
};

const Badge = ({ children, className }: { children: ReactNode; className: string }) => (
    <span className={`inline-flex min-w-[5.5rem] justify-center whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium ${className}`}>
        {children}
    </span>
);

const StatusBadge = ({ status }: { status: TicketStatus }) => (
    <Badge className={STATUS_BADGES[status]}>{STATUS_LABELS[status]}</Badge>
);

const PriorityBadge = ({ priority }: { priority: TicketPriority }) => (
    <Badge className={PRIORITY_BADGES[priority]}>{PRIORITY_LABELS[priority]}</Badge>
);

const Field = ({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) => (
    <div className="flex min-w-0 flex-col gap-1">
        <label className={LABEL} htmlFor={htmlFor}>{label}</label>
        {children}
    </div>
);

const Icon = ({ path, size = 16, className = 'h-4 w-4' }: { path: string; size?: number; className?: string }) => (
    <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
    >
        <path d={path} />
    </svg>
);

const SearchIcon = () => <Icon path="M21 21l-4.3-4.3M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14Z" className="h-4 w-4" />;
const BackIcon = () => <Icon path="M15 18l-6-6 6-6" className="h-4 w-4" />;
const TrashIcon = () => <Icon path="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" size={14} className="h-3.5 w-3.5" />;
const ClockIcon = () => <Icon path="M12 8v4l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" className="h-4 w-4" />;
const NoteIcon = () => <Icon path="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z" className="h-4 w-4" />;

const AgentNoteAvatar = ({ agentId, displayName, accentColor, meta }: {
    agentId: string;
    displayName: string;
    accentColor: string;
    meta: AgentMeta | undefined;
}) => {
    const [broken, setBroken] = useState(false);
    const assetsUpdatedAt = meta?.assetsUpdatedAt ?? null;
    useEffect(() => {
        setBroken(false);
    }, [agentId, assetsUpdatedAt]);

    const slot = meta?.hasAvatar ? 'avatar' : meta?.hasPortrait ? 'portrait' : null;
    const frameStyle = {
        width: 32,
        height: 32,
        flexShrink: 0,
        borderRadius: '50%',
        border: `2px solid ${accentColor}`,
    };

    if (!slot || broken) {
        const initial = (displayName.trim().charAt(0) || '?').toUpperCase();
        return (
            <span
                aria-hidden="true"
                className="flex items-center justify-center text-xs font-semibold text-zinc-900 dark:text-zinc-100"
                style={{ ...frameStyle, backgroundColor: `${accentColor}29` }}
            >
                {initial}
            </span>
        );
    }

    return (
        <img
            src={`/api/p/plugin.ai/agents/${encodeURIComponent(agentId)}/assets/${slot}?v=${encodeURIComponent(assetsUpdatedAt ?? '')}`}
            alt=""
            aria-hidden="true"
            width={32}
            height={32}
            className="object-cover"
            style={frameStyle}
            onError={() => setBroken(true)}
        />
    );
};

const AgentNoteItem = ({ note, meta, canWrite, saving, onDelete }: {
    note: TicketNote;
    meta: AgentMeta | undefined;
    canWrite: boolean;
    saving: boolean;
    onDelete: (noteId: string) => void;
}) => {
    const agentId = note.authorAgentId ?? '';
    const builtin = builtInAgent(agentId);
    const displayName = note.authorName
        ?? (meta?.displayName && meta.displayName.trim().length > 0 ? meta.displayName : null)
        ?? builtin?.displayName
        ?? humaniseAgentId(agentId);
    const accent = meta?.accentColor ?? builtin?.accentColor ?? DEFAULT_AGENT_ACCENT;
    const author = note.author.trim();

    return (
        <li
            className={`${SUB_CARD} flex flex-col gap-1 rounded-lg px-4 py-2.5`}
            style={{
                borderLeft: `3px solid ${accent}`,
                backgroundImage: `linear-gradient(110deg, ${accent}14, transparent 75%)`,
            }}
        >
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-start gap-2">
                    <AgentNoteAvatar agentId={agentId} displayName={displayName} accentColor={accent} meta={meta} />
                    <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">{displayName}</span>
                            <span
                                className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-700 dark:text-zinc-200"
                                style={{ backgroundColor: `${accent}29`, border: `1px solid ${accent}59` }}
                            >
                                <span className="sr-only">AI-generated </span>AI
                            </span>
                            <span className="rounded bg-amber-900 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-100">Internal</span>
                        </div>
                        <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
                            {author.length > 0 ? `Triggered by ${note.author} · ` : null}
                            <time dateTime={note.created_at}>{formatMoment(note.created_at)}</time>
                        </p>
                    </div>
                </div>
                {canWrite ? (
                    <button
                        type="button"
                        className="app-danger-button app-touch-target shrink-0"
                        data-requires-write
                        onClick={() => void onDelete(note.id)}
                        disabled={saving}
                        aria-label={`Delete internal note by ${displayName}`}
                    >
                        <TrashIcon />
                    </button>
                ) : null}
            </div>
            <p className="whitespace-pre-wrap break-words text-xs leading-5 text-zinc-700 dark:text-zinc-300">
                {note.content}
            </p>
        </li>
    );
};

const ticketFromLocation = () => typeof window === 'undefined'
    ? null
    : new URLSearchParams(window.location.search).get('ticket')?.trim() || null;

const ticketPath = (id: string | null) => {
    const params = new URLSearchParams(window.location.search);
    if (id) params.set('ticket', id);
    else params.delete('ticket');
    const query = params.toString();
    return window.location.pathname + (query ? `?${query}` : '');
};

const TicketTable = ({ tickets, open }: { tickets: Ticket[]; open: (id: string) => void }) => (
    <div data-ticket-list data-tickets-scroll className="overflow-x-auto rounded-xl border border-zinc-800">
        <style>{`
            [data-ticket-list] td { padding: .875rem 1rem; overflow-wrap: anywhere; }
            @media (min-width: 640px) {
                [data-ticket-list] table { min-width: 48rem; }
            }
            @media (max-width: 639px) {
                [data-ticket-list] thead { display: none; }
                [data-ticket-list] table, [data-ticket-list] tbody { display: block; }
                [data-ticket-list] tr { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; padding: 1rem; }
                [data-ticket-list] td { padding: 0; min-width: 0; }
                [data-ticket-list] td:nth-child(2), [data-ticket-list] td:nth-child(5) { flex-basis: 100%; }
                [data-ticket-list] td:last-child { order: -1; margin-left: auto; }
                [data-ticket-list] td:first-child { order: -2; }
            }
        `}</style>
        <table aria-label="Tickets" className="w-full text-left text-sm">
            <thead className="bg-[#0d0d0f]">
                <tr>
                    {['Ticket #', 'Title', 'Status', 'Priority', 'Requester', 'Updated'].map(label => (
                        <th key={label} scope="col" className="whitespace-nowrap px-4 py-3 text-[10px] font-semibold uppercase tracking-[0.12em] text-zinc-500">
                            {label}
                        </th>
                    ))}
                </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800">
                {tickets.map(ticket => (
                    <tr key={ticket.id} className="cursor-pointer hover:bg-zinc-900/70"
                        onClick={event => {
                            if (!(event.target as Element).closest('a')) open(ticket.id);
                        }}>
                        <td className="font-mono text-xs text-zinc-400">{ticket.ticket_number}</td>
                        <td>
                            <a href={ticketPath(ticket.id)} className="font-medium text-zinc-100 hover:underline"
                                onClick={event => {
                                    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                                    event.preventDefault();
                                    open(ticket.id);
                                }}>
                                {ticket.title}
                            </a>
                            {ticket.type === 'internal' && <span className="ml-2 text-xs text-violet-300">Internal</span>}
                        </td>
                        <td><StatusBadge status={ticket.status} /></td>
                        <td><PriorityBadge priority={ticket.priority} /></td>
                        <td className="text-xs text-zinc-300">{ticket.requester_name || ticket.requester_email || 'No requester'}</td>
                        <td className="whitespace-nowrap text-xs text-zinc-400" title={formatMoment(ticket.updated_at)}>{formatWhen(ticket.updated_at)}</td>
                    </tr>
                ))}
            </tbody>
        </table>
    </div>
);

/* -------------------------------------------------------------------------- */
/* Tickets page                                                               */
/* -------------------------------------------------------------------------- */

export const TicketsPage = ({ apiBase, actor }: PageProps) => {
    const base = typeof apiBase === 'string' && apiBase.startsWith('/api/p/')
        ? apiBase.replace(/\/+$/, '')
        : DEFAULT_API_BASE;

    const [statusFilter, setStatusFilter] = useState<StatusFilter>('open');
    const [priorityFilter, setPriorityFilter] = useState<'all' | TicketPriority>('all');
    const [searchInput, setSearchInput] = useState('');
    const [search, setSearch] = useState('');
    const [refreshToken, setRefreshToken] = useState(0);
    const refresh = useCallback(() => setRefreshToken(token => token + 1), []);

    const [tickets, setTickets] = useState<Ticket[]>([]);
    const [counts, setCounts] = useState<Counts>({ new: 0, in_progress: 0, waiting: 0, done: 0 });
    const [listLoading, setListLoading] = useState(true);
    const [listError, setListError] = useState<string | null>(null);
    const [serverLevel, setServerLevel] = useState<string | null>(null);

    const [selectedId, setSelectedId] = useState(ticketFromLocation);
    const [message, setMessage] = useState('');
    const pageRef = useRef<HTMLDivElement>(null);
    const previousId = useRef(selectedId);
    const [createOpen, setCreateOpen] = useState(false);
    const [creating, setCreating] = useState(false);
    const [createError, setCreateError] = useState<string | null>(null);
    const [createForm, setCreateForm] = useState<TicketForm>({
        title: '', type: 'standard', status: 'new', priority: 'normal', requesterName: '', requesterEmail: '', tags: '',
    });

    const [importing, setImporting] = useState(false);
    const [importError, setImportError] = useState<string | null>(null);
    const [importResult, setImportResult] = useState<{ tickets: number; notes: number; time: number; truncated: boolean } | null>(null);

    const securityLevel = serverLevel ?? (typeof actor?.securityLevel === 'string' ? actor.securityLevel : 'viewer');
    const canWrite = securityLevel !== 'viewer';
    const isAdmin = securityLevel === 'administrator';

    /* ------------------------------ read ---------------------------------- */

    useEffect(() => {
        const timer = setTimeout(() => setSearch(searchInput.trim()), 250);
        return () => clearTimeout(timer);
    }, [searchInput]);

    useEffect(() => {
        if (selectedId) return;
        let disposed = false;
        const controller = new AbortController();
        setListLoading(true);
        setListError(null);

        const params = new URLSearchParams({ status: statusFilter, limit: '200' });
        if (priorityFilter !== 'all') params.set('priority', priorityFilter);
        if (search.length > 0) params.set('search', search);

        void requestJson(`${base}/tickets?${params.toString()}`, { signal: controller.signal }).then(result => {
            if (disposed) return;
            if (!result.ok) {
                setListError(result.error);
                setListLoading(false);
                return;
            }
            const body = isRecord(result.body) ? result.body : {};
            const items = Array.isArray(body.items)
                ? body.items.map(parseTicket).filter((ticket): ticket is Ticket => ticket !== null)
                : [];
            setTickets(items);
            setCounts(parseCounts(body.counts));
            setServerLevel(typeof body.securityLevel === 'string' ? body.securityLevel : null);
            setListLoading(false);
        });

        return () => { disposed = true; controller.abort(); };
    }, [base, selectedId, statusFilter, priorityFilter, search, refreshToken]);

    const changeView = useCallback((id: string | null, message = '') => {
        setCreateOpen(false);
        setMessage(message);
        setSelectedId(id);
    }, []);

    useEffect(() => {
        const onPopState = () => changeView(ticketFromLocation());
        window.addEventListener('popstate', onPopState);
        return () => window.removeEventListener('popstate', onPopState);
    }, [changeView]);

    useEffect(() => {
        if (previousId.current === selectedId) return;
        previousId.current = selectedId;
        pageRef.current?.focus({ preventScroll: true });
        pageRef.current?.scrollIntoView?.({ block: 'start' });
    }, [selectedId]);

    const navigate = (id: string | null, message = '', replace = false) => {
        const url = ticketPath(id);
        if (replace) window.history.replaceState(window.history.state, '', url);
        else window.history.pushState(window.history.state, '', url);
        changeView(id, message);
    };

    const visibleCount = useMemo(() => {
        if (statusFilter === 'all') return counts.new + counts.in_progress + counts.waiting + counts.done;
        if (statusFilter === 'open') return counts.new + counts.in_progress + counts.waiting;
        return counts[statusFilter];
    }, [counts, statusFilter]);

    /* ------------------------------ writes -------------------------------- */

    const createTicket = async () => {
        if (createForm.title.trim().length === 0) {
            setCreateError('missing_title');
            return;
        }
        setCreating(true);
        setCreateError(null);
        const result = await requestJson(`${base}/tickets`, {
            method: 'POST',
            body: {
                title: createForm.title.trim(),
                type: createForm.type,
                status: createForm.status,
                priority: createForm.priority,
                requesterName: createForm.requesterName.trim() || undefined,
                requesterEmail: createForm.requesterEmail.trim() || undefined,
                tags: parseTagsInput(createForm.tags),
            },
        });
        setCreating(false);
        if (!result.ok) {
            setCreateError(result.error);
            return;
        }
        const created = parseTicket(isRecord(result.body) ? result.body.item : null);
        setCreateOpen(false);
        setCreateForm({ title: '', type: 'standard', status: 'new', priority: 'normal', requesterName: '', requesterEmail: '', tags: '' });
        if (created && !ticketFromLocation()) navigate(created.id, 'Ticket created.');
        else refresh();
    };

    const importLegacy = async () => {
        setImporting(true);
        setImportError(null);
        setImportResult(null);
        let cursor: string | null = null;
        let totalTickets = 0;
        let totalNotes = 0;
        let totalTime = 0;
        let truncated = false;
        while (true) {
            const result = await requestJson(`${base}/import-legacy`, {
                method: 'POST',
                body: cursor ? { afterTicketId: cursor } : {},
            });
            if (!result.ok) {
                setImporting(false);
                setImportError(result.error);
                if (totalTickets > 0 || totalNotes > 0 || totalTime > 0) {
                    setImportResult({ tickets: totalTickets, notes: totalNotes, time: totalTime, truncated: true });
                    refresh();
                }
                return;
            }
            const body = isRecord(result.body) ? result.body : {};
            totalTickets += asCount(body.importedTickets);
            totalNotes += asCount(body.importedNotes);
            totalTime += asCount(body.importedTimeEntries);
            const nextCursor = typeof body.nextAfterTicketId === 'string' && body.nextAfterTicketId.length > 0
                ? body.nextAfterTicketId : null;
            if (body.truncated !== true || !nextCursor || nextCursor === cursor) {
                truncated = body.truncated === true;
                break;
            }
            cursor = nextCursor;
        }
        setImporting(false);
        setImportResult({ tickets: totalTickets, notes: totalNotes, time: totalTime, truncated });
        refresh();
    };

    /* ------------------------------ render -------------------------------- */

    if (selectedId) {
        return (
            <div ref={pageRef} tabIndex={-1} data-plugin-page="tickets-home" aria-label="Ticket details">
                <TicketDetailPage key={selectedId} base={base} selectedId={selectedId} initialNotice={message}
                    back={() => navigate(null)}
                    deleted={() => {
                        if (ticketFromLocation() === selectedId) navigate(null, 'Ticket deleted.', true);
                    }}
                />
            </div>
        );
    }

    return (
        <div ref={pageRef} tabIndex={-1} className="min-w-0" data-plugin-page="tickets-home" aria-label="Tickets">
            <section className={`${CARD} p-4 sm:p-5`}>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <p data-tickets-count className="text-sm text-zinc-500">
                        <span className="font-semibold text-zinc-800 dark:text-zinc-200">{visibleCount}</span>{' '}
                        {visibleCount === 1 ? 'ticket' : 'tickets'}
                        {!canWrite ? ' · read-only access' : ''}
                    </p>
                    <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
                        {canWrite ? (
                            <button
                                type="button"
                                className="app-primary-button app-touch-target"
                                data-requires-write
                                onClick={() => { setCreateError(null); setCreateOpen(true); }}
                            >
                                + New ticket
                            </button>
                        ) : null}
                        {isAdmin ? (
                            <button
                                type="button"
                                className="app-secondary-button app-touch-target"
                                data-requires-write
                                onClick={() => void importLegacy()}
                                disabled={importing}
                            >
                                {importing ? 'Importing…' : 'Import legacy tickets'}
                            </button>
                        ) : null}
                    </div>
                </div>

                {importError ? (
                    <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                        Legacy import failed: {errorCopy(importError)}
                    </p>
                ) : null}
                {importResult ? (
                    <p role="status" className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300">
                        Imported {importResult.tickets} ticket{importResult.tickets === 1 ? '' : 's'}, {importResult.notes} note
                        {importResult.notes === 1 ? '' : 's'} and {importResult.time} time entr{importResult.time === 1 ? 'y' : 'ies'}.
                        {importResult.truncated ? ' The legacy export was truncated; run the import again after cleaning up.' : ''}
                    </p>
                ) : null}

                <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="shrink-0 text-zinc-400"><SearchIcon /></span>
                        <label className="sr-only" htmlFor="tickets-search">Search tickets</label>
                        <input
                            id="tickets-search"
                            type="search"
                            className="app-control h-10 w-full min-w-0 px-3 text-sm"
                            placeholder="Search title, number or requester…"
                            value={searchInput}
                            onChange={event => setSearchInput(event.target.value)}
                        />
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                        <label className="sr-only" htmlFor="tickets-priority">Priority filter</label>
                        <select
                            id="tickets-priority"
                            className={SELECT}
                            style={{ width: '10.5rem' }}
                            value={priorityFilter}
                            onChange={event => setPriorityFilter(event.target.value === 'all' ? 'all' : asPriority(event.target.value))}
                        >
                            <option value="all">All priorities</option>
                            {PRIORITY_VALUES.map(priority => (
                                <option key={priority} value={priority}>{PRIORITY_LABELS[priority]}</option>
                            ))}
                        </select>
                    </div>
                </div>

                <div className="mt-3 flex flex-wrap gap-1.5">
                    {FILTERS.map(filter => {
                        const active = statusFilter === filter.id;
                        const badgeCount = filter.id === 'all'
                            ? counts.new + counts.in_progress + counts.waiting + counts.done
                            : filter.id === 'open'
                                ? counts.new + counts.in_progress + counts.waiting
                                : counts[filter.id];
                        return (
                            <button
                                key={filter.id}
                                type="button"
                                onClick={() => setStatusFilter(filter.id)}
                                aria-pressed={active}
                                className={`app-touch-target inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                                    active
                                        ? 'border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400'
                                        : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800'
                                }`}
                            >
                                {filter.label}
                                <span className="text-[10px] text-zinc-400">{badgeCount}</span>
                            </button>
                        );
                    })}
                </div>
                {message && <p role="status" className="mt-3 text-sm text-emerald-300">{message}</p>}
                <div className="mt-4">
                    {listError ? (
                        <p role="alert" className="app-panel-muted flex flex-wrap items-center justify-between gap-2 px-2.5 py-3 text-xs leading-5 text-red-600 dark:text-red-400">
                        {errorCopy(listError)}
                        <button type="button" className={SECONDARY_BUTTON} onClick={refresh}>Retry</button>
                        </p>
                    ) : listLoading ? (
                        <p role="status" className="app-empty-state">Loading tickets…</p>
                    ) : tickets.length === 0 ? (
                        <div className="app-empty-state flex-col gap-1 p-4">
                            <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">No tickets here</p>
                            <p className="mt-1 text-xs leading-5 text-zinc-400">
                                {search.length > 0 ? 'Nothing matches this search.' : 'No tickets match these filters.'}
                            </p>
                        </div>
                    ) : (
                        <TicketTable tickets={tickets} open={navigate} />
                    )}
                </div>
            </section>

            {createOpen ? (
                <EditorDialog labelledBy="tickets-create-title" busy={creating} dismiss={() => setCreateOpen(false)}>
                    <form onSubmit={event => { event.preventDefault(); if (!creating) void createTicket(); }}>
                        <h2 id="tickets-create-title" className="text-xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">New ticket</h2>
                        <p className="mt-1 text-sm text-zinc-400">Add a ticket to the shared helpdesk queue.</p>

                        {createError ? (
                            <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                                {errorCopy(createError)}
                            </p>
                        ) : null}

                        <div className="mt-4 grid gap-3 sm:grid-cols-2">
                            <div className="sm:col-span-2">
                                <Field label="Title" htmlFor="create-title">
                                    <input
                                        id="create-title"
                                        required
                                        className={INPUT}
                                        value={createForm.title}
                                        maxLength={200}

                                        placeholder="Short summary of the issue"
                                        onChange={event => setCreateForm(current => ({ ...current, title: event.target.value }))}
                                    />
                                </Field>
                            </div>
                            <Field label="Requester" htmlFor="create-requester">
                                <input
                                    id="create-requester"
                                    className={INPUT}
                                    value={createForm.requesterName}
                                    maxLength={120}
                                    placeholder="Full name"
                                    onChange={event => setCreateForm(current => ({ ...current, requesterName: event.target.value }))}
                                />
                            </Field>
                            <Field label="Requester e-mail" htmlFor="create-email">
                                <input
                                    id="create-email"
                                    className={INPUT}
                                    type="email"
                                    value={createForm.requesterEmail}
                                    maxLength={200}
                                    placeholder="name@example.com"
                                    onChange={event => setCreateForm(current => ({ ...current, requesterEmail: event.target.value }))}
                                />
                            </Field>
                            <Field label="Status" htmlFor="create-status">
                                <select
                                    id="create-status"
                                    className={SELECT}
                                    value={createForm.status}
                                    onChange={event => setCreateForm(current => ({ ...current, status: asStatus(event.target.value) }))}
                                >
                                    {STATUS_VALUES.map(status => (
                                        <option key={status} value={status}>{STATUS_LABELS[status]}</option>
                                    ))}
                                </select>
                            </Field>
                            <Field label="Priority" htmlFor="create-priority">
                                <select
                                    id="create-priority"
                                    className={SELECT}
                                    value={createForm.priority}
                                    onChange={event => setCreateForm(current => ({ ...current, priority: asPriority(event.target.value) }))}
                                >
                                    {PRIORITY_VALUES.map(priority => (
                                        <option key={priority} value={priority}>{PRIORITY_LABELS[priority]}</option>
                                    ))}
                                </select>
                            </Field>
                            <Field label="Type" htmlFor="create-type">
                                <select
                                    id="create-type"
                                    className={SELECT}
                                    value={createForm.type}
                                    onChange={event => setCreateForm(current => ({ ...current, type: asType(event.target.value) }))}
                                >
                                    {TYPE_VALUES.map(type => (
                                        <option key={type} value={type}>{TYPE_LABELS[type]}</option>
                                    ))}
                                </select>
                            </Field>
                            <Field label="Tags (comma separated)" htmlFor="create-tags">
                                <input
                                    id="create-tags"
                                    className={INPUT}
                                    value={createForm.tags}
                                    maxLength={400}
                                    placeholder="hardware, network"
                                    onChange={event => setCreateForm(current => ({ ...current, tags: event.target.value }))}
                                />
                            </Field>
                        </div>

                        <div className="mt-4 flex flex-wrap justify-end gap-2">
                            <button type="button" className={SECONDARY_BUTTON} onClick={() => setCreateOpen(false)} disabled={creating}>
                                Cancel
                            </button>
                            <button type="submit" className={PRIMARY_BUTTON} data-requires-write disabled={creating}>
                                {creating ? 'Creating…' : 'Create ticket'}
                            </button>
                        </div>
                    </form>
                </EditorDialog>
            ) : null}
        </div>
    );
};

type TicketDetailPageProps = {
    base: string;
    selectedId: string;
    initialNotice: string;
    back: () => void;
    deleted: () => void;
};

const TicketDetailPage = ({ base, selectedId, initialNotice, back, deleted }: TicketDetailPageProps) => {
    const [refreshToken, setRefreshToken] = useState(0);
    const refresh = useCallback(() => setRefreshToken(token => token + 1), []);
    const [detail, setDetail] = useState<TicketDetail | null>(null);
    const [detailError, setDetailError] = useState<string | null>(null);
    const [agentMeta, setAgentMeta] = useState<Record<string, AgentMeta>>({});
    const hasAgentNotes = useMemo(
        () => (detail?.notes ?? []).some(note => note.is_internal && Boolean(note.authorAgentId)),
        [detail],
    );

    const [form, setForm] = useState<TicketForm | null>(null);
    const [saving, setSaving] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(initialNotice);

    const [noteText, setNoteText] = useState('');
    const [noteInternal, setNoteInternal] = useState(true);
    const [timeMinutes, setTimeMinutes] = useState('30');
    const [timeNote, setTimeNote] = useState('');
    const [timeRange, setTimeRange] = useState<{ start: string; end: string } | null>(null);
    const [timeError, setTimeError] = useState<string | null>(null);

    const [confirmDelete, setConfirmDelete] = useState(false);

    const canWrite = !!detail && detail.securityLevel !== 'viewer';

    useEffect(() => {
        let disposed = false;
        const controller = new AbortController();
        setDetailError(null);

        void requestJson(`${base}/tickets/${encodeURIComponent(selectedId)}`, { signal: controller.signal }).then(result => {
            if (disposed) return;
            if (!result.ok) {
                setDetailError(result.error);
                if (result.error === 'not_found') setDetail(null);
                return;
            }
            const next = parseDetail(result.body);
            if (!next || next.item.id !== selectedId) { setDetailError('unavailable'); return; }
            setDetail(next);
        });

        return () => { disposed = true; controller.abort(); };
    }, [base, selectedId, refreshToken]);

    useEffect(() => {
        if (!hasAgentNotes) return;
        let disposed = false;
        const controller = new AbortController();
        void requestJson(AI_AGENTS_ENDPOINT, { signal: controller.signal }).then(result => {
            if (disposed || !result.ok) return;
            const next = parseAgentList(result.body);
            if (Object.keys(next).length > 0) setAgentMeta(next);
        });
        return () => { disposed = true; controller.abort(); };
    }, [hasAgentNotes]);

    const isEditing = canWrite && form !== null;
    const beginEdit = () => {
        if (!detail || !canWrite) return;
        setActionError(null);
        setNotice(null);
        setForm({
            title: detail.item.title,
            type: detail.item.type,
            status: detail.item.status,
            priority: detail.item.priority,
            requesterName: detail.item.requester_name,
            requesterEmail: detail.item.requester_email,
            tags: detail.item.tags.join(', '),
        });
    };

    const activeEntry = detail?.timeEntries.some(entry => entry.end_at === null && entry.start_at.length > 0) ?? false;

    const totalLoggedSeconds = useMemo(
        () => (detail?.timeEntries ?? []).reduce((sum, entry) => sum + (entry.duration_seconds ?? 0), 0),
        [detail],
    );

    const saveTicket = async () => {
        if (!detail || !form) return;
        setSaving(true);
        setActionError(null);
        setNotice(null);
        const result = await requestJson(`${base}/tickets/${encodeURIComponent(detail.item.id)}`, {
            method: 'PATCH',
            body: {
                title: form.title,
                type: form.type,
                status: form.status,
                priority: form.priority,
                requesterName: form.requesterName.length > 0 ? form.requesterName : null,
                requesterEmail: form.requesterEmail.length > 0 ? form.requesterEmail : null,
                tags: parseTagsInput(form.tags),
            },
        });
        setSaving(false);
        if (!result.ok) {
            setActionError(result.error);
            return;
        }
        setForm(null);
        setNotice('Ticket saved.');
        refresh();
    };

    const addNote = async () => {
        if (!detail || noteText.trim().length === 0) return;
        setSaving(true);
        setActionError(null);
        setNotice(null);
        const result = await requestJson(`${base}/tickets/${encodeURIComponent(detail.item.id)}/notes`, {
            method: 'POST',
            body: { content: noteText.trim(), isInternal: noteInternal },
        });
        setSaving(false);
        if (!result.ok) {
            setActionError(result.error);
            return;
        }
        setNoteText('');
        setNotice('Note added.');
        refresh();
    };

    const removeNote = async (noteId: string) => {
        if (!detail) return;
        setSaving(true);
        setActionError(null);
        setNotice(null);
        const result = await requestJson(
            `${base}/tickets/${encodeURIComponent(detail.item.id)}/notes/${encodeURIComponent(noteId)}`,
            { method: 'DELETE' },
        );
        setSaving(false);
        if (!result.ok) setActionError(result.error);
        else refresh();
    };

    const logTime = async (timing: { durationSeconds: number } | { startAt: string; endAt: string }) => {
        if (!detail || saving) return;
        setTimeError(null);
        setSaving(true);
        setActionError(null);
        setNotice(null);
        const result = await requestJson(`${base}/tickets/${encodeURIComponent(detail.item.id)}/time`, {
            method: 'POST',
            body: { ...timing, note: timeNote.trim() || undefined },
        });
        setSaving(false);
        if (!result.ok) {
            setTimeError(errorCopy(result.error));
            return;
        }
        setTimeNote('');
        setTimeRange(null);
        setNotice('Time logged.');
        refresh();
    };

    const changeTimeMode = (historical: boolean) => {
        if (historical === !!timeRange) return;
        setTimeError(null);
        const now = new Date();
        setTimeRange(historical ? {
            start: localMinute(new Date(now.getTime() - 30 * 60_000)),
            end: localMinute(now),
        } : null);
    };

    const logCustomTime = () => {
        if (timeRange) {
            const start = asDate(timeRange.start);
            const end = asDate(timeRange.end);
            // Reject nonexistent local times that Date silently normalizes during a DST jump.
            if (!start || !end || localMinute(start) !== timeRange.start || localMinute(end) !== timeRange.end) {
                setTimeError('Enter a valid local date and time for both Start and End.');
                return;
            }
            if (end <= start) {
                setTimeError('End must be later than Start.');
                return;
            }
            void logTime({ startAt: start.toISOString(), endAt: end.toISOString() });
            return;
        }
        const minutes = Number(timeMinutes);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
            setTimeError('Enter a whole number of minutes from 1 to 10,080.');
            return;
        }
        void logTime({ durationSeconds: minutes * 60 });
    };

    const removeTime = async (entryId: string) => {
        if (!detail) return;
        setSaving(true);
        setActionError(null);
        setNotice(null);
        const result = await requestJson(
            `${base}/tickets/${encodeURIComponent(detail.item.id)}/time/${encodeURIComponent(entryId)}`,
            { method: 'DELETE' },
        );
        setSaving(false);
        if (!result.ok) setActionError(result.error);
        else refresh();
    };

    const removeTicket = async () => {
        if (!detail) return;
        setSaving(true);
        setActionError(null);
        setNotice(null);
        const result = await requestJson(`${base}/tickets/${encodeURIComponent(detail.item.id)}`, { method: 'DELETE' });
        setSaving(false);
        if (!result.ok) {
            setActionError(result.error);
            return;
        }
        deleted();
    };

    return (
        <div className="space-y-6" style={{ overflowWrap: 'anywhere' }}>
            <div className="flex flex-wrap items-center justify-between gap-3">
                <button type="button" className={SECONDARY_BUTTON} onClick={back}>
                    <BackIcon /> Back to tickets
                </button>
                {canWrite && !detailError && !confirmDelete && !isEditing && (
                    <div className="flex flex-wrap gap-2">
                        <button type="button" className={SECONDARY_BUTTON} data-requires-write disabled={saving} onClick={beginEdit}>
                            Edit
                        </button>
                        <button type="button" className={DANGER_BUTTON} data-requires-write disabled={saving}
                            onClick={() => setConfirmDelete(true)}>
                            <TrashIcon /> Delete ticket
                        </button>
                    </div>
                )}
            </div>
            {detailError ? (
                <div className="app-panel flex flex-wrap items-center justify-between gap-3 p-5">
                    <p role="alert" className="text-sm text-red-300">
                        {detailError === 'not_found' ? 'Ticket not found. It may have been deleted.' : errorCopy(detailError)}
                    </p>
                    <button type="button" className={SECONDARY_BUTTON} onClick={refresh}>Retry</button>
                </div>
            ) : !detail ? (
                <p role="status" className="app-empty-state">Loading ticket…</p>
            ) : (
                <>
                    {canWrite && confirmDelete ? (
                        <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/5 px-2.5 py-2">
                            <span className="text-xs text-red-700 dark:text-red-300">
                                Delete {detail.item.ticket_number} and all of its notes and time entries?
                            </span>
                            <button type="button" className={DANGER_BUTTON} data-requires-write onClick={() => void removeTicket()} disabled={saving}>
                                Confirm deletion
                            </button>
                            <button type="button" className={SECONDARY_BUTTON} onClick={() => setConfirmDelete(false)} disabled={saving}>
                                Cancel
                            </button>
                        </div>
                    ) : null}

                    {actionError ? (
                        <p role="alert" className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                            {errorCopy(actionError)}
                        </p>
                    ) : null}
                    {notice ? (
                        <p role="status" className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300">
                            {notice}
                        </p>
                    ) : null}
                    <div className="grid gap-6 lg:grid-cols-3">
                        <div className="min-w-0 space-y-6 lg:col-span-2">
                            <section className="app-panel p-5">
                                <p className="font-mono text-xs text-zinc-400">{detail.item.ticket_number}</p>
                                {isEditing ? (
                                    <form data-requires-write onSubmit={event => {
                                        event.preventDefault();
                                        if (!saving && form.title.trim()) void saveTicket();
                                    }}>
                                        <label className="mt-2 block">
                                            <span className="sr-only">Title</span>
                                            <input id="ticket-title" type="text" autoFocus required maxLength={200} disabled={saving}
                                                className="app-control w-full px-3 py-2 text-xl font-semibold tracking-tight"
                                                style={{ fontSize: 'clamp(1.25rem, 3.75vw, 1.5rem)' }}
                                                value={form.title}
                                                onChange={event => setForm({ ...form, title: event.target.value })}
                                            />
                                        </label>
                                        <div className="mt-4 grid gap-3 sm:grid-cols-2">
                                            <Field label="Status" htmlFor="ticket-status">
                                                <select
                                                    id="ticket-status"
                                                    className={SELECT}
                                                    value={form.status}
                                                    disabled={saving}
                                                    onChange={event => setForm(current => current ? { ...current, status: asStatus(event.target.value) } : current)}
                                                >
                                                    {STATUS_VALUES.map(status => (
                                                        <option key={status} value={status}>{STATUS_LABELS[status]}</option>
                                                    ))}
                                                </select>
                                            </Field>
                                            <Field label="Priority" htmlFor="ticket-priority">
                                                <select
                                                    id="ticket-priority"
                                                    className={SELECT}
                                                    value={form.priority}
                                                    disabled={saving}
                                                    onChange={event => setForm(current => current ? { ...current, priority: asPriority(event.target.value) } : current)}
                                                >
                                                    {PRIORITY_VALUES.map(priority => (
                                                        <option key={priority} value={priority}>{PRIORITY_LABELS[priority]}</option>
                                                    ))}
                                                </select>
                                            </Field>
                                            <Field label="Requester" htmlFor="ticket-requester">
                                                <input
                                                    id="ticket-requester"
                                                    className={INPUT}
                                                    value={form.requesterName}
                                                    maxLength={120}
                                                    disabled={saving}
                                                    placeholder="Full name"
                                                    onChange={event => setForm(current => current ? { ...current, requesterName: event.target.value } : current)}
                                                />
                                            </Field>
                                            <Field label="Requester e-mail" htmlFor="ticket-email">
                                                <input
                                                    id="ticket-email"
                                                    className={INPUT}
                                                    type="email"
                                                    value={form.requesterEmail}
                                                    maxLength={200}
                                                    disabled={saving}
                                                    placeholder="name@example.com"
                                                    onChange={event => setForm(current => current ? { ...current, requesterEmail: event.target.value } : current)}
                                                />
                                            </Field>
                                            <Field label="Type" htmlFor="ticket-type">
                                                <select
                                                    id="ticket-type"
                                                    className={SELECT}
                                                    value={form.type}
                                                    disabled={saving}
                                                    onChange={event => setForm(current => current ? { ...current, type: asType(event.target.value) } : current)}
                                                >
                                                    {TYPE_VALUES.map(type => (
                                                        <option key={type} value={type}>{TYPE_LABELS[type]}</option>
                                                    ))}
                                                </select>
                                            </Field>
                                            <Field label="Tags (comma separated)" htmlFor="ticket-tags">
                                                <input
                                                    id="ticket-tags"
                                                    className={INPUT}
                                                    value={form.tags}
                                                    maxLength={400}
                                                    disabled={saving}
                                                    placeholder="hardware, network"
                                                    onChange={event => setForm(current => current ? { ...current, tags: event.target.value } : current)}
                                                />
                                            </Field>
                                        </div>

                                        <div className="mt-4 flex flex-wrap justify-end gap-2">
                                            <button type="button" className={SECONDARY_BUTTON} disabled={saving}
                                                onClick={() => { setForm(null); setActionError(null); }}>
                                                Cancel
                                            </button>
                                            <button type="submit" className={PRIMARY_BUTTON} data-requires-write disabled={saving || !form.title.trim()}>
                                                {saving ? 'Saving…' : 'Save changes'}
                                            </button>
                                        </div>
                                    </form>
                                ) : (
                                    <>
                                        <h2 className="mt-2 text-xl font-semibold tracking-tight text-zinc-100"
                                            style={{ fontSize: 'clamp(1.25rem, 3.75vw, 1.5rem)' }}>
                                            {detail.item.title}
                                        </h2>
                                        <div className="mt-3 flex flex-wrap items-center gap-1.5">
                                            <StatusBadge status={detail.item.status} />
                                            <PriorityBadge priority={detail.item.priority} />
                                            <Badge className="bg-violet-950/40 text-violet-300">{TYPE_LABELS[detail.item.type]}</Badge>
                                        </div>
                                        {detail.item.tags.length > 0 && (
                                            <ul aria-label="Tags" className="mt-3 flex flex-wrap gap-1.5">
                                                {detail.item.tags.map((tag, index) => (
                                                    <li key={index} className="rounded-lg border border-zinc-800 px-2 py-1 text-xs text-zinc-300">{tag}</li>
                                                ))}
                                            </ul>
                                        )}
                                    </>
                                )}
                            </section>

                            <div className={`${CARD} p-5`}>
                                <div className="flex items-center justify-between gap-2">
                                    <h3 className="flex items-center gap-1.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                                        <NoteIcon /> Notes
                                    </h3>
                                    <span className="text-[11px] text-zinc-400">
                                        {detail.notes.length === 1 ? '1 note' : `${detail.notes.length} notes`}
                                    </span>
                                </div>

                                {canWrite ? (
                                    <div data-requires-write className="mt-3 flex flex-col gap-2">
                                        <label className="sr-only" htmlFor="ticket-note">New note</label>
                                        <textarea
                                            id="ticket-note"
                                            className={INPUT}
                                            style={{ minHeight: '5rem' }}
                                            value={noteText}
                                            maxLength={5000}
                                            placeholder="Add an update for the ticket thread…"
                                            onChange={event => setNoteText(event.target.value)}
                                        />
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="flex gap-1" role="group" aria-label="Note visibility">
                                                {[true, false].map(internal => (
                                                    <button key={String(internal)} type="button" data-requires-write
                                                        aria-pressed={noteInternal === internal}
                                                        className={`app-touch-target rounded-lg px-3 text-xs font-semibold ${
                                                            noteInternal !== internal ? 'text-zinc-400 hover:bg-zinc-800'
                                                                : internal ? 'bg-amber-900 text-amber-100' : 'bg-blue-600 text-white'
                                                        }`}
                                                        onClick={() => setNoteInternal(internal)}>
                                                        {internal ? 'Internal' : 'Public'}
                                                    </button>
                                                ))}
                                            </div>
                                            <button
                                                type="button"
                                                className={PRIMARY_BUTTON}
                                                data-requires-write
                                                onClick={() => void addNote()}
                                                disabled={saving || noteText.trim().length === 0}
                                            >
                                                Add note
                                            </button>
                                        </div>
                                    </div>
                                ) : null}

                                {detail.notes.length === 0 ? (
                                    <p className="app-empty-state mt-3 text-sm">No notes yet.</p>
                                ) : (
                                    <ul className="mt-3 flex flex-col gap-2">
                                        {detail.notes.map(note => {
                                            if (note.is_internal && note.authorAgentId) {
                                                return (
                                                    <AgentNoteItem
                                                        key={note.id}
                                                        note={note}
                                                        meta={agentMeta[note.authorAgentId]}
                                                        canWrite={canWrite}
                                                        saving={saving}
                                                        onDelete={removeNote}
                                                    />
                                                );
                                            }
                                            return (
                                                <li key={note.id} className={`${SUB_CARD} flex flex-col gap-1 rounded-lg px-4 py-2.5`}>
                                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                                        <div className="flex flex-wrap items-center gap-1.5">
                                                            <span className="text-xs font-medium text-zinc-900 dark:text-zinc-100">{note.author}</span>
                                                            {note.is_internal ? (
                                                                <span className="rounded bg-amber-900 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-100">Internal</span>
                                                            ) : (
                                                                <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-blue-800 dark:bg-blue-950/50 dark:text-blue-300">Public</span>
                                                            )}
                                                            <span className="text-[10px] text-zinc-400">{formatMoment(note.created_at)}</span>
                                                        </div>
                                                        {canWrite ? (
                                                            <button
                                                                type="button"
                                                                className="app-danger-button app-touch-target shrink-0"
                                                                data-requires-write
                                                                onClick={() => void removeNote(note.id)}
                                                                disabled={saving}
                                                                aria-label="Delete note"
                                                            >
                                                                <TrashIcon />
                                                            </button>
                                                        ) : null}
                                                    </div>
                                                    <p className="whitespace-pre-wrap break-words text-xs leading-5 text-zinc-700 dark:text-zinc-300">
                                                        {note.content}
                                                    </p>
                                                </li>
                                            );
                                        })}
                                    </ul>
                                )}
                            </div>
                        </div>
                        <aside className="min-w-0 space-y-6">
                            <section className="app-panel-muted p-4">
                                <h3 className="text-sm font-semibold">Requester</h3>
                                <p className="mt-2 text-sm text-zinc-200">{detail.item.requester_name || 'No requester name'}</p>
                                <p className="text-sm text-zinc-400">{detail.item.requester_email || 'No email provided'}</p>
                                <dl className="mt-4 space-y-2 border-t border-zinc-800 pt-3 text-xs">
                                    {[
                                        ['Created', detail.item.created_at],
                                        ['Updated', detail.item.updated_at],
                                        ['Closed', detail.item.closed_at],
                                    ].map(([label, value]) => (
                                        <div key={label} className="flex flex-wrap justify-between gap-2">
                                            <dt className="text-zinc-400">{label}</dt>
                                            <dd className="text-zinc-200">{value ? formatMoment(value) : '—'}</dd>
                                        </div>
                                    ))}
                                </dl>
                            </section>
                            <section className="app-panel-muted p-4">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <h3 className="flex items-center gap-1.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                                        <ClockIcon /> Time tracked
                                    </h3>
                                    {activeEntry ? (
                                        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2.5 py-1 text-[11px] font-medium text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300">
                                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> Running
                                        </span>
                                    ) : null}
                                </div>
                                <div className="app-panel mt-3 flex flex-wrap items-center justify-between gap-3 p-4">
                                    <div>
                                        <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Total logged</p>
                                        <p className="font-mono text-2xl font-semibold tabular-nums text-zinc-900 dark:text-zinc-100" data-tickets-total-time>
                                            {formatDuration(totalLoggedSeconds)}
                                        </p>
                                    </div>
                                    <span className="text-[11px] text-zinc-400">
                                        {detail.timeEntries.length === 1 ? '1 entry' : `${detail.timeEntries.length} entries`}
                                    </span>
                                </div>

                                {canWrite ? (
                                    <form data-requires-write noValidate className="mt-3 flex min-w-0 flex-col gap-3"
                                        onSubmit={event => { event.preventDefault(); if (!saving) logCustomTime(); }}>
                                        <div role="group" aria-label="Time entry mode" className="flex flex-wrap gap-1 rounded-lg bg-zinc-800 p-1">
                                            {[false, true].map(historical => (
                                                <button type="button" key={String(historical)} disabled={saving}
                                                    aria-pressed={historical === !!timeRange}
                                                    className={`app-touch-target flex-1 rounded-lg px-2 text-xs font-semibold ${
                                                        historical === !!timeRange ? 'bg-blue-600 text-white' : 'text-zinc-300 hover:bg-zinc-900'
                                                    }`}
                                                    onClick={() => changeTimeMode(historical)}>
                                                    {historical ? 'Date & time' : 'Duration'}
                                                </button>
                                            ))}
                                        </div>
                                        {timeRange ? (
                                            <>
                                                {(['start', 'end'] as const).map(field => (
                                                    <Field key={field} label={field === 'start' ? 'Start' : 'End'} htmlFor={`ticket-time-${field}`}>
                                                        <input id={`ticket-time-${field}`} type="datetime-local" required
                                                            className={`${INPUT} min-w-0`} disabled={saving}
                                                            value={timeRange[field]} aria-invalid={!!timeError}
                                                            aria-describedby={timeError ? 'ticket-time-error' : undefined}
                                                            onChange={event => {
                                                                setTimeRange({ ...timeRange, [field]: event.target.value });
                                                                setTimeError(null);
                                                            }}
                                                        />
                                                    </Field>
                                                ))}
                                                <p className="text-xs text-zinc-400">Times use your local time zone.</p>
                                            </>
                                        ) : (
                                            <>
                                                <div className="flex flex-wrap gap-1.5">
                                                    {[15, 30, 60].map(minutes => (
                                                        <button key={minutes} type="button" className={SECONDARY_BUTTON}
                                                            data-requires-write disabled={saving}
                                                            onClick={() => void logTime({ durationSeconds: minutes * 60 })}>
                                                            +{minutes}m
                                                        </button>
                                                    ))}
                                                </div>
                                                <Field label="Minutes" htmlFor="ticket-minutes">
                                                    <input id="ticket-minutes" type="number" required min="1" max="10080"
                                                        className={INPUT} value={timeMinutes} disabled={saving}
                                                        aria-describedby={timeError ? 'ticket-time-error' : undefined}
                                                        onChange={event => { setTimeMinutes(event.target.value); setTimeError(null); }}
                                                    />
                                                </Field>
                                            </>
                                        )}
                                        <label className="sr-only" htmlFor="ticket-time-note">Time note</label>
                                        <input
                                            id="ticket-time-note"
                                            className={INPUT}
                                            value={timeNote}
                                            disabled={saving}
                                            maxLength={500}
                                            placeholder="What did you work on? (optional)"
                                            onChange={event => setTimeNote(event.target.value)}
                                        />
                                        {timeError && <p id="ticket-time-error" role="alert" className="text-xs text-red-300">{timeError}</p>}
                                        <button type="submit" className={PRIMARY_BUTTON} data-requires-write disabled={saving}>
                                            Log time
                                        </button>
                                    </form>
                                ) : null}

                                {detail.timeEntries.length === 0 ? (
                                    <p className="app-empty-state mt-3 text-sm">No time logged yet.</p>
                                ) : (
                                    <ul className="mt-3 flex flex-col gap-1.5">
                                        {detail.timeEntries.map(entry => (
                                            <li key={entry.id} className="app-panel flex flex-wrap items-center justify-between gap-2 rounded-lg px-4 py-2.5">
                                                <div className="min-w-0">
                                                    <p className="text-xs font-medium text-zinc-900 dark:text-zinc-100">
                                                        {entry.end_at === null && entry.duration_seconds === null ? 'Running' : formatDuration(entry.duration_seconds)}
                                                    </p>
                                                    <p className="mt-1 text-xs text-zinc-400">{formatTimeRange(entry)}</p>
                                                    {entry.note.length > 0 ? (
                                                        <p className="mt-0.5 whitespace-pre-wrap text-xs leading-4 text-zinc-400">{entry.note}</p>
                                                    ) : null}
                                                </div>
                                                {canWrite ? (
                                                    <button
                                                        type="button"
                                                        className="app-danger-button app-touch-target shrink-0"
                                                        data-requires-write
                                                        onClick={() => void removeTime(entry.id)}
                                                        disabled={saving}
                                                        aria-label="Delete time entry"
                                                    >
                                                        <TrashIcon />
                                                    </button>
                                                ) : null}
                                            </li>
                                        ))}
                                    </ul>
                                )}
                            </section>
                        </aside>
                    </div>
                </>
            )}
        </div>
    );
};

/* -------------------------------------------------------------------------- */
/* Dashboard widget                                                           */
/* -------------------------------------------------------------------------- */

export const TicketsSummaryWidget = ({ accountDisplayName }: WidgetProps) => {
    const [stats, setStats] = useState<StatsPayload | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let disposed = false;
        const controller = new AbortController();
        void requestJson(`${DEFAULT_API_BASE}/stats`, { signal: controller.signal }).then(result => {
            if (disposed) return;
            if (!result.ok) {
                setFailed(true);
                return;
            }
            const body = isRecord(result.body) ? result.body : {};
            const recent = Array.isArray(body.recent)
                ? body.recent.map(parseTicket).filter((ticket): ticket is Ticket => ticket !== null).slice(0, 5)
                : [];
            const parsedCounts = parseCounts(body.counts);
            setStats({
                counts: {
                    ...parsedCounts,
                    open: asCount(isRecord(body.counts) ? body.counts.open : undefined),
                },
                recent,
            });
        });
        return () => { disposed = true; controller.abort(); };
    }, []);

    const who = typeof accountDisplayName === 'string' && accountDisplayName.trim().length > 0
        ? accountDisplayName.trim().slice(0, 80)
        : 'this workspace';

    const tiles: Array<{ label: string; value: number; accent: string }> = stats ? [
        { label: 'Open', value: stats.counts.open, accent: 'text-blue-600 dark:text-blue-400' },
        { label: 'New', value: stats.counts.new, accent: 'text-blue-600 dark:text-blue-400' },
        { label: 'In Progress', value: stats.counts.in_progress, accent: 'text-emerald-600 dark:text-emerald-300' },
        { label: 'Waiting', value: stats.counts.waiting, accent: 'text-amber-600 dark:text-amber-300' },
        { label: 'Done', value: stats.counts.done, accent: 'text-zinc-400' },
    ] : [];

    return (
        <section className="app-panel flex h-full min-w-0 flex-col gap-3 p-4" style={{ overflowWrap: 'anywhere' }} data-plugin-extension="tickets-summary">
            <header className="flex flex-col gap-0.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Tickets</p>
                <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">Helpdesk queue</h3>
            </header>

            {failed ? (
                <p role="alert" className="text-sm text-zinc-400">The ticket queue is unavailable right now.</p>
            ) : !stats ? (
                <p role="status" className="text-sm text-zinc-400" data-tickets-summary-loading>Loading…</p>
            ) : (
                <>
                    <p className="text-sm text-zinc-400" data-tickets-summary-open={stats.counts.open}>
                        {stats.counts.open === 1 ? '1 open ticket' : `${stats.counts.open} open tickets`} for {who}.
                    </p>
                    <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 6rem), 1fr))' }}>
                        {tiles.map(tile => (
                            <div key={tile.label} className="rounded-lg border border-zinc-200 px-2 py-1.5 dark:border-zinc-800">
                                <p className={`text-lg font-semibold leading-6 ${tile.accent}`}>{tile.value}</p>
                                <p className="text-[11px] uppercase tracking-wide text-zinc-400">{tile.label}</p>
                            </div>
                        ))}
                    </div>
                    {stats.recent.length > 0 ? (
                        <ul className="flex flex-col gap-1" data-tickets-summary-recent>
                            {stats.recent.map(ticket => (
                                <li key={ticket.id} className="flex items-center justify-between gap-2">
                                    <a
                                        href={`/p/plugin.tickets?ticket=${encodeURIComponent(ticket.id)}`}
                                        className="truncate text-xs text-zinc-700 hover:text-blue-600 hover:underline dark:text-zinc-300"
                                    >
                                        <span className="font-mono text-[10px] text-zinc-400">{ticket.ticket_number}</span>{' '}
                                        {ticket.title}
                                    </a>
                                    <span className="shrink-0 text-[10px] text-zinc-400">{formatWhen(ticket.updated_at)}</span>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-xs leading-5 text-zinc-400">No tickets yet.</p>
                    )}
                </>
            )}

            <a href="/p/plugin.tickets" className="mt-auto text-xs font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
                Open Tickets
            </a>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Runtime bundle export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The documented runtime bundle shape: `export default { extensions: { <kind>: [{ id, component }] } }`. Ids match
 * `sidecar.plugin.json` (`pages[].id`, `extensions.dashboardWidgets[].id`); the host resolves the component for the
 * matched id and mounts it inside its own error boundary.
 */
export const extensions = {
    pages: [{ id: 'tickets-home', component: TicketsPage }],
    dashboardWidgets: [{ id: 'tickets-summary', component: TicketsSummaryWidget }],
};

export default { extensions };
