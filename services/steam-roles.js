import { isSteamUserId, SteamLookupError, SteamTicketError } from '../api/steam.js';

// User locks protect global links across guilds. Ticket locks serialize panel edits
// with the final Discord role write, after the Steam lookup has finished.
async function inOrder(locks, key, work) {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    locks.set(key, next);
    try {
        return await next;
    } finally {
        if (locks.get(key) === next) locks.delete(key);
    }
}

export function checkTicketRole(guild, role) {
    if (!guild.members.me || !role || role.id === guild.id || !role.editable) {
        throw new SteamTicketError('Choose an assignable role below the bot’s highest role and give the bot Manage Roles.');
    }
}

function guildSource(profile, guildId) {
    return profile.guilds[guildId] ??= { manual: false, tickets: {}, grantedRoles: [] };
}

function unusedRoles(source) {
    const active = new Set(Object.values(source.tickets));
    return source.grantedRoles.filter(id => !active.has(id));
}

export class SteamRoles {
    constructor({ profiles, tickets, steam, now = Date.now }) {
        this.profiles = profiles;
        this.tickets = tickets;
        this.steam = steam;
        this.now = now;
        this.users = new Map();
        this.panels = new Map();
        this.cooldowns = new Map();
        this.joining = new Set();
    }

    ticket(guildId, id, channelId) {
        const ticket = this.tickets.get(id);
        if (!ticket || ticket.closed || ticket.guildId !== guildId || (channelId && ticket.channelId !== channelId)) {
            throw new SteamTicketError('This ticket is closed or unavailable.');
        }
        return ticket;
    }

    guildProfiles(guildId) {
        return [...this.profiles.values()].filter(profile => profile.guilds[guildId]);
    }

    async edit(ticket, revision, publish) {
        await inOrder(this.panels, ticket.id, async () => {
            if (this.ticket(ticket.guildId, ticket.id).revision !== revision) {
                throw new SteamTicketError('This panel has changed. Run /steam ticket and select it to edit again.');
            }
            await publish();
            this.ticket(ticket.guildId, ticket.id);
            this.tickets.set(ticket.id, { ...ticket, revision: revision + 1 });
        });
    }

    async close(id) {
        const panel = this.tickets.get(id);
        if (panel && !panel.closed) this.tickets.set(id, { ...panel, closed: true });
    }

