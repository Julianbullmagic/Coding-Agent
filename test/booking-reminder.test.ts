import { strict as assert } from 'assert';
import {
    isRecurringEvent,
    looksLikeBooking,
    buildBookingReminderMessage,
} from '../src/google-calendar';

describe('Recurring event detection', () => {
    it('flags events with a recurrence rule', () => {
        assert.equal(isRecurringEvent({ recurrence: ['RRULE:FREQ=WEEKLY'] }), true);
    });

    it('flags expanded instances of a recurring series', () => {
        assert.equal(isRecurringEvent({ recurringEventId: 'abc123' }), true);
    });

    it('treats plain one-off events as non-recurring', () => {
        assert.equal(isRecurringEvent({ summary: 'Sarah' }), false);
    });

    it('handles null and non-objects', () => {
        assert.equal(isRecurringEvent(null), false);
        assert.equal(isRecurringEvent('string'), false);
    });
});

describe('Booking heuristics', () => {
    it('treats a short Title-Case name as a booking', () => {
        assert.equal(looksLikeBooking('Sarah Nguyen'), true);
        assert.equal(looksLikeBooking('John'), true);
    });

    it('treats a lowercase single-word name as a booking (e.g. "stefania")', () => {
        assert.equal(looksLikeBooking('stefania'), true);
    });

    it('treats meeting/activity keywords as non-bookings', () => {
        assert.equal(looksLikeBooking('Weekly Meeting'), false);
        assert.equal(looksLikeBooking('Climate Rally'), false);
        assert.equal(looksLikeBooking('Fortnightly Planning'), false);
        assert.equal(looksLikeBooking('Run'), false);
    });

    it('rejects long titles and empty summaries', () => {
        assert.equal(looksLikeBooking('Sarah Nguyen follow up about the lease renewal'), false);
        assert.equal(looksLikeBooking(''), false);
    });

    it('accepts a short lowercase title when it has a location', () => {
        assert.equal(looksLikeBooking('inspection', '12 High St'), true);
    });

    it('treats a lowercase single word without a location as a booking name', () => {
        assert.equal(looksLikeBooking('inspection'), true);
    });
});

describe('Booking reminder message', () => {
    it('returns empty string for no bookings', () => {
        assert.equal(buildBookingReminderMessage([]), '');
    });

    it('lists bookings with addresses', () => {
        const message = buildBookingReminderMessage([
            { id: '1', summary: 'Sarah Nguyen', start: '2026-12-14T10:00:00+11:00', location: '12 King St, Newtown' },
        ]);
        assert.ok(message.includes('Sarah Nguyen'));
        assert.ok(message.includes('12 King St, Newtown'));
        assert.ok(message.includes('Bookings for the week ahead'));
    });

    it('asks the user to follow up when there is no address', () => {
        const message = buildBookingReminderMessage([
            { id: '2', summary: 'John Smith', start: '2026-12-15T14:00:00+11:00' },
            { id: '3', summary: 'stefania', start: '2026-12-27T13:30:00+11:00' },
        ]);
        assert.ok(message.includes('John Smith'));
        assert.ok(message.includes('stefania'));
        assert.ok(message.toLowerCase().includes('follow up'));
        assert.ok(message.toLowerCase().includes('address'));
    });
});
