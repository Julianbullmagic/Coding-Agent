import { spawn } from 'child_process';
import * as vscode from 'vscode';
import { CodingAgent } from './agent';
import { ensureLocalSearxng } from './searxng';
import { checkLatestModel, isLikelyGlmModelId } from './model-check';
import { createGitHubStatusBar } from './github';
import { backupWorkspaceToGitHub, isGitHubCliInstalled, isGitHubAuthenticated } from './backup';
import { ensureRepoOnOpen } from './repo-bootstrap';
import { detectWorkspaceFolder } from './path-detection';
import { RagConversation, retrieveRelevantContext, shouldRetrieve, formatRetrievedContext } from './rag';
import { LOGIN_COMMAND, LOGIN_TERMINAL_NAME, LOGIN_POLL_INTERVAL_MS, LOGIN_POLL_TIMEOUT_MS, shouldKeepPolling, nextPollDelay, buildLoginSuccessMessage, buildLoginTimeoutWarning } from './login-flow';
import { GLM_API_KEY_SECRET, PROVIDER_KEY, GLM_MODEL_KEY, GLM_DEFAULT_MODEL, Provider } from './providers';
import { PromptQueueItem, enqueuePrompt, removePrompt, shiftPrompt } from './prompt-queue';
import {
    DEFAULT_NEWS_SOURCES,
    NewsSource,
    buildNewsDigest,
    fetchNews,
    makeSourceId,
    sanitizeSources,
} from './news';
import {
    GOOGLE_CLIENT_ID_SECRET,
    GOOGLE_CLIENT_SECRET_SECRET,
    GOOGLE_TOKENS_SECRET,
    buildAuthorizationUrl,
    buildConfirmationMessage,
    exchangeCodeForTokens,
    refreshAccessToken,
    runCalendarTool,
    runConfirmedMutation,
    normalizeTokens as normalizeCalendarTokens,
    isTokenExpired as isCalendarTokenExpired,
    CalendarToolArgs,
    isReadOnly,
    fetchWeekBookingReminder,
} from './google-calendar';
import {
    GMAIL_CLIENT_ID_SECRET,
    GMAIL_CLIENT_SECRET_SECRET,
    GMAIL_TOKENS_SECRET,
    GmailToolArgs,
    buildGmailAuthorizationUrl,
    buildGmailConfirmationMessage,
    exchangeGmailCodeForTokens,
    refreshGmailAccessToken,
    runGmailTool,
    runConfirmedGmailMutation,
    normalizeTokens as normalizeGmailTokens,
    isTokenExpired as isGmailTokenExpired,
    isGmailReadOnly,
} from './gmail';
import {
    BUSINESS_TOKENS_SECRET,
    BusinessToolArgs,
    buildBusinessAuthorizationUrl,
    buildBusinessConfirmationMessage,
    exchangeBusinessCodeForTokens,
    refreshBusinessAccessToken,
    runBusinessTool,
    runConfirmedBusinessMutation,
    normalizeTokens as normalizeBusinessTokens,
    isTokenExpired as isBusinessTokenExpired,
    isBusinessReadOnly,
} from './business-reviews';
import {
    recordError,
    resolveSource,
    getUnresolvedErrors,
    getAllErrors,
    buildRepairPrompt,
    summarizeLog,
    formatLogList,
    clearErrorLog,
    bumpRepairAttempts,
    classifySource,
    ErrorSource,
} from './self-heal';

const API_KEY_SECRET = 'codingAgent.deepseekApiKey';
const DEEPSEEK_MODEL_KEY = 'codingAgent.model';
const PROMPT_QUEUE_KEY = 'codingAgent.promptQueue';
const PROMPT_QUEUE_STOP_KEY = 'codingAgent.promptQueueStop';
const NEWS_SOURCES_KEY = 'codingAgent.newsSources';

interface ChatMessage { role: 'user' | 'assistant'; content: string; }
interface Conversation { id: string; title: string; updatedAt: number; messages: ChatMessage[]; }

function summarizeConversation(messages: ChatMessage[]): string {
    const firstUserMessage = messages.find((message) => message.role === 'user')?.content.trim();
    if (!firstUserMessage) return 'New conversation';

    const firstSentence = firstUserMessage
        .split(/(?<=[.!?])\s+/)[0]
        .replace(/^(?:please\s+)?(?:can|could|would|will|please)\s+(?:you\s+)?/i, '')
        .replace(/^make\s+(?:me\s+)?/i, '')
        .replace(/\s+/g, ' ')
        .replace(/[.!?]+$/, '')
        .trim();

    const summary = firstSentence || firstUserMessage;
    return summary.length > 42 ? `${summary.slice(0, 39).trim()}...` : summary;
}

function createCalendarHandler(context: vscode.ExtensionContext): (args: Record<string, unknown>) => Promise<string> {
    return async (rawArgs: Record<string, unknown>): Promise<string> => {
        const args = rawArgs as unknown as CalendarToolArgs;

        const clearTokens = async () => {
            await context.globalState.update(GOOGLE_TOKENS_SECRET, undefined);
        };

        // Read-only list runs directly.
        if (isReadOnly(args.action)) {
            const result = await runCalendarTool(
                args,
                async () => {
                    const stored = context.globalState.get<unknown>(GOOGLE_TOKENS_SECRET);
                    if (typeof stored === 'string') {
                        try { return normalizeCalendarTokens(JSON.parse(stored)); } catch { return null; }
                    }
                    return normalizeCalendarTokens(stored);
                },
                async () => {
                    const clientId = await context.secrets.get(GOOGLE_CLIENT_ID_SECRET);
                    const clientSecret = await context.secrets.get(GOOGLE_CLIENT_SECRET_SECRET);
                    if (!clientId || !clientSecret) return null;
                    return { clientId, clientSecret };
                },
                async (tokens) => {
                    await context.globalState.update(GOOGLE_TOKENS_SECRET, tokens);
                },
                async () => undefined,
                clearTokens,
            );
            if (result.needsAuthorization) {
                return JSON.stringify({ needsAuthorization: true, message: result.message });
            }
            return JSON.stringify(result);
        }

        // Mutations require confirmation first.
        const credentials = {
            clientId: await context.secrets.get(GOOGLE_CLIENT_ID_SECRET) ?? '',
            clientSecret: await context.secrets.get(GOOGLE_CLIENT_SECRET_SECRET) ?? '',
        };
        if (!credentials.clientId || !credentials.clientSecret) {
            return JSON.stringify({ error: 'Google Calendar is not configured. Run "Coding Agent: Configure Google Calendar" first.' });
        }

        // Show detailed confirmation.
        const confirmMessage = buildConfirmationMessage(args);
        const choice = await vscode.window.showWarningMessage(
            confirmMessage,
            { modal: true },
            'Confirm',
            'Cancel',
        );
        if (choice !== 'Confirm') {
            return JSON.stringify({ ok: false, message: 'Calendar change cancelled by the user.' });
        }

        // Resolve a valid token.
        let tokens = (await (async () => {
            const stored = context.globalState.get<unknown>(GOOGLE_TOKENS_SECRET);
            if (typeof stored === 'string') {
                try { return normalizeCalendarTokens(JSON.parse(stored)); } catch { return null; }
            }
            return normalizeCalendarTokens(stored);
        })()) ?? (await (async () => {
                const authUrl = buildAuthorizationUrl(credentials.clientId);
                await vscode.env.openExternal(vscode.Uri.parse(authUrl));
                const code = await vscode.window.showInputBox({
                    prompt: 'Paste the authorization code from the browser after allowing access.',
                    password: true,
                    ignoreFocusOut: true,
                });
                if (!code) throw new Error('Authorization cancelled.');
                const exchanged = await exchangeCodeForTokens(credentials.clientId, credentials.clientSecret, code.trim());
                await context.globalState.update(GOOGLE_TOKENS_SECRET, exchanged);
                return exchanged;
            })());

        if (isCalendarTokenExpired(tokens)) {
            if (tokens.refresh_token) {
                try {
                    tokens = await refreshAccessToken(credentials.clientId, credentials.clientSecret, tokens.refresh_token);
                    await context.globalState.update(GOOGLE_TOKENS_SECRET, tokens);
                } catch {
                    await clearTokens();
                    return JSON.stringify({ error: 'Calendar token expired. Cleared automatically — please try again to re-authorize in the browser.' });
                }
            } else {
                await clearTokens();
                return JSON.stringify({ error: 'Calendar token expired. Cleared automatically — please try again to re-authorize in the browser.' });
            }
        }

        if (!tokens.access_token) {
            return JSON.stringify({ error: 'Google Calendar is not authorized yet.' });
        }

        const result = await runConfirmedMutation(args, tokens);
        return JSON.stringify(result);
    };
}

