// Fix 1: only set the throttle timestamp AFTER a completed fetch, so a first
// checkBookings call whose postMessage is dropped (webview not yet listening)
// is retried when the webview sends its 'ready' ping.
// Fix 2 (in webview HTML): persist the booking reminder text and re-append it
// after every state re-render so replaceChildren() no longer wipes it.
import { readFileSync, writeFileSync } from 'fs';

const path = 'src/extension.ts';
let src = readFileSync(path, 'utf8');

const before1 = `    private async checkBookings(view: vscode.WebviewView): Promise<void> {
        const now = Date.now();
        if (now - this.lastBookingCheck < 60000) return;
        this.lastBookingCheck = now;
        const text = await fetchBookingReminderText(this.context);
        if (text) {
            void view.webview.postMessage({ type: 'bookingReminder', text });
        }
    }`;
const after1 = `    private async checkBookings(view: vscode.WebviewView): Promise<void> {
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
if (!src.includes(before1)) throw new Error('checkBookings block not found');
src = src.replace(before1, after1);

const before2 = `let progressLog=[];`;
const after2 = `let progressLog=[];let bookingReminderText='';function appendBookingReminder(){if(!bookingReminderText)return;const el=document.createElement('div');el.className='message assistant booking-reminder';el.textContent=bookingReminderText;messages.appendChild(el)}`;
if (!src.includes(before2)) throw new Error('progressLog anchor not found');
src = src.replace(before2, after2);

const before3 = `if(event.data.type==='bookingReminder'){const el=document.createElement('div');el.className='message assistant booking-reminder';el.textContent=event.data.text;messages.appendChild(el);messages.scrollTop=messages.scrollHeight;return}`;
const after3 = `if(event.data.type==='bookingReminder'){bookingReminderText=event.data.text;appendBookingReminder();messages.scrollTop=messages.scrollHeight;return}`;
if (!src.includes(before3)) throw new Error('bookingReminder handler not found');
src = src.replace(before3, after3);

const before4 = `renderQueue();renderNewsSources();messages.scrollTop=messages.scrollHeight})`;
const after4 = `renderQueue();renderNewsSources();appendBookingReminder();messages.scrollTop=messages.scrollHeight})`;
if (!src.includes(before4)) throw new Error('state render tail not found');
src = src.replace(before4, after4);

writeFileSync(path, src);
console.log('patched: throttle-after-fetch + persistent booking reminder');
