import * as https from 'https';
import * as vscode from 'vscode';

const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const REDIRECT_URI = 'http://localhost';

export const GMAIL_CLIENT_ID_SECRET = 'codingAgent.gmailClientId';
export const GMAIL_CLIENT_SECRET_SECRET = 'codingAgent.gmailClientSecret';
export const GMAIL_TOKENS_SECRET = 'codingAgent.gmailTokens';

interface OAuthTokens {
    access_token: string;
    refresh_token?: string;
    expires_at?: number;
}

export interface GmailToolArgs {
    action: 'list' | 'search' | 'read' | 'send' | 'reply';
    messageId?: string;
    maxResults?: number;
    query?: string;
    to?: string;
    subject?: string;
    body?: string;
    cc?: string;
    bcc?: string;
    threadId?: string;
}

export interface GmailResult {
    ok: boolean;
    message: string;
    messages?: Array<{ id: string; threadId: string; snippet: string; from?: string; subject?: string; date?: string }>;
    body?: string;
    needsAuthorization?: boolean;
    needsConfirmation?: boolean;
    pendingAction?: GmailToolArgs;
}

/**
 * Coerce a possibly-string `expires_in` (seconds) into a numeric value, or
 * return undefined when it is absent/non-numeric/zero.
 */
export function coerceExpiresIn(expiresIn: unknown): number | undefined {
    if (expiresIn === undefined || expiresIn === null) return undefined;
    const numeric = typeof expiresIn === 'number' ? expiresIn : Number(expiresIn);
    if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
    return numeric;
}

/** Refresh-buffer: refresh this many ms before the access token expires. */
const EXPIRY_BUFFER_MS = 60000;

/**
 * Normalize a raw token payload into a well-formed {@link OAuthTokens} object.
 * Returns null when there is no usable access token.
 */
export function normalizeTokens(raw: unknown): OAuthTokens | null {
    if (!raw || typeof raw !== 'object') return null;
    const candidate = raw as Record<string, unknown>;

    const accessToken = typeof candidate.access_token === 'string' ? candidate.access_token.trim() : '';
    if (!accessToken) return null;

    const refreshToken = typeof candidate.refresh_token === 'string' && candidate.refresh_token.trim()
        ? candidate.refresh_token.trim()
        : undefined;

    let expiresAt: number | undefined;
    if (typeof candidate.expires_at === 'number' && Number.isFinite(candidate.expires_at)) {
        expiresAt = candidate.expires_at;
    }
    if (expiresAt === undefined) {
        const expiresIn = coerceExpiresIn(candidate.expires_in);
        if (expiresIn !== undefined) {
            expiresAt = Date.now() + expiresIn * 1000;
        }
    }

    const tokens: OAuthTokens = { access_token: accessToken };
    if (refreshToken) tokens.refresh_token = refreshToken;
    if (expiresAt !== undefined) tokens.expires_at = expiresAt;
    return tokens;
}

/**
 * True when the token is known to be expired (or within the refresh buffer).
 */
export function isTokenExpired(tokens: OAuthTokens): boolean {
    return typeof tokens.expires_at === 'number' && tokens.expires_at <= Date.now() + EXPIRY_BUFFER_MS;
}

/**
 * Parse and validate Gmail tool arguments. Returns an error string, or null if valid.
 */
export function validateGmailArgs(args: Record<string, unknown>): string | null {
    const action = args.action;
    if (typeof action !== 'string' || !['list', 'search', 'read', 'send', 'reply'].includes(action)) {
        return 'Invalid Gmail action. Use one of: list, search, read, send, reply.';
    }
    if (action === 'list') {
        return null;
    }
    if (action === 'search') {
        if (typeof args.query !== 'string' || !args.query.trim()) {
            return 'A query is required to search email.';
        }
        return null;
    }
    if (action === 'read') {
        if (typeof args.messageId !== 'string' || !args.messageId.trim()) {
            return 'A messageId is required to read an email.';
        }
        return null;
    }
    if (action === 'send') {
        if (typeof args.to !== 'string' || !args.to.trim()) {
            return 'A recipient (to) is required to send an email.';
        }
        if (typeof args.subject !== 'string' || !args.subject.trim()) {
            return 'A subject is required to send an email.';
        }
        if (typeof args.body !== 'string' || !args.body.trim()) {
            return 'A body is required to send an email.';
        }
        return null;
    }
    if (action === 'reply') {
        if (typeof args.messageId !== 'string' || !args.messageId.trim()) {
            return 'A messageId (the email to reply to) is required.';
        }
        if (typeof args.body !== 'string' || !args.body.trim()) {
            return 'A reply body is required.';
        }
        return null;
    }
    return null;
}

