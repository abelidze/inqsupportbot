import { EventEmitter } from 'node:events';
import { RustPlusClient, RustPlusError } from './rustplus.js';
import { parseRustPlusAuthToken, parseUint64Id } from './rustplus-pairing.js';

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
    constructor(getCredentials, { createRelay = value => new RustPlusClient(value), onTeam, onInvalidPlayer } = {}) {
        super();
        this.getCredentials = getCredentials;
        this.createRelay = createRelay;
        this.onTeam = onTeam;
        this.onInvalidPlayer = onInvalidPlayer;
        this.sources = new Map();
        this.readers = new Map();
        this.closed = false;
        const credentials = getCredentials();
        this.serverId = credentials.relayServerId;
        this.followSteamId = credentials.followSteamId;
        this.team = null;
    }

    get connected() {
        return Boolean(this.primary?.verified && this.#current(this.primary) && this.primary.relay.connected);
    }

    get playerId() { return this.primary?.credentials.steamId; }
    get eligibleSteamIds() {
        if (!this.connected) return [];
        return [...this.sources.values()].filter(source => source.verified && this.#current(source))
            .map(source => source.credentials.steamId);
    }

    #players() {
        const credentials = this.getCredentials();
        if (this.closed || credentials?.relayServerId !== this.serverId || credentials.followSteamId !== this.followSteamId) return [];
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

    #acceptTeam(source, team) {
        if (!this.#current(source)) return false;
        const steamId = source.credentials.steamId;
        const ids = memberIds(team);
        if (!team || (ids.length && !ids.includes(steamId))) { source.verified = false; return false; }
        // Report each player's own roster even when their tracker needs to split from this session.
        this.onTeam?.(team, steamId, source.wipeTime);
        if (!this.#current(source)) return false;
        source.team = team;
        source.verified = steamId === this.followSteamId || Boolean(this.connected && source.wipeTime === this.primary.wipeTime && ids.includes(this.followSteamId)
            && memberIds(this.team).includes(steamId) && leaderId(team) === leaderId(this.team));
        source.verifiedAt = Date.now();
        if (steamId === this.followSteamId) {
            this.primary = source;
            this.team = team;
            for (const peer of this.sources.values()) {
                if (peer !== source && (!ids.includes(peer.credentials.steamId) || leaderId(peer.team) !== leaderId(team))) peer.verified = false;
            }
        }
        return source.verified;
    }

    async #source(player, force = false) {
        let source = this.sources.get(player.steamId);
        if (source && (!this.#current(source) || (!source.relay.connected && !source.connecting))) {
            this.#remove(source);
            source = null;
        }
        if (!source) {
            try { parseRustPlusAuthToken(player.authToken, player.steamId); }
            catch (error) { this.#credentialError(player, error); throw error; }
            const credentials = { ...player, relayServerId: this.serverId };
            const relay = this.createRelay(credentials);
            source = { credentials, relay, verified: false, teamRevision: 0 };
            this.sources.set(player.steamId, source);
            relay.on('broadcast', broadcast => {
                if (!this.#current(source)) return;
                if (broadcast.teamChanged?.teamInfo) {
                    source.teamRevision++;
                    if (!this.#acceptTeam(source, broadcast.teamChanged.teamInfo)) return;
                    if (source !== this.primary) return;
                }
                if (!this.connected || !source.verified) return;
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
            return source;
        }
        source.connecting = (async () => {
            if (!source.relay.connected) await source.relay.connect();
            const { info } = await source.relay.request({ getInfo: {} });
            source.wipeTime = info?.wipeTime;
            const revision = source.teamRevision;
            const team = await readTeam(source.relay);
            // A team-change broadcast can arrive while this roster request is in flight.
            if (!info || !this.#current(source)) throw denied();
            const verified = revision === source.teamRevision ? this.#acceptTeam(source, team) : source.verified;
            if (!verified) throw denied();
            return source;
        })();
        try {
            return await source.connecting;
        } catch (error) {
            if (this.#current(source)) {
                if (error.code === 'access_denied') this.onInvalidPlayer?.(player, error.code);
                else this.#credentialError(player, error);
            }
            source.verified = false;
            if (this.primary === source) this.primary = null;
            throw error;
        } finally {
            source.connecting = null;
        }
    }

    async connect() {
        const followed = this.#players().find(player => player.steamId === this.followSteamId);
        if (!followed) throw denied();
        await this.#source(followed);
        await this.#refreshPeers(followed.steamId);
    }

    #credentialError(player, error) {
        if (['invalid_token', 'invalid_playerid', 'login_required', 'relay_auth'].includes(error.code)) this.onInvalidPlayer?.(player, error.code);
    }

    async #refreshPeers(steamId) {
        await Promise.allSettled(this.#players().filter(player => player.steamId !== steamId).map(player => this.#source(player)));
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

    async transferLeadership(target, isCurrent) {
        const steamId = parseUint64Id(target);
        if (!steamId) throw new RustPlusError('team', 'Choose a player from the team menu.');
        const wipeTime = this.getCredentials()?.wipeTime;
        const usable = source => source?.verified && source.relay.connected && this.#current(source) && (!wipeTime || source.wipeTime === wipeTime);
        const leader = this.sources.get(leaderId(this.team));
        const source = usable(leader) ? leader : this.primary;
        const current = () => this.connected && usable(source) && isCurrent();
        if (!current()) throw new RustPlusError('pairing', 'The tracker pairing changed. Open /rust edit again.');
        // Server rules decide who may promote. Send the write once through the chosen pairing.
        const result = await source.relay.request({ promoteToLeader: { steamId } }, { isCurrent: current });
        if (!result?.success) throw new RustPlusError('team', 'The Rust server did not confirm the transfer. Check the team roster.');
    }

    async request(data, { isCurrent, userId } = {}) {
        this.sync();
        const device = data.entityId && this.getCredentials()?.devices?.find(device => device.id === String(data.entityId));
        const reader = this.readers.get(String(data.entityId));
        const rank = player => player.userId === userId ? 0 : reader?.credentials.steamId === player.steamId ? 1
            : device?.pairedBy?.includes(player.steamId) ? 2 : this.primary?.credentials.steamId === player.steamId ? 3 : 4;
        const players = this.#players().filter(player => !(data.getTeamInfo || data.getInfo) || player.steamId === this.followSteamId)
            .sort((a, b) => rank(a) - rank(b));
        let error;
        for (const player of players) {
            let source;
            try {
                source = await this.#source(player);
                if (data.entityId && source.wipeTime && this.getCredentials()?.wipeTime
                    && source.wipeTime !== this.getCredentials().wipeTime) {
                    throw new RustPlusError('pairing', 'The Rust server wiped before the device request.');
                }
                const current = () => this.connected && this.#current(source) && source.verified
                    && source.relay.connected && (!isCurrent || isCurrent());
                if (!current()) throw new RustPlusError('pairing', 'The Rust team changed before the request was sent.');
                const revision = source.teamRevision;
                const result = await source.relay.request(data, { isCurrent: current });
                if (!current()) throw new RustPlusError('pairing', 'The Rust team changed while the request was running.');
                if (result.teamInfo && revision !== source.teamRevision) return { ...result, teamInfo: source.team };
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
                if (source && this.#current(source)) this.#credentialError(player, failure);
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
