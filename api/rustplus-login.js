import { randomUUID } from 'node:crypto';
import { RustPlusError } from './rustplus.js';
import { readRustPlusPush, receiveRustPlusPush, registerRustPlusPush } from './rustplus-push.js';
import { parseRustPlusAuthToken } from './rustplus-pairing.js';

const COMPANION = 'https://companion-rust.facepunch.com';

async function post(path, options, fetchImpl, signal, json = true) {
    const timeout = AbortSignal.timeout(15_000);
    let response;
    try {
        response = await fetchImpl(COMPANION + path, {
            method: 'POST',
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            ...options,
        });
        if (response.ok) return json ? await response.json() : undefined;
    } catch {
        throw new RustPlusError('offline', 'Could not reach the Rust+ companion service.');
    }
    if (response.status === 401 || response.status === 403) {
        throw new RustPlusError('login_required', 'Facepunch rejected this sign-in. Start /rust login again.');
    }
    if (response.status === 400) throw new RustPlusError('push_registration', 'Facepunch rejected the Rust+ push registration.');
    if (response.status === 429) {
        const error = new RustPlusError('rate_limit', 'Facepunch is rate-limiting requests. Try again later.');
        const retry = response.headers.get('retry-after');
        if (retry) {
            error.retryAfterMs = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
        }
        throw error;
    }
    throw new RustPlusError('offline', 'The Rust+ companion service could not complete this request.');
}

function request(path, body, fetchImpl, { signal, json = true } = {}) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    return post(path, { headers, body: JSON.stringify(body) }, fetchImpl, signal, json);
}

async function registerCompanion(account, push, { fetchImpl, signal }) {
    const result = await request('/api/push/register', {
        AuthToken: account.authToken, DeviceId: account.deviceId,
        PushKind: push ? 1 : 2, PushToken: push?.token ?? 'null', PushDenied: false,
    }, fetchImpl, { signal });
    try {
        return { ...account, ...parseRustPlusAuthToken(result?.token, account.steamId), push };
    } catch (error) {
        if (!account.steamId) throw error;
        throw new RustPlusError('push_registration', 'Facepunch returned an invalid Rust+ push registration.');
    }
}

export async function renewRustPlusLogin(account, { fetchImpl = fetch, signal, registerPush = registerRustPlusPush } = {}) {
    const push = await registerPush({ previous: account.push, fetchImpl, signal });
    return registerCompanion(account, push, { fetchImpl, signal });
}

export async function subscribeRustPlusServer(account, serverId, { fetchImpl = fetch, signal } = {}) {
    const { authToken } = parseRustPlusAuthToken(account?.authToken, account?.steamId);
    if (typeof serverId !== 'string' || !serverId.trim()) throw new RustPlusError('pairing', 'Pair a Rust server before enabling notifications.');
    try {
        // The companion app subscribes using the relay server ID and Token, not AuthToken.
        await request('/api/subscriptions/app/add', { Token: authToken, ServerId: serverId }, fetchImpl, { signal, json: false });
    } catch (error) {
        if (error.code === 'push_registration') throw new RustPlusError('subscription', 'Facepunch rejected Rust+ server notifications.');
        throw error;
    }
}

// The credential comes only from the isolated, user-approved Facepunch browser session.
export async function completeRustPlusLogin(grant, previousAccount, { fetchImpl = fetch, registerPush = registerRustPlusPush, signal } = {}) {
    const identity = parseRustPlusAuthToken(grant?.authToken, grant?.steamId ?? '');
    const same = previousAccount?.steamId === identity.steamId ? previousAccount : null;
    const account = { ...same, ...identity, deviceId: same?.deviceId || 'rustplus-' + randomUUID() };
    return renewRustPlusLogin(account, { fetchImpl, registerPush, signal });
}

export function listenRustPlusPairings(account, onNotification, onError, {
    onRegistration, fetchImpl = fetch, registerPush = registerRustPlusPush, receive = receiveRustPlusPush, retryMs = 1000,
} = {}) {
    const controller = new AbortController();
    const { signal } = controller;
    const seen = new Set(account.pushIds ?? []);
    let current = account, candidate, timer, delay = retryMs;

    async function listen() {
        try {
            if (!current.push) {
                candidate ??= await registerPush({ fetchImpl, signal });
                const updated = await registerCompanion(current, candidate, { fetchImpl, signal });
                if (signal.aborted) return;
                await onRegistration?.(updated);
                current = updated;
                candidate = null;
            }
            if (signal.aborted) return;
            await receive(current.push, seen, async stanza => {
                if (signal.aborted) return;
                const event = readRustPlusPush(stanza, current);
                if (!event || seen.has(event.id)) return;
                const { pairing, alarm, death, ...meta } = event;
                await onNotification(pairing ?? alarm ?? death, meta);
                seen.add(event.id);
                if (seen.size > 256) seen.delete(seen.values().next().value);
            }, { signal, onReady: () => { delay = retryMs; } });
        } catch (error) {
            if (signal.aborted) return;
            const failure = error instanceof RustPlusError ? error : new RustPlusError('offline', 'Could not receive Rust+ push notifications.');
            onError(failure);
            if (failure.code === 'login_required') return;
            if (failure.code === 'push_rejected') current = { ...current, push: null };
            if (failure.code === 'push_registration') candidate = null;
            if (Number.isFinite(failure.retryAfterMs)) delay = Math.max(delay, failure.retryAfterMs);
        }
        if (!signal.aborted) {
            timer = setTimeout(listen, Math.min(delay, 2_147_483_647));
            timer.unref();
            delay = Math.min(delay * 2, 120_000);
        }
    }

    void listen();
    return () => { clearTimeout(timer); controller.abort(); };
}