/**
 * Build a human-readable confirmation message for a mutation.
 */
export function buildGmailConfirmationMessage(args: GmailToolArgs): string {
    if (args.action === 'send') {
        const lines = [
            'Send email:',
            `  To: ${args.to}`,
            `  Subject: ${args.subject}`,
        ];
        if (args.cc) lines.push(`  Cc: ${args.cc}`);
        if (args.bcc) lines.push(`  Bcc: ${args.bcc}`);
        lines.push('  Body:');
        lines.push(`  ${args.body}`);
        return lines.join('\n');
    }
    if (args.action === 'reply') {
        const lines = [
            `Reply to email ${args.messageId}:`,
            '  Body:',
            `  ${args.body}`,
        ];
        return lines.join('\n');
    }
    return 'Unknown Gmail action.';
}

/**
 * Pure helper: decide whether an action is read-only.
 */
export function isGmailReadOnly(action: string): boolean {
    return action === 'list' || action === 'search' || action === 'read';
}

export function buildGmailAuthorizationUrl(clientId: string): string {
    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: GMAIL_SCOPE,
        access_type: 'offline',
        prompt: 'consent',
    });
    return `${AUTH_ENDPOINT}?${params.toString()}`;
}

/**
 * Extract the OAuth `code` from user input, tolerating a full redirect URL,
 * a bare `code=...` fragment, a raw code, or a percent-encoded code.
 *
 * Google authorization codes look like `4/0Aea...` - note the `/`. In the
 * address bar after a redirect to http://localhost the `/` arrives
 * percent-encoded as `%2F` (e.g. `4%2F0Aea...`). This function therefore:
 *   1. pulls `code` out of any http(s) redirect URL (URLSearchParams
 *      already decodes `%2F` back to `/`),
 *   2. pulls `code` out of a bare `code=...&scope=...` fragment that lacks
 *      an explicit URL scheme,
 *   3. returns a lone token verbatim, percent-decoding it exactly once when
 *      it contains `%` sequences (so `4%2F0Aea...` becomes `4/0Aea...`),
 *   4. strips trailing whitespace/query noise defensively.
 *
 * It never truncates a legitimate code that contains `/`.
 */
