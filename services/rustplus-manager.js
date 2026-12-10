import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import discord from 'discord.js';
import Enmap from 'enmap';
import storage from '../storage.js';
import { RustPlusError } from '../api/rustplus.js';
import { hasRustAccess } from '../api/rustplus-access.js';
import { inspectRustPlusPairing } from '../api/rustplus-team.js';
import { commandAliases, ENTITY_TYPES, parseBuiltinAliases, parseEntityId, parseGameAddress, parseRustPlusAuthToken, updateRustPlusDevice, usedCommands, validateAlertRoleIds } from '../api/rustplus-pairing.js';
import { completeRustPlusLogin, listenRustPlusPairings, renewRustPlusLogin, subscribeRustPlusServer } from '../api/rustplus-login.js';
import { RustPlusLoginBrowser } from '../api/rustplus-browser.js';
import { RustPlusSession } from './rustplus.js';
import { RustPlusDiscordService } from './rustplus-discord.js';
import { RustPlusLoginWeb } from './rustplus-login-web.js';
import { RustPlusTeamRoles } from './rustplus-team-roles.js';
import { requireTeamRoleKey, validateTeamRoles } from './rustplus-role-settings.js';

const PAIR_WINDOW = 10 * 60_000;
const LOGIN_WINDOW = 10 * 60_000;
const HOSTED_LOGIN_DELAY = 5000;
const randomKey = () => randomBytes(32).toString('base64url');
const shortId = () => randomBytes(6).toString('hex');
const accountKey = userId => `account/${userId}`;
const fail = message => { throw new RustPlusError('setup', message); };
const memberIds = team => (team?.members ?? []).map(member => member.steamId?.toString()).filter(Boolean);
const teamDevices = server => server.devices.filter(device => !device.pairedBy?.length || !server.teamMemberIds?.length
    || device.pairedBy.some(id => server.teamMemberIds.includes(id)));
const legacyId = value => createHash('sha256').update(value).digest('hex').slice(0, 12);

export class RustPlusService {
    constructor({ config, discordClient, login = completeRustPlusLogin,
        publicUrl = process.env.RUSTPLUS_PUBLIC_URL || config.RUSTPLUS?.publicUrl || 'http://localhost:9090',
        createLoginBrowser = () => new RustPlusLoginBrowser(), listen = listenRustPlusPairings,
        renew = renewRustPlusLogin, subscribe = subscribeRustPlusServer, inspect = inspectRustPlusPairing, authorize,
        createSession = options => new RustPlusSession(options) }) {
        this.settings = config.RUSTPLUS ?? {};
        this.client = discordClient;
        this.store = storage.rustplus;
        this.teamRoles = new RustPlusTeamRoles(storage.steamProfiles, guildId => this.#updateRoleWidgets(guildId));
        this.ui = new RustPlusDiscordService({ discordClient, rustPlus: this });
        Object.assign(this, { login, publicUrl, createLoginBrowser, listen, renew, subscribe, inspect, authorize, createSession });
        if (publicUrl) {
            try { this.loginWeb = new RustPlusLoginWeb({ manager: this, publicUrl }); }
            catch { console.warn('[Rust+] Invalid public login address. Check RUSTPLUS_PUBLIC_URL.'); }
        }
        for (const name of ['accounts', 'servers', 'trackers', 'pending', 'sessions', 'challenges', 'listeners', 'subscriptions', 'widgets', 'recentCommands']) {
            this[name] = new Map();
        }
        this.renewing = new Map();
        this.liveTeams = new Map();
        this.access = new Map();
        this.pairingQueue = Promise.resolve();
        this.onReady = () => this.#restore();
        this.onGuildDelete = guild => this.#removeGuild(guild.id);
        this.onChannelDelete = channel => {
            for (const tracker of this.trackers.values()) if (tracker.channelId === channel.id) this.#removeTracker(tracker.id);
            for (const [id, pending] of this.pending) if (pending.channelId === channel.id) this.#clearPending(id);
        };
        this.onMemberUpdate = (previous, member) => {
            const guild = member.guild;
            const before = previous.roles.cache, after = member.roles.cache;
            if (!previous.partial && !member.partial && before.equals(after)) return;
            this.#updateRoleWidgets(guild.id, id => before.has(id) !== after.has(id));
            this.#memberAccess(guild, member.id, member);
        };
        this.onMemberRemove = member => {
            this.#memberAccess(member.guild, member.id, null);
            this.#updateRoleWidgets(member.guild.id, id => member.roles.cache.has(id));
        };
        this.onRoleUpdate = (previous, role) => {
            const guild = previous.guild;
            if (!role) this.#updateRoleWidgets(guild.id, id => id === previous.id);
            const admin = discord.PermissionFlagsBits.Administrator;
            if (role ? previous.permissions.has(admin) === role.permissions.has(admin)
                : !previous.permissions.has(admin) && !this.getAccessRoleIds(guild.id).includes(previous.id)) return;
            this.#updateGuildAccess(guild);
        };
    }

    start() {
        if (this.running) return;
        this.running = true;
        this.ui.start();
        this.client.on(discord.Events.GuildDelete, this.onGuildDelete);
        this.client.on(discord.Events.ChannelDelete, this.onChannelDelete);
        this.client.on(discord.Events.ThreadDelete, this.onChannelDelete);
        this.client.on(discord.Events.GuildMemberUpdate, this.onMemberUpdate);
        this.client.on(discord.Events.GuildMemberRemove, this.onMemberRemove);
        this.client.on(discord.Events.GuildRoleUpdate, this.onRoleUpdate);
        this.client.on(discord.Events.GuildRoleDelete, this.onRoleUpdate);
        if (this.client.isReady()) this.#restore();
        else this.client.once(discord.Events.ClientReady, this.onReady);
    }

    #restore() {
        this.#migrate();
        const trackedServers = new Set();
        for (const key of this.store.keys()) {
            const record = this.store.get(key);
            if (key.startsWith('account/') && key.split('/').length === 2) this.accounts.set(key, record);
            else if (key.startsWith('server/')) {
                const members = record.members.map(({ activeGuildIds, ...member }) => member);
                this.servers.set(record.id, { ...record, members });
            }
            else if (key.startsWith('tracker/')) {
                trackedServers.add(record.serverId);
                if (this.client.guilds.cache.has(record.guildId)) this.trackers.set(record.id, record);
            }
            else if (key.startsWith('pending/') && this.client.guilds.cache.has(record.guildId) && record.until >= Date.now()) this.pending.set(record.userId, record);
        }
        // Finish removing server tokens if the process stopped midway through a global unlink.
        for (const server of this.servers.values()) {
            if (!trackedServers.has(server.id)) { this.#forgetServer(server.id); continue; }
            const members = server.members.filter(member => this.accounts.has(accountKey(member.userId)));
            if (members.length !== server.members.length) this.#saveServer({ ...server, members }, false);
        }
        for (const key of this.accounts.keys()) this.#startListener(key);
        void this.#refreshAccess();
        this.timer = setInterval(() => { void this.#maintain(); }, 60_000);
    }

    #migrate() {
        const legacyAccounts = [...this.store.keys()].filter(key => key.startsWith('account/') && key.split('/').length === 3);
        const users = new Map();
        for (const key of legacyAccounts) {
            const account = this.store.get(key);
            const list = users.get(account.userId) ?? [];
            list.push(account);
            users.set(account.userId, list);
        }
        for (const [userId, records] of users) {
            const key = accountKey(userId);
            if (!this.store.has(key)) {
                records.sort((a, b) => (b.updatedAt ?? (b.expiresAt ?? 0) * 1000) - (a.updatedAt ?? (a.expiresAt ?? 0) * 1000));
                const { guildId, ...account } = records[0];
                this.store.set(key, account);
            }
        }
        for (const key of legacyAccounts) this.store.delete(key);
        const channels = [...this.store.keys()].filter(key => key.startsWith('channel/')).sort();
        for (const key of channels) {
            const c = this.store.get(key);
            if (c.pending?.userId && c.pending.until >= Date.now() && !this.store.has(`pending/${c.pending.userId}`)) {
                this.store.set(`pending/${c.pending.userId}`, { ...c.pending, guildId: c.guildId, channelId: c.channelId, id: shortId() });
            }
            if (!c.relayServerId) { this.store.delete(key); continue; }
            const id = legacyId(`${c.relayServerId}/${c.steamId}`);
            let server = this.store.get(`server/${id}`);
            const devices = (c.devices ?? []).map(device => {
                const { notifications, alertRoleIds, ...shared } = device;
                return { ...shared, pairedBy: [c.steamId], ...(device.kind === 'storage' && {
                    mainTcEligible: device.mainTcEligible ?? !device.isCupboard,
                }) };
            });
            const member = { userId: c.ownerId, steamId: c.steamId, playerToken: c.playerToken, pairedAt: c.pairedAt,
                serverUpdatedAt: c.serverUpdatedAt ?? c.pairedAt, guildIds: [c.guildId] };
            if (!server) {
                server = { id, relayServerId: c.relayServerId, name: c.name, members: [member], devices,
                    commandPrefix: c.commandPrefix ?? '!', connectAddress: c.connectAddress, mainTcId: c.mainTcId,
                    removedDevices: c.removedDevices ?? {}, wipeTime: c.wipeTime, pairedAt: c.pairedAt,
                    teamMemberIds: [], teamLeaderSteamId: null };
            } else {
                const members = [...server.members];
                const index = members.findIndex(entry => entry.userId === member.userId && entry.steamId === member.steamId);
                if (index < 0) members.push(member);
                else members[index] = { ...(members[index].serverUpdatedAt > member.serverUpdatedAt ? members[index] : member),
                    guildIds: [...new Set([...members[index].guildIds, c.guildId])] };
                const existing = new Map(server.devices.map(device => [device.id, device]));
                for (const device of devices) if (!existing.has(device.id)) existing.set(device.id, device);
                const removedDevices = { ...server.removedDevices };
                for (const [entityId, time] of Object.entries(c.removedDevices ?? {})) removedDevices[entityId] = Math.max(time, removedDevices[entityId] ?? 0);
                server = { ...server, members, devices: [...existing.values()], removedDevices };
            }
            this.store.set(`server/${id}`, server);
            const trackerId = legacyId(`tracker/${c.channelId}`);
            const deviceSettings = Object.fromEntries((c.devices ?? []).map(device => [device.id, {
                notifications: device.notifications ?? (device.kind !== 'storage' || device.id === c.mainTcId),
                ...(device.alertRoleIds !== undefined && { alertRoleIds: device.alertRoleIds }),
            }]));
            if (!this.store.has(`tracker/${trackerId}`)) this.store.set(`tracker/${trackerId}`, {
                id: trackerId, serverId: id, guildId: c.guildId, channelId: c.channelId, ownerId: c.ownerId,
                widgetMessageId: c.widgetMessageId, alertRoleIds: c.alertRoleIds ?? [], deviceSettings,
            });
            const oldPrefix = `${c.guildId}/${c.channelId}/`;
            for (const oldKey of [...this.store.keys()].filter(item => item.startsWith(oldPrefix))) {
                const newKey = `shared/${id}/${oldKey.slice(oldPrefix.length)}`;
                const value = this.store.get(oldKey), previous = this.store.get(newKey);
                if (Array.isArray(value)) this.store.set(newKey, [...new Map([...(previous ?? []), ...value]
                    .map(timer => [timer.id, { ...timer, sessionId: id }])).values()]);
                else if (typeof value === 'number') this.store.set(newKey, Math.max(previous ?? 0, value));
                else if (value || previous === undefined) this.store.set(newKey, value);
                this.store.delete(oldKey);
            }
            this.store.delete(key);
        }
    }

    stop() {
        this.running = false;
        clearInterval(this.timer);
        this.client.off(discord.Events.ClientReady, this.onReady);
        this.client.off(discord.Events.GuildDelete, this.onGuildDelete);
        this.client.off(discord.Events.ChannelDelete, this.onChannelDelete);
        this.client.off(discord.Events.ThreadDelete, this.onChannelDelete);
        this.client.off(discord.Events.GuildMemberUpdate, this.onMemberUpdate);
        this.client.off(discord.Events.GuildMemberRemove, this.onMemberRemove);
        this.client.off(discord.Events.GuildRoleUpdate, this.onRoleUpdate);
        this.client.off(discord.Events.GuildRoleDelete, this.onRoleUpdate);
        for (const listener of this.listeners.values()) listener.stop();
        for (const job of this.subscriptions.values()) job.controller.abort();
        for (const job of this.renewing.values()) job.abort();
        this.renewing.clear();
        this.liveTeams.clear();
        for (const session of this.sessions.values()) session.stop();
        for (const job of this.widgets.values()) clearTimeout(job.timer);
        for (const key of this.challenges.keys()) this.#closeChallenge(key);
        for (const name of ['accounts', 'servers', 'trackers', 'pending', 'sessions', 'listeners', 'subscriptions', 'widgets', 'recentCommands']) this[name].clear();
        this.access.clear();
        this.ui.stop();
    }

    getAccessRoleIds(guildId) { return this.store.get(`access/${guildId}`)?.roleIds ?? []; }

    async setAccessRoleIds(guildId, ids) {
        const roleIds = validateAlertRoleIds(ids);
        if (roleIds.includes(guildId)) fail('Choose specific roles instead of @everyone.');
        this.store.set(`access/${guildId}`, { roleIds });
        const guild = this.client.guilds.cache.get(guildId);
        if (guild) this.#updateGuildAccess(guild);
        else this.#invalidateAccess(guildId);
        await this.#refreshAccess(guildId);
    }

    #invalidateAccess(guildId, userId) {
        for (const key of this.access.keys()) if (key.startsWith(`${guildId}/`) && (!userId || key === `${guildId}/${userId}`)) this.access.delete(key);
        this.#syncAccessSessions(guildId, userId);
    }

    #syncAccessSessions(guildId, userId) {
        for (const server of this.servers.values()) if (server.members.some(member => (!userId || member.userId === userId) && member.guildIds.includes(guildId))) {
            this.#syncSession(server.id);
        }
    }