    // A modal can outlive the message, including a deletion while the bot was offline.
    async #checkFormMessage(guild, ticket) {
        try {
            const channel = await guild.channels.fetch(ticket.channelId);
            await channel.messages.fetch({ message: ticket.id, force: true });
        } catch (error) {
            if (![10003, 10008].includes(error.code)) throw error;
            await this.close(ticket.id);
            throw new SteamTicketError('This ticket panel was deleted.');
        }
    }

    checkCooldown(userId) {
        const now = this.now();
        for (const [id, until] of this.cooldowns) {
            if (until > now) break;
            this.cooldowns.delete(id);
        }
        if (this.joining.has(userId)) throw new SteamTicketError('Your Steam check is already in progress.');
        const remaining = (this.cooldowns.get(userId) ?? 0) - now;
        if (remaining > 0) throw new SteamTicketError(`Try again in ${Math.ceil(remaining / 1000)} seconds.`);
    }

    async #verify(profile, profileIsFresh = false) {
        if (!isSteamUserId(profile.steamId)) throw new SteamTicketError('Enter a valid Steam64ID.');
        let status;
        let reviewReason = 'Steam reported a game ban without conclusive Rust details';
        try {
            status = await this.steam.banStatus(profile.steamId);
        } catch (error) {
            reviewReason = error instanceof SteamLookupError ? error.reason : 'Steam ban lookup failed';
        }
        if (status === 'banned') throw new SteamTicketError('Steam reports a Rust game ban for this account.');
        if (status === 'clear') return null;
        // First-time applicants already resolved the live profile during this join.
        if (!profileIsFresh) {
            const current = await this.steam.profile(profile.steamId);
            if (current.steamId !== profile.steamId) throw new SteamTicketError('Steam could not confirm the linked player.');
        }
        return { steamId: profile.steamId, reason: reviewReason };
    }

    async join(guild, id, userId, input) {
        this.checkCooldown(userId);
        this.cooldowns.set(userId, this.now() + 60_000);
        this.joining.add(userId);
        try {
            await inOrder(this.users, userId, async () => {
                const ticket = this.ticket(guild.id, id);
                if (input !== undefined) await this.#checkFormMessage(guild, ticket);
                const saved = this.profiles.get(userId);
                const profile = saved ?? { ...await this.steam.profile(input), discordId: userId, guilds: {} };
                const review = await this.#verify(profile, !saved);
                await inOrder(this.panels, id, () => this.#assign(guild, this.ticket(guild.id, id), profile, review));
            });
        } finally {
            this.joining.delete(userId);
        }
    }

    async #assign(guild, ticket, profile, review) {
        const role = await guild.roles.fetch(ticket.roleId, { force: true });
        checkTicketRole(guild, role);
        const member = await guild.members.fetch({ user: profile.discordId, force: true });
        this.ticket(guild.id, ticket.id);
        const source = guildSource(profile, guild.id);
        if (!member.roles.cache.has(role.id)) {
            await member.roles.add(role.id, 'Steam ticket enrollment');
            if (!source.grantedRoles.includes(role.id)) source.grantedRoles.push(role.id);
        }
        // The membership records the role actually received. A failed replacement
        // keeps the old membership, and a failed removal stays in grantedRoles.
        source.tickets[ticket.id] = role.id;
        if (review) source.banReview = review;
        else delete source.banReview;
        this.profiles.set(profile.discordId, profile);
        await this.#releaseUnused(member, profile, source);
    }

    async #releaseUnused(member, profile, source) {
        for (const roleId of unusedRoles(source)) {
            if (member.roles.cache.has(roleId)) await member.roles.remove(roleId, 'Steam ticket withdrawal or role change');
            source.grantedRoles = source.grantedRoles.filter(id => id !== roleId);
            this.profiles.set(profile.discordId, profile);
        }
    }

    async leave(guild, id, userId) {
        return inOrder(this.users, userId, () => inOrder(this.panels, id, async () => {
            this.ticket(guild.id, id);
            const profile = this.profiles.get(userId);
            const source = profile?.guilds[guild.id];
            if (!source || !(id in source.tickets)) return;
            const member = await guild.members.fetch({ user: userId, force: true });
            source.tickets[id] = null;
            this.profiles.set(userId, profile);
            await this.#releaseUnused(member, profile, source);
        }));
    }

    async migrate(guild, id) {
        let pending = 0;
        for (const { discordId, guilds } of this.guildProfiles(guild.id)) {
            if (!guilds[guild.id].tickets[id]) continue;
            try {
                await inOrder(this.users, discordId, async () => {
                    const profile = this.profiles.get(discordId);
                    const source = profile?.guilds[guild.id];
                    const previous = source?.tickets[id];
                    if (!previous) return;
                    const ticket = this.ticket(guild.id, id);
                    if (previous === ticket.roleId && !unusedRoles(source).length) return;
                    const review = await this.#verify(profile);
                    await inOrder(this.panels, id, () => {
                        if (this.ticket(guild.id, id).revision === ticket.revision) return this.#assign(guild, ticket, profile, review);
                    });
                });
            } catch {
                pending++;
            }
        }
        return pending;
    }

    async add(guildId, userId, input, authorize) {
        return inOrder(this.users, userId, async () => {
            const identity = await this.steam.profile(input);
            authorize();
            const profile = { ...this.profiles.get(userId), ...identity, discordId: userId };
            profile.guilds ??= {};
            guildSource(profile, guildId).manual = true;
            this.profiles.set(userId, profile);
        });
    }

    async forget(guildId, userId, authorize) {
        return inOrder(this.users, userId, () => {
            authorize();
            const profile = this.profiles.get(userId);
            if (!profile?.guilds[guildId]) return false;
            delete profile.guilds[guildId];
            if (Object.keys(profile.guilds).length) this.profiles.set(userId, profile);
            else this.profiles.delete(userId);
            return true;
        });
    }

    async memberLeft(guildId, userId) {
        return inOrder(this.users, userId, () => {
            const profile = this.profiles.get(userId);
            const source = profile?.guilds[guildId];
            if (!source) return;
            for (const id of Object.keys(source.tickets)) source.tickets[id] = null;
            source.grantedRoles = [];
            this.profiles.set(userId, profile);
        });
    }
}