export function extractGmailAuthorizationCode(input: string): string {
    const trimmed = input.trim();
    if (!trimmed) return '';

    // Full redirect URL: pull the `code` query param (also decodes %2F -> /).
    if (/^https?:\/\//i.test(trimmed)) {
        try {
            const url = new URL(trimmed);
            const code = url.searchParams.get('code');
            if (code) return code;
        } catch {
            // Not a parseable URL; fall through.
        }
    }

    // Bare "code=..." fragment without an explicit scheme (e.g. what a user
    // might copy out of a URL bar that dropped the scheme).
    const codeMatch = trimmed.match(/(?:^|[?&])code=([^&#\s]+)/);
    if (codeMatch) {
        const raw = codeMatch[1];
        return decodeOnce(raw);
    }

    // A lone token: percent-decode once if it contains "%" escape sequences,
    // otherwise return verbatim (so '4/0Aea...' with a literal slash survives).
    return decodeOnce(trimmed);
}

/** Percent-decode a code exactly once, falling back to verbatim on bad input. */
function decodeOnce(value: string): string {
    if (!value.includes('%')) return value;
    try {
        const decoded = decodeURIComponent(value);
        // A legitimate Google code keeps '/' and never round-trips to more %.
        if (!decoded.includes('%')) return decoded;
    } catch {
        // Malformed percent-encoding; use the raw value.
    }
    return value;
}

/**
 * Turn a raw HTTP body into a ParseResult: prefer JSON, but keep the raw text
 * so callers can surface a meaningful error when Google returns a non-JSON
 * response (e.g. a redirect page whose body echoes the auth code).
 */
function parseResponseBody(raw: string): { parsed: any; raw: string } {
    if (!raw) return { parsed: {}, raw: '' };
    try {
        return { parsed: JSON.parse(raw), raw };
    } catch {
        return { parsed: null, raw };
    }
}

function httpsRequestJson(
    url: string,
    method: 'GET' | 'POST',
    body?: unknown,
    headers: Record<string, string> = {},
): Promise<any> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
        const hasExplicitContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
        const finalHeaders: Record<string, string> = { ...headers };
        if (payload !== undefined) {
            if (!hasExplicitContentType) {
                finalHeaders['Content-Type'] = 'application/json';
            }
            if (finalHeaders['Content-Length'] === undefined) {
                finalHeaders['Content-Length'] = String(Buffer.byteLength(payload));
            }
        }
        const options: https.RequestOptions = {
            method,
            headers: finalHeaders,
        };
        const req = https.request(parsed, options, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                const { parsed: parsedBody } = parseResponseBody(raw);
                if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                    resolve(parsedBody ?? { raw });
                    return;
                }
                // Build a meaningful error. Google OAuth errors are JSON, but a
                // redirect_uri_mismatch or other auth-page error can come back as
                // HTML/plain text; surface the raw body so it's diagnosable.
                const detail =
                    (parsedBody && (parsedBody.error_description || parsedBody.error?.message || parsedBody.error)) ||
                    (raw.startsWith('{') ? undefined : raw.slice(0, 400)) ||
                    `HTTP ${res.statusCode}`;
                reject(new Error(typeof detail === 'string' ? detail : `HTTP ${res.statusCode}`));
            });
        });
        req.setTimeout(30000, () => req.destroy(new Error('Google request timed out.')));
        req.on('error', reject);
        if (payload !== undefined) req.write(payload);
        req.end();
    });
}

export async function exchangeGmailCodeForTokens(clientId: string, clientSecret: string, code: string): Promise<OAuthTokens> {
    const body = new URLSearchParams({
        code: extractGmailAuthorizationCode(code),
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: REDIRECT_URI,
        grant_type: 'authorization_code',
    }).toString();
    const result = await httpsRequestJson(TOKEN_ENDPOINT, 'POST', body, {
        'Content-Type': 'application/x-www-form-urlencoded',
    });
    const tokens = normalizeTokens(result);
    if (!tokens) {
        throw new Error('Google did not return a valid access token. Check your OAuth Client ID and Secret.');
    }
    return tokens;
}

export async function refreshGmailAccessToken(clientId: string, clientSecret: string, refreshToken: string): Promise<OAuthTokens> {
    const body = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
    }).toString();
    const result = await httpsRequestJson(TOKEN_ENDPOINT, 'POST', body, {
        'Content-Type': 'application/x-www-form-urlencoded',
    });
    // Google may omit refresh_token on refresh; preserve the existing one.
    if (!result.refresh_token) {
        result.refresh_token = refreshToken;
    }
    const tokens = normalizeTokens(result);
    if (!tokens) {
        throw new Error('Google did not return a valid access token while refreshing. Re-authorize.');
    }
    return tokens;
}