/**
 * Silently resolve (and refresh if needed) the stored Calendar tokens.
 * Returns null whenever the calendar is not configured/authorized -- the
 * bookings reminder must never nag or pop browser flows on its own.
 */
async function readCalendarTokensQuietly(context: vscode.ExtensionContext): Promise<{ access_token: string } | null> {
    const clientId = await context.secrets.get(GOOGLE_CLIENT_ID_SECRET);
    const clientSecret = await context.secrets.get(GOOGLE_CLIENT_SECRET_SECRET);
    if (!clientId || !clientSecret) return null;
    const stored = context.globalState.get<unknown>(GOOGLE_TOKENS_SECRET);
    let tokens: ReturnType<typeof normalizeCalendarTokens> | null = null;
    if (typeof stored === 'string') {
        try { tokens = normalizeCalendarTokens(JSON.parse(stored)); } catch { tokens = null; }
    } else {
        tokens = normalizeCalendarTokens(stored);
    }
    if (!tokens || !tokens.access_token) return null;
    if (isCalendarTokenExpired(tokens)) {
        if (!tokens.refresh_token) return null;
        try {
            tokens = await refreshAccessToken(clientId, clientSecret, tokens.refresh_token);
            await context.globalState.update(GOOGLE_TOKENS_SECRET, tokens);
        } catch {
            return null;
        }
    }
    return tokens;
}

/**
 * Fetch the week-ahead bookings reminder text, or null when there is nothing
 * to show (or the calendar is unavailable).
 */
async function fetchBookingReminderText(context: vscode.ExtensionContext): Promise<string | null> {
    try {
        const tokens = await readCalendarTokensQuietly(context);
        if (!tokens) return null;
        return await fetchWeekBookingReminder(tokens.access_token);
    } catch {
        return null;
    }
}

function createGmailHandler(context: vscode.ExtensionContext): (args: Record<string, unknown>) => Promise<string> {
    return async (rawArgs: Record<string, unknown>): Promise<string> => {
        const args = rawArgs as unknown as GmailToolArgs;

        const credentials = {
            clientId: await context.secrets.get(GMAIL_CLIENT_ID_SECRET) ?? '',
            clientSecret: await context.secrets.get(GMAIL_CLIENT_SECRET_SECRET) ?? '',
        };
        if (!credentials.clientId || !credentials.clientSecret) {
            const message = 'Gmail is not configured. Run "Coding Agent: Configure Google Calendar" (Ctrl+Shift+P), paste your Desktop-app Client ID and Secret, then reload.';
            void vscode.window.showErrorMessage(message);
            return JSON.stringify({ error: message });
        }

        const readTokens = async () => {
            const stored = context.globalState.get<unknown>(GMAIL_TOKENS_SECRET);
            if (typeof stored === 'string') {
                try { return normalizeGmailTokens(JSON.parse(stored)); } catch { return null; }
            }
            return normalizeGmailTokens(stored);
        };
        const saveTokens = async (tokens: { access_token: string; refresh_token?: string; expires_at?: number }) => {
            await context.globalState.update(GMAIL_TOKENS_SECRET, tokens);
        };
        const clearTokens = async () => {
            await context.globalState.update(GMAIL_TOKENS_SECRET, undefined);
        };

        // Open the browser and exchange the authorization code. Shared by both
        // the read-only and mutation paths so that any un-authenticated Gmail
        // action triggers the browser flow instead of silently failing.
        const authorize = async (): Promise<{ access_token: string; refresh_token?: string; expires_at?: number }> => {
            const authUrl = buildGmailAuthorizationUrl(credentials.clientId);
            void vscode.window.showInformationMessage('Opening browser to authorize Gmail. After allowing access, paste the code from the redirected URL.');
            await vscode.env.openExternal(vscode.Uri.parse(authUrl));
            const code = await vscode.window.showInputBox({
                prompt: 'Paste the authorization code from the browser after allowing access.',
                password: true,
                ignoreFocusOut: true,
            });
            if (!code) throw new Error('Authorization cancelled.');
            const exchanged = await exchangeGmailCodeForTokens(credentials.clientId, credentials.clientSecret, code.trim());
            await saveTokens(exchanged);
            return exchanged;
        };

        if (isGmailReadOnly(args.action)) {
            const result = await runGmailTool(
                args,
                readTokens,
                async () => credentials,
                saveTokens,
                clearTokens,
            );
            if (!result.needsAuthorization) {
                return JSON.stringify(result);
            }
            // Open the browser and retry the read once. If it still asks for
            // authorization, surface the message to the user (e.g. invalid creds).
            try {
                await authorize();
                const retried = await runGmailTool(args, readTokens, async () => credentials, saveTokens, clearTokens);
                return JSON.stringify(retried);
            } catch (error) {
                const detail = error instanceof Error ? error.message : 'Unknown error';
                const message = `Gmail authorization failed: ${detail}`;
                await recordError(context, 'gmail', error);
                void vscode.window.showErrorMessage(message);
                return JSON.stringify({ ok: false, message });
            }
        }

        const confirmMessage = buildGmailConfirmationMessage(args);
        const isReply = args.action === 'reply';
        const confirmLabel = isReply ? 'Reply' : 'Send';
        const choice = await vscode.window.showWarningMessage(
            confirmMessage,
            { modal: true },
            confirmLabel,
            'Cancel',
        );
        if (choice !== confirmLabel) {
            return JSON.stringify({ ok: false, message: 'Email action cancelled by the user.' });
        }

        let tokens = (await readTokens()) ?? (await authorize());

        if (isGmailTokenExpired(tokens)) {
            if (tokens.refresh_token) {
                try {
                    tokens = await refreshGmailAccessToken(credentials.clientId, credentials.clientSecret, tokens.refresh_token);
                    await saveTokens(tokens);
                } catch {
                    await clearTokens();
                    return JSON.stringify({ error: 'Gmail token expired. Cleared automatically — please try again to re-authorize in the browser.' });
                }
            } else {
                await clearTokens();
                return JSON.stringify({ error: 'Gmail token expired. Cleared automatically — please try again to re-authorize in the browser.' });
            }
        }

        if (!tokens.access_token) {
            const message = 'Gmail is not authorized yet.';
            void vscode.window.showErrorMessage(message);
            return JSON.stringify({ error: message });
        }

        const result = await runConfirmedGmailMutation(args, tokens);
        if (!result.ok) {
            void vscode.window.showErrorMessage(result.message);
        }
        return JSON.stringify(result);
    };
}

function createBusinessReviewsHandler(context: vscode.ExtensionContext): (args: Record<string, unknown>) => Promise<string> {
    return async (rawArgs: Record<string, unknown>): Promise<string> => {
        const args = rawArgs as unknown as BusinessToolArgs;

        const credentials = {
            clientId: await context.secrets.get(GMAIL_CLIENT_ID_SECRET) ?? '',
            clientSecret: await context.secrets.get(GMAIL_CLIENT_SECRET_SECRET) ?? '',
        };
        if (!credentials.clientId || !credentials.clientSecret) {
            const message = 'Google Business Profile is not configured. Run "Coding Agent: Configure Google Calendar" (Ctrl+Shift+P), paste your Desktop-app Client ID and Secret, then reload.';
            void vscode.window.showErrorMessage(message);
            return JSON.stringify({ error: message });
        }

        const readTokens = async () => {
            const stored = context.globalState.get<unknown>(BUSINESS_TOKENS_SECRET);
            if (typeof stored === 'string') {
                try { return normalizeBusinessTokens(JSON.parse(stored)); } catch { return null; }
            }
            return normalizeBusinessTokens(stored);
        };
        const saveTokens = async (tokens: { access_token: string; refresh_token?: string; expires_at?: number }) => {
            await context.globalState.update(BUSINESS_TOKENS_SECRET, tokens);
        };
        const clearTokens = async () => {
            await context.globalState.update(BUSINESS_TOKENS_SECRET, undefined);
        };

        const authorize = async (): Promise<{ access_token: string; refresh_token?: string; expires_at?: number }> => {
            const authUrl = buildBusinessAuthorizationUrl(credentials.clientId);
            void vscode.window.showInformationMessage('Opening browser to authorize Google Business Profile. After allowing access, paste the code from the redirected URL.');
            await vscode.env.openExternal(vscode.Uri.parse(authUrl));
            const code = await vscode.window.showInputBox({
                prompt: 'Paste the authorization code from the browser after allowing access.',
                password: true,
                ignoreFocusOut: true,
            });
            if (!code) throw new Error('Authorization cancelled.');
            const exchanged = await exchangeBusinessCodeForTokens(credentials.clientId, credentials.clientSecret, code.trim());
            await saveTokens(exchanged);
            return exchanged;
        };

        if (isBusinessReadOnly(args.action)) {
            const result = await runBusinessTool(
                args,
                readTokens,
                async () => credentials,
                saveTokens,
                async () => undefined,
                clearTokens,
            );
            if (!result.needsAuthorization) {
                return JSON.stringify(result);
            }
            try {
                await authorize();
                const retried = await runBusinessTool(args, readTokens, async () => credentials, saveTokens, async () => undefined, clearTokens);
                return JSON.stringify(retried);
            } catch (error) {
                const detail = error instanceof Error ? error.message : 'Unknown error';
                const message = 'Google Business Profile authorization failed: ' + detail;
                void vscode.window.showErrorMessage(message);
                return JSON.stringify({ ok: false, message });
            }
        }

        // Mutations require confirmation first.
        const confirmMessage = buildBusinessConfirmationMessage(args);
        const choice = await vscode.window.showWarningMessage(
            confirmMessage,
            { modal: true },
            'Reply',
            'Cancel',
        );
        if (choice !== 'Reply') {
            return JSON.stringify({ ok: false, message: 'Review reply cancelled by the user.' });
        }

        let tokens = (await readTokens()) ?? (await authorize());

        if (isBusinessTokenExpired(tokens)) {
            if (tokens.refresh_token) {
                try {
                    tokens = await refreshBusinessAccessToken(credentials.clientId, credentials.clientSecret, tokens.refresh_token);
                    await saveTokens(tokens);
                } catch {
                    await clearTokens();
                    return JSON.stringify({ error: 'Google Business Profile token expired. Cleared automatically — please try again to re-authorize in the browser.' });
                }
            } else {
                await clearTokens();
                return JSON.stringify({ error: 'Google Business Profile token expired. Cleared automatically — please try again to re-authorize in the browser.' });
            }
        }

        if (!tokens.access_token) {
            const message = 'Google Business Profile is not authorized yet.';
            void vscode.window.showErrorMessage(message);
            return JSON.stringify({ error: message });
        }

        const result = await runConfirmedBusinessMutation(args, tokens);
        if (!result.ok) {
            void vscode.window.showErrorMessage(result.message);
        }
        return JSON.stringify(result);
    };
}

