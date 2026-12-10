import { escapeMarkdown } from 'discord.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { RustPlusClient, RustPlusError } from '../api/rustplus.js';
import { RustPlusTeamClient } from '../api/rustplus-team.js';
import { ENTITY_TYPES, RUST_COMMANDS, commandAliases, parseEntityId } from '../api/rustplus-pairing.js';
import { rustMapsUrl } from '../api/rustplus-map.js';

const POLL_INTERVAL_MS = 30_000;
const MAX_RETRY_MS = 60_000;
const TC_CAPACITY = 29;
const TEAM_MESSAGE_LENGTH = 128;
const AFK_AFTER_MS = 10 * 60_000;
const TEAM_OBSERVATION_GAP_MS = 2 * POLL_INTERVAL_MS + 10_000;
const MAX_TIMER_MS = 7 * 24 * 3600_000;
const ALARM_MATCH_WINDOW_MS = 30_000;
const alertName = (name) => escapeMarkdown(String(name).replace(/[\r\n]+/g, ' '), { maskedLink: true });

function storageReading(payload) {
    const stacks = payload.items ?? [];
    const items = new Map();
    for (const { itemId, quantity, itemIsBlueprint = false } of stacks) {
        const key = `${itemId}/${itemIsBlueprint}`;
        const previous = items.get(key);
        if (previous) previous.quantity += quantity;
        else items.set(key, { itemId, quantity, itemIsBlueprint });
    }
    const isCupboard = Boolean(payload.hasProtection || payload.capacity === TC_CAPACITY || payload.protectionExpiry > 0);
    return {
        isCupboard, capacity: payload.capacity ?? 0, usedSlots: stacks.length, items: [...items.values()],
        protectionExpiry: isCupboard ? payload.protectionExpiry || 0 : null,
    };
}

const secondsLeft = (expiry) => Math.max(0, expiry - Math.floor(Date.now() / 1000));
const duration = (seconds) => {
    const minutes = Math.ceil(seconds / 60);
    const hours = Math.floor(minutes / 60);
    return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
};
const formatGameTime = (time) => {
    if (!Number.isFinite(time) || time < 0) return null;
    const minutes = Math.floor(time * 60) % (24 * 60);
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
};

function timerDuration(value) {
    if (/^\d+$/.test(value)) return Number(value) * 60_000;
    const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(value);
    return match && match[0] ? (Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)) * 1000 : NaN;
}

export class RustPlusSession {
    constructor({
        settings = {}, sessionId, getCredentials, store, notify, onUpdate, onWipe, onStorageType, onStorageMissing, onTeam, onInvalidPlayer, recentCommands = new Map(),
        createRelay = (credentials) => new RustPlusClient(credentials), alarmMatchDelayMs = 1500,
    }) {
        this.sessionId = sessionId;
        this.getCredentials = getCredentials;
        this.store = store;
        this.notify = notify;
        this.onUpdate = onUpdate;
        this.onWipe = onWipe;
        this.onStorageType = onStorageType;
        this.onStorageMissing = onStorageMissing;
        this.onTeam = onTeam;
        this.onInvalidPlayer = onInvalidPlayer;
        this.alarmCooldown = (settings.alarmCooldownSeconds ?? 60) * 1000;
        this.createRelay = createRelay;
        this.status = 'Waiting for Rust+ pairing.';
        this.retryMs = 2000;
        this.devices = new Map();
        this.recentCommands = recentCommands;
        this.sendingAlerts = new Set();
        this.teamActivity = new Map();
        this.alarmTriggers = new Map();
        this.deaths = new Map();
        this.alarmMatchDelayMs = alarmMatchDelayMs;
    }

    start() {
        if (this.running) return;
        this.running = true;
        this.refresh();
    }

    stop() {
        this.running = false;
        clearTimeout(this.timer);
        clearTimeout(this.teamTimer);
        this.#closeRelay();
    }

    refresh() {
        if (!this.running) return;
        this.#syncPairing();
        this.onUpdate();
        this.refreshPending = true;
        if (!this.polling) this.#schedule(0);
    }

    #syncPairing() {
        const next = this.getCredentials();
        const old = this.credentials;
        if (old?.wipeTime !== next?.wipeTime || old?.relayServerId !== next?.relayServerId) {
            this.teamActivity.clear();
            this.alarmTriggers.clear();
            this.deaths.clear();
        }
        if (old?.relayServerId !== next?.relayServerId || old?.followSteamId !== next?.followSteamId) {
            this.#closeRelay();
            this.devices.clear();
            this.info = null;
            this.serverName = null;
            this.lastSync = null;
            this.#setStatus(next ? 'Connecting to the Rust+ relay.' : 'Waiting for Rust+ pairing.');
        }
        this.credentials = next ? { ...next } : null;
        this.relay?.sync();
        this.prefix = next?.commandPrefix ?? '!';
        if (typeof this.prefix !== 'string' || !this.prefix || /\s/u.test(this.prefix)) this.prefix = '!';
        this.commands = new Map();
        for (const command of RUST_COMMANDS) {
            this.commands.set(command, command);
            for (const alias of commandAliases(next?.commandAliases?.[command])) this.commands.set(alias, command);
        }
        const devices = new Map();
        for (const configured of next?.devices ?? []) {
            const existing = this.devices.get(configured.id);
            const device = existing?.kind === configured.kind && existing.pairedAt === configured.pairedAt ? existing : {};
            Object.assign(device, configured, {
                alias: configured.alias || '',
                action: configured.action ?? (configured.kind === 'switch' ? 'toggle' : 'status'),
            });
            devices.set(device.id, device);
            for (const alias of commandAliases(device.alias)) this.commands.set(alias, device.id);
        }
        for (const device of this.devices.values()) {
            if (device !== devices.get(device.id)) {
                clearTimeout(device.refreshTimer);
                this.alarmTriggers.delete(device.id);
            }
        }
        this.devices = devices;
        this.#scheduleTimers();
    }

    snapshot() {
        const paired = new Set(this.relay?.eligibleSteamIds);
        const devices = [...this.devices.values()].map((device) => ({
            id: device.id, name: device.name, kind: device.kind, alias: device.alias, action: device.action,
            favorite: Boolean(device.favorite), image: device.image ?? null, notifications: device.notifications,
            isCupboard: this.#isCupboard(device),
            iconItemId: device.iconItemId ?? null, alertRoleIds: device.alertRoleIds ?? null,
            active: this.online && device.available && typeof device.active === 'boolean' ? device.active : null,
            missing: Boolean(this.online && device.missing),
            available: Boolean(this.online && device.available), status: this.#deviceStatus(device),
            storage: this.online && device.available ? device.storage : undefined,
        }));
        return {
            status: this.status, serverName: this.serverName || this.credentials?.name,
            online: Boolean(this.online), lastSync: this.lastSync ?? null,
            leaderSteamId: this.online ? this.team?.leaderSteamId?.toString() : null,
            team: (this.online ? this.team?.members ?? [] : []).map((member) => {
                const steamId = member.steamId?.toString() ?? null;
                const activity = this.teamActivity.get(steamId);
                const death = this.deaths.get(steamId);
                const alive = Object.hasOwn(member, 'isAlive') ? Boolean(member.isAlive) : null;
                const deathTime = Number(member.deathTime) || null;
                const killerName = death && alive === false && (!death.deathTime || death.deathTime === deathTime * 1000)
                    && (!deathTime || Math.abs(deathTime * 1000 - death.time) <= 120_000)
                    ? death.killerName : null;
                return { steamId, name: member.name || 'Unnamed', online: Boolean(member.isOnline), alive, deathTime, killerName,
                    paired: paired.has(steamId),
                    afk: Boolean(member.isOnline && alive !== false && activity?.afk && Date.now() - activity.seenAt <= TEAM_OBSERVATION_GAP_MS) };
            }),
            devices, mainTc: devices.find((device) => device.id === this.credentials?.mainTcId) ?? null,
            population: this.info?.players, maxPlayers: this.info?.maxPlayers, map: this.info?.map,
            mapUrl: rustMapsUrl(this.info),
            logoImage: this.info?.logoImage, connectCommand: this.connectCommand(),
            gameTime: this.online ? this.serverTime ?? null : null,
        };
    }

    connectionStatus() {
        let text = this.status;
        if (this.lastSync) {
            text += `\nLast relay check <t:${Math.floor(this.lastSync / 1000)}:R>.`;
        }
        const expiresAt = this.credentials?.players[0]?.expiresAt;
        if (expiresAt) {
            text += `\nSign-in token expiry <t:${expiresAt}:R>.`;
        }
        return text;
    }

    #samePairing(before, current = this.getCredentials()) {
        return Boolean(before && current && before.relayServerId === current.relayServerId && before.wipeTime === current.wipeTime);
    }

    #teamMember(steamId) {
        return this.online && this.team?.members?.some(member => member.steamId?.toString() === steamId);
    }

    async verifyPlayer(steamId) {
        if (!this.running) return false;
        if (!this.relay) {
            if (this.polling) await this.pollComplete;
            else await this.#poll();
        }
        const relay = this.relay;
        if (!this.running) return false;
        if (!relay) {
            if (['no_team', 'access_denied', 'invalid_token', 'invalid_playerid', 'relay_auth', 'login_required'].includes(this.lastError?.code)) return false;
            throw new RustPlusError('offline', 'Rust+ is still connecting. Retry this pairing notification.');
        }
        const verified = await relay.verifyPlayer(steamId);
        if (relay !== this.relay || !this.running) return false;
        if (relay.team) this.#observeTeam(relay.team);
        this.onUpdate();
        return verified;
    }

    async gameTime() {
        if (!this.online) return this.connectionStatus();
        const { time } = await this.relay.request({ getTime: {} });
        return formatGameTime(time?.time) ?? 'The Rust server did not report game time.';
    }

    async playerCount() {
        const relay = this.relay;
        const disconnected = 'Rust+ is disconnected. Wait for the server to reconnect.';
        if (!this.online || !relay?.connected) return disconnected;
        const { info } = await relay.request({ getInfo: {} });
        if (!this.online || this.relay !== relay || !relay.connected) return disconnected;
        if (!Number.isInteger(info?.players) || info.players < 0) return 'The Rust server did not report population.';
        const capacity = Number.isInteger(info.maxPlayers) && info.maxPlayers > 0 ? '/' + info.maxPlayers : '';
        return `${info.players}${capacity} players.`;
    }

    connectCommand() {
        return this.credentials?.connectAddress ? `connect ${this.credentials.connectAddress}` : null;
    }

    teamStatus() {
        if (!this.online) return this.connectionStatus();
        if (!this.team) return 'Rust team status is temporarily unavailable.';
        if (!this.team.members?.length) return 'The paired player has no Rust team.';
        const online = this.team.members.filter((member) => member.isOnline);
        return online.length
            ? `${online.length}/${this.team.members.length} online: ${online.map((member) => member.name || 'Unnamed').join(', ')}`
            : `0/${this.team.members.length} teammates online.`;
    }

    upkeepStatus() {
        if (!this.online) return this.connectionStatus();
        const monitors = [...this.devices.values()].filter((device) => this.#isCupboard(device));
        if (!monitors.length) return 'No Tool Cupboard Storage Monitors paired.';
        return monitors.map((device) => `${device.name}: ${this.#deviceStatus(device)}`).join('\n');
    }

    #isCupboard(device) {
        return device.kind === 'storage' && Boolean(device.isCupboard ?? device.storage?.isCupboard
            ?? device.id === this.credentials?.mainTcId);
    }

    #deviceStatus(device) {
        if (!this.online || device.available === undefined) return 'Waiting for a reading';
        if (!device.available) {
            if (device.missing) return device.kind === 'storage' ? 'Destroyed' : 'Unresponsive';
            return 'Unavailable';
        }
        if (device.kind === 'switch') return device.active ? 'On' : 'Off';
        if (device.kind === 'alarm') return device.active ? 'Triggered' : 'Idle';
        const storage = device.storage;
        if (!storage?.capacity && !storage?.isCupboard) return 'No container connected';
        if (!storage.isCupboard) return `${storage.usedSlots}/${storage.capacity} slots occupied`;
        const remaining = secondsLeft(storage.protectionExpiry);
        return remaining ? duration(remaining) + ' of upkeep left' : 'decaying';
    }

    #schedule(delay) {
        clearTimeout(this.timer);
        if (this.running) {
            this.timer = setTimeout(() => {
                this.timer = null;
                void this.#poll();
            }, delay);
        }
    }

    async #poll() {
        if (!this.running || this.polling) return;
        this.polling = true;
        const completion = Promise.withResolvers();
        this.pollComplete = completion.promise;
        this.refreshPending = false;
        let delay = POLL_INTERVAL_MS;
        let relay;
        try {
            this.#syncPairing();
            if (!this.credentials) return;
            if (!this.relay?.connected) {
                this.#closeRelay();
                this.#setStatus('Connecting to the Rust+ relay.');
                relay = new RustPlusTeamClient(this.getCredentials, {
                    createRelay: this.createRelay, onTeam: this.onTeam, onInvalidPlayer: this.onInvalidPlayer,
                });
                this.relay = relay;
                relay.on('broadcast', (broadcast) => this.#onBroadcast(relay, broadcast));
                relay.on('sourceDisconnected', (_steamId, code) => {
                    if (relay !== this.relay || !this.running) return;
                    if (this.online && !relay.connected) {
                        this.#closeRelay();
                        this.#setStatus('Rust+ relay disconnected. Reconnecting.', Number.isInteger(code) ? `WebSocket close ${code}` : undefined);
                    }
                    this.refresh();
                });
                await relay.connect();
            }

            relay ??= this.relay;
            const { info } = await relay.request({ getInfo: {} });
            if (!info) throw new RustPlusError('server', 'Rust+ server data is unavailable.');
            if (relay !== this.relay || !relay.connected) return;

            this.info = info;
            this.serverName = info.name || this.credentials.name || this.credentials.relayServerId;
            if (info.wipeTime && info.wipeTime !== this.credentials.wipeTime) {
                this.onWipe(info.wipeTime);
                this.#syncPairing();
                if (relay !== this.relay) return;
            }
            this.scope = this.#alertScope(info.wipeTime);
            this.online = true;
            this.lastError = null;
            this.lastSync = Date.now();
            this.retryMs = 2000;
            this.#setStatus('Connected to Rust+.');
            await this.#refreshTeam(relay);
            await this.#refreshTime(relay);
            this.#scheduleTimers();
            for (const device of this.devices.values()) {
                if (relay !== this.relay || !relay.connected) break;
                await this.#refreshDevice(relay, device);
            }
        } catch (error) {
            if (!this.running || (relay && relay !== this.relay)) return;
            this.lastError = error;
            this.#closeRelay();
            const pairingError = ['access_denied', 'invalid_token', 'invalid_playerid'].includes(error.code);
            this.#setStatus(pairingError ? 'Rust+ server authentication failed. Pair with the server again.'
                : error instanceof RustPlusError ? error.message : 'Rust+ check failed. Reconnecting.');
            if (!['unpaired', 'login_required', 'credentials', 'relay_auth'].includes(error.code)) {
                delay = this.retryMs;
                this.retryMs = Math.min(MAX_RETRY_MS, delay * 2);
            }
        } finally {
            this.polling = false;
            if (this.running) this.onUpdate();
            if (this.relay && !this.relay.connected) delay = this.retryMs;
            this.#schedule(this.refreshPending ? 0 : delay);
            completion.resolve();
        }
    }

    #setStatus(status, detail) {
        if (this.status !== status) {
            this.status = status;
            console.log(`[Rust+] [${this.sessionId}] ${status}${detail ? ` (${detail})` : ''}`);
            if (this.running) this.onUpdate();
        }
    }

    #closeRelay() {
        const relay = this.relay;
        this.relay = null;
        if (relay) this.onTeam?.(null, relay.followSteamId);
        this.online = false;
        this.team = null;
        this.teamActivity.clear();
        this.alarmTriggers.clear();
        clearTimeout(this.teamTimer);
        this.serverTime = null;
        for (const device of this.devices.values()) {
            clearTimeout(device.refreshTimer);
            device.refreshTimer = null;
            device.available = undefined;
            device.active = undefined;
            device.missing = false;
            device.misses = 0;
        }
        relay?.disconnect();
    }

    async #refreshTeam(relay) {
        const previous = this.team;
        let team;
        try {
            ({ teamInfo: team } = await relay.request({ getTeamInfo: {} }));
        } catch (error) {
            team = error.code === 'no_team' ? { members: [] } : null;
        }
        if (relay === this.relay && this.team === previous) this.#observeTeam(team);
    }

    #observeTeam(team) {
        const now = Date.now();
        const activity = new Map();
        const members = new Set((team?.members ?? []).map(member => member.steamId?.toString()));
        for (const id of this.deaths.keys()) if (!members.has(id)) this.deaths.delete(id);
        for (const member of team?.members ?? []) {
            const id = member.steamId?.toString();
            const death = this.deaths.get(id);
            if (member.isAlive === true || (death?.deathTime && member.deathTime && death.deathTime !== Number(member.deathTime) * 1000)) {
                this.deaths.delete(id);
            }
            if (!id || !member.isOnline || member.isAlive === false || !Object.hasOwn(member, 'x') || !Object.hasOwn(member, 'y')
                || !Number.isFinite(member.x) || !Number.isFinite(member.y)) continue;
            const previous = this.teamActivity.get(id);
            const unchanged = previous && now >= previous.seenAt && now - previous.seenAt <= TEAM_OBSERVATION_GAP_MS
                && member.x === previous.x && member.y === previous.y;
            const since = unchanged ? previous.since : now;
            activity.set(id, { x: member.x, y: member.y, since, seenAt: now, afk: now - since >= AFK_AFTER_MS });
        }
        this.teamActivity = activity;
        this.team = team;
    }

    async #refreshTime(relay) {
        let serverTime = null;
        try {
            const { time } = await relay.request({ getTime: {} });
            serverTime = formatGameTime(time?.time);
        } catch { /* A missing clock should not interrupt device monitoring. */ }
        if (relay === this.relay) this.serverTime = serverTime;
    }

    async #getDevice(relay, device) {
        const { entityInfo } = await relay.request({ entityId: device.id, getEntityInfo: {} });
        if (entityInfo?.type !== ENTITY_TYPES[device.kind] || !entityInfo.payload) {
            throw new RustPlusError('device', 'The paired Rust+ device is unavailable.');
        }
        return entityInfo.payload;
    }

    #refreshDevice(relay, device) {
        if (!device.refreshing) {
            device.refreshing = this.#readDevice(relay, device).finally(() => { device.refreshing = null; });
        }
        return device.refreshing;
    }

    async #readDevice(relay, device) {
        try {
            const payload = await this.#getDevice(relay, device);
            if (relay !== this.relay || !relay.connected || this.devices.get(device.id) !== device) return;
            device.available = true;
            device.missing = false;
            device.misses = 0;
            if (device.kind === 'alarm') {
                this.#observeAlarm(device, payload.value, true);
            } else if (device.kind === 'switch') {
                device.active = Boolean(payload.value);
            } else if (device.kind === 'storage') {
                device.storage = storageReading(payload);
                device.isCupboard = device.storage.isCupboard;
                this.onStorageType?.(device.id, device.isCupboard);
                if (relay !== this.relay || !relay.connected || this.devices.get(device.id) !== device) return;
                if (device.storage.isCupboard) this.#observeDecay(device);
                const key = `${this.scope}/${device.id}/missing`;
                if (this.store.get(key)) this.store.set(key, false);
                this.store.delete(`${key}/pending`);
            }
        } catch (error) {
            if (relay !== this.relay || !relay.connected || this.devices.get(device.id) !== device) return;
            device.available = false;
            device.active = undefined;
            device.missing = false;
            await this.#checkMissing(relay, device, error.code);
            return error.code;
        }
    }

    async #checkMissing(relay, device, errorCode) {
        device.misses = errorCode === 'timeout' ? (device.misses || 0) + 1 : 0;
        if (errorCode !== 'not_found' && device.misses < 2) return;
        // A server outage or wipe also interrupts device reads.
        try {
            await this.#checkWipe(relay);
        } catch {
            return;
        }
        if (this.devices.get(device.id) !== device) return;
        device.missing = true;
        if (device.kind !== 'storage') return;
        const notify = device.notifications;
        this.onStorageMissing?.(device.id);
        if (relay !== this.relay || !relay.connected || this.devices.get(device.id) !== device || !notify) return;
        const key = `${this.scope}/${device.id}/missing`;
        if (this.store.get(key)) return;
        const message = `${alertName(device.name)} was destroyed.`;
        await this.#notify(key, true, eventId => this.notify(message, { deviceId: device.id, raid: false, eventId }));
    }

    async #checkWipe(relay, wipe = this.credentials?.wipeTime) {
        if (!this.online || !relay?.connected || !wipe) {
            throw new RustPlusError('offline', 'Wait for the Rust+ server to reconnect and try again.');
        }
        const { info } = await relay.request({ getInfo: {} });
        if (this.relay !== relay || !relay.connected || info?.wipeTime !== wipe || this.credentials?.wipeTime !== wipe) {
            throw new RustPlusError('wipe', 'The server or wipe changed. Wait for Rust+ to refresh and try again.');
        }
    }

    async unresponsiveDeviceIds() {
        const relay = this.relay;
        const wipe = this.credentials?.wipeTime;
        const devices = [...this.devices.values()];
        await this.#checkWipe(relay, wipe);
        for (const device of devices) {
            if (!relay.connected || relay !== this.relay) break;
            if (this.devices.get(device.id) !== device) continue;
            if (await this.#refreshDevice(relay, device) === 'timeout') {
                await this.#checkWipe(relay, wipe);
                if (this.devices.get(device.id) === device) await this.#refreshDevice(relay, device);
            }
        }
        await this.#checkWipe(relay, wipe);
        return devices.filter((device) => device.missing && this.devices.get(device.id) === device).map((device) => device.id);
    }

    #onBroadcast(relay, broadcast) {
        if (relay !== this.relay || !this.online) return;
        if (broadcast.teamChanged?.teamInfo) {
            this.#observeTeam(broadcast.teamChanged.teamInfo);
            this.onUpdate();
        }
        if (broadcast.teamMessage?.message) {
            void this.#onTeamMessage(relay, broadcast.teamMessage.message);
        }
        if (!broadcast.entityChanged) return;
        const { entityId, payload } = broadcast.entityChanged;
        const device = this.devices.get(parseEntityId(entityId));
        if (device?.kind === 'alarm' && payload) {
            this.#observeAlarm(device, payload.value);
            this.onUpdate();
        } else if (device?.kind === 'switch' && device.available && payload) {
            device.active = Boolean(payload.value);
            this.onUpdate();
        } else if (device?.kind === 'storage' && !device.refreshTimer) {
            device.refreshTimer = setTimeout(async () => {
                device.refreshTimer = null;
                if (relay === this.relay && relay.connected) {
                    await this.#refreshDevice(relay, device);
                    if (this.running) this.onUpdate();
                }
            }, 1500);
        }
    }

    #observeAlarm(device, value, polling = false) {
        if (typeof value !== 'boolean') return;
        if (value && (device.active === false || (!polling && device.active !== true))) {
            this.alarmTriggers.set(device.id, { time: Date.now(), pairedAt: device.pairedAt, device });
        }
        device.active = value;
    }

    async receiveAlarm(alarm, { receivedAt, precisionMs } = {}) {
        if (!this.running || alarm?.serverAlert || alarm?.id !== this.credentials?.relayServerId) return;
        const before = this.credentials;
        const relay = this.relay;
        const valid = () => this.running && this.#samePairing(before);
        const latest = receivedAt + (precisionMs === 1000 ? 999 : 0);
        const now = Date.now();
        if (!valid() || !Number.isFinite(receivedAt) || receivedAt > now || now - receivedAt > 120_000
            || latest < Math.max(before.pairedAt || 0, (before.wipeTime || 0) * 1000)) return;
        // Only FCM carries the alarm's in-game title and message. Relay updates report its on/off state.
        const title = typeof alarm.title === 'string' ? alarm.title.trim().slice(0, 200) : '';
        const body = typeof alarm.message === 'string' ? alarm.message.trim().slice(0, 1400) : '';
        if (!title && !body) return;
        let device;
        if (alarm.entityId != null) {
            device = this.devices.get(parseEntityId(alarm.entityId));
        } else {
            const alarms = [...this.devices.values()].filter(device => device.kind === 'alarm');
            if (alarms.length === 1) device = alarms[0];
            else if (alarms.length > 1) {
                // Allow the relay's trigger to arrive just after its push, without choosing between simultaneous alarms.
                await wait(this.alarmMatchDelayMs);
                if (!valid() || relay !== this.relay || !this.online || !relay?.connected) return;
                const matches = [...this.devices.values()].filter(candidate => {
                    const trigger = this.alarmTriggers.get(candidate.id);
                    return candidate.kind === 'alarm' && trigger?.device === candidate
                        && trigger.pairedAt === candidate.pairedAt && Math.abs(trigger.time - receivedAt) <= ALARM_MATCH_WINDOW_MS
                        && Date.now() - trigger.time <= ALARM_MATCH_WINDOW_MS;
                });
                if (matches.length === 1) device = matches[0];
            }
            if (!device) {
                if (Date.now() - (this.lastAlarmMatchWarning ?? -Infinity) >= 60_000) {
                    console.warn('[Rust+] A Smart Alarm push could not be matched to one paired alarm.');
                    this.lastAlarmMatchWarning = Date.now();
                }
                return;
            }
        }
        if (!valid() || device?.kind !== 'alarm' || this.devices.get(device.id) !== device
            || !device.notifications || latest < (device.pairedAt || 0)) return;
        const scope = this.#alertScope(this.credentials.wipeTime);
        const key = `${scope}/${device.id}/alarm`;
        const lastAlert = this.store.get(key) || 0;
        if (now - lastAlert < this.alarmCooldown) return;
        const message = `🚨 **${alertName(title || device.name).slice(0, 200)}**`
            + (body ? '\n' + escapeMarkdown(body, { maskedLink: true }).slice(0, 1500) : '');
        await this.#notify(key, now, eventId => this.notify(message, { deviceId: device.id, raid: true, eventId }));
    }

    receiveDeath(body, { receivedAt, precisionMs } = {}, steamId) {
        if (!this.running || body?.type !== 'death' || body.id !== this.credentials?.relayServerId || !this.#teamMember(steamId)) return;
        const player = this.credentials.players.find(player => player.steamId === steamId);
        if (!this.relay?.eligibleSteamIds.includes(steamId)) return;
        const member = this.team.members.find(member => member.steamId?.toString() === steamId);
        const latest = receivedAt + (precisionMs === 1000 ? 999 : 0);
        const deathTime = Number(member.deathTime) * 1000;
        const spawnTime = Number(member.spawnTime) * 1000;
        if (!player || !Number.isFinite(receivedAt) || receivedAt > Date.now()
            || latest < Math.max(player.pairedAt || 0, (this.credentials.wipeTime || 0) * 1000, spawnTime || 0)
            || (deathTime > 0 && Math.abs(deathTime - receivedAt) > 120_000)
            || (!deathTime && Date.now() - receivedAt > 120_000)) return;
        if (member.isAlive === true && !spawnTime) return;
        const previous = this.deaths.get(steamId);
        if (previous && previous.time > latest) return;
        this.deaths.set(steamId, { time: receivedAt, deathTime: member.isAlive === false && deathTime > 0 ? deathTime : null,
            killerName: typeof body.killerName === 'string' ? body.killerName.slice(0, 100) : null });
        this.onUpdate();
    }

    #observeDecay(device) {
        const key = `${this.scope}/${device.id}/decay`;
        const remaining = secondsLeft(device.storage.protectionExpiry);
        if (remaining) {
            if (this.store.get(key)) this.store.delete(key);
            this.store.delete(`${key}/pending`);
        } else if (!this.store.get(key) && device.notifications) {
            const message = `⚠️ **${alertName(device.name)}** is decaying. Refill the Tool Cupboard.`;
            void this.#notify(key, true, eventId => this.notify(message, { deviceId: device.id, raid: false, mentionRoles: false, eventId }));
        }
    }

    #alertScope(wipeTime) {
        return `shared/${this.sessionId}/${this.credentials.relayServerId}/${wipeTime || 0}`;
    }

    async #notify(key, value, send) {
        const before = this.credentials;
        const stillCurrent = () => {
            const current = this.getCredentials();
            return this.running && this.#samePairing(before, current);
        };
        if (this.sendingAlerts.has(key) || !stillCurrent()) return;
        this.sendingAlerts.add(key);
        const pendingKey = `${key}/pending`;
        let pending = this.store.get(pendingKey);
        if (!pending?.id || (typeof value === 'number' && value - pending.value >= this.alarmCooldown)) {
            pending = { id: randomUUID(), value };
            this.store.set(pendingKey, pending);
        }
        try {
            await send(pending.id);
            if (stillCurrent() && this.store.get(pendingKey)?.id === pending.id) {
                this.store.set(key, value);
                this.store.delete(pendingKey);
            }
        } catch {
            if (stillCurrent()) console.warn('[Rust+] Could not deliver a Discord alert.');
        } finally {
            this.sendingAlerts.delete(key);
        }
    }

    #savedTimers() {
        const key = `shared/${this.sessionId}/timers`;
        const saved = this.store.get(key) ?? [];
        const credentials = this.credentials;
        const timers = Array.isArray(saved) ? saved.filter(timer => credentials && Number.isFinite(timer.endsAt)
            && timer.sessionId === this.sessionId && this.#samePairing(timer, credentials)) : [];
        if (timers.length !== saved.length) {
            if (timers.length) this.store.set(key, timers);
            else this.store.delete(key);
        }
        return { key, timers };
    }

    #setTeamTimer(args, command) {
        const time = args.at(-1) || '';
        const milliseconds = timerDuration(time);
        if (!Number.isSafeInteger(milliseconds) || milliseconds < 1000 || milliseconds > MAX_TIMER_MS) {
            return `Use ${this.prefix}${command} [name] <time>, e.g. 15s, 1h20m, 300m or 10 (minutes). Maximum: 168h.`;
        }
        const name = args.slice(0, -1).join(' ');
        if (name.length > 50) return 'Use a timer name of up to 50 characters.';
        const { key, timers } = this.#savedTimers();
        if (timers.length >= 50) return 'There are already 50 timers running for this channel.';
        const { relayServerId, wipeTime } = this.credentials;
        timers.push({ id: randomUUID(), name, endsAt: Date.now() + milliseconds, sessionId: this.sessionId, relayServerId, wipeTime });
        this.store.set(key, timers);
        this.#scheduleTimers();
        return `${name ? name + ': timer' : 'Timer'} set for ${/^\d+$/.test(time) ? time + 'm' : time.toLowerCase()}.`;
    }

    #scheduleTimers() {
        clearTimeout(this.teamTimer);
        if (!this.running || !this.online || !this.relay?.connected || this.deliveringTimers) return;
        const { timers } = this.#savedTimers();
        if (!timers.length) return;
        const next = Math.min(...timers.map(timer => timer.endsAt));
        this.teamTimer = setTimeout(() => { void this.#deliverTimers(); }, Math.max(0, Math.min(next - Date.now(), MAX_TIMER_MS)));
    }

    async #deliverTimers() {
        if (this.deliveringTimers) return;
        this.deliveringTimers = true;
        try {
            while (this.running && this.online && this.relay?.connected) {
                const { key, timers } = this.#savedTimers();
                const timer = timers.find(timer => timer.endsAt <= Date.now());
                if (!timer) break;
                // Claim each expiration before sending: an uncertain network result must not spam retries.
                const remaining = timers.filter(entry => entry.id !== timer.id);
                if (remaining.length) this.store.set(key, remaining);
                else this.store.delete(key);
                try {
                    await this.#sendTeamText(this.relay, `${timer.name ? timer.name + ': timer' : 'Timer'} finished.`, timer);
                } catch (error) {
                    if (error.code !== 'pairing') console.warn('[Rust+] Could not deliver a Rust team timer.');
                }
            }
        } finally {
            this.deliveringTimers = false;
            this.#scheduleTimers();
        }
    }

    async #sendTeamText(relay, reply, expected, sender) {
        const before = { ...this.credentials, ...expected };
        const valid = () => this.running && relay === this.relay && this.online && relay.connected
            && this.#samePairing(before) && (!sender || this.#teamMember(sender));
        for (const line of reply.split('\n')) {
            if (!valid()) return;
            const body = line.length > TEAM_MESSAGE_LENGTH ? line.slice(0, TEAM_MESSAGE_LENGTH - 3) + '...' : line;
            const echoKey = `reply/${this.sessionId}/${relay.playerId}/${body.trim()}`;
            this.recentCommands.set(echoKey, { receivedAt: Date.now() });
            await relay.request({ sendTeamMessage: { message: body } }, { isCurrent: valid });
        }
    }

    async setSwitch(id, enabled, userId, isCurrent) {
        const device = this.devices.get(id);
        if (typeof enabled !== 'boolean' || device?.kind !== 'switch') throw new RustPlusError('device', 'Choose a paired Smart Switch.');
        return this.#writeSwitch(this.relay, device, enabled, isCurrent, userId);
    }

    async transferLeadership(target, isCurrent) {
        const relay = this.relay;
        if (!this.online || !relay?.connected) throw new RustPlusError('offline', 'Wait for Rust+ to reconnect before transferring leadership.');
        if (this.transferringLeader) throw new RustPlusError('busy', 'A leadership transfer is already in progress.');
        this.transferringLeader = true;
        try {
            await relay.transferLeadership(target, () => relay === this.relay && this.online && isCurrent());
        } finally {
            this.transferringLeader = false;
            this.refresh();
        }
    }

    async #writeSwitch(relay, device, enabled, isCurrent, userId) {
        const { id } = device;
        const before = this.credentials;
        const valid = () => this.running && this.online && relay?.connected && relay === this.relay
            && this.devices.get(id) === device && this.#samePairing(before) && (!isCurrent || isCurrent());
        if (!valid()) throw new RustPlusError('offline', 'Wait for Rust+ to reconnect before controlling this switch.');
        if (device.writing) throw new RustPlusError('busy', 'This switch is busy. Try again shortly.');
        device.writing = true;
        try {
            await this.#checkWipe(relay);
            const value = Boolean((await this.#getDevice(relay, device)).value);
            const changed = () => new RustPlusError('pairing', 'The paired switch changed. Check its status before trying again.');
            if (!valid()) throw changed();
            const target = enabled ?? !value;
            let actual = value;
            if (value !== target) {
                await relay.request({ entityId: id, setEntityValue: { value: target } }, { isCurrent: valid, userId });
                actual = Boolean((await this.#getDevice(relay, device)).value);
                if (!valid()) throw changed();
            }
            device.active = actual;
            device.available = true;
            device.missing = false;
            this.onUpdate();
            if (actual !== target) throw new RustPlusError('device', 'The server did not confirm the switch change. Check its status before trying again.');
            return actual;
        } finally {
            device.writing = false;
        }
    }

    async #onTeamMessage(relay, message) {
        const text = message.message?.trim();
        if (!text?.startsWith(this.prefix)) return;
        const [name, ...args] = text.slice(this.prefix.length).trim().split(/\s+/u);
        const command = name.normalize('NFC').toLowerCase();
        const target = this.commands.get(command);
        if (!target) return;

        const sender = message.steamId?.toString();
        if (!sender || !this.#teamMember(sender)) return;
        const key = `${this.sessionId}/${sender}`;
        const previous = this.recentCommands.get(key);
        const now = Date.now();
        // Team-chat replies are broadcast back to every subscription, including the one that sent them.
        const echo = this.recentCommands.get(`reply/${this.sessionId}/${sender}/${text}`);
        if (echo && now - echo.receivedAt < 30_000) return;
        const messageTime = Number(message.time) || 0;
        if (previous && (now - previous.receivedAt < 1000 || (messageTime && messageTime <= previous.messageTime))) return;
        this.recentCommands.set(key, { receivedAt: now, messageTime });

        const pairing = { ...this.credentials };
        let reply;
        try {
            switch (target) {
            case 'time': reply = await this.gameTime(); break;
            case 'pop': reply = await this.playerCount(); break;
            case 'online': reply = this.teamStatus(); break;
            case 'upkeep': reply = this.upkeepStatus(); break;
            case 'connect': reply = this.connectCommand() ?? 'No game address has been set for this server.'; break;
            case 'timer': reply = this.#setTeamTimer(args, command); break;
            case 'help': reply = this.#commandHelp(args[0]); break;
            default: reply = await this.#deviceCommand(relay, this.devices.get(target), sender, args, command);
            }
        } catch (error) {
            reply = error instanceof RustPlusError ? error.message : 'Rust+ could not run that command.';
        }
        if (relay !== this.relay || !this.online) return;
        try {
            await this.#sendTeamText(relay, reply, pairing, sender);
        } catch (error) {
            if (error.code !== 'pairing') console.warn('[Rust+] Could not reply in Rust team chat.');
        }
    }

    #commandHelp(page = '1') {
        const names = [...this.commands.keys()].map(command => this.prefix + command);
        const all = names.join(', ');
        if (all.length <= TEAM_MESSAGE_LENGTH) return all;
        const next = ` · ${this.prefix}help `;
        const limit = TEAM_MESSAGE_LENGTH - next.length - String(names.length).length;
        const pages = [];
        let line = '';
        for (const name of names) {
            if (line.length + 2 + name.length > limit) {
                pages.push(line);
                line = '';
            }
            line += (line ? ', ' : '') + name;
        }
        pages.push(line);
        const index = Number(page) - 1;
        if (!Number.isInteger(index) || !pages[index]) return `Use ${this.prefix}help with a page from 1 to ${pages.length}.`;
        return pages[index] + (index + 1 < pages.length ? next + (index + 2) : '');
    }

    async #deviceCommand(relay, device, sender, args, command) {
        args = args.map(value => value.toLowerCase());
        if (device.kind !== 'switch' || device.action === 'status') {
            if (args.length && (args.length !== 1 || args[0] !== 'status')) {
                return `Use ${this.prefix}${command} for device status.`;
            }
            await this.#refreshDevice(relay, device);
            return `${device.name}: ${this.#deviceStatus(device)}.`;
        }
        const action = args[0] || 'toggle';
        if (args.length > 1 || !['toggle', 'on', 'off', 'status'].includes(action)) {
            return `Use ${this.prefix}${command} with on, off, or status.`;
        }
        if (!this.#teamMember(sender)) return 'You are no longer in this Rust team.';
        const active = action === 'status'
            ? Boolean((await this.#getDevice(relay, device)).value)
            : await this.#writeSwitch(relay, device, action === 'toggle' ? null : action === 'on',
                () => this.commands.get(command) === device.id && device.action !== 'status' && this.#teamMember(sender));
        return `${device.name} is ${active ? 'on' : 'off'}.`;
    }
}