function base64UrlEncode(value: string): string {
    return Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Pure helper: find a header value inside a Gmail API `payload.headers` array
 * (case-insensitive). Returns '' when absent.
 */
export function findGmailHeader(headers: Array<{ name?: string; value?: string }> | undefined, name: string): string {
    const header = (headers ?? []).find((h) => (h.name ?? '').toLowerCase() === name.toLowerCase());
    return header?.value ?? '';
}

/**
 * Fetch snippet + From/Subject/Date headers for a single message using the
 * `format=metadata` endpoint. The Gmail `messages.list` endpoint only returns
 * `id` and `threadId`, so per-message metadata must be fetched separately.
 * Failures resolve to empty metadata so one bad message never breaks the list.
 */
async function fetchMessageMetadata(accessToken: string, messageId: string): Promise<{ snippet: string; from: string; subject: string; date: string }> {
    const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`;
    const result = await httpsRequestJson(url, 'GET', undefined, { Authorization: `Bearer ${accessToken}` });
    const headers = (result.payload?.headers ?? []) as Array<{ name?: string; value?: string }>;
    return {
        snippet: typeof result.snippet === 'string' ? result.snippet : '',
        from: findGmailHeader(headers, 'From'),
        subject: findGmailHeader(headers, 'Subject'),
        date: findGmailHeader(headers, 'Date'),
    };
}

async function listMessages(accessToken: string, args: GmailToolArgs): Promise<GmailResult['messages']> {
    const maxResults = Math.max(1, Math.min(50, Math.floor(args.maxResults ?? 10)));
    const q = args.query ? `&q=${encodeURIComponent(args.query)}` : '';
    const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${maxResults}${q}`;
    const result = await httpsRequestJson(url, 'GET', undefined, { Authorization: `Bearer ${accessToken}` });
    const items = result.messages ?? [];
    // Enrich each message with snippet/From/Subject/Date: messages.list only
    // returns ids, so fetch metadata in parallel. Individual failures degrade
    // gracefully to empty strings rather than failing the whole listing.
    return Promise.all(items.map(async (item: any): Promise<NonNullable<GmailResult['messages']>[number]> => {
        const meta = await fetchMessageMetadata(accessToken, item.id).catch(() => ({ snippet: '', from: '', subject: '', date: '' }));
        return {
            id: item.id ?? '',
            threadId: item.threadId ?? '',
            snippet: meta.snippet,
            from: meta.from,
            subject: meta.subject,
            date: meta.date,
        };
    }));
}

/**
 * Fetch and decode a single message's body text (read action).
 */
async function readMessage(accessToken: string, messageId: string): Promise<string> {
    const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?format=full`;
    const result = await httpsRequestJson(url, 'GET', undefined, { Authorization: `Bearer ${accessToken}` });
    const parts = result.payload?.parts ?? [];
    const headers = result.payload?.headers ?? [];
    const from = findGmailHeader(headers, 'From');
    const subject = findGmailHeader(headers, 'Subject');

    // Recurse through MIME parts to find text/plain or text/html bodies.
    const collectText = (part: any): string => {
        if (!part) return '';
        if (part.mimeType === 'text/plain' && part.body?.data) {
            return Buffer.from(part.body.data, 'base64').toString('utf8');
        }
        if (part.parts && Array.isArray(part.parts)) {
            return part.parts.map(collectText).join('\n');
        }
        return '';
    };
    const text = (parts as any[]).map(collectText).join('\n').trim() || collectText(result.payload);

    return JSON.stringify({
        id: result.id ?? messageId,
        from,
        subject,
        snippet: result.snippet ?? '',
        body: text.slice(0, 50000),
    });
}

export async function runGmailTool(
    args: GmailToolArgs,
    getTokens: () => Promise<OAuthTokens | null>,
    getCredentials: () => Promise<{ clientId: string; clientSecret: string } | null>,
    saveTokens: (tokens: OAuthTokens) => Promise<void>,
    clearTokens?: () => Promise<void>,
): Promise<GmailResult> {
    const validation = validateGmailArgs(args as unknown as Record<string, unknown>);
    if (validation) {
        return { ok: false, message: validation };
    }

    // Mutations require confirmation — return a sentinel so the extension layer
    // can prompt the user before any send/reply.
    if (!isGmailReadOnly(args.action)) {
        return {
            ok: true,
            message: 'confirmation-required',
            needsConfirmation: true,
            pendingAction: args,
        };
    }

    const credentials = await getCredentials();
    if (!credentials || !credentials.clientId || !credentials.clientSecret) {
        return { ok: false, message: 'Gmail is not configured. Provide Google OAuth credentials first.', needsAuthorization: true };
    }

    let tokens = await getTokens();
    if (!tokens || !tokens.access_token) {
        return { ok: false, message: 'Gmail authorization required.', needsAuthorization: true };
    }

    if (isTokenExpired(tokens)) {
        if (!tokens.refresh_token) {
            if (clearTokens) await clearTokens();
            return { ok: false, message: 'Gmail token expired and cannot be refreshed. Re-authorize.', needsAuthorization: true };
        }
        try {
            tokens = await refreshGmailAccessToken(credentials.clientId, credentials.clientSecret, tokens.refresh_token);
            await saveTokens(tokens);
        } catch {
            if (clearTokens) await clearTokens();
            return { ok: false, message: 'Failed to refresh Gmail token. Re-authorize.', needsAuthorization: true };
        }
    }

    try {
        if (args.action === 'list') {
            const messages = await listMessages(tokens.access_token, args);
            return {
                ok: true,
                message: messages && messages.length === 0 ? 'No messages found.' : `Found ${messages?.length ?? 0} message(s).`,
                messages,
            };
        }
        if (args.action === 'search') {
            // search == list with a query.
            const messages = await listMessages(tokens.access_token, { ...args, action: 'list' });
            return {
                ok: true,
                message: messages && messages.length === 0 ? 'No messages matched.' : `Found ${messages?.length ?? 0} matching message(s).`,
                messages,
            };
        }
        if (args.action === 'read' && typeof args.messageId === 'string') {
            const body = await readMessage(tokens.access_token, args.messageId);
            return { ok: true, message: 'Message retrieved.', body };
        }
        return { ok: false, message: 'Unsupported read action.' };
    } catch (error) {
        const detail = error instanceof Error ? error.message : 'Unknown error';
        return { ok: false, message: `Failed to read Gmail: ${detail}` };
    }
}

export async function runConfirmedGmailMutation(args: GmailToolArgs, tokens: OAuthTokens): Promise<GmailResult> {
    try {
        if (args.action === 'reply' && args.messageId) {
            // Reply to an existing message by its messageId. We look up the
            // original thread so the reply lands in the right conversation.
            const originalUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(args.messageId)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To`;
            const original = await httpsRequestJson(originalUrl, 'GET', undefined, { Authorization: `Bearer ${tokens.access_token}` });

            const headers = (original.payload?.headers ?? []) as Array<{ name?: string; value?: string }>;
            const originalSubject = findGmailHeader(headers, 'Subject');
            const originalFrom = findGmailHeader(headers, 'From');

            // Prepend "Re:" if not already present.
            const subject = /^re:/i.test(originalSubject) ? originalSubject : `Re: ${originalSubject}`;

            const to = originalFrom; // Reply to the sender.
            const threadId = original.threadId ?? args.threadId ?? '';
            const body = args.body ?? '';
            const cc = args.cc;
            const bcc = args.bcc;

            const headerLines = [
                `To: ${to}`,
                ...(cc ? [`Cc: ${cc}`] : []),
                ...(bcc ? [`Bcc: ${bcc}`] : []),
                `Subject: ${subject}`,
                ...(threadId ? [`In-Reply-To: ${args.messageId}`, `References: ${threadId}`] : []),
                'Content-Type: text/plain; charset="UTF-8"',
                '',
                body,
            ].join('\r\n');

            const raw = base64UrlEncode(headerLines);
            const sendUrl = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
            const sendBody: { raw: string; threadId?: string } = { raw };
            if (threadId) sendBody.threadId = threadId;
            await httpsRequestJson(sendUrl, 'POST', sendBody, { Authorization: `Bearer ${tokens.access_token}` });
            return { ok: true, message: 'Reply sent.' };
        }

        // Default: send a new email.
        const to = args.to ?? '';
        const subject = args.subject ?? '';
        const body = args.body ?? '';
        const cc = args.cc;
        const bcc = args.bcc;
        const headers = [
            `To: ${to}`,
            ...(cc ? [`Cc: ${cc}`] : []),
            ...(bcc ? [`Bcc: ${bcc}`] : []),
            `Subject: ${subject}`,
            'Content-Type: text/plain; charset="UTF-8"',
            '',
            body,
        ].join('\r\n');
        const raw = base64UrlEncode(headers);
        const url = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
        await httpsRequestJson(url, 'POST', { raw }, { Authorization: `Bearer ${tokens.access_token}` });
        return { ok: true, message: 'Email sent.' };
    } catch (error) {
        const detail = error instanceof Error ? error.message : 'Unknown error';
        return { ok: false, message: `Gmail ${args.action} failed: ${detail}` };
    }
}
