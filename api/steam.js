import { load } from 'cheerio';

const RUST_APP_ID = 252490;
const MAX_BYTES = 512 * 1024;
const unavailable = 'Steam could not complete the lookup. Please try again later.';

export class SteamTicketError extends Error {}

export class SteamLookupError extends SteamTicketError {
    constructor(reason, message = unavailable) {
        super(message);
        this.reason = reason;
    }
}

export function isSteamUserId(value) {
    // Public individual accounts have a 32-bit account number in this SteamID64 range.
    return typeof value === 'string' && /^\d{17}$/.test(value)
        && value > '76561197960265728' && value <= '76561202255233023';
}

function profilePath(input) {
    const value = String(input ?? '').trim();
    if (isSteamUserId(value)) return '/profiles/' + value;
    if (value.length <= 512 && URL.canParse(value)) {
        const url = new URL(value);
        const match = url.pathname.match(/^\/(id|profiles)\/([\w-]+)\/?$/);
        if (['http:', 'https:'].includes(url.protocol) && url.hostname === 'steamcommunity.com'
            && !url.port && !url.username && !url.password && match
            && (match[1] === 'id' || isSteamUserId(match[2]))) return '/' + match[1] + '/' + match[2];
    }
    throw new SteamTicketError('Enter a Steam64ID or a steamcommunity.com profile URL.');
}

const count = value => Number.isSafeInteger(value) && value >= 0;
function banRecord(data, steamId) {
    const player = data?.players?.[0];
    if (!isSteamUserId(steamId) || !Array.isArray(data?.players) || data.players.length !== 1 || player?.SteamId !== steamId
        || !count(player.NumberOfGameBans)) return null;
    return player;
}

function classifyRustBan(player) {
    if (!player) return 'unknown';
    const games = player.NumberOfGameBans;
    const bans = player.bans === undefined ? [] : player.bans;
    if (!Array.isArray(bans)) return 'unknown';
    if (!bans.length) return games === 0 ? 'clear' : 'unknown';

    // Valve shows app ranges but does not document the numeric BanType mapping.
    // With mixed VAC/game bans, only attribute a game ban when the counts prove it.
    const vac = player.NumberOfVACBans;
    if (!count(vac) || (player.VACBanned !== undefined && player.VACBanned !== (vac > 0))) return 'unknown';
    const ranges = new Set();
    let coveringRust = 0;
    for (const ban of bans) {
        const min = ban?.AppIdMin, max = ban?.AppIdMax;
        if (!count(ban?.BanType) || ban.BanType === 0 || !count(min) || min === 0
            || !count(max) || max < min || max > 0xffffffff) continue;
        const range = min + '-' + max;
        if (ranges.has(range)) continue;
        ranges.add(range);
        if (min <= RUST_APP_ID && RUST_APP_ID <= max) coveringRust++;
    }
    if (ranges.size > games + vac) return 'unknown';
    if (games > 0 && coveringRust > vac) return 'banned';
    if (ranges.size !== bans.length) return 'unknown';
    if (games === 0 || (coveringRust === 0 && bans.length === games + vac)) return 'clear';
    return 'unknown';
}

export function rustBanStatus(data, steamId) {
    return classifyRustBan(banRecord(data, steamId));
}

export class SteamApi {
    constructor({ config, key = process.env.STEAM_WEB_API_KEY || config?.STEAM_WEB_API_KEY, fetchImpl = fetch, now = Date.now } = {}) {
        this.key = key;
        this.fetch = fetchImpl;
        this.now = now;
        this.active = 0;
        this.backoffByOrigin = new Map();
    }

    async #request(url, headers) {
        const origin = new URL(url).origin;
        const backoff = this.backoffByOrigin.get(origin);
        if (backoff && this.now() < backoff.until) {
            throw new SteamLookupError(`Steam requested a retry after HTTP ${backoff.status}`, 'Steam lookups are busy. Please try again later.');
        }
        if (this.active >= 4) {
            throw new SteamLookupError('Steam lookup capacity reached', 'Steam lookups are busy. Please try again later.');
        }
        this.active++;
        try {
            const response = await this.fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
            if (response.status !== 200) {
                const retry = response.headers.get('retry-after');
                if (response.status === 429 || (response.status === 503 && retry)) {
                    const until = retry && /^\d+$/.test(retry) ? this.now() + Number(retry) * 1000 : Date.parse(retry);
                    const retryAt = Number.isFinite(until) ? until : this.now() + 60_000;
                    if (retryAt > (this.backoffByOrigin.get(origin)?.until ?? 0)) {
                        this.backoffByOrigin.set(origin, { until: retryAt, status: response.status });
                    }
                }
                await response.body?.cancel();
                throw new SteamLookupError(`Steam returned HTTP ${response.status}`);
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of response.body) {
                size += chunk.length;
                if (size > MAX_BYTES) throw new SteamLookupError('Steam response exceeded the size limit');
                chunks.push(chunk);
            }
            return Buffer.concat(chunks).toString('utf8');
        } catch (error) {
            if (error instanceof SteamLookupError) throw error;
            throw new SteamLookupError(error?.name === 'TimeoutError' ? 'Steam request timed out' : 'Steam request failed');
        } finally {
            this.active--;
        }
    }

    async profile(input) {
        const path = profilePath(input);
        const xml = await this.#request('https://steamcommunity.com' + path + '/?xml=1');
        const $ = load(xml, { xmlMode: true });
        const profile = $.root().children('profile');
        const steamId = profile.children('steamID64').text().trim();
        const name = profile.children('steamID').text().trim();
        const avatar = profile.children('avatarFull').text().trim();
        if (profile.length !== 1 || !isSteamUserId(steamId) || (path.startsWith('/profiles/') && path !== '/profiles/' + steamId)) {
            throw new SteamTicketError('Steam could not confirm that this player exists. Check the ID or profile URL.');
        }
        const hasAvatar = avatar.length <= 2048 && URL.canParse(avatar) && new URL(avatar).protocol === 'https:';
        return { steamId, name: name.slice(0, 128) || steamId, avatar: hasAvatar ? avatar : null };
    }

    async banStatus(steamId) {
        if (!isSteamUserId(steamId)) throw new SteamTicketError('Enter a valid Steam64ID.');
        if (!this.key) throw new SteamLookupError('Steam Web API key is missing');
        const url = 'https://api.steampowered.com/ISteamUser/GetPlayerBans/v1/?steamids=' + steamId;
        const body = await this.#request(url, { 'x-webapi-key': this.key });
        let data;
        try { data = JSON.parse(body); }
        catch { throw new SteamLookupError('Steam returned invalid ban data'); }
        const player = banRecord(data, steamId);
        if (!player) throw new SteamLookupError('Steam returned no usable ban record for this ID');
        const result = classifyRustBan(player);
        if (result === 'unknown' && player.NumberOfGameBans === 0) throw new SteamLookupError('Steam returned inconsistent ban data');
        return result;
    }
}