class CodingAgentChatProvider implements vscode.WebviewViewProvider {
    constructor(private readonly context: vscode.ExtensionContext, private readonly agent: CodingAgent) {}

    // Throttle: at most one bookings check per minute across view opens,
    // "ready" pings, and new conversations. lastBookingCheck stamps the last
    // COMPLETED check; bookingCheckInFlight guards against the async race
    // where resolveWebviewView and the webview 'ready' ping both start a fetch
    // before either finishes (which previously posted the reminder twice).
    private lastBookingCheck = 0;
    private bookingCheckInFlight = false;

    private async checkBookings(view: vscode.WebviewView): Promise<void> {
        if (this.bookingCheckInFlight) return;
        const now = Date.now();
        if (now - this.lastBookingCheck < 60000) return;
        this.bookingCheckInFlight = true;
        try {
            const text = await fetchBookingReminderText(this.context);
            this.lastBookingCheck = Date.now();
            if (text) {
                void view.webview.postMessage({ type: 'bookingReminder', text });
            }
        } finally {
            this.bookingCheckInFlight = false;
        }
    }

    resolveWebviewView(view: vscode.WebviewView): void {
        view.webview.options = { enableScripts: true };
        view.webview.html = this.html();
        // Ensure an active conversation exists before posting the first state,
        // so the chat is immediately usable on a fresh open.
        if (this.conversations().length === 0) {
            void this.createConversation().then(() => this.postState(view));
        } else if (!this.active()) {
            void this.context.workspaceState.update('codingAgent.activeConversation', this.conversations()[0].id).then(() => this.postState(view));
        } else {
            this.postState(view);
        }
        // Show week-ahead bookings whenever the chat view opens.
        void this.checkBookings(view);
        view.webview.onDidReceiveMessage(async (message: { type: string; id?: string; text?: string; provider?: string; name?: string; url?: string }) => {
            if (message.type === 'ready') {
                this.postState(view);
                void this.checkBookings(view);
            } else if (message.type === 'new') {
                await this.createConversation();
                this.postState(view);
                void this.checkBookings(view);
            } else if (message.type === 'open' && message.id) {
                await this.context.workspaceState.update('codingAgent.activeConversation', message.id);
                this.postState(view);
            } else if (message.type === 'delete' && message.id) {
                await this.deleteConversation(message.id);
                this.postState(view);
            } else if (message.type === 'send' && message.text?.trim()) {
                await this.enqueue(view, message.text.trim());
            } else if (message.type === 'deleteQueueItem' && message.id) {
                await this.deleteQueueItem(view, message.id);
            } else if (message.type === 'clearQueue') {
                await this.clearQueue(view);
            } else if (message.type === 'stopQueue') {
                await this.stopQueue(view);
            } else if (message.type === 'injectNews') {
                await this.injectNews(view);
            } else if (message.type === 'browseSydneyEvents') {
                await this.browseSydneyEvents(view);
            } else if (message.type === 'getNewsSources') {
                this.postState(view);
            } else if (message.type === 'addNewsSource' && message.name && message.url) {
                const sources = this.newsSources();
                sources.push({ id: makeSourceId(), name: String(message.name).trim(), url: String(message.url).trim() });
                await this.saveNewsSources(sources);
                this.postState(view);
            } else if (message.type === 'deleteNewsSource' && message.id) {
                await this.saveNewsSources(this.newsSources().filter((s) => s.id !== message.id));
                this.postState(view);
            } else if (message.type === 'setApiKey') {
                await vscode.commands.executeCommand('codingAgent.setApiKey');
                this.postState(view);
            } else if (message.type === 'setProvider' && message.provider) {
                await this.setProvider(message.provider);
                this.postState(view);
            } else if (message.type === 'setGLMKey') {
                await vscode.commands.executeCommand('codingAgent.setGLMApiKey');
                this.postState(view);
            }
        });
    }

    private currentProvider(): Provider {
        // Stored in GLOBAL state (not workspaceState) so the chosen provider
        // survives opening a different folder. It previously lived in
        // workspaceState, which silently reset to deepseek on folder switches.
        const stored = this.context.globalState.get<string>(PROVIDER_KEY);
        return stored === 'glm' ? 'glm' : 'deepseek';
    }

    private async setProvider(provider: string): Promise<void> {
        const normalized: Provider = provider === 'glm' ? 'glm' : 'deepseek';
        await this.context.globalState.update(PROVIDER_KEY, normalized);
        if (normalized === 'deepseek') {
            const model = vscode.workspace.getConfiguration('codingAgent').get<string>(DEEPSEEK_MODEL_KEY, 'deepseek-v4-pro');
            this.agent.setModel(model, 'deepseek');
        } else {
            const model = vscode.workspace.getConfiguration('codingAgent').get<string>(GLM_MODEL_KEY, GLM_DEFAULT_MODEL);
            this.agent.setModel(model, 'glm');
        }
    }

    private conversations(): Conversation[] {
        const stored = this.context.workspaceState.get<Conversation[]>('codingAgent.conversations', []);
        const summarized = stored.map((conversation) => ({
            ...conversation,
            title: summarizeConversation(conversation.messages),
        }));
        if (stored.length > 0 && summarized.some((conversation, index) => conversation.title !== stored[index]?.title)) {
            void this.context.workspaceState.update('codingAgent.conversations', summarized);
        }
        return summarized;
    }

