import { readFileSync, writeFileSync } from 'fs';

const path = 'src/extension.ts';
let code = readFileSync(path, 'utf8');

// 1. Add an in-flight guard flag next to lastBookingCheck, and guard the
//    checkBookings method so concurrent calls (resolveWebviewView + ready ping
//    racing before the async fetch completes) cannot both post the reminder.
const oldField = `    // Throttle: at most one bookings check per minute across view opens,
    // "ready" pings, and new conversations.
    private lastBookingCheck = 0;

    private async checkBookings(view: vscode.WebviewView): Promise<void> {
        const now = Date.now();
        if (now - this.lastBookingCheck < 60000) return;
        const text = await fetchBookingReminderText(this.context);
        // Mark the throttle only after a completed fetch: the very first call
        // (from resolveWebviewView) often fires before the webview script is
        // listening, so its postMessage would be dropped. Retrying on the
        // webview's 'ready' ping must therefore not be throttled away.
        this.lastBookingCheck = Date.now();
        if (text) {
            void view.webview.postMessage({ type: 'bookingReminder', text });
        }
    }`;

const newField = `    // Throttle: at most one bookings check per minute across view opens,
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
    }`;

if (!code.includes(oldField)) {
    console.error('ERROR: target field block not found');
    process.exit(1);
}
code = code.replace(oldField, newField);

writeFileSync(path, code);
console.log('OK: in-flight guard added to checkBookings');
