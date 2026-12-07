import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { connect } from 'node:tls';
import { setTimeout as wait } from 'node:timers/promises';
import Parser from '@liamcottle/push-receiver/src/parser.js';
import ece from 'http_ece';
import protobuf from 'protobufjs';
import { parseEntityId, parsePairingNotification } from './rustplus-pairing.js';
import { RustPlusError } from './rustplus.js';

const require = createRequire(import.meta.url);
const MCS_HOST = 'mtalk.google.com';
const CHROME = '124.0.6367.0';
let checkinSchema, mcsSchema;

const INSTALLATION_SDK = 'w:0.6.6';

async function createReceiver(request, config, signal) {
    // Chrome Web Push uses a GCM subscription as its endpoint.
    checkinSchema ??= await protobuf.load(require.resolve('@liamcottle/push-receiver/src/gcm/checkin.proto'));
    const checkin = checkinSchema.lookupType('checkin_proto.AndroidCheckinRequest');
    const responseType = checkinSchema.lookupType('checkin_proto.AndroidCheckinResponse');
    const response = await request('https://android.clients.google.com/checkin', {
        method: 'POST', headers: { 'Content-Type': 'application/x-protobuf' },
        body: checkin.encode({ version: 3, userSerialNumber: 0, checkin: {
            type: 3, chromeBuild: { platform: 3, chromeVersion: CHROME, channel: 1 },
        } }).finish(),
    });
    const { androidId, securityToken } = responseType.toObject(responseType.decode(new Uint8Array(await response.arrayBuffer())), { longs: String });
    if (!/^[1-9]\d*$/.test(androidId) || !/^[1-9]\d*$/.test(securityToken)) throw new Error();
    const body = new URLSearchParams({ app: 'org.chromium.linux', 'X-subtype': 'wp:inq.name#' + randomUUID(), device: androidId, sender: config.vapidKey });
    let match;
    for (let attempt = 0; attempt < 5; attempt++) {
        const endpoint = await request('https://android.clients.google.com/c2dm/register3', {
            method: 'POST', headers: { Authorization: 'AidLogin ' + androidId + ':' + securityToken }, body,
        });
        const result = (await endpoint.text()).trim();
        match = /^token=([^\s]+)$/.exec(result);
        if (match || result !== 'Error=PHONE_REGISTRATION_ERROR' || attempt === 4) break;
        // Google can need a moment to propagate a newly checked-in receiver.
        await wait(1000, undefined, { signal });
    }
    if (!match) throw new Error();
    const keys = createECDH('prime256v1');
    keys.generateKeys();
    return { androidId, securityToken, privateKey: keys.getPrivateKey().toString('base64url'), authSecret: randomBytes(16).toString('base64url'),
        senderId: config.messagingSenderId, vapidKey: config.vapidKey, endpoint: 'https://fcm.googleapis.com/fcm/send/' + match[1] };
}

