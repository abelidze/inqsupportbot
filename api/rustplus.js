import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';
import protobuf from 'protobufjs';
import WebSocket from 'ws';

const RELAY = 'wss://companion-rust.facepunch.com';
const RELAY_ORIGIN = 'https://app.playrust.com';
const REQUEST_INTERVAL_MS = 400;
const MAX_QUEUE_WAIT_MS = 4000;
const require = createRequire(import.meta.url);
const protoPath = require.resolve('@liamcottle/rustplus.js/rustplus.proto');
let types;

async function loadTypes() {
    if (!types) {
        const schema = await readFile(protoPath, 'utf8');
        // The current companion app uses uint64 entity IDs in requests and broadcasts.
        const { root } = protobuf.parse(schema.replaceAll('uint32 entityId', 'uint64 entityId'));
        types = {
            AppRequest: root.lookupType('rustplus.AppRequest'),
            AppMessage: root.lookupType('rustplus.AppMessage'),
        };
    }
    return types;
}

export class RustPlusError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

const offline = () => new RustPlusError('offline', 'Rust+ relay is disconnected.');

export class RustPlusClient extends EventEmitter {
    constructor({ relayServerId, steamId, playerToken, authToken }, {
        createSocket = (url, protocols, options) => new WebSocket(url, protocols, options),
        timeoutMs = 8000,
    } = {}) {
        super();
        this.steamId = steamId;
        this.playerToken = playerToken;
        this.relayServerId = relayServerId;
        this.authToken = authToken;
        this.createSocket = createSocket;
        this.timeoutMs = timeoutMs;
        this.abortController = new AbortController();
        this.pending = new Map();
        this.seq = 0;
        this.nextRequestAt = 0;
    }

    get connected() {
        return this.websocket?.readyState === WebSocket.OPEN;
    }

    async connect() {
        Object.assign(this, await loadTypes());
        this.abortController.signal.throwIfAborted();

        const url = `${RELAY}/socket/${encodeURIComponent(this.relayServerId)}?v=${Date.now()}`;
        const protocols = ['rustplus.auth.v1', Buffer.from(this.authToken).toString('base64url')];
        const socket = this.createSocket(url, protocols, {
            origin: RELAY_ORIGIN,
            handshakeTimeout: this.timeoutMs,
            maxPayload: 1024 * 1024,
        });
        this.websocket = socket;

        await new Promise((resolve, reject) => {
            socket.once('open', resolve);
            socket.on('error', (error) => {
                if (/^Unexpected server response: (401|403)$/.test(error.message)) {
                    reject(new RustPlusError('relay_auth', 'Rust+ relay refused the sign-in token.'));
                } else {
                    reject(new RustPlusError('relay', 'Could not connect to the Rust+ relay.'));
                }
            });
            socket.on('message', (data, binary) => {
                if (binary) {
                    this.#onMessage(data);
                }
            });
            socket.once('close', code => {
                this.#cancelRequests();
                reject(offline());
                this.emit('disconnected', code);
            });
        });
    }

    disconnect() {
        this.#cancelRequests();
        this.websocket?.terminate();
    }

    async request(data, { isCurrent } = {}) {
        if (!this.connected) {
            throw offline();
        }

        const now = performance.now();
        const delay = Math.max(0, this.nextRequestAt - now);
        if (delay > MAX_QUEUE_WAIT_MS) {
            throw new RustPlusError('busy', 'Rust+ is busy. Try again shortly.');
        }
        this.nextRequestAt = now + delay + REQUEST_INTERVAL_MS;
        if (delay > 0) {
            await wait(delay, undefined, { signal: this.abortController.signal });
        }
        if (!this.connected) {
            throw offline();
        }

        return new Promise((resolve, reject) => {
            if (isCurrent && !isCurrent()) {
                reject(new RustPlusError('pairing', 'The Rust server or device changed before this request could be sent.'));
                return;
            }
            const seq = ++this.seq;
            const timer = setTimeout(() => {
                this.pending.delete(seq);
                reject(new RustPlusError('timeout', 'Rust+ request timed out.'));
            }, this.timeoutMs);
            this.pending.set(seq, { resolve, reject, timer });
            try {
                const request = this.AppRequest.fromObject({ ...data, seq, playerId: this.steamId, playerToken: this.playerToken });
                this.websocket.send(this.AppRequest.encode(request).finish());
            } catch {
                clearTimeout(timer);
                this.pending.delete(seq);
                reject(offline());
            }
        });
    }

    #onMessage(data) {
        let message;
        try {
            message = this.AppMessage.decode(data);
        } catch {
            return;
        }

        const { response, broadcast } = message;
        const pending = this.pending.get(response?.seq);
        if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(response.seq);
            if (response.error) {
                pending.reject(new RustPlusError(response.error.error, 'The Rust server refused the request.'));
            } else {
                pending.resolve(response);
            }
        }
        if (broadcast) {
            this.emit('broadcast', broadcast);
        }
    }

    #cancelRequests() {
        this.abortController.abort(offline());
        for (const { timer, reject } of this.pending.values()) {
            clearTimeout(timer);
            reject(offline());
        }
        this.pending.clear();
    }
}