    #memberAccess(guild, userId, member) {
        const key = `${guild.id}/${userId}`;
        const previous = this.access.get(key);
        if (!previous) return;
        // A removal is definitive. For partial members, suspend access until a fresh lookup completes.
        const lookup = member !== null && (!member || member.partial || this.authorize);
        const allowed = Boolean(member && !lookup && hasRustAccess(member.permissions, member.roles, this.getAccessRoleIds(guild.id)));
        if (!lookup && !previous.pending && previous.allowed === allowed) return;
        this.access.set(key, { allowed });
        if (previous.allowed !== allowed) this.#syncAccessSessions(guild.id, userId);
        if (lookup) void this.hasAccess(guild.id, userId).then(granted => {
            if (granted) this.#syncAccessSessions(guild.id, userId);
        });
    }

    #updateGuildAccess(guild) {
        for (const key of this.access.keys()) {
            const [guildId, userId] = key.split('/');
            if (guildId === guild.id) this.#memberAccess(guild, userId, guild.members.cache.get(userId));
        }
    }

    async hasAccess(guildId, userId) {
        const guild = this.client.guilds.cache.get(guildId);
        if (!this.running || !guild) return false;
        const key = `${guildId}/${userId}`;
        const previous = this.access.get(key);
        if (previous?.pending) return previous.pending;
        const entry = { allowed: previous?.allowed ?? false };
        this.access.set(key, entry);
        entry.pending = this.#checkAccess(guild, userId).then(allowed => {
            // A role change or shutdown can invalidate this check while Discord is responding.
            if (this.access.get(key) !== entry) return false;
            entry.allowed = allowed;
            delete entry.pending;
            return allowed;
        });
        return entry.pending;
    }

    async #checkAccess(guild, userId) {
        let allowed = false;
        try {
            if (this.authorize) allowed = Boolean(await this.authorize(guild.id, userId));
            else {
                const member = await guild.members.fetch({ user: userId, force: true });
                allowed = hasRustAccess(member.permissions, member.roles, this.getAccessRoleIds(guild.id));
            }
        } catch {}
        return allowed;
    }

    async #refreshAccess(guildId) {
        const checks = new Map();
        const servers = new Set();
        for (const server of this.servers.values()) {
            if (!guildId) servers.add(server.id);
            for (const member of server.members) for (const id of member.guildIds) {
                if (guildId && id !== guildId) continue;
                servers.add(server.id);
                const key = `${id}/${member.userId}`;
                if (!checks.has(key)) checks.set(key, this.hasAccess(id, member.userId));
            }
        }
        await Promise.all(checks.values());
        for (const id of servers) this.#syncSession(id);
    }

    #removeGuild(guildId) {
        this.#invalidateAccess(guildId);
        for (const tracker of [...this.trackers.values()]) if (tracker.guildId === guildId) this.#removeTracker(tracker.id);
        for (const [id, pending] of this.pending) if (pending.guildId === guildId) this.#clearPending(id);
        for (const [id, challenge] of this.challenges) if (challenge.guildId === guildId) this.#closeChallenge(id);
        for (const server of this.servers.values()) {
            this.#saveServer({ ...server, members: server.members.map(member => ({ ...member,
                guildIds: member.guildIds.filter(id => id !== guildId) })) });
        }
    }

    #removeTracker(id) {
        const tracker = this.trackers.get(id);
        if (!tracker) return;
        clearTimeout(this.widgets.get(id)?.timer);
        this.widgets.delete(id);
        this.trackers.delete(id);
        this.store.delete(`tracker/${id}`);
        this.store.delete(`deliveries/${id}`);
        if (![...this.trackers.values()].some(entry => entry.serverId === tracker.serverId)) {
            this.#forgetServer(tracker.serverId);
        } else this.#syncSession(tracker.serverId);
        this.#ensureSubscriptions();
    }

    #forgetServer(id) {
        this.sessions.get(id)?.stop();
        this.sessions.delete(id);
        this.liveTeams.delete(id);
        this.servers.delete(id);
        this.store.delete(`server/${id}`);
        for (const key of [...this.store.keys()]) if (key.startsWith(`shared/${id}/`)) this.store.delete(key);
    }

    removeWidget(guildId, channelId, messageId) {
        const tracker = [...this.trackers.values()].find(entry => entry.guildId === guildId && entry.channelId === channelId && entry.widgetMessageId === messageId);
        if (tracker) this.#removeTracker(tracker.id);
    }

    beginLogin(guildId, userId, reconnect = false, onLinked) {
        const account = this.accounts.get(accountKey(userId));
        if (!reconnect && account?.authToken && account.expiresAt * 1000 > Date.now()) return { steamId: account.steamId };
        if (!this.loginWeb) fail('Web sign-in is unavailable. The bot operator needs to set the public bot address.');
        for (const [key, previous] of this.challenges) if (previous.userId === userId) this.#closeChallenge(key);
        const ticket = randomKey();
        this.challenges.set(ticket, { guildId, userId, onLinked, phase: 'start', until: Date.now() + LOGIN_WINDOW });
        const url = new URL('/rust/login', this.publicUrl);
        url.searchParams.set('ticket', ticket);
        return { url: url.href };
    }

    removeLogin(userId) {
        const key = accountKey(userId);
        for (const [id, challenge] of this.challenges) if (challenge.userId === userId) this.#closeChallenge(id);
        this.#clearPending(userId);
        this.listeners.get(key)?.stop();
        this.listeners.delete(key);
        this.renewing.get(key)?.abort();
        this.renewing.delete(key);
        this.store.delete(key);
        this.accounts.delete(key);
        for (const server of this.servers.values()) {
            const members = server.members.filter(member => member.userId !== userId);
            if (members.length !== server.members.length) this.#saveServer({ ...server, members });
        }
        this.#ensureSubscriptions();
    }
    #challenge(state, phase, browser) {
        const challenge = this.challenges.get(state);
        if (!this.running || !challenge || (phase && challenge.phase !== phase) || challenge.browser !== browser || Date.now() >= challenge.until) {
            fail('This login has ended or belongs to another browser. Start a new /rust login.');
        }
        return challenge;
    }

    #closeChallenge(state) {
        const challenge = this.challenges.get(state);
        if (!challenge) return;
        this.challenges.delete(state);
        clearTimeout(challenge.timer);
        challenge.registration?.abort();
        void challenge.session?.close().catch(() => {});
    }

    prepareHostedLogin(state, browser) {
        const challenge = this.#challenge(state, 'local', browser);
        challenge.hostedAfter = Date.now() + HOSTED_LOGIN_DELAY;
        return { delayMs: HOSTED_LOGIN_DELAY };
    }

    async startHostedLogin(state, browser) {
        const challenge = this.#challenge(state, 'local', browser);
        if (!challenge.hostedAfter || Date.now() < challenge.hostedAfter) fail('Wait for the sign-in warning countdown, then continue.');
        const active = [...this.challenges.values()].filter(c => c.session && ['opening', 'waiting', 'registering'].includes(c.phase));
        if (active.length >= 3) fail('Sign-in is busy. Try again after another player finishes.');
        challenge.phase = 'opening';
        delete challenge.uploadKey;
        delete challenge.hostedAfter;
        try {
            challenge.session = this.createLoginBrowser();
            await challenge.session.start();
            this.#challenge(state, 'opening', browser);
            challenge.phase = 'waiting';
        } catch {
            this.#closeChallenge(state);
            fail('Could not open the Steam sign-in browser. Try /rust login again.');
        }
        return { state };
    }

    async loginFrame(state, browser) {
        const challenge = this.#challenge(state, null, browser);
        return challenge.phase === 'waiting' ? challenge.session.screenshot() : null;
    }

    startLocalLogin(ticket, browser) {
        const challenge = this.#challenge(ticket, 'start', undefined);
        if (!browser) fail('Open the login link in a browser that accepts cookies.');
        this.challenges.delete(ticket);
        const state = randomKey();
        Object.assign(challenge, { browser, phase: 'local', uploadKey: randomKey() });
        challenge.timer = setTimeout(() => this.#closeChallenge(state), challenge.until - Date.now());
        challenge.timer.unref();
        this.challenges.set(state, challenge);
        return { state };
    }

    localLoginDetails(state, browser) {
        const challenge = this.#challenge(state, 'local', browser);
        delete challenge.hostedAfter;
        return { endpoint: new URL('/rust/login/local-result?state=' + state, this.publicUrl).href,
            uploadKey: challenge.uploadKey, expiresAt: challenge.until };
    }

    submitLocalLogin(state, uploadKey, grant) {
        const challenge = this.challenges.get(state);
        this.#challenge(state, 'local', challenge?.browser);
        if (typeof uploadKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(uploadKey)
            || !timingSafeEqual(Buffer.from(uploadKey), Buffer.from(challenge.uploadKey))) {
            fail('This local sign-in has ended. Start a new /rust login.');
        }
        challenge.grant = parseRustPlusAuthToken(grant?.authToken, grant?.steamId ?? '');
        delete challenge.uploadKey;
        challenge.phase = 'confirm';
    }

    async confirmLocalLogin(state, browser) {
        const challenge = this.#challenge(state, 'confirm', browser);
        const grant = challenge.grant;
        delete challenge.grant;
        challenge.phase = 'registering';
        await this.#finishLogin(state, browser, challenge, grant);
        return this.loginStatus(state, browser);
    }

    async clickLogin(state, browser, x, y, version) {
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= 1000 || y >= 800) fail('Invalid sign-in interaction.');
        const challenge = this.#challenge(state, null, browser);
        if (challenge.phase === 'waiting') return challenge.session.click(x, y, version);
        return { accepted: false };
    }

    cancelHostedLogin(state, browser) {
        this.#challenge(state, null, browser);
        this.#closeChallenge(state);
    }

    async loginStatus(state, browser) {
        const challenge = this.#challenge(state, null, browser);
        if (challenge.phase === 'waiting' && challenge.session.error) {
            challenge.phase = 'failed';
            challenge.message = challenge.session.error;
            await challenge.session.close();
        }
        if (challenge.phase === 'waiting' && challenge.session.result) {
            challenge.phase = 'registering';
            const grant = challenge.session.result;
            // Closing the context discards the temporary Steam browser session.
            await challenge.session.close();
            await this.#finishLogin(state, browser, challenge, grant);
        }
        return { status: challenge.phase, ...(challenge.message && { message: challenge.message }),
            ...(challenge.grant && { steamId: challenge.grant.steamId }),
            ...(challenge.session?.stage && { stage: challenge.session.stage }) };
    }


    async #finishLogin(state, browser, challenge, grant) {
        const { guildId, userId } = challenge;
        const key = accountKey(userId);
        try {
            if (!await this.hasAccess(guildId, userId)) fail('Rust+ access is no longer allowed in this Discord server.');
            this.#challenge(state, 'registering', browser);
            challenge.registration = new AbortController();
            const result = await this.login(grant, this.accounts.get(key), { signal: challenge.registration.signal });
            this.#challenge(state, 'registering', browser);
            if (!await this.hasAccess(guildId, userId)) fail('Rust+ access is no longer allowed in this Discord server.');
            this.#challenge(state, 'registering', browser);
            const latest = this.accounts.get(key);
            const same = latest?.steamId === result.steamId ? latest : null;
            const account = { ...result, userId, pushIds: same?.pushIds ?? [], updatedAt: Date.now() };
            delete account.guildId;
            this.#saveAccount(key, account);
            if (this.pending.get(userId)?.steamId !== account.steamId) this.#clearPending(userId);
            this.#startListener(key);
            this.#refreshAccountSessions(account);
            challenge.phase = 'connected';
            Promise.resolve().then(() => challenge.onLinked?.(account.steamId)).catch(() => {});
        } catch {
            challenge.phase = 'failed';
            challenge.message = 'Steam sign-in completed, but Rust+ access or push registration failed. Run /rust login to try again.';
        }
    }

    #saveAccount(key, account) {
        this.store.set(key, account);
        this.accounts.set(key, account);
    }

    #startListener(key) {
        this.listeners.get(key)?.stop();
        this.listeners.delete(key);
        const account = this.accounts.get(key);
        if (!account?.authToken || account.expiresAt * 1000 <= Date.now()) return;
        let active = true, registered;
        const current = () => this.running && active;
        const listener = { registration: new Promise(resolve => { registered = resolve; }) };
        let processing = Promise.resolve();
        const stop = this.listen(account, (body, event) => {
            const work = processing.then(async () => {
                if (!current() || !event?.id || !Number.isFinite(event.receivedAt)) return;
                const latest = this.accounts.get(key);
                if (latest.pushIds?.includes(event.id)) return;
                if (body?.type === 'alarm' || body?.type === 'death') {
                    for (const server of this.servers.values()) {
                        if (server.relayServerId !== body.id || !await this.#canContribute(server, latest)) continue;
                        if (!current()) return;
                        const session = this.sessions.get(server.id);
                        if (body.type === 'death') await session?.receiveDeath(body, event, latest.steamId);
                        else await session?.receiveAlarm(body, event);
                    }
                } else {
                    const job = this.pairingQueue.then(() => current() && this.#acceptPairing(latest, body, event.receivedAt, event.precisionMs));
                    this.pairingQueue = job.catch(() => {});
                    await job;
                }
                const updated = this.accounts.get(key);
                if (current() && updated?.steamId === latest.steamId) this.#saveAccount(key, {
                    ...updated, pushIds: [...(updated.pushIds ?? []).slice(-255), event.id],
                });
            });
            processing = work.catch(() => {});
            return work;
        }, error => {
            if (!current()) return;
            registered();
            const latest = this.accounts.get(key);
            if (error.code === 'login_required') this.#endLogin(key, latest);
            else {
                if (error.code === 'push_rejected' && latest.push) {
                    this.#saveAccount(key, { ...latest, push: null });
                    listener.registration = new Promise(resolve => { registered = resolve; });
                }
                console.warn('[Rust+] Pairing listener:', error.message);
            }
        }, { onRegistration: updated => {
            if (!current()) return;
            const latest = this.accounts.get(key);
            this.#saveAccount(key, { ...latest, push: updated.push, authToken: updated.authToken, expiresAt: updated.expiresAt, updatedAt: Date.now() });
            registered();
            this.#refreshAccountSessions(latest);
        } });
        listener.stop = () => { active = false; registered(); stop(); };
        this.listeners.set(key, listener);
    }

    #endLogin(key, account) {
        const latest = this.accounts.get(key);
        if (!this.running || !latest?.authToken || latest.authToken !== account.authToken) return;
        this.listeners.get(key)?.stop();
        this.listeners.delete(key);
        this.#saveAccount(key, { ...latest, authToken: null, updatedAt: Date.now() });
        this.#clearPending(account.userId);
        this.#refreshAccountSessions(account);
    }

    async #maintain() {
        const now = Date.now();
        for (const [key, command] of this.recentCommands) if (now - command.receivedAt > 300_000) this.recentCommands.delete(key);
        for (const [key, challenge] of this.challenges) if (challenge.until <= now) this.#closeChallenge(key);
        for (const [userId, pending] of this.pending) if (pending.until < now - PAIR_WINDOW) this.#clearPending(userId);
        for (const [key, account] of this.accounts) {
            if (!account.authToken || !account.expiresAt) continue;
            const remaining = account.expiresAt * 1000 - now;
            if (remaining <= 0) { this.#endLogin(key, account); continue; }
            if (!account.push || remaining > 48 * 3600_000 || this.renewing.has(key) || now - (account.lastRenewAttempt || 0) < 3600_000) continue;
            const job = new AbortController();
            this.renewing.set(key, job);
            this.#saveAccount(key, { ...account, lastRenewAttempt: now });
            void this.#renewAccount(key, account, job.signal).finally(() => {
                if (this.renewing.get(key) === job) this.renewing.delete(key);
            });
        }
        await this.#refreshAccess();
        this.#ensureSubscriptions();
    }

    async #renewAccount(key, account, signal) {
        try {
            const updated = await this.renew(account, { signal });
            const current = this.accounts.get(key);
            if (signal.aborted || !this.running || current?.authToken !== account.authToken || current.push?.token !== account.push?.token) return;
            this.#saveAccount(key, { ...current, push: updated.push, authToken: updated.authToken, expiresAt: updated.expiresAt,
                lastRenewAttempt: Date.now(), updatedAt: Date.now() });
            this.#startListener(key);
            this.#refreshAccountSessions(account);
        } catch (error) {
            if (signal.aborted) return;
            if (error.code === 'login_required') this.#endLogin(key, account);
            else console.warn('[Rust+] Could not renew the Rust+ sign-in.');
        }
    }

    #refreshAccountSessions(account) {
        for (const server of this.servers.values()) if (server.members.some(member => member.userId === account.userId)) this.#syncSession(server.id);
    }

    #pairingAccount(userId) {
        const account = this.accounts.get(accountKey(userId));
        if (!account?.authToken || account.expiresAt * 1000 <= Date.now()) fail('Use /rust login first.');
        return account;
    }

    async waitForPush(guildId, userId) {
        if (!await this.hasAccess(guildId, userId)) fail('You do not have access to Rust+ in this Discord server.');
        const account = this.#pairingAccount(userId);
        if (account.push) return;
        const listener = this.listeners.get(accountKey(userId));
        if (listener) {
            let timer;
            try { await Promise.race([listener.registration, new Promise(resolve => { timer = setTimeout(resolve, 12_000); })]); }
            finally { clearTimeout(timer); }
        }
        const current = this.#pairingAccount(userId);
        if (!current.push || current.steamId !== account.steamId) fail('Rust+ push setup is pending. Try /rust pair again shortly.');
    }

    async beginPair(guildId, channelId, userId, trackerId) {
        await this.waitForPush(guildId, userId);
        if (!this.running || !await this.hasAccess(guildId, userId)) fail('You do not have access to Rust+ in this Discord server.');
        const account = this.#pairingAccount(userId);
        const since = Date.now();
        if (trackerId && !this.getTracker(guildId, channelId, trackerId)?.frozen) fail('Choose a frozen tracker in this channel.');
        const pending = { id: shortId(), guildId, channelId, userId, steamId: account.steamId, since, until: since + PAIR_WINDOW, entities: [],
            ...(trackerId && { trackerId }) };
        this.pending.set(userId, pending);
        this.store.set(`pending/${userId}`, pending);
    }

    #clearPending(userId) {
        this.pending.delete(userId);
        this.store.delete(`pending/${userId}`);
    }

    async #canContribute(server, account) {
        const member = server.members.find(entry => entry.userId === account.userId && entry.steamId === account.steamId);
        if (!member) return false;
        for (const guildId of member.guildIds) {
            if ([...this.trackers.values()].some(tracker => tracker.serverId === server.id && tracker.guildId === guildId)
                && await this.hasAccess(guildId, account.userId)) {
                const session = this.sessions.get(server.id);
                const verified = await session?.verifyPlayer(account.steamId);
                return Boolean(verified && this.running && this.servers.has(server.id)
                    && this.sessions.get(server.id) === session && this.accounts.get(accountKey(account.userId))?.steamId === account.steamId);
            }
        }
        return false;
    }

    async #acceptPairing(account, body, receivedAt, precisionMs = 1) {
        if (!this.running || !Number.isFinite(receivedAt) || !body || typeof body.id !== 'string' || !/^[\w-]{1,128}$/.test(body.id)) return;
        if (body.playerId != null && String(body.playerId) !== account.steamId) return;
        const latestTime = receivedAt + (precisionMs === 1000 ? 999 : 0);
        const candidate = this.pending.get(account.userId);
        const pending = candidate?.steamId === account.steamId && latestTime >= candidate.since && receivedAt <= candidate.until ? candidate : null;
        if (body.type === 'entity') {
            let accepted = false;
            for (const server of this.servers.values()) {
                if (server.relayServerId !== body.id || !await this.#canContribute(server, account)) continue;
                accepted = this.#acceptEntity(server.id, account, body, receivedAt, latestTime) || accepted;
            }
            if (!accepted && pending && this.pending.get(account.userId)?.id === pending.id
                && this.accounts.get(accountKey(account.userId))?.steamId === account.steamId && parseEntityId(body.entityId)) {
                const { type, id, entityId, entityName, entityType } = body;
                const updated = { ...pending, entities: [...pending.entities.slice(-255), { body: { type, id, entityId, entityName, entityType }, receivedAt, precisionMs }] };
                this.pending.set(account.userId, updated);
                this.store.set(`pending/${account.userId}`, updated);
            }
            return;
        }
        if (body.type !== 'server') return;
        const playerToken = Number(body.playerToken);
        if (String(body.playerId) !== account.steamId || !/^-?\d+$/.test(String(body.playerToken))
            || !Number.isInteger(playerToken) || playerToken < -2147483648 || playerToken > 2147483647) return;
        const existing = [...this.servers.values()].filter(server => server.relayServerId === body.id);
        const selected = pending?.trackerId && this.getTracker(pending.guildId, pending.channelId, pending.trackerId);
        if (pending?.trackerId && (!selected?.frozen || selected.relayServerId !== body.id)) return;
        if (!pending && !existing.some(server => server.members.some(member => member.userId === account.userId && member.steamId === account.steamId))) return;
        if (pending && !await this.hasAccess(pending.guildId, account.userId)) { this.#clearPending(account.userId); return; }
        const credentials = { relayServerId: body.id, steamId: account.steamId, playerToken, authToken: account.authToken };
        const proof = await this.inspect(credentials);
        const valid = () => this.running && this.accounts.get(accountKey(account.userId))?.steamId === account.steamId
            && this.accounts.get(accountKey(account.userId))?.authToken === account.authToken
            && (!pending || this.pending.get(account.userId)?.id === pending.id)
            && (!selected || this.getTracker(pending.guildId, pending.channelId, selected.id)?.frozen);
        if (!valid()) return;
        const incoming = memberIds(proof.teamInfo);
        if (incoming.length && !incoming.includes(account.steamId)) return;
        if (!incoming.length) incoming.push(account.steamId);
        for (const entry of existing) {
            if (this.#credentials(entry.id)?.players.some(player => player.userId === account.userId && player.steamId === account.steamId)) {
                this.#playerTeam(entry.id, proof.teamInfo, account.steamId, proof.info?.wipeTime);
            }
        }
        let server;
        for (const entry of this.servers.values()) {
            if (entry.relayServerId !== body.id) continue;
            const credentials = this.#credentials(entry.id);
            if (!credentials || !incoming.includes(credentials.followSteamId)) continue;
            if (credentials.followSteamId === account.steamId) { server = entry; break; }
            const peer = credentials.players.find(player => player.steamId === credentials.followSteamId);
            const other = await this.inspect({ ...peer, relayServerId: body.id });
            if (!valid()) return;
            if (this.#credentials(entry.id)?.followSteamId === peer.steamId && other.info?.wipeTime === proof.info?.wipeTime
                && memberIds(other.teamInfo).includes(account.steamId)
                && other.teamInfo?.leaderSteamId?.toString() === proof.teamInfo?.leaderSteamId?.toString()) { server = entry; break; }
        }
        const former = selected && this.servers.get(selected.serverId);
        const returning = former && former.wipeTime === proof.info?.wipeTime && former.teamMemberIds?.includes(account.steamId)
            && (selected.ownerId === account.userId || former.members.some(member => member.userId === account.userId && member.steamId === account.steamId));
        if (!server && returning && !this.#credentials(former.id)) server = former;
        const anchor = server && this.#credentials(server.id)?.followSteamId;
        const sameGroup = () => !server || (this.servers.has(server.id) && this.#credentials(server.id)?.followSteamId === anchor);
        if (!pending && !server) return;
        if (server && !pending && !await this.#canContribute(server, account)) return;
        if (pending && (!await this.hasAccess(pending.guildId, account.userId) || !valid())) return;
        if (server) {
            if (!this.servers.has(server.id)) return;
            server = this.servers.get(server.id);
        }
        const previous = server?.members.find(member => member.userId === account.userId && member.steamId === account.steamId);
        if (latestTime < (previous?.serverUpdatedAt ?? previous?.pairedAt ?? 0)) return;
        const host = typeof body.ip === 'string' && body.ip.includes(':') && !body.ip.startsWith('[') ? `[${body.ip}]` : body.ip;
        const address = parseGameAddress(body.gameAddress) ?? (host && body.gamePort ? parseGameAddress(`${host}:${body.gamePort}`) : null);
        const member = { userId: account.userId, steamId: account.steamId, playerToken, pairedAt: previous?.pairedAt ?? receivedAt,
            serverUpdatedAt: receivedAt, guildIds: [...new Set([...(previous?.guildIds ?? []), ...(pending ? [pending.guildId] : [])])] };
        let group = { id: shortId(), relayServerId: body.id, name: body.name || proof.info?.name || body.id, members: [], devices: [],
            commandPrefix: '!', connectAddress: address, mainTcId: null, removedDevices: {}, pairedAt: receivedAt, wipeTime: proof.info?.wipeTime,
            ...server, members: [...(server?.members ?? []).filter(entry => entry.userId !== member.userId), member],
            teamMemberIds: incoming.length ? incoming : [account.steamId], teamLeaderSteamId: proof.teamInfo?.leaderSteamId?.toString() ?? null };
        let tracker = selected ? { ...this.trackers.get(selected.id), serverId: group.id, followSteamId: account.steamId,
            ...(!returning && { deviceSettings: {} }) } : pending && this.#serverTrackers(group.id).find(entry =>
                entry.guildId === pending.guildId && entry.channelId === pending.channelId && entry.followSteamId !== null);
        if (pending && !tracker) {
            tracker = { id: shortId(), serverId: group.id, guildId: pending.guildId, channelId: pending.channelId,
                ownerId: account.userId, followSteamId: account.steamId, alertRoleIds: [], deviceSettings: group.mainTcId ? { [group.mainTcId]: { notifications: true } } : {} };
            const preview = { status: 'connecting', serverName: group.name, info: proof.info, team: proof.teamInfo?.members ?? [],
                devices: [], mainTc: null, connectAddress: group.connectAddress };
            const messageId = await this.ui.createTracker(tracker.guildId, tracker.channelId, preview);
            const allowed = await this.hasAccess(tracker.guildId, account.userId);
            if (!valid() || !sameGroup() || !allowed) {
                await this.ui.deleteTracker?.(tracker.guildId, tracker.channelId, messageId);
                return;
            }
            tracker.widgetMessageId = messageId;
        }
        if (!valid() || !sameGroup()) return;
        if (server) {
            const latest = this.servers.get(server.id);
            if (!latest) return;
            group = { ...latest, members: [...latest.members.filter(entry => entry.userId !== member.userId), member],
                teamMemberIds: group.teamMemberIds, teamLeaderSteamId: group.teamLeaderSteamId };
        }
        this.#saveServer(group, false);
        if (tracker) this.#saveTracker(tracker, false);
        if (former && former.id !== group.id) {
            if (this.#serverTrackers(former.id).length) this.#syncSession(former.id);
            else this.#forgetServer(former.id);
        }
        if (pending) this.#clearPending(account.userId);
        this.#syncSession(group.id);
        for (const queued of pending?.entities ?? []) if (queued.body.id === body.id) {
            this.#acceptEntity(group.id, account, queued.body, queued.receivedAt, queued.receivedAt + (queued.precisionMs === 1000 ? 999 : 0));
        }
    }

    #acceptEntity(serverId, account, body, receivedAt, latestTime) {
        const server = this.servers.get(serverId);
        const member = server?.members.find(entry => entry.userId === account.userId && entry.steamId === account.steamId);
        if (!member || latestTime < member.pairedAt || receivedAt < (server.wipeTime ?? 0) * 1000) return false;
        const id = parseEntityId(body.entityId);
        const kinds = { 'Smart Alarm': 'alarm', 'Smart Switch': 'switch', 'Storage Monitor': 'storage' };
        const kind = kinds[body.entityName] ?? Object.keys(ENTITY_TYPES).find(key => ENTITY_TYPES[key] === Number(body.entityType));
        if (!id || !Object.hasOwn(ENTITY_TYPES, kind) || receivedAt < (server.removedDevices?.[id] ?? 0)) return false;
        const existing = server.devices.find(device => device.id === id);
        const device = existing ? { ...existing, pairedAt: Math.max(receivedAt, existing.pairedAt ?? 0),
            pairedBy: [...new Set([...(existing.pairedBy ?? []), account.steamId])] }
            : { id, kind, name: body.entityName || kind, alias: '', action: kind === 'switch' ? 'toggle' : 'status',
                pairedBy: [account.steamId], pairedAt: receivedAt, ...(kind === 'storage' && { mainTcEligible: true }) };
        this.#saveServer({ ...server, devices: [...server.devices.filter(entry => entry.id !== id), device] });
        return true;
    }
    #saveServer(server, sync = true) {
        this.store.set(`server/${server.id}`, server);
        this.servers.set(server.id, server);
        if (sync) this.#syncSession(server.id);
    }

    #saveTracker(tracker, update = true) {
        this.store.set(`tracker/${tracker.id}`, tracker);
        this.trackers.set(tracker.id, tracker);
        if (update) this.#updateWidget(tracker.id);
    }

    #deviceView(tracker, device) {
        return { ...device, notifications: device.kind !== 'storage', ...tracker.deviceSettings?.[device.id] };
    }

    #serverTrackers(serverId) {
        return [...this.trackers.values()].filter(tracker => tracker.serverId === serverId);
    }

    #hasCredentials(member) {
        const account = this.accounts.get(accountKey(member.userId));
        return member.playerToken != null && account?.steamId === member.steamId && account.authToken && account.expiresAt * 1000 > Date.now();
    }

    #players(server, trackers) {
        return server.members.flatMap(member => {
            const account = this.accounts.get(accountKey(member.userId));
            if (!this.#hasCredentials(member)
                || !member.guildIds.some(guildId => this.access.get(`${guildId}/${member.userId}`)?.allowed
                    && trackers.some(tracker => tracker.guildId === guildId))) return [];
            return [{ userId: member.userId, steamId: member.steamId, playerToken: member.playerToken,
                authToken: account.authToken, expiresAt: account.expiresAt, pairedAt: member.pairedAt }];
        });
    }

    #followPlayer(tracker, server, players) {
        if (tracker.followSteamId === null) return;
        return players.find(player => player.userId === tracker.ownerId)
            ?? players.find(player => player.steamId === tracker.followSteamId)
            ?? players.find(player => server.teamMemberIds?.includes(player.steamId));
    }

    #playerTeam(serverId, team, steamId, wipeTime) {
        if (!team) {
            if (this.liveTeams.get(serverId)?.steamId === steamId) this.liveTeams.delete(serverId);
            return;
        }
        const server = this.servers.get(serverId);
        const anchor = this.#credentials(serverId)?.followSteamId;
        if (!anchor) return;
        const roster = memberIds(team);
        if (!roster.length) roster.push(steamId); // Rust reports no team for a solo player.
        if (!roster.includes(steamId)) return;
        const leader = team.leaderSteamId?.toString() ?? null;
        // Rejoin a shared session only when both players' live rosters agree.
        for (const [id, other] of this.liveTeams) {
            if (id === serverId || other.relayServerId !== server.relayServerId || !wipeTime || other.wipeTime !== wipeTime
                || Date.now() - other.at > 65_000 || other.leader !== leader || !other.roster.includes(steamId)
                || !roster.includes(other.steamId) || this.#credentials(id)?.followSteamId !== other.steamId) continue;
            this.#moveTeam(server, this.servers.get(id), roster, leader, wipeTime);
            return;
        }
        if (steamId !== anchor) {
            if (!roster.includes(anchor) && this.#serverTrackers(serverId).some(tracker => tracker.followSteamId === steamId)) {
                this.#moveTeam(server, null, roster, leader, wipeTime);
            }
            return;
        }
        this.liveTeams.set(serverId, { relayServerId: server.relayServerId, steamId, roster, leader, wipeTime, at: Date.now() });
        if (JSON.stringify(server.teamMemberIds) !== JSON.stringify(roster) || server.teamLeaderSteamId !== leader) {
            this.#saveServer({ ...server, teamMemberIds: roster, teamLeaderSteamId: leader });
        }
    }

    #moveTeam(from, destination, roster, leader, wipeTime) {
        const ids = new Set(roster);
        const trackers = this.#serverTrackers(from.id).filter(tracker => ids.has(tracker.followSteamId));
        const members = from.members.filter(member => ids.has(member.steamId));
        if (!members.length || (!trackers.length && !destination)) return;
        const to = destination ?? { ...from, id: shortId(), members: [], devices: [], mainTcId: null };
        const combined = new Map(to.members.map(member => [member.userId, member]));
        const movingPlayers = new Set(members.map(member => member.steamId));
        for (const member of members) {
            const old = combined.get(member.userId);
            combined.set(member.userId, old ? { ...(old.serverUpdatedAt > member.serverUpdatedAt ? old : member),
                guildIds: [...new Set([...old.guildIds, ...member.guildIds])] } : member);
        }
        const devices = new Map(to.devices.map(device => [device.id, device]));
        const commands = usedCommands(to.devices, to.commandAliases);
        const remainingDevices = [];
        for (const device of from.devices) {
            const moved = device.pairedBy?.filter(id => movingPlayers.has(id)) ?? [];
            const stayed = device.pairedBy?.filter(id => !movingPlayers.has(id)) ?? [];
            if (moved.length) {
                const existing = devices.get(device.id);
                const aliases = existing ? [] : commandAliases(device.alias).filter(alias => !commands.has(alias));
                for (const alias of aliases) commands.add(alias);
                devices.set(device.id, { ...(existing ?? { ...device, alias: aliases.join(', ') }),
                    pairedBy: [...new Set([...(existing?.pairedBy ?? []), ...moved])] });
            }
            if (!moved.length || stayed.length) remainingDevices.push(moved.length ? { ...device, pairedBy: stayed } : device);
        }
        const mainTcId = to.mainTcId ?? (devices.has(from.mainTcId) ? from.mainTcId : null);
        const removedDevices = { ...to.removedDevices };
        for (const [id, time] of Object.entries(from.removedDevices ?? {})) removedDevices[id] = Math.max(removedDevices[id] ?? 0, time);
        this.#saveServer({ ...to, members: [...combined.values()], devices: [...devices.values()], mainTcId, removedDevices,
            teamMemberIds: roster, teamLeaderSteamId: leader, wipeTime }, false);
        for (const tracker of trackers) this.#saveTracker({ ...tracker, serverId: to.id }, false);
        if (this.#serverTrackers(from.id).length) {
            this.#saveServer({ ...from, members: from.members.filter(member => !ids.has(member.steamId)), devices: remainingDevices,
                mainTcId: remainingDevices.some(d => d.id === from.mainTcId) ? from.mainTcId : null,
                teamMemberIds: (from.teamMemberIds ?? []).filter(id => !ids.has(id)) }, false);
            this.#syncSession(from.id);
        } else {
            const timers = this.store.get(`shared/${from.id}/timers`);
            if (destination && timers?.length) {
                const key = `shared/${to.id}/timers`;
                const merged = new Map((this.store.get(key) ?? []).map(timer => [timer.id, timer]));
                for (const timer of timers) merged.set(timer.id, { ...timer, sessionId: to.id });
                this.store.set(key, [...merged.values()]);
            }
            this.#forgetServer(from.id);
        }
        this.#syncSession(to.id);
    }

    #credentials(serverId) {
        const server = this.servers.get(serverId);
        if (!server) return null;
        const trackers = this.#serverTrackers(serverId);
        const players = this.#players(server, trackers);
        const followed = trackers.map(tracker => this.#followPlayer(tracker, server, players)).find(Boolean);
        if (!followed) return null;
        return { ...server, players, followSteamId: followed.steamId,
            devices: teamDevices(server).map(device => ({ ...device, notifications: trackers.some(tracker => this.#deviceView(tracker, device).notifications) })) };
    }

    #syncSession(serverId) {
        if (!this.running) return;
        const server = this.servers.get(serverId);
        if (!server) return;
        const trackers = this.#serverTrackers(serverId);
        const players = this.#players(server, trackers);
        for (const tracker of trackers) {
            const follow = this.#followPlayer(tracker, server, players);
            // A pending Discord role lookup must not permanently freeze a valid pairing.
            if (!follow && this.#followPlayer(tracker, server, server.members.filter(member => this.#hasCredentials(member)))) continue;
            if (tracker.followSteamId !== (follow?.steamId ?? null)) this.#saveTracker({ ...tracker, followSteamId: follow?.steamId ?? null }, false);
        }
        if (!this.#credentials(serverId)) {
            this.sessions.get(serverId)?.stop();
            this.sessions.delete(serverId);
            this.liveTeams.delete(serverId);
        } else if (this.sessions.has(serverId)) this.sessions.get(serverId).refresh();
        else {
            const session = this.createSession({
                sessionId: serverId, settings: this.settings, store: this.store,
                recentCommands: this.recentCommands, getCredentials: () => this.#credentials(serverId),
                notify: (message, options) => this.#notify(serverId, message, options),
                onUpdate: () => this.#updateServerWidgets(serverId),
                onStorageType: (id, isCupboard) => this.#storageType(serverId, id, isCupboard),
                onStorageMissing: id => this.#storageMissing(serverId, id),
                onTeam: (team, steamId, wipeTime) => this.#playerTeam(serverId, team, steamId, wipeTime),
                onInvalidPlayer: (player, code) => {
                    const current = this.servers.get(serverId);
                    const account = this.accounts.get(accountKey(player.userId));
                    if (!current || account?.authToken !== player.authToken) return;
                    if (code === 'login_required') return this.#endLogin(accountKey(player.userId), account);
                    const members = current.members.map(member => member.userId === player.userId && member.playerToken === player.playerToken
                        ? { ...member, playerToken: null } : member);
                    this.#saveServer({ ...current, members });
                },
                onWipe: wipeTime => {
                    const current = this.servers.get(serverId);
                    if (!current || current.wipeTime === wipeTime) return;
                    const devices = current.wipeTime ? current.devices.filter(device => device.pairedAt >= wipeTime * 1000) : current.devices;
                    const mainTcId = devices.some(device => device.id === current.mainTcId) ? current.mainTcId : null;
                    const removedDevices = Object.fromEntries(Object.entries(current.removedDevices ?? {}).filter(([, time]) => time >= wipeTime * 1000));
                    this.#saveServer({ ...current, devices, mainTcId, wipeTime, removedDevices });
                },
            });
            this.sessions.set(serverId, session);
            session.start();
        }
        this.#ensureSubscriptions();
        this.#updateServerWidgets(serverId);
    }

    #ensureSubscriptions() {
        if (!this.running) return;
        const wanted = new Map();
        for (const server of this.servers.values()) for (const player of this.#credentials(server.id)?.players ?? []) {
            const key = `${accountKey(player.userId)}/${server.relayServerId}`;
            wanted.set(key, { account: this.accounts.get(accountKey(player.userId)), serverId: server.relayServerId });
        }
        for (const [key, previous] of this.subscriptions) if (!wanted.has(key)) {
            previous.controller.abort();
            this.subscriptions.delete(key);
        }
        for (const [key, { account, serverId }] of wanted) {
            const previous = this.subscriptions.get(key);
            if (previous?.authToken === account.authToken && (previous.pending || previous.ready || Date.now() < previous.retryAt)) continue;
            previous?.controller.abort();
            const job = { authToken: account.authToken, controller: new AbortController(), pending: true };
            this.subscriptions.set(key, job);
            void Promise.resolve().then(() => {
                job.controller.signal.throwIfAborted();
                return this.subscribe(account, serverId, { signal: job.controller.signal });
            }).then(() => { job.ready = true; }).catch(error => {
                job.retryAt = Date.now() + Math.max(60_000, Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0);
                if (this.running && !job.controller.signal.aborted) console.warn('[Rust+] Could not subscribe to server push alerts. Retrying shortly.');
            }).finally(() => { job.pending = false; });
        }
    }

    async #notify(serverId, message, options = {}) {
        const trackers = [...this.trackers.values()].filter(tracker => tracker.serverId === serverId);
        const results = await Promise.allSettled(trackers.map(async tracker => {
            const current = this.trackers.get(tracker.id);
            const server = this.servers.get(serverId);
            const binding = current && this.getTracker(current.guildId, current.channelId, current.id);
            if (!binding || binding.frozen || binding.waitingForTeam || !server) return;
            const device = options.deviceId && server.devices.find(entry => entry.id === options.deviceId);
            if (options.deviceId && (!device || !this.#deviceView(current, device).notifications)) return;
            const key = `deliveries/${tracker.id}`;
            if (options.eventId && this.store.get(key)?.includes(options.eventId)) return;
            await this.ui.notify(tracker.guildId, tracker.channelId, message, { ...options, trackerId: tracker.id });
            if (options.eventId && this.trackers.get(tracker.id)?.widgetMessageId === tracker.widgetMessageId) {
                this.store.set(key, [...(this.store.get(key) ?? []).slice(-255), options.eventId]);
            }
        }));
        if (results.some(result => result.status === 'rejected')) throw new RustPlusError('discord', 'Could not deliver every Rust+ tracker alert.');
    }

    listTrackers(guildId, channelId) {
        return [...this.trackers.values()].filter(tracker => tracker.guildId === guildId && tracker.channelId === channelId)
            .map(tracker => this.getTracker(guildId, channelId, tracker.id));
    }

    getTracker(guildId, channelId, trackerId) {
        const tracker = this.trackers.get(trackerId);
        if (tracker?.guildId !== guildId || tracker.channelId !== channelId) return null;
        const server = this.servers.get(tracker.serverId);
        if (!server) return null;
        const followed = this.#followPlayer(tracker, server, this.#players(server, this.#serverTrackers(server.id)));
        const waitingForTeam = Boolean(followed && server.teamMemberIds?.length && !server.teamMemberIds.includes(followed.steamId));
        return { ...tracker, frozen: !followed, waitingForTeam, name: server.name, serverName: server.name, relayServerId: server.relayServerId,
            commandPrefix: server.commandPrefix, commandAliases: server.commandAliases, connectAddress: server.connectAddress, mainTcId: server.mainTcId,
            wipeTime: server.wipeTime, pairedAt: server.pairedAt,
            members: server.members.map(({ userId, steamId }) => ({ userId, steamId })),
            devices: followed && !waitingForTeam ? teamDevices(server).map(device => this.#deviceView(tracker, device)) : [] };
    }

    getSnapshot(guildId, channelId, trackerId) {
        const tracker = this.getTracker(guildId, channelId, trackerId);
        if (!tracker) return null;
        if (tracker.frozen || tracker.waitingForTeam) return { status: tracker.frozen ? 'frozen' : 'checking_team',
            serverName: tracker.name, trackerId: tracker.id, devices: [], team: [], mainTc: null };
        const snapshot = this.sessions.get(tracker.serverId)?.snapshot();
        if (!snapshot) return { status: 'login_required', serverName: tracker.name, devices: tracker.devices, team: [], mainTc: null };
        const settings = new Map(tracker.devices.map(device => [device.id, device]));
        const devices = snapshot.devices.filter(device => settings.has(device.id)).map(device => ({ ...device, ...settings.get(device.id) }));
        const paired = tracker.members.filter(member => this.accounts.get(accountKey(member.userId))?.steamId === member.steamId);
        const team = this.teamRoles.decorate(snapshot.team, this.client.guilds.cache.get(guildId), tracker.teamRoles, paired);
        return { ...snapshot, team, teamRoles: tracker.teamRoles, devices, mainTc: devices.find(device => device.id === tracker.mainTcId) ?? null };
    }

    #updateServerWidgets(serverId) {
        for (const tracker of this.trackers.values()) if (tracker.serverId === serverId) this.#updateWidget(tracker.id);
    }

    #updateRoleWidgets(guildId, roleChanged = () => true) {
        for (const tracker of this.trackers.values()) {
            if (tracker.guildId === guildId && tracker.teamRoles?.groups.some(group => group.roleIds.some(roleChanged))) this.#updateWidget(tracker.id);
        }
    }

    #updateWidget(trackerId) {
        if (!this.running) return;
        const previous = this.widgets.get(trackerId);
        if (previous) { previous.dirty = true; return; }
        const job = {};
        this.widgets.set(trackerId, job);
        job.timer = setTimeout(async () => {
            const tracker = this.trackers.get(trackerId);
            job.dirty = false;
            try {
                if (!tracker?.widgetMessageId) return;
                const snapshot = this.getSnapshot(tracker.guildId, tracker.channelId, trackerId);
                const exists = await this.ui.updateWidget(tracker.guildId, tracker.channelId, tracker.widgetMessageId, snapshot);
                if (exists === false && this.trackers.get(trackerId)?.widgetMessageId === tracker.widgetMessageId) {
                    this.removeWidget(tracker.guildId, tracker.channelId, tracker.widgetMessageId);
                }
            } catch { console.warn('[Rust+] Could not edit the Discord status widget.'); }
            finally {
                if (this.widgets.get(trackerId) === job) {
                    this.widgets.delete(trackerId);
                    if (job.dirty) this.#updateWidget(trackerId);
                }
            }
        }, 250);
    }

    #tracker(guildId, channelId, trackerId) {
        const tracker = this.trackers.get(trackerId);
        const server = tracker && this.servers.get(tracker.serverId);
        if (tracker?.guildId !== guildId || tracker.channelId !== channelId || !server) fail('Choose a server tracker in this channel.');
        const binding = this.getTracker(guildId, channelId, trackerId);
        if (binding.frozen || binding.waitingForTeam) fail('Wait for a paired player or reconnect this tracker with /rust pair.');
        return { tracker, server };
    }

    #device(guildId, channelId, trackerId, id) {
        const { tracker, server } = this.#tracker(guildId, channelId, trackerId);
        const device = teamDevices(server).find(entry => entry.id === id);
        if (!device) fail('Choose a device paired to this server.');
        return { tracker, server, device };
    }

    editTracker(guildId, channelId, trackerId, changes) {
        const { tracker, server } = this.#tracker(guildId, channelId, trackerId);
        const updated = { ...server };
        if (changes.commandAliases !== undefined) updated.commandAliases = parseBuiltinAliases(changes.commandAliases, server.devices);
        if (changes.commandPrefix !== undefined) {
            const value = changes.commandPrefix;
            if (typeof value !== 'string' || !value || value.length > 16 || /\s/u.test(value)) fail('Choose a command prefix of 1 to 16 characters without spaces.');
            updated.commandPrefix = value;
        }
        if (changes.connectAddress !== undefined) {
            const value = changes.connectAddress;
            const address = value?.trim() ? parseGameAddress(value) : null;
            if (value?.trim() && !address) fail('Enter the game address and port, for example play.example.com:28015.');
            updated.connectAddress = address;
        }
        if (changes.alertRoleIds !== undefined) {
            const alertRoleIds = validateAlertRoleIds(changes.alertRoleIds);
            if (alertRoleIds.includes(guildId)) fail('Choose specific roles instead of @everyone.');
            this.#saveTracker({ ...tracker, alertRoleIds });
        }
        this.#saveServer(updated);
    }

    setTeamRoles(guildId, channelId, trackerId, settings, expectedKey) {
        const { tracker } = this.#tracker(guildId, channelId, trackerId);
        requireTeamRoleKey(tracker.teamRoles, expectedKey);
        this.#saveTracker({ ...tracker, teamRoles: validateTeamRoles(settings, guildId) });
    }

    #unmute(serverId, deviceId, trackerId) {
        for (const tracker of this.trackers.values()) if (tracker.serverId === serverId && (!trackerId || tracker.id === trackerId)) {
            this.#saveTracker({ ...tracker, deviceSettings: { ...tracker.deviceSettings,
                [deviceId]: { ...tracker.deviceSettings?.[deviceId], notifications: true } } });
        }
    }

    #storageType(serverId, id, isCupboard) {
        const server = this.servers.get(serverId);
        const device = server?.devices.find(entry => entry.id === id && entry.kind === 'storage');
        if (!device) return;
        const eligible = device.mainTcEligible !== false;
        const select = isCupboard && eligible && !server.mainTcId;
        if (device.isCupboard === isCupboard && !(isCupboard && eligible)) return;
        const updated = { ...device, isCupboard, ...(isCupboard && { mainTcEligible: false }) };
        if (select) this.#unmute(serverId, id);
        this.#saveServer({ ...server, devices: server.devices.map(entry => entry.id === id ? updated : entry), mainTcId: select ? id : server.mainTcId });
    }

    #storageMissing(serverId, id) {
        const server = this.servers.get(serverId);
        if (server?.mainTcId !== id) return;
        this.#saveServer({ ...server, mainTcId: null, devices: server.devices.map(device => device.kind === 'storage'
            ? { ...device, mainTcEligible: false, ...(device.id === id && { isCupboard: true }) } : device) });
    }

    selectTc(guildId, channelId, trackerId, id) {
        const { server, device } = this.#device(guildId, channelId, trackerId, id);
        if (device.kind !== 'storage' || (!device.isCupboard && server.mainTcId !== id)) fail('Select a Storage Monitor confirmed to be attached to a Tool Cupboard.');
        this.#unmute(server.id, id, trackerId);
        this.#saveServer({ ...server, mainTcId: id,
            devices: server.devices.map(entry => entry.id === id ? { ...entry, mainTcEligible: false } : entry) });
    }

    editDevice(guildId, channelId, trackerId, id, changes) {
        const { tracker, server, device } = this.#device(guildId, channelId, trackerId, id);
        const updated = updateRustPlusDevice(this.#deviceView(tracker, device), changes, server.devices, server.commandAliases);
        if (updated.alertRoleIds?.includes(guildId)) fail('Choose specific roles instead of @everyone.');
        const { notifications, alertRoleIds, ...shared } = updated;
        if (changes.notifications !== undefined || changes.alertRoleIds !== undefined) this.#saveTracker({ ...tracker,
            deviceSettings: { ...tracker.deviceSettings, [id]: { notifications, ...(alertRoleIds !== undefined && { alertRoleIds }) } } });
        this.#saveServer({ ...server, devices: server.devices.map(entry => entry.id === id ? shared : entry) });
    }

    #controlCurrent(tracker, server, session, userId) {
        const current = this.getTracker(tracker.guildId, tracker.channelId, tracker.id);
        return this.running && this.sessions.get(server.id) === session && current?.serverId === server.id
            && current.widgetMessageId === tracker.widgetMessageId && current.wipeTime === server.wipeTime && !current.frozen && !current.waitingForTeam
            && (!userId || this.access.get(`${tracker.guildId}/${userId}`)?.allowed);
    }

    async transferLeadership(guildId, channelId, trackerId, userId, target) {
        const { tracker, server } = this.#tracker(guildId, channelId, trackerId);
        const session = this.sessions.get(server.id);
        if (!await this.hasAccess(guildId, userId)) fail('You do not have access to Rust+ in this Discord server.');
        if (!session || !this.#controlCurrent(tracker, server, session, userId)) fail('Wait for this tracker to reconnect.');
        await session.transferLeadership(target, () => this.#controlCurrent(tracker, server, session, userId));
    }

    async setSwitch(guildId, channelId, trackerId, id, enabled, userId) {
        const { tracker, server, device } = this.#device(guildId, channelId, trackerId, id);
        const session = this.sessions.get(server.id);
        if (device.kind !== 'switch' || typeof enabled !== 'boolean') fail('Choose a paired Smart Switch and turn it on or off.');
        if (userId && !await this.hasAccess(guildId, userId)) fail('You do not have access to Rust+ in this Discord server.');
        if (!session) fail('Wait for the Rust server to connect before controlling devices.');
        const isCurrent = () => this.#controlCurrent(tracker, server, session, userId);
        const actual = await session.setSwitch(id, enabled, userId, isCurrent);
        const current = this.trackers.get(trackerId);
        if (this.sessions.get(server.id) !== session || current?.serverId !== server.id || current.widgetMessageId !== tracker.widgetMessageId
            || this.servers.get(server.id)?.wipeTime !== server.wipeTime) fail('The server tracker changed. Open /rust devices again.');
        this.#updateServerWidgets(server.id);
        return actual;
    }

    removeDevice(guildId, channelId, trackerId, id) {
        const { server } = this.#device(guildId, channelId, trackerId, id);
        this.#removeDevices(server, new Set([id]));
    }

    #removeDevices(server, ids) {
        const removedDevices = { ...server.removedDevices };
        for (const id of ids) removedDevices[id] = Date.now();
        const removedMain = ids.has(server.mainTcId);
        const devices = server.devices.filter(device => !ids.has(device.id)).map(device => removedMain && device.kind === 'storage'
            ? { ...device, mainTcEligible: false } : device);
        this.#saveServer({ ...server, removedDevices, devices, mainTcId: removedMain ? null : server.mainTcId });
    }

    async pruneDevices(guildId, channelId, trackerId, userId) {
        const { tracker, server } = this.#tracker(guildId, channelId, trackerId);
        const session = this.sessions.get(server.id);
        if (!session) fail('Connect to the paired server before checking devices.');
        const missing = new Set(await session.unresponsiveDeviceIds());
        if (userId && !await this.hasAccess(guildId, userId)) fail('You do not have access to Rust+ in this Discord server.');
        const current = this.servers.get(server.id);
        if (this.sessions.get(server.id) !== session || this.trackers.get(trackerId)?.widgetMessageId !== tracker.widgetMessageId
            || !current || server.wipeTime !== current.wipeTime) fail('The server tracker changed. Run the device check again.');
        const paired = new Map(server.devices.map(device => [device.id, device.pairedAt]));
        const ids = new Set(current.devices.filter(device => missing.has(device.id) && paired.has(device.id) && paired.get(device.id) === device.pairedAt)
            .map(device => device.id));
        if (ids.size) this.#removeDevices(current, ids);
        else this.#updateServerWidgets(server.id);
        return ids.size;
    }
}