export async function registerRustPlusPush({ fetchImpl = fetch, signal, previous } = {}) {
    if (previous?.token && Date.now() - previous.registeredAt < 7 * 86400_000) return previous;
    async function request(url, options = {}) {
        const timeout = AbortSignal.timeout(15_000);
        const response = await fetchImpl(url, {
            ...options, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!response.ok) throw Object.assign(new Error(), { status: response.status });
        return response;
    }

    try {
        const config = await (await request('https://companion-rust.facepunch.com/api/push/firebase-config')).json();
        const { projectId, messagingSenderId, apiKey, appId, vapidKey } = config;
        if (![projectId, messagingSenderId, apiKey, appId, vapidKey].every(v => typeof v === 'string' && v.length)) throw new Error();
        const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
        const project = encodeURIComponent(projectId);
        const installs = 'https://firebaseinstallations.googleapis.com/v1/projects/' + project + '/installations';
        const registrations = 'https://fcmregistrations.googleapis.com/v1/projects/' + project + '/registrations';

        async function bind(push, installationAuth, update = false) {
            if (!installationAuth) throw new Error();
            const keys = createECDH('prime256v1');
            keys.setPrivateKey(Buffer.from(push.privateKey, 'base64url'));
            const result = await request(update ? registrations + '/' + encodeURIComponent(push.token) : registrations, {
                method: update ? 'PATCH' : 'POST', headers: { ...headers, 'x-goog-firebase-installations-auth': installationAuth },
                body: JSON.stringify({ web: {
                    origin: 'inq.name', endpoint: push.endpoint, applicationPubKey: vapidKey, auth: push.authSecret, p256dh: keys.getPublicKey().toString('base64url'),
                } }),
            });
            const { token } = await result.json();
            if (typeof token !== 'string' || !token) throw new Error();
            return { ...push, token, registeredAt: Date.now() };
        }

        if (previous?.refreshToken && previous.senderId === messagingSenderId && previous.vapidKey === vapidKey) {
            try {
                const response = await request(installs + '/' + encodeURIComponent(previous.fid) + '/authTokens:generate', {
                    method: 'POST', headers: { ...headers, Authorization: 'FIS_v2 ' + previous.refreshToken },
                    body: JSON.stringify({ installation: { appId, sdkVersion: INSTALLATION_SDK } }),
                });
                return await bind(previous, (await response.json()).token, true);
            } catch (error) {
                // Google removed the installation or subscription. Transient failures keep the old receiver.
                if (![401, 404, 410].includes(error.status)) throw error;
            }
        }

        const push = await createReceiver(request, config, signal);
        const fid = randomBytes(17);
        fid[0] = 0x70 | (fid[0] & 0x0f);
        const installation = await (await request(installs, {
            method: 'POST', headers, body: JSON.stringify({ fid: fid.toString('base64url').slice(0, 22), appId, authVersion: 'FIS_v2', sdkVersion: INSTALLATION_SDK }),
        })).json();
        if (!installation.fid || !installation.refreshToken) throw new Error();
        return await bind({ ...push, fid: installation.fid, refreshToken: installation.refreshToken }, installation.authToken?.token);
    } catch {
        throw new RustPlusError('offline', 'Could not register for Rust+ push notifications.');
    }
}

// Web FCM encrypts the Firebase envelope. Mobile-style stanzas carry channelId and body directly.
export function readRustPlusPush(stanza, account, now = Date.now()) {
    const headers = Object.fromEntries((stanza.appData ?? []).map(({ key, value }) => [key, value]));
    let notification, payload;
    try {
        let data = headers;
        if (stanza.rawData?.length) {
            const privateKey = createECDH('prime256v1');
            privateKey.setPrivateKey(Buffer.from(account.push.privateKey, 'base64url'));
            const version = headers['content-encoding'] || (headers.encryption ? 'aesgcm' : 'aes128gcm');
            const params = { version, privateKey, authSecret: account.push.authSecret };
            if (version === 'aesgcm') {
                params.dh = /(?:^|;)\s*dh=([^;,]+)/.exec(headers['crypto-key'])?.[1];
                params.salt = /(?:^|;)\s*salt=([^;,]+)/.exec(headers.encryption)?.[1];
            }
            payload = JSON.parse(ece.decrypt(Buffer.from(stanza.rawData), params).toString());
            if (payload.from != null && String(payload.from) !== account.push.senderId) return null;
            data = payload.data ?? payload.notification?.data ?? payload;
        } else {
            if (stanza.from !== account.push.senderId) return null;
        }
        const body = ['server', 'entity', 'alarm', 'death'].includes(data.type) ? data
            : typeof data.body === 'string' ? JSON.parse(data.body) : data.body;
        if (body?.type === 'death' && (!data.channelId || data.channelId === 'player')) {
            if (typeof body.id !== 'string' || !/^[\w-]{1,128}$/.test(body.id)
                || (body.playerId != null && String(body.playerId) !== account.steamId)) return null;
            const title = data.title ?? payload?.notification?.title ?? body.title;
            const message = data.message ?? payload?.notification?.body ?? body.message;
            const matchedName = typeof title === 'string' ? /^(?:You were killed by|Du wurdest getötet von)\s+(.+)$/i.exec(title)?.[1] : null;
            const name = typeof body.targetName === 'string' && body.targetName.trim() ? body.targetName : matchedName;
            notification = { death: { type: 'death', id: body.id,
                title: typeof title === 'string' ? title.slice(0, 200) : '',
                message: typeof message === 'string' ? message.slice(0, 1400) : '',
                killerName: name ? name.trim().replace(/^(['"])(.*)\1$/, '$2').replace(/[\r\n]/g, ' ').slice(0, 80) : null,
                targetId: typeof body.targetId === 'string' && /^\d{17}$/.test(body.targetId) ? body.targetId : null,
            } };
        } else if (data.channelId === 'alarm' || (!data.channelId && body?.type === 'alarm')) {
            if (!body || (body.type != null && body.type !== 'alarm') || typeof body.id !== 'string' || !body.id
                || (body.playerId != null && String(body.playerId) !== account.steamId)) return null;
            const entityId = parseEntityId(body.entityId);
            if (body.entityId != null && !entityId) return null;
            const title = data.title ?? payload?.notification?.title ?? body.title;
            const message = data.message ?? payload?.notification?.body ?? body.message ?? (body === data ? body.body : undefined);
            notification = { alarm: { type: 'alarm', id: body.id, entityId,
                ...(body.type == null && { serverAlert: true }),
                title: typeof title === 'string' ? title.slice(0, 200) : '',
                message: typeof message === 'string' ? message.slice(0, 1400) : '',
            } };
        } else {
            if (data.channelId && data.channelId !== 'pairing') return null;
            const pairing = parsePairingNotification(body);
            if (stanza.rawData?.length && String(pairing?.playerId) !== account.steamId) return null;
            if (!pairing?.id || (pairing.playerId == null ? pairing.type !== 'entity' : String(pairing.playerId) !== account.steamId)) return null;
            notification = { pairing };
        }
    } catch {
        return null;
    }
    const id = stanza.persistentId || stanza.id || payload?.fcmMessageId;
    if (!id) return null;
    const sent = Number(headers['google.sent_time'] ?? stanza.sent);
    if (!Number.isFinite(sent) || sent <= 0) {
        // A queued delivery of unknown age cannot bind a new /rust pair or restore a removed device.
        if (!Number.isInteger(stanza.queued) || stanza.queued < 0) return null;
        return { ...notification, id: String(id), receivedAt: now - (stanza.queued + 1) * 1000 + 1, precisionMs: 1000 };
    }
    const secondResolution = sent < 1e11;
    const sentMs = secondResolution ? sent * 1000 : sent;
    const receivedAt = Math.min(now, sentMs);
    return { ...notification, id: String(id), receivedAt, ...(secondResolution && { precisionMs: 1000 }) };
}

export async function receiveRustPlusPush(push, ids, onMessage, { signal, openSocket = connect, onReady } = {}) {
    mcsSchema ??= await protobuf.load(require.resolve('@liamcottle/push-receiver/src/mcs.proto'));
    await Parser.init();
    signal.throwIfAborted();
    const packet = (tag, type, message) => Buffer.concat([Buffer.from([tag]), mcsSchema.lookupType('mcs_proto.' + type).encodeDelimited(message).finish()]);
    const login = packet(2, 'LoginRequest', {
        id: 'chrome-' + CHROME, domain: 'mcs.android.com', user: push.androidId, resource: push.androidId, authToken: push.securityToken,
        deviceId: 'android-' + BigInt(push.androidId).toString(16), authService: 2, adaptiveHeartbeat: false, useRmq2: true, networkType: 1,
        setting: [{ name: 'new_vc', value: '1' }], receivedPersistentId: [...ids],
    });
    const socket = openSocket({ host: MCS_HOST, port: 5228, servername: MCS_HOST, rejectUnauthorized: true, signal });
    const parser = new Parser(socket);
    let failure, ready = false, pingPending = false, received = 0, acknowledged = 0;
    const close = (error) => { failure ??= error; socket.destroy(); };
    let pending = Promise.resolve();
    try {
        await new Promise(resolve => {
            socket.once('close', resolve);
            socket.on('error', () => close());
            parser.on('error', () => close());
            socket.once('secureConnect', () => socket.write(Buffer.concat([Buffer.from([41]), login])));
            socket.setTimeout(15_000);
            socket.on('timeout', () => {
                if (!ready || pingPending) return close();
                pingPending = true;
                socket.write(packet(0, 'HeartbeatPing', { lastStreamIdReceived: acknowledged }));
                socket.setTimeout(30_000);
            });
            parser.on('message', ({ tag, object }) => {
                if (signal.aborted || socket.destroyed) return;
                const sequence = ++received;
                if (tag === 3) {
                    if (object.error) {
                        const rejected = [401, 403].includes(object.error.code) || /AUTHENTICATION_FAILED|invalid credentials/i.test(object.error.message);
                        return close(rejected ? new RustPlusError('push_rejected', 'Google rejected the Rust+ push registration.') : undefined);
                    }
                    ready = true;
                    onReady?.();
                }
                if (!ready || tag === 4 || tag === 10) return close();
                pingPending = false;
                socket.setTimeout(240_000);
                pending = pending.then(async () => {
                    if (signal.aborted || failure) return;
                    if (tag === 8) await onMessage(object);
                    acknowledged = sequence;
                    if (tag === 0) socket.write(packet(1, 'HeartbeatAck', { lastStreamIdReceived: sequence }));
                    else if (object.immediateAck || sequence % 10 === 0) socket.write(packet(7, 'IqStanza', {
                        type: 1, id: '', lastStreamIdReceived: sequence, extension: { id: 13, data: Buffer.alloc(0) },
                    }));
                }).catch(close);
            });
        });
        await pending;
    } finally {
        parser.destroy();
        socket.destroy();
    }
    if (failure) throw failure;
    if (!signal.aborted) throw new RustPlusError('offline', 'Disconnected from Rust+ push notifications.');
}