    private async createConversation(): Promise<Conversation> {
        const conversation: Conversation = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, title: 'New conversation', updatedAt: Date.now(), messages: [] };
        await this.context.workspaceState.update('codingAgent.conversations', [conversation, ...this.conversations()]);
        await this.context.workspaceState.update('codingAgent.activeConversation', conversation.id);
        return conversation;
    }

    private active(): Conversation | undefined {
        const activeId = this.context.workspaceState.get<string>('codingAgent.activeConversation');
        return this.conversations().find((conversation) => conversation.id === activeId) ?? this.conversations()[0];
    }

    private async deleteConversation(conversationId: string): Promise<void> {
        const remaining = this.conversations().filter((conversation) => conversation.id !== conversationId);
        await this.context.workspaceState.update('codingAgent.conversations', remaining);

        const activeId = this.context.workspaceState.get<string>('codingAgent.activeConversation');
        if (activeId === conversationId) {
            const nextId = remaining[0]?.id;
            await this.context.workspaceState.update('codingAgent.activeConversation', nextId);
        }
    }

    private async save(conversationId: string, messages: ChatMessage[]): Promise<void> {
        const updated = this.conversations().map((conversation) => conversation.id === conversationId ? {
            ...conversation,
            title: summarizeConversation(messages),
            messages,
            updatedAt: Date.now(),
        } : conversation);
        await this.context.workspaceState.update('codingAgent.conversations', updated);
    }

        // --- Prompt queue -------------------------------------------------------
    // The user can keep submitting prompts while the agent is still working.
    // Each prompt is appended to a persisted queue and processed one at a time
    // in the background, so the composer never blocks. Items can be deleted
    // individually, the whole queue cleared, or processing stopped after the
    // current item finishes.

    private queueState(): PromptQueueItem[] {
        const stored = this.context.workspaceState.get<unknown>(PROMPT_QUEUE_KEY);
        if (Array.isArray(stored)) {
            return stored.filter((item): item is PromptQueueItem =>
                !!item && typeof item === 'object'
                && typeof (item as PromptQueueItem).id === 'string'
                && typeof (item as PromptQueueItem).text === 'string');
        }
        return [];
    }

    private async saveQueueState(queue: PromptQueueItem[]): Promise<void> {
        await this.context.workspaceState.update(PROMPT_QUEUE_KEY, queue);
    }

    private stopRequested(): boolean {
        return this.context.workspaceState.get<boolean>(PROMPT_QUEUE_STOP_KEY, false);
    }

    private processing = false;

    private async enqueue(view: vscode.WebviewView, text: string): Promise<void> {
        const trimmed = text.trim();
        if (!trimmed) return;

        // Append to the queue only. The prompt text is shown in the queue panel
        // until it runs; the user/assistant messages are written to the
        // conversation at run time so history stays correct even when several
        // prompts are queued back to back.
        const queue = enqueuePrompt(this.queueState(), trimmed);
        await this.saveQueueState(queue);
        await this.context.workspaceState.update(PROMPT_QUEUE_STOP_KEY, false);
        this.postState(view);

        void this.processQueue(view);
    }

    private async deleteQueueItem(view: vscode.WebviewView, id: string): Promise<void> {
        const queue = removePrompt(this.queueState(), id);
        await this.saveQueueState(queue);
        this.postState(view);
    }

    private async clearQueue(view: vscode.WebviewView): Promise<void> {
        await this.saveQueueState([]);
        this.postState(view);
    }

    private async stopQueue(view: vscode.WebviewView): Promise<void> {
        await this.context.workspaceState.update(PROMPT_QUEUE_STOP_KEY, true);
        // Interrupt the in-flight run immediately: abort the current model
        // request / shell command, not just the remaining queue items.
        this.agent.cancel();
        this.postState(view);
    }

    // Runs queued prompts sequentially until the queue is empty or a stop is
    // requested. Non-reentrant via this.processing.
    private async processQueue(view: vscode.WebviewView): Promise<void> {
        if (this.processing) return;
        this.processing = true;
        try {
            while (true) {
                if (this.stopRequested()) {
                    // Clear whatever is left so a fresh start is unambiguous.
                    await this.saveQueueState([]);
                    await this.context.workspaceState.update(PROMPT_QUEUE_STOP_KEY, false);
                    this.postState(view);
                    break;
                }
                const { item, queue } = shiftPrompt(this.queueState());
                if (!item) break;
                await this.saveQueueState(queue);
                this.postState(view, true);
                await this.runOne(view, item);
            }
        } finally {
            this.processing = false;
        }
        this.postState(view);
    }

    // Execute a single queued prompt against the agent and append the result to
    // the conversation it belonged to when it was enqueued.
    private async runOne(view: vscode.WebviewView, item: PromptQueueItem): Promise<void> {
        const pendingUpdate = this.context.globalState.get<{
            modelId: string;
            version: string;
        }>('codingAgent.pendingModelUpdate');
        if (pendingUpdate) {
            const details = pendingUpdate.version ? ` (${pendingUpdate.version})` : '';
            await vscode.window.showInformationMessage(
                `New DeepSeek model available: ${pendingUpdate.modelId}${details}. It will be used for this chat.`,
            );
            const config = vscode.workspace.getConfiguration('codingAgent');
            await config.update('model', pendingUpdate.modelId, vscode.ConfigurationTarget.Global);
            this.agent.setModel(pendingUpdate.modelId, 'deepseek');
            await this.context.globalState.update('codingAgent.knownModelVersion', pendingUpdate.version);
            await this.context.globalState.update('codingAgent.pendingModelUpdate', undefined);
        }

        const provider = this.currentProvider();
        const modelKey = provider === 'glm' ? GLM_MODEL_KEY : DEEPSEEK_MODEL_KEY;
        const modelId = vscode.workspace.getConfiguration('codingAgent').get<string>(modelKey, provider === 'glm' ? GLM_DEFAULT_MODEL : 'deepseek-v4-pro');
        this.agent.setModel(modelId, provider);

        const apiKey = provider === 'glm'
            ? await this.context.secrets.get(GLM_API_KEY_SECRET)
            : await this.context.secrets.get(API_KEY_SECRET);
        if (!apiKey) {
            if (provider === 'glm') {
                await vscode.commands.executeCommand('codingAgent.setGLMApiKey');
            } else {
                await vscode.commands.executeCommand('codingAgent.setApiKey');
            }
            // Tell the user in the chat why nothing ran, instead of failing
            // silently (this previously looked like the prompt vanished --
            // and meant no API request was ever sent for the provider).
            let conv = this.active();
            if (!conv) conv = await this.createConversation();
            const messages = [...conv.messages, { role: 'user' as const, content: item.text }];
            await this.save(conv.id, [...messages, { role: 'assistant' as const, content: provider === 'glm'
                ? 'No GLM API key is saved, so no request was sent. Run "Coding Agent: Set GLM API Key" (Ctrl+Shift+P), paste a z.ai (international) key, then resend.'
                : 'No DeepSeek API key is saved, so no request was sent. Run "Coding Agent: Set API Key" (Ctrl+Shift+P), paste your key, then resend.' }]);
            this.postState(view);
            return;
        }

        // Resolve the conversation this prompt belongs to and persist the user
        // message now (matching the original send flow). The prior history is
        // everything before this prompt, so multi-item queues keep the correct
        // user/assistant ordering.
        let conv = this.active();
        if (!conv) conv = await this.createConversation();
        const history = conv.messages;
        const messages = [...history, { role: 'user' as const, content: item.text }];
        await this.save(conv.id, messages);
        this.postState(view, true);

        try {
            const searxngBaseUrl = vscode.workspace.getConfiguration('codingAgent').get<string>('searxngBaseUrl', 'http://localhost:8080');
            const maxToolRounds = vscode.workspace.getConfiguration('codingAgent').get<number>('maxToolRounds', 1000);
            const folder = detectWorkspaceFolder();
            if (!folder) {
                await this.save(conv.id, [...messages, { role: 'assistant', content: 'Open a folder or workspace before chatting so I can see your files.' }]);
                return;
            }
            const workspacePath = folder.uri.fsPath;
            let effectivePrompt = item.text;
            if (shouldRetrieve(item.text)) {
                const results = retrieveRelevantContext({
                    query: item.text,
                    conversations: this.conversations(),
                    excludeConversationId: conv.id,
                    limit: 3,
                });
                const contextBlock = formatRetrievedContext(results);
                if (contextBlock) {
                    effectivePrompt = contextBlock + '\n\n---\n\nUser request: ' + item.text;
                }
            }
            this.agent.setProgressHandler((message: string) => {
                void view.webview.postMessage({ type: 'progress', text: message });
            });
            let response: string;
            try {
                response = await this.agent.provideSuggestions(effectivePrompt, apiKey, searxngBaseUrl, history, workspacePath, maxToolRounds, provider);
            } finally {
                this.agent.setProgressHandler(undefined);
            }
            await resolveSource(this.context, provider === 'glm' ? 'glm-request' : 'deepseek-request');
            await this.save(conv.id, [...messages, { role: 'assistant', content: response.trim() }]);
        } catch (error) {
            const detail = error instanceof Error ? error.message : 'Unknown error';
            if (/was cancelled by the user|was cancelled/i.test(detail)) {
                await this.save(conv.id, [...messages, { role: 'assistant', content: '⏹ Stopped by user.' }]);
                this.postState(view);
                return;
            }
            const source = classifySource(error);
            await recordError(this.context, source, error);
            const other = provider === 'glm' ? 'DeepSeek' : 'GLM';
            const hint = provider === 'glm'
                ? `\n\nThis was a GLM (z.ai) request failure — no GLM tokens were consumed. You can click the DeepSeek button at the top of the chat to switch providers and resend.`
                : `\n\nThis was a DeepSeek request failure. You can click the GLM button at the top of the chat to switch providers and resend.`;
            await this.save(conv.id, [...messages, { role: 'assistant', content: `[${provider.toUpperCase()}] Request failed: ${detail}${hint}` }]);
        }
    }

    // --- News sources --------------------------------------------------------
    private newsSources(): NewsSource[] {
        const stored = this.context.workspaceState.get<unknown>(NEWS_SOURCES_KEY);
        const sanitized = sanitizeSources(stored);
        if (stored === undefined) return DEFAULT_NEWS_SOURCES.map((s) => ({ ...s }));
        return sanitized;
    }

    private async saveNewsSources(sources: NewsSource[]): Promise<void> {
        await this.context.workspaceState.update(NEWS_SOURCES_KEY, sanitizeSources(sources));
    }

    // Fetch all configured feeds and enqueue a digest prompt for the agent.
    private async injectNews(view: vscode.WebviewView): Promise<void> {
        const sources = this.newsSources();
        if (sources.length === 0) {
            void vscode.window.showWarningMessage('No news sources configured. Add some in the News tab first.');
            return;
        }
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Coding Agent: fetching news feeds' },
            async () => {
                const results = await fetchNews(sources);
                const digest = buildNewsDigest(results, new Date());
                await this.enqueue(view, digest);
            },
        );
    }

    // Enqueue a prompt asking the agent to browse upcoming activist events in
    // Sydney across a range of organisers (Socialist Alliance, Greens, Action
    // for Public Housing, unions, solidarity groups, etc.).
    private async browseSydneyEvents(view: vscode.WebviewView): Promise<void> {
        const today = new Date().toISOString().slice(0, 10);
        const prompt = [
            'Please search the web and browse for upcoming activist and community events in Sydney, Australia, from today (' + today + ') onwards.',
            'Cover as many of these organisers as you can, plus anything else you find:',
            '- Socialist Alliance / Green Left events (e.g. greenleft.org.au events listings)',
            '- The Greens NSW events pages',
            '- Action for Public Housing',
            '- Union rallies and stop-work actions (e.g. NSW unions, Rising Tide, climate groups)',
            '- Palestine, First Nations justice, refugee and climate solidarity groups',
            '- Independent event calendars (e.g. activist event listing sites, Facebook public event pages, What\'s On pages)',
            'For each event, give: date/time, location, organiser, a one-line description, and a source link.',
            'Group events by date and note any recurring weekly meetings. Finish with links where I can find future listings myself.',
        ].join('\n');
        await this.enqueue(view, prompt);
    }

    private postState(view: vscode.WebviewView, loading = false): void {
        // Resolve the active conversation through active(), which falls back to
        // the first conversation. This guarantees the frontend always receives a
        // valid activeId, so a fresh load shows a usable chat without requiring
        // the user to click "New chat" or an older conversation first.
        let activeConversation = this.active();
        if (!activeConversation) {
            void this.createConversation().then((created) => {
                activeConversation = created;
                this.postState(view, loading);
            });
            return;
        }
        void view.webview.postMessage({
            type: 'state',
            conversations: this.conversations(),
            activeId: activeConversation.id,
            loading,
            provider: this.currentProvider(),
            model: this.agent.getModel(this.currentProvider()),
            queue: this.queueState(),
            stopping: this.stopRequested(),
            processing: this.processing,
            newsSources: this.newsSources(),
        });
    }

    private html(): string {
        return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
        :root{color-scheme:light dark}*{box-sizing:border-box}html,body{height:100%;overflow:hidden}body{margin:0;font-family:var(--vscode-font-family);font-size:12px;color:var(--vscode-foreground);background:var(--vscode-sideBar-background)}.shell{height:100%;display:grid;grid-template-rows:auto minmax(0,1fr)}.tabs{display:grid;grid-template-columns:1fr 1fr;border-bottom:1px solid var(--vscode-panel-border)}.tab{height:38px;border-radius:0;background:transparent;color:var(--vscode-foreground)}.tab.active{box-shadow:inset 0 -2px var(--vscode-focusBorder);background:var(--vscode-list-hoverBackground)}.panel{display:none!important;min-height:0;overflow:hidden}.panel.active{display:block!important}.sidebar{overflow-y:auto;padding:8px}.chat{min-width:0;height:100%}.chat.active{display:grid!important;grid-template-rows:auto minmax(0,1fr) auto auto}.modelbar{display:flex;gap:6px;padding:8px 10px 0}.modelbtn{flex:1;height:28px;padding:0 8px;border-radius:4px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);cursor:pointer}.modelbtn.active{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border-color:var(--vscode-button-background)}.modelbtn:disabled{opacity:.55;cursor:default}.messages{min-height:0;overflow-y:auto;padding:12px 10px}.message{margin:8px 0;padding:8px;border-radius:6px;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere}.user{background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);margin-left:12px}.assistant{border-left:2px solid var(--vscode-focusBorder)}button{border:0;border-radius:4px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);cursor:pointer}.new{width:100%;min-height:36px;height:auto;margin-bottom:8px;padding:8px 6px;line-height:18px;white-space:normal}.conversation{display:block;width:100%;min-height:36px;height:auto;text-align:left;margin:3px 0;padding:7px 8px;background:transparent;color:var(--vscode-sideBar-foreground);white-space:normal;overflow-wrap:anywhere;line-height:16px}.conversation.active{background:var(--vscode-list-activeSelectionBackground);color:var(--vscode-list-activeSelectionForeground)}.conversation-row{display:flex;align-items:stretch;gap:4px}.conversation-row .conversation{flex:1;min-width:0}.delete-conversation{flex:0 0 24px;width:24px;height:24px;margin-top:6px;padding:0;line-height:22px;background:transparent;color:var(--vscode-descriptionForeground)}.delete-conversation:hover{background:var(--vscode-toolbar-hoverBackground);color:var(--vscode-errorForeground)}.composer{display:flex;align-items:flex-end;gap:8px;padding:8px;border-top:1px solid var(--vscode-panel-border)}textarea{resize:none;flex:1;min-width:0;min-height:40px;padding:8px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font:inherit}.send{flex:0 0 58px;width:58px;height:40px;padding:0;line-height:40px}.send:disabled{cursor:default;opacity:.55}.loading{opacity:.7}.queuebar{border-top:1px solid var(--vscode-panel-border);padding:6px 8px;max-height:120px;overflow-y:auto}.queue-head{display:flex;align-items:center;gap:6px;margin-bottom:4px}.queue-title{flex:1;font-weight:600;color:var(--vscode-descriptionForeground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.queue-action{flex:0 0 auto;height:22px;padding:0 8px;line-height:22px;font-size:11px;background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);color:var(--vscode-input-foreground)}.queue-action:hover{background:var(--vscode-list-hoverBackground)}.queue-action.stop{color:var(--vscode-errorForeground)}.queue-item{display:flex;align-items:center;gap:6px;padding:3px 0}.queue-text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--vscode-foreground)}.queue-del{flex:0 0 20px;width:20px;height:20px;padding:0;line-height:18px;background:transparent;color:var(--vscode-descriptionForeground);font-size:12px}.queue-del:hover{background:var(--vscode-toolbar-hoverBackground);color:var(--vscode-errorForeground)}.queue-empty{color:var(--vscode-descriptionForeground);font-style:italic}.news-head{display:flex;align-items:center;gap:6px;margin-bottom:8px}.news-title{flex:1;font-weight:600;color:var(--vscode-descriptionForeground)}.news-add{display:grid;gap:6px;margin-top:10px;padding-top:10px;border-top:1px solid var(--vscode-panel-border)}.news-add input{padding:6px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground);font:inherit;border-radius:4px}.news-add button{height:26px;line-height:26px}.source-row{display:flex;align-items:center;gap:6px;padding:3px 0}.source-name{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.source-url{display:block;color:var(--vscode-descriptionForeground);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.source-del{flex:0 0 20px;width:20px;height:20px;padding:0;line-height:18px;background:transparent;color:var(--vscode-descriptionForeground);font-size:12px}.source-del:hover{background:var(--vscode-toolbar-hoverBackground);color:var(--vscode-errorForeground)}.booking-reminder{background:var(--vscode-editorWidget-background);border:1px solid var(--vscode-focusBorder);border-left-width:3px;font-weight:600}.progress{display:none;max-height:120px;overflow-y:auto;padding:4px 10px;color:var(--vscode-descriptionForeground);font-style:italic;font-size:11px}.progress-item{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}@media(max-width:280px){.composer{gap:4px;padding:6px}.send{flex-basis:48px;width:48px}}
        </style></head><body><div class="shell"><nav class="tabs" aria-label="Coding Agent views"><button class="tab" id="historyTab">History</button><button class="tab" id="newsTab">News</button><button class="tab active" id="chatTab">Chat</button></nav><aside class="panel sidebar" id="historyPanel"><button class="new" id="new">+ New chat</button><div id="history"></div></aside><aside class="panel sidebar" id="newsPanel"><div class="news-head"><span class="news-title">News sources</span><button class="queue-action" id="sydneyEvents">Sydney events</button><button class="queue-action" id="injectNews">Inject news</button></div><div id="newsSources"></div><div class="news-add"><input id="newsName" placeholder="Source name"><input id="newsUrl" placeholder="RSS/Atom feed URL"><button class="queue-action" id="addSource">Add</button></div></aside><main class="panel chat active" id="chatPanel"><div class="modelbar"><button class="modelbtn" id="modelDeepseek">DeepSeek</button><button class="modelbtn" id="modelGlm">GLM</button></div><div class="messages" id="messages"></div><div class="progress" id="progressLine" style="display:none"></div><div class="composer"><textarea id="input" rows="1" placeholder="Message DeepSeek Coding Agent"></textarea><button class="send" id="send">Send</button></div><div class="queuebar" id="queuebar"><div class="queue-head"><span class="queue-title" id="queueTitle">Queue (0)</span><button class="queue-action" id="clearQueue">Clear all</button><button class="queue-action stop" id="stopQueue">Stop</button></div><div id="queue"></div></div></main></div><script>
        const vscode=acquireVsCodeApi();let state={conversations:[],activeId:'',loading:false,queue:[],processing:false,stopping:false};const messages=document.getElementById('messages'),history=document.getElementById('history'),input=document.getElementById('input'),send=document.getElementById('send'),chatTab=document.getElementById('chatTab'),historyTab=document.getElementById('historyTab'),chatPanel=document.getElementById('chatPanel'),historyPanel=document.getElementById('historyPanel'),newsTab=document.getElementById('newsTab'),newsPanel=document.getElementById('newsPanel'),newsSourcesEl=document.getElementById('newsSources'),newsNameEl=document.getElementById('newsName'),newsUrlEl=document.getElementById('newsUrl'),addSourceBtn=document.getElementById('addSource'),injectNewsBtn=document.getElementById('injectNews'),sydneyEventsBtn=document.getElementById('sydneyEvents'),modelDeepseek=document.getElementById('modelDeepseek'),modelGlm=document.getElementById('modelGlm'),queueEl=document.getElementById('queue'),queueTitle=document.getElementById('queueTitle'),clearQueueBtn=document.getElementById('clearQueue'),stopQueueBtn=document.getElementById('stopQueue');modelDeepseek.onclick=()=>{if(state.provider!=='deepseek')vscode.postMessage({type:'setProvider',provider:'deepseek'})};modelGlm.onclick=()=>{if(state.provider!=='glm')vscode.postMessage({type:'setProvider',provider:'glm'})};function selectTab(tab){const showChat=tab==='chat';const showNews=tab==='news';chatTab.classList.toggle('active',showChat);historyTab.classList.toggle('active',tab==='history');newsTab.classList.toggle('active',showNews);chatPanel.classList.toggle('active',showChat);historyPanel.classList.toggle('active',tab==='history');newsPanel.classList.toggle('active',showNews)}chatTab.onclick=()=>selectTab('chat');historyTab.onclick=()=>selectTab('history');newsTab.onclick=()=>selectTab('news');
function selectNewsTab(){const showNews=true;chatTab.classList.toggle('active',false);historyTab.classList.toggle('active',false);newsTab.classList.toggle('active',showNews);chatPanel.classList.toggle('active',false);historyPanel.classList.toggle('active',false);newsPanel.classList.toggle('active',showNews)}
newsTab.onclick=()=>{selectNewsTab()};
addSourceBtn.onclick=()=>{const name=newsNameEl.value.trim(),url=newsUrlEl.value.trim();if(!name||!url)return;vscode.postMessage({type:'addNewsSource',name,url});newsNameEl.value='';newsUrlEl.value=''};
injectNewsBtn.onclick=()=>{vscode.postMessage({type:'injectNews'});selectTab('chat')};sydneyEventsBtn.onclick=()=>{vscode.postMessage({type:'browseSydneyEvents'});selectTab('chat')};
function renderNewsSources(){newsSourcesEl.replaceChildren();const list=state.newsSources||[];if(list.length===0){const empty=document.createElement('div');empty.className='queue-empty';empty.textContent='No sources configured.';newsSourcesEl.appendChild(empty)}for(const source of list){const row=document.createElement('div');row.className='source-row';const info=document.createElement('div');info.className='source-name';info.textContent=source.name;info.title=source.name;const link=document.createElement('span');link.className='source-url';link.textContent=source.url;info.appendChild(link);const del=document.createElement('button');del.className='source-del';del.textContent='x';del.title='Remove source';del.onclick=()=>vscode.postMessage({type:'deleteNewsSource',id:source.id});row.appendChild(info);row.appendChild(del);newsSourcesEl.appendChild(row)}}document.getElementById('new').onclick=()=>{vscode.postMessage({type:'new'});selectTab('chat')};send.onclick=()=>{const text=input.value.trim();if(!text)return;input.value='';vscode.postMessage({type:'send',text})};input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();send.click()}};clearQueueBtn.onclick=()=>vscode.postMessage({type:'clearQueue'});stopQueueBtn.onclick=()=>vscode.postMessage({type:'stopQueue'});function renderQueue(){queueEl.replaceChildren();const list=state.queue||[];queueTitle.textContent='Queue ('+list.length+')';if(list.length===0){const empty=document.createElement('div');empty.className='queue-empty';empty.textContent='No queued prompts.';queueEl.appendChild(empty)}else{for(const item of list){const row=document.createElement('div');row.className='queue-item';const text=document.createElement('span');text.className='queue-text';text.textContent=item.text;text.title=item.text;const del=document.createElement('button');del.className='queue-del';del.textContent='x';del.title='Remove from queue';del.setAttribute('aria-label','Remove from queue');del.onclick=()=>vscode.postMessage({type:'deleteQueueItem',id:item.id});row.appendChild(text);row.appendChild(del);queueEl.appendChild(row)}}stopQueueBtn.disabled=list.length===0&&!state.processing}let progressLog=[];let bookingReminderShown=false;function appendBookingReminder(text){if(!text)return;const el=document.createElement('div');el.className='message assistant booking-reminder';el.textContent=text;messages.appendChild(el)}function renderProgress(){const el=document.getElementById('progressLine');if(!el)return;if(progressLog.length===0){el.style.display='none';return}el.style.display='block';el.replaceChildren();for(const t of progressLog.slice(-50)){const row=document.createElement('div');row.className='progress-item';row.textContent=t;row.title=t;el.appendChild(row)}el.scrollTop=el.scrollHeight}addEventListener('message',event=>{if(event.data.type==='bookingReminder'){appendBookingReminder(event.data.text);messages.scrollTop=messages.scrollHeight;return}if(event.data.type==='progress'){const t=event.data.text;if(t==='Working on your request…')progressLog=[];if(progressLog[progressLog.length-1]!==t)progressLog.push(t);renderProgress();return}if(event.data.type!=='state')return;state=event.data;renderProgress();modelDeepseek.classList.toggle('active',state.provider!=='glm');modelGlm.classList.toggle('active',state.provider==='glm');input.placeholder='Message '+(state.provider==='glm'?'GLM (z.ai)':'DeepSeek')+'...';history.replaceChildren();for(const conversation of state.conversations||[]){const row=document.createElement('div');row.className='conversation-row';const button=document.createElement('button');button.className='conversation'+(conversation.id===state.activeId?' active':'');button.textContent=conversation.title;button.title=conversation.title;button.onclick=()=>{vscode.postMessage({type:'open',id:conversation.id});selectTab('chat')};const remove=document.createElement('button');remove.className='delete-conversation';remove.textContent='x';remove.title='Delete conversation';remove.setAttribute('aria-label','Delete conversation');remove.onclick=()=>vscode.postMessage({type:'delete',id:conversation.id});row.appendChild(button);row.appendChild(remove);history.appendChild(row)}const conversation=(state.conversations||[]).find(item=>item.id===state.activeId)||(state.conversations&&state.conversations[0]);messages.replaceChildren();for(const message of conversation?conversation.messages:[]){const element=document.createElement('div');element.className='message '+message.role;element.textContent=message.content;messages.appendChild(element)}if(state.processing){const element=document.createElement('div');element.className='message assistant loading';element.textContent='Thinking...';messages.appendChild(element)}renderQueue();renderNewsSources();messages.scrollTop=messages.scrollHeight});vscode.postMessage({type:'ready'});
        </script></body></html>`;
    }
}

function startAutoBackup(context: vscode.ExtensionContext): { dispose(): void } {
    const workspacePath = () => detectWorkspaceFolder()?.uri.fsPath ?? '';
    let timer: ReturnType<typeof setInterval> | undefined;
    let running = false;

    const run = async (): Promise<void> => {
        const config = vscode.workspace.getConfiguration('codingAgent');
        if (!config.get<boolean>('autoBackupToGitHub', false)) return;
        if (running) return;
        running = true;
        try {
            if (!isGitHubCliInstalled()) return;
            if (!(await isGitHubAuthenticated(workspacePath()))) return;
            await backupWorkspaceToGitHub(workspacePath(), 'coding-agent-backup');
        } catch (error) {
            const detail = error instanceof Error ? error.message : 'Unknown error';
            await recordError(context, 'backup', error);
            void vscode.window.showWarningMessage(`Automatic GitHub backup failed: ${detail}`);
        } finally {
            running = false;
        }
    };

    const reschedule = (): void => {
        if (timer) clearInterval(timer);
        const config = vscode.workspace.getConfiguration('codingAgent');
        if (!config.get<boolean>('autoBackupToGitHub', false)) return;
        const minutes = Math.max(1, Math.min(1440, Math.floor(config.get<number>('autoBackupIntervalMinutes', 30))));
        timer = setInterval(() => { void run(); }, minutes * 60 * 1000);
    };

    void run();
    reschedule();
    const onConfig = vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('codingAgent.autoBackupToGitHub')
            || event.affectsConfiguration('codingAgent.autoBackupIntervalMinutes')) {
            reschedule();
        }
    });

    return { dispose(): void { if (timer) clearInterval(timer); onConfig.dispose(); } };
}

export function activate(context: vscode.ExtensionContext) {
    const config = vscode.workspace.getConfiguration('codingAgent');
    const agent = new CodingAgent(
        config.get<string>('model', 'deepseek-v4-pro'),
        () => {
            const stored = context.workspaceState.get<RagConversation[]>('codingAgent.conversations', []);
            return stored.map((conversation) => ({
                ...conversation,
                title: summarizeConversation(conversation.messages),
            }));
        },
        () => context.workspaceState.get<string>('codingAgent.activeConversation'),
        createCalendarHandler(context),
        createGmailHandler(context),
        createBusinessReviewsHandler(context),
    );

    void (async () => {
        const folder = detectWorkspaceFolder();
        if (!folder) return;
        try {
            const result = await ensureRepoOnOpen(folder.uri.fsPath, folder.name);
            if (result.action === 'created-repo') {
                void vscode.window.showInformationMessage(result.message);
            }
        } catch (error) {
            const detail = error instanceof Error ? error.message : 'Unknown repo bootstrap error';
            await recordError(context, 'repo-bootstrap', error);
            void vscode.window.showWarningMessage('GitHub repo bootstrap failed: ' + detail);
        }
    })();


    const githubStatusBar = createGitHubStatusBar();
    context.subscriptions.push(githubStatusBar);
    if (config.get<boolean>('promptForGitHubLogin', true)) {
        void githubStatusBar.refresh();
    }
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('codingAgent.chat', new CodingAgentChatProvider(context, agent)),
    );
    if (config.get<boolean>('autoCheckModelUpdates', true)) {
        void (async () => {
            try {
                const apiKey = await context.secrets.get(API_KEY_SECRET);
                const currentModel = config.get<string>('model', 'deepseek-v4-pro');
                // The model check is DeepSeek-specific: it queries DeepSeek's
                // public /models endpoint. If the configured DeepSeek "model"
                // setting was set to a GLM id (e.g. the user typed "glm-5.3"
                // while on the DeepSeek tab), the DeepSeek API rejects it with
                // "The supported API model names are ... but you passed glm-5.3".
                // Skip the check entirely in that case, and also when the user
                // is currently using the GLM provider.
                const activeProvider = context.globalState.get<string>(PROVIDER_KEY);
                if (isLikelyGlmModelId(currentModel) || activeProvider === 'glm') {
                    return;
                }
                const latest = await checkLatestModel(apiKey, currentModel);
                if (latest.id && latest.id !== currentModel) {
                    const details = latest.version ? ` (${latest.version})` : '';
                    await context.globalState.update('codingAgent.pendingModelUpdate', {
                        modelId: latest.id,
                        version: latest.version,
                    });
                } else if (latest.version) {
                    const knownVersion = context.globalState.get<string>('codingAgent.knownModelVersion');
                    if (!knownVersion) {
                        await context.globalState.update('codingAgent.knownModelVersion', latest.version);
                    } else if (knownVersion !== latest.version) {
                        await context.globalState.update('codingAgent.pendingModelUpdate', {
                            modelId: latest.id || currentModel,
                            version: latest.version,
                        });
                    }
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Unknown model-check error';
                await recordError(context, 'model-check', error);
                void vscode.window.showWarningMessage(`Automatic DeepSeek model check failed: ${message}`);
            }
        })();
    }
    if (config.get<boolean>('autoStartSearxng', true)) {
        const searxngBaseUrl = config.get<string>('searxngBaseUrl', 'http://localhost:8080');
        void vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: 'Starting local SearXNG if needed',
                cancellable: false,
            },
            async () => {
                try {
                    const started = await ensureLocalSearxng(context, searxngBaseUrl);
                    if (started) {
                        void vscode.window.showInformationMessage('Local SearXNG is ready for web searches.');
                    }
                } catch (error) {
                    const message = error instanceof Error ? error.message : 'Unknown startup error';
                    void vscode.window.showWarningMessage(
                        `Could not auto-start SearXNG: ${message}. DeepSeek web search is still available.`,
                    );
                }
            },
        );
    }

    const loginGitHub = vscode.commands.registerCommand('codingAgent.loginGitHub', async () => {
        const workspacePath = detectWorkspaceFolder()?.uri.fsPath;
        const terminal = vscode.window.createTerminal({
            name: LOGIN_TERMINAL_NAME,
            cwd: workspacePath || undefined,
            hideFromUser: false,
        });
        terminal.show();

        // gh auth login --web opens the browser and prints a one-time device
        // code. Running it in a visible terminal lets the user see that code,
        // complete the browser flow, and lets gh poll until authorization
        // succeeds -- the natural interactive experience.
        terminal.sendText(LOGIN_COMMAND);

        // Poll for completion so we can refresh the status bar and finish setup.
        const started = Date.now();
        const timeoutMs = LOGIN_POLL_TIMEOUT_MS;
        const poll = async (): Promise<void> => {
            if (!shouldKeepPolling(started, Date.now(), timeoutMs)) {
                void vscode.window.showWarningMessage(
                    buildLoginTimeoutWarning(),
                );
                return;
            }
            if (await isGitHubAuthenticated(workspacePath ?? '')) {
                await vscode.commands.executeCommand('codingAgent.configureGitIdentity');
                await githubStatusBar.refresh();
                void vscode.window.showInformationMessage(
                    buildLoginSuccessMessage(),
                );
                return;
            }
            setTimeout(() => { void poll(); }, nextPollDelay(LOGIN_POLL_INTERVAL_MS));
        };
        void poll();
    });

    const configureGitIdentity = vscode.commands.registerCommand('codingAgent.configureGitIdentity', async () => {
        const workspacePath = detectWorkspaceFolder()?.uri.fsPath;
        if (!workspacePath) {
            void vscode.window.showWarningMessage('Open a folder or workspace before configuring Git identity.');
            return;
        }
        try {
            await new Promise<void>((resolve, reject) => {
                const setup = spawn('gh', ['auth', 'setup-git'], { cwd: workspacePath, env: process.env, windowsHide: true });
                setup.once('error', reject);
                setup.once('close', (code) => code === 0 ? resolve() : reject(new Error(`gh auth setup-git exited with code ${code ?? 'unknown'}.`)));
            });

            const user = await new Promise<{ login?: string; name?: string; email?: string }>((resolve, reject) => {
                const api = spawn('gh', ['api', 'user'], { cwd: workspacePath, env: process.env, windowsHide: true });
                let output = '';
                let errors = '';
                api.stdout?.on('data', (chunk: Buffer | string) => { output += chunk.toString(); });
                api.stderr?.on('data', (chunk: Buffer | string) => { errors += chunk.toString(); });
                api.once('error', reject);
                api.once('close', (code) => {
                    if (code !== 0) reject(new Error(errors.trim() || 'Could not read the GitHub account.'));
                    else {
                        try { resolve(JSON.parse(output) as { login?: string; name?: string; email?: string }); }
                        catch { reject(new Error('GitHub returned an unreadable account response.')); }
                    }
                });
            });

            const login = user.login?.trim();
            const name = user.name?.trim() || login;
            const email = user.email?.trim() || (login ? `${login}@users.noreply.github.com` : undefined);
            if (!name || !email) throw new Error('GitHub did not provide an account name or login.');

            for (const args of [['config', '--local', 'user.name', name], ['config', '--local', 'user.email', email]] ) {
                await new Promise<void>((resolve, reject) => {
                    const git = spawn('git', args, { cwd: workspacePath, env: process.env, windowsHide: true });
                    git.once('error', reject);
                    git.once('close', (code) => code === 0 ? resolve() : reject(new Error(`git ${args.join(' ')} exited with code ${code ?? 'unknown'}.`)));
                });
            }
        } catch (error) {
            const detail = error instanceof Error ? error.message : 'Unknown error';
            await recordError(context, 'github', error);
            void vscode.window.showErrorMessage(`GitHub setup failed: ${detail}`);
        }
    });

    const autoBackupTimer = startAutoBackup(context);
    context.subscriptions.push(autoBackupTimer);

    const backupNow = vscode.commands.registerCommand('codingAgent.backupNow', async () => {
        const workspacePath = detectWorkspaceFolder()?.uri.fsPath ?? '';
        try {
            const result = await backupWorkspaceToGitHub(workspacePath, 'coding-agent-backup');
            void vscode.window.showInformationMessage(result.message);
        } catch (error) {
            const detail = error instanceof Error ? error.message : 'Unknown error';
            await recordError(context, 'backup', error);
            void vscode.window.showErrorMessage(`Backup failed: ${detail}`);
        }
    });

    const setApiKey = vscode.commands.registerCommand('codingAgent.setApiKey', async () => {
        const apiKey = await vscode.window.showInputBox({
            prompt: 'Enter your DeepSeek API key. It will be stored securely by VS Code.',
            password: true,
            ignoreFocusOut: true,
        });

        if (apiKey === undefined) {
            return;
        }

        const trimmedKey = apiKey.trim();
        if (!trimmedKey) {
            void vscode.window.showWarningMessage('The API key cannot be empty.');
            return;
        }

        await context.secrets.store(API_KEY_SECRET, trimmedKey);
        void vscode.window.showInformationMessage('DeepSeek API key saved securely.');
    });

    const setGLMApiKey = vscode.commands.registerCommand('codingAgent.setGLMApiKey', async () => {
        const apiKey = await vscode.window.showInputBox({
            prompt: 'Enter your GLM (Zhipu AI) API key. It will be stored securely by VS Code.',
            password: true,
            ignoreFocusOut: true,
        });

        if (apiKey === undefined) {
            return;
        }

        const trimmedKey = apiKey.trim();
        if (!trimmedKey) {
            void vscode.window.showWarningMessage('The API key cannot be empty.');
            return;
        }

        await context.secrets.store(GLM_API_KEY_SECRET, trimmedKey);
        void vscode.window.showInformationMessage('GLM API key saved securely.');
    });

        const forgetGoogleTokens = vscode.commands.registerCommand('codingAgent.forgetGoogleTokens', async () => {
        await context.globalState.update(GOOGLE_TOKENS_SECRET, undefined);
        await context.globalState.update(GMAIL_TOKENS_SECRET, undefined);
        await context.globalState.update(BUSINESS_TOKENS_SECRET, undefined);
        void vscode.window.showInformationMessage('Calendar and Gmail authorization cleared. The agent will re-open the browser on next use.');
    });

    const configureGoogleCalendar = vscode.commands.registerCommand('codingAgent.configureGoogleCalendar', async () => {
        const clientId = await vscode.window.showInputBox({
            prompt: 'Enter your Google OAuth Client ID (Desktop app).',
            ignoreFocusOut: true,
        });
        if (clientId === undefined) return;
        const clientSecret = await vscode.window.showInputBox({
            prompt: 'Enter your Google OAuth Client Secret.',
            password: true,
            ignoreFocusOut: true,
        });
        if (clientSecret === undefined) return;

        const trimmedId = clientId.trim();
        const trimmedSecret = clientSecret.trim();
        if (!trimmedId || !trimmedSecret) {
            void vscode.window.showWarningMessage('Both Client ID and Client Secret are required.');
            return;
        }

        await context.secrets.store(GOOGLE_CLIENT_ID_SECRET, trimmedId);
        await context.secrets.store(GOOGLE_CLIENT_SECRET_SECRET, trimmedSecret);
        await context.secrets.store(GMAIL_CLIENT_ID_SECRET, trimmedId);
        await context.secrets.store(GMAIL_CLIENT_SECRET_SECRET, trimmedSecret);
        void vscode.window.showInformationMessage('Google OAuth credentials saved for Calendar and Gmail. Reload the window, then the browser will open to authorize on first email/calendar use.');
    });

    const askDeepSeek = vscode.commands.registerCommand('codingAgent.askDeepSeek', async () => {
        await vscode.commands.executeCommand('codingAgent.chat.focus');
    });

    const newConversation = vscode.commands.registerCommand('codingAgent.newConversation', async () => {
        const conversations = context.workspaceState.get<Conversation[]>('codingAgent.conversations', []);
        const conversation: Conversation = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            title: 'New conversation',
            updatedAt: Date.now(),
            messages: [],
        };
        await context.workspaceState.update('codingAgent.conversations', [conversation, ...conversations]);
        await context.workspaceState.update('codingAgent.activeConversation', conversation.id);
        await vscode.commands.executeCommand('codingAgent.chat.focus');
    });


    // --- Self-healing error log -------------------------------------------------
    // Records errors during runtime and, at session start, feeds unresolved
    // entries back into the agent so it can attempt to fix its own errors.
    const runSelfHeal = async (): Promise<void> => {
        const unresolved = getUnresolvedErrors(context);
        if (unresolved.length === 0) return;
        const folder = detectWorkspaceFolder();
        if (!folder) return;
        // Prefer whichever provider already has a stored key.
        const provider: Provider = context.workspaceState.get<string>(PROVIDER_KEY) === 'glm' ? 'glm' : 'deepseek';
        const apiKey = context.secrets ? (provider === 'glm'
            ? await context.secrets.get(GLM_API_KEY_SECRET)
            : await context.secrets.get(API_KEY_SECRET)) : undefined;
        if (!apiKey) return;

        const config2 = vscode.workspace.getConfiguration('codingAgent');
        const modelKey = provider === 'glm' ? GLM_MODEL_KEY : DEEPSEEK_MODEL_KEY;
        const modelId = config2.get<string>(modelKey, provider === 'glm' ? GLM_DEFAULT_MODEL : 'deepseek-v4-pro');
        agent.setModel(modelId, provider);

        const prompt = buildRepairPrompt(unresolved);
        const fingerprints = unresolved.map((entry) => entry.fingerprint);
        await bumpRepairAttempts(context, fingerprints);
        try {
            const searxngBaseUrl = config2.get<string>('searxngBaseUrl', 'http://localhost:8080');
            const maxToolRounds = config2.get<number>('maxToolRounds', 1000);
            const response = await agent.provideSuggestions(prompt, apiKey, searxngBaseUrl, [], folder.uri.fsPath, maxToolRounds, provider);
            // Log the repair result into a dedicated conversation so the user can review it.
            const conversations = context.workspaceState.get<Conversation[]>('codingAgent.conversations', []);
            const repairConversation: Conversation = {
                id: `selfheal-${Date.now()}`,
                title: 'Self-healing repair log',
                updatedAt: Date.now(),
                messages: [
                    { role: 'user', content: buildRepairPrompt(unresolved).slice(0, 4000) },
                    { role: 'assistant', content: response.trim() },
                ],
            };
            await context.workspaceState.update('codingAgent.conversations', [repairConversation, ...conversations]);
        } catch (error) {
            // The repair itself failed; record it but do not loop. Classify the
            // error so provider-specific failures (e.g. GLM timeouts) are filed
            // under the right source and can be resolved by a later success.
            await recordError(context, classifySource(error), error);
        }
    };

    // Run the self-heal pass shortly after activation, only if unresolved errors exist
    // and the setting is enabled.
    void (async () => {
        const selfHealEnabled = vscode.workspace.getConfiguration('codingAgent').get<boolean>('selfHeal.enabled', true);
        if (!selfHealEnabled) return;
        // Small delay lets the workspace settle and any key to be read.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
            await runSelfHeal();
        } catch {
            // Never let the self-heal pass throw at startup.
        }
    })();

    const showErrorLog = vscode.commands.registerCommand('codingAgent.showErrorLog', async () => {
        const summary = summarizeLog(context);
        const allEntries = getAllErrors(context);
        const list = formatLogList(allEntries);
        const message = summary + (list ? '\n\n' + list : '');
        const choice = await vscode.window.showInformationMessage(
            message,
            { modal: true },
            'Run repair now',
            'Clear log',
            'Close',
        );
        if (choice === 'Run repair now') {
            await runSelfHeal();
            void vscode.window.showInformationMessage('Repair pass finished. See the "Self-healing repair log" conversation for details.');
        } else if (choice === 'Clear log') {
            await clearErrorLog(context);
            void vscode.window.showInformationMessage('Coding Agent error log cleared.');
        }
    });

    const runRepair = vscode.commands.registerCommand('codingAgent.runSelfHeal', async () => {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Coding Agent: repairing errors' }, () => runSelfHeal());
    });

    context.subscriptions.push(
        setApiKey,
        setGLMApiKey,
        configureGoogleCalendar,
        forgetGoogleTokens,
        askDeepSeek,
        newConversation,
        loginGitHub,
        configureGitIdentity,
        backupNow,
        showErrorLog,
        runRepair,
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            if (config.get<boolean>('promptForGitHubLogin', true)) {
                void githubStatusBar.refresh();
            }
        }),
    );
}

export function deactivate(): void {}