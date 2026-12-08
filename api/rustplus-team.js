import { EventEmitter } from 'node:events';
import { RustPlusClient, RustPlusError } from './rustplus.js';
import { parseRustPlusAuthToken } from './rustplus-pairing.js';

const VERIFY_INTERVAL_MS = 30_000;
const credentialFields = ['steamId', 'authToken', 'playerToken', 'pairedAt'];
const memberIds = (team) => (team?.members ?? []).map(member => member.steamId?.toString()).filter(Boolean);
const leaderId = (team) => team?.leaderSteamId?.toString() || null;
const denied = () => new RustPlusError('no_team', 'No paired player can access this Rust team.');

async function readTeam(relay) {
    try {
        return (await relay.request({ getTeamInfo: {} })).teamInfo ?? null;
    } catch (error) {
        if (error.code === 'no_team') return { members: [] };
        throw error;
    }
}

export async function inspectRustPlusPairing(credentials, { createRelay = value => new RustPlusClient(value) } = {}) {
    parseRustPlusAuthToken(credentials.authToken, credentials.steamId);
    const relay = createRelay(credentials);
    try {
        await relay.connect();
        const { info } = await relay.request({ getInfo: {} });
        const teamInfo = await readTeam(relay);
        if (!info || !teamInfo) throw denied();
        return { info, teamInfo };
    } finally {
        relay.disconnect();
    }
}

// A relay authenticates one Steam account. Share its observations, never its credentials,
// with other Discord trackers of the same verified Rust team.
export class RustPlusTeamClient extends EventEmitter {
    constructor(getCredentials, { createRelay = value => new RustPlusClient(value), onTeam } = {}) {
        super();
        this.getCredentials = getCredentials;
        this.createRelay = createRelay;
        this.onTeam = onTeam;
        this.sources = new Map();
        this.readers = new Map();
        this.closed = false;
        const credentials = getCredentials();
        this.serverId = credentials.relayServerId;
        this.baseline = new Set(credentials.teamMemberIds ?? []);
        this.team = null;
    }

    get connected() {
        return !this.closed && [...this.sources.values()].some(source => this.#current(source) && source.verified && source.relay.connected);
    }

    get playerId() { return this.primary?.credentials.steamId; }
    get eligibleSteamIds() {
        return [...this.sources.values()].filter(source => source.verified && this.#current(source))
            .map(source => source.credentials.steamId);
    }

    #players() {
        const credentials = this.getCredentials();
        if (this.closed || credentials?.relayServerId !== this.serverId) return [];
        return [...new Map(credentials.players.map(player => [player.steamId, player])).values()];
    }

    #current(source) {
        const player = this.#players().find(player => player.steamId === source.credentials.steamId);
        return this.sources.get(source.credentials.steamId) === source && player
            && credentialFields.every(field => player[field] === source.credentials[field]);
    }

    sync() {
        for (const source of this.sources.values()) if (!this.#current(source)) this.#remove(source);
    }

    #remove(source) {
        source.verified = false;
        if (this.primary === source) this.primary = null;
        if (this.sources.get(source.credentials.steamId) === source) this.sources.delete(source.credentials.steamId);
        source.relay.disconnect();
        for (const [id, reader] of this.readers) if (reader === source) this.readers.delete(id);
    }

