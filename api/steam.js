import { load } from 'cheerio';

const RUST_APP_ID = 252490;
const MAX_BYTES = 512 * 1024;
const unavailable = 'Steam could not complete the lookup. Please try again later.';

export class SteamTicketError extends Error {}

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
export function rustBanStatus(data, steamId) {
    const player = data?.players?.[0];
    if (!isSteamUserId(steamId) || !Array.isArray(data?.players) || data.players.length !== 1 || player?.SteamId !== steamId
        || !count(player.NumberOfGameBans)) return 'unknown';
    const games = player.NumberOfGameBans;
    const bans = player.bans === undefined ? [] : player.bans;
    if (!Array.isArray(bans)) return 'unknown';
    if (!bans.length) return games === 0 ? 'clear' : 'unknown';

    // Valve shows app ranges but does not document the numeric BanType mapping.
    // With mixed VAC/game bans, only attribute a game ban when the counts prove it.
    const vac = player.NumberOfVACBans;
    if (!count(vac) || (player.VACBanned !== undefined && player.VACBanned !== (vac > 0))
        || bans.length > games + vac) return 'unknown';
    const ranges = new Set();
    let coveringRust = 0;
    for (const ban of bans) {
        const min = ban?.AppIdMin, max = ban?.AppIdMax;
        if (!count(ban?.BanType) || ban.BanType === 0 || !count(min) || min === 0
            || !count(max) || max < min || max > 0xffffffff) return 'unknown';
        const range = min + '-' + max;
        if (ranges.has(range)) return 'unknown';
        ranges.add(range);
        if (min <= RUST_APP_ID && RUST_APP_ID <= max) coveringRust++;
    }
    if (coveringRust > vac) return 'banned';
    if (games === 0 || (coveringRust === 0 && bans.length === games + vac)) return 'clear';
    return 'unknown';
}

export class SteamApi {
    constructor({ config, key = process.env.STEAM_WEB_API_KEY || config?.STEAM_WEB_API_KEY, fetchImpl = fetch, now = Date.now } = {}) {
        this.key = key;
        this.fetch = fetchImpl;
        this.now = now;
        this.active = 0;
        this.retryAt = 0;
    }

    async #request(url, headers) {
        if (this.active >= 4 || this.now() < this.retryAt) {
            throw new SteamTicketError('Steam lookups are busy. Please try again later.');
        }
        this.active++;
        try {
            const response = await this.fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
            if (response.status !== 200) {
                const retry = response.headers.get('retry-after');
                if (response.status === 429 || (response.status === 503 && retry)) {
                    const until = retry && /^\d+$/.test(retry) ? this.now() + Number(retry) * 1000 : Date.parse(retry);
                    this.retryAt = Math.max(this.retryAt, Number.isFinite(until) ? until : this.now() + 60_000);
                }
                await response.body?.cancel();
                throw new SteamTicketError(unavailable);
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of response.body) {
                size += chunk.length;
                if (size > MAX_BYTES) throw new SteamTicketError(unavailable);
                chunks.push(chunk);
            }
            return Buffer.concat(chunks).toString('utf8');
        } catch {
            throw new SteamTicketError(unavailable);
        } finally {
            this.active--;
        }
    }

    async profile(input) {
        const path = profilePath(input);
        const xml = await this.#request('https://steamcommunity.com' + path + '/?xml=1');
        const $ = load(xml, { xmlMode: true });
        const steamId = $('profile > steamID64').text().trim();
        const name = $('profile > steamID').text().trim();
        const avatar = $('profile > avatarFull').text().trim();
        if (!isSteamUserId(steamId) || (path.startsWith('/profiles/') && path !== '/profiles/' + steamId)
            || !name || !URL.canParse(avatar) || new URL(avatar).protocol !== 'https:' || avatar.length > 2048) {
            throw new SteamTicketError('Steam did not return a complete player profile. Check the ID or profile URL.');
        }
        return { steamId, name: name.slice(0, 128), avatar };
    }

    async banStatus(steamId) {
        if (!this.key || !isSteamUserId(steamId)) return 'unknown';
        const url = 'https://api.steampowered.com/ISteamUser/GetPlayerBans/v1/?steamids=' + steamId;
        const body = await this.#request(url, { 'x-webapi-key': this.key });
        try {
            return rustBanStatus(JSON.parse(body), steamId);
        } catch {
            return 'unknown';
        }
    }
}