    #matches(team, steamId) {
        const ids = memberIds(team);
        if (!team || (ids.length && !ids.includes(steamId))) return false;
        if (!this.baseline.size) return true;
        if (this.baseline.size === 1) return this.baseline.has(steamId) && (ids.length === 0 || ids.every(id => id === steamId));
        // There is no stable team ID in Rust+. A sole remaining account cannot prove
        // that an unrelated new roster belongs to the previously connected team.
        if (!ids.some(id => id !== steamId && this.baseline.has(id))) return false;
        const primary = this.primary;
        if (primary && primary.credentials.steamId !== steamId && primary.verified) {
            return ids.includes(primary.credentials.steamId) && memberIds(primary.team).includes(steamId)
                && leaderId(team) === leaderId(primary.team);
        }
        return true;
    }

    #acceptTeam(source, team) {
        if (!this.#current(source) || !this.#matches(team, source.credentials.steamId)) {
            const wasVerified = source.verified;
            source.verified = false;
            if (this.primary === source) this.primary = null;
            if (wasVerified) {
                this.onTeam?.(this.team, this.eligibleSteamIds);
                this.emit('sourceDisconnected', source.credentials.steamId);
            }
            return false;
        }
        source.team = team;
        source.verified = true;
        source.verifiedAt = Date.now();
        this.primary ??= source;
        if (this.primary === source) {
            this.team = team;
            const ids = memberIds(team);
            this.baseline = new Set(ids.length ? ids : [source.credentials.steamId]);
            for (const peer of this.sources.values()) {
                if (peer !== source && !this.baseline.has(peer.credentials.steamId)) peer.verified = false;
            }
            this.onTeam?.(team, this.eligibleSteamIds);
        }
        return true;
    }

    async #source(player, force = false) {
        let source = this.sources.get(player.steamId);
        if (source && (!this.#current(source) || (!source.relay.connected && !source.connecting))) {
            this.#remove(source);
            source = null;
        }
        if (!source) {
            parseRustPlusAuthToken(player.authToken, player.steamId);
            const credentials = { ...player, relayServerId: this.serverId };
            const relay = this.createRelay(credentials);
            source = { credentials, relay, verified: false };
            this.sources.set(player.steamId, source);
            relay.on('broadcast', broadcast => {
                if (!this.#current(source) || !source.verified) return;
                if (broadcast.teamChanged?.teamInfo) {
                    if (!this.#acceptTeam(source, broadcast.teamChanged.teamInfo)) return;
                    if (source !== this.primary) return;
                }
                if (broadcast.teamMessage && source !== this.primary) return;
                this.emit('broadcast', broadcast);
            });
            relay.on('disconnected', code => {
                const wasVerified = source.verified;
                source.verified = false;
                if (this.primary === source) this.primary = null;
                // A failed handshake is handled by the pending request and its normal retry delay.
                if (wasVerified && !this.closed && this.sources.get(player.steamId) === source) this.emit('sourceDisconnected', player.steamId, code);
            });
        }
        if (source.connecting) return source.connecting;
        if (!force && source.verified && source.relay.connected && Date.now() - source.verifiedAt < VERIFY_INTERVAL_MS) {
            if (!this.primary) this.#acceptTeam(source, source.team);
            return source;
        }
        source.connecting = (async () => {
            if (!source.relay.connected) await source.relay.connect();
            const { info } = await source.relay.request({ getInfo: {} });
            const team = await readTeam(source.relay);
            if (!info || !this.#acceptTeam(source, team)) throw denied();
            source.wipeTime = info.wipeTime;
            return source;
        })();
        try {
            return await source.connecting;
        } catch (error) {
            source.verified = false;
            if (this.primary === source) this.primary = null;
            throw error;
        } finally {
            source.connecting = null;
        }
    }

    async connect() {
        let error;
        for (const player of this.#players()) {
            try {
                await this.#source(player);
                await this.#refreshPeers(player.steamId);
                return;
            } catch (failure) { error = failure; }
        }
        throw error ?? denied();
    }

    async #refreshPeers(steamId) {
        await Promise.allSettled(this.#players().filter(player => player.steamId !== steamId).map(player => this.#source(player)));
        if (this.team) this.onTeam?.(this.team, this.eligibleSteamIds);
    }

    async verifyPlayer(steamId) {
        const player = this.#players().find(player => player.steamId === steamId);
        if (!player) return false;
        if (this.primary && this.primary.credentials.steamId !== steamId) {
            try { await this.#source(this.primary.credentials, true); } catch { /* Try the remaining team account. */ }
        }
        try {
            return Boolean(await this.#source(player, true));
        } catch (error) {
            if (['no_team', 'access_denied', 'invalid_token', 'invalid_playerid', 'relay_auth', 'login_required', 'pairing'].includes(error.code)) return false;
            throw error;
        }
    }

    disconnect() {
        this.closed = true;
        for (const source of [...this.sources.values()]) this.#remove(source);
    }

    async request(data, { isCurrent, userId } = {}) {
        this.sync();
        const device = data.entityId && this.getCredentials()?.devices?.find(device => device.id === String(data.entityId));
        const reader = this.readers.get(String(data.entityId));
        const rank = player => player.userId === userId ? 0 : reader?.credentials.steamId === player.steamId ? 1
            : device?.pairedBy?.includes(player.steamId) ? 2 : this.primary?.credentials.steamId === player.steamId ? 3 : 4;
        const players = this.#players().sort((a, b) => rank(a) - rank(b));
        let error;
        for (const player of players) {
            let source;
            try {
                source = await this.#source(player);
                if (data.entityId && source.wipeTime && this.getCredentials()?.wipeTime
                    && source.wipeTime !== this.getCredentials().wipeTime) {
                    throw new RustPlusError('pairing', 'The Rust server wiped before the device request.');
                }
                const current = () => !this.closed && this.#current(source) && source.verified
                    && source.relay.connected && (!isCurrent || isCurrent());
                if (!current()) throw new RustPlusError('pairing', 'The Rust team changed before the request was sent.');
                const result = await source.relay.request(data, { isCurrent: current });
                if (!current()) throw new RustPlusError('pairing', 'The Rust team changed while the request was running.');
                if (result.teamInfo && !this.#acceptTeam(source, result.teamInfo)) throw denied();
                if (data.getInfo) {
                    source.wipeTime = result.info?.wipeTime;
                    await this.#refreshPeers(source.credentials.steamId);
                    if (!current()) throw new RustPlusError('pairing', 'The Rust team changed while the request was running.');
                }
                if (data.getEntityInfo) this.readers.set(String(data.entityId), source);
                return result;
            } catch (failure) {
                error = failure;
                if (['invalid_token', 'invalid_playerid', 'relay_auth', 'offline'].includes(failure.code) && source) this.#remove(source);
                if (failure.code === 'pairing') throw failure;
                if (data.getEntityInfo && failure.code === 'not_found' && source
                    && (device?.pairedBy?.includes(player.steamId) || reader === source)) throw failure;
                // An uncertain write may already have reached the server. Never repeat it.
                if (!data.getEntityInfo && (data.setEntityValue || data.sendTeamMessage)
                    && !['access_denied', 'invalid_token', 'invalid_playerid', 'no_team', 'relay_auth'].includes(failure.code)) throw failure;
            }
        }
        throw error ?? denied();
    }
}
