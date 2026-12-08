const PROFILE_CACHE_MS = 30_000;
const MEMBER_RETRY_MS = 5 * 60_000;
const MEMBER_BATCH_SIZE = 100;

function indexLink(index, steamId, discordId) {
    if (!steamId || !discordId) return;
    // A Steam profile can be claimed by several Discord users in tickets.
    if (!index.has(steamId)) index.set(steamId, discordId);
    else if (index.get(steamId) !== discordId) index.set(steamId, null);
}

export class RustPlusTeamRoles {
    constructor(profiles, onMembersLoaded) {
        this.profiles = profiles;
        this.onMembersLoaded = onMembersLoaded;
        this.ticketLinks = new Map();
        this.readProfilesAfter = 0;
        this.memberChecks = new WeakMap();
    }

    decorate(team, guild, settings, pairedAccounts) {
        if (!team.length) return team;
        const now = Date.now();
        // Enmap.values() reads the entire table. Share one index across all trackers.
        if (this.profiles && now >= this.readProfilesAfter) {
            this.ticketLinks.clear();
            for (const profile of this.profiles.values()) indexLink(this.ticketLinks, profile.steamId, profile.discordId);
            this.readProfilesAfter = now + PROFILE_CACHE_MS;
        }
        const paired = new Map();
        for (const member of pairedAccounts) indexLink(paired, member.steamId, member.userId);
        const groups = guild?.available
            ? (settings?.groups ?? []).filter(group => group.roleIds.some(id => guild.roles.cache.has(id)))
            : [];
        const missing = new Set();
        const roster = team.map(player => {
            const discordId = paired.has(player.steamId) ? paired.get(player.steamId) : this.ticketLinks.get(player.steamId);
            if (!discordId) return player;
            const linked = { ...player, discordId };
            if (!groups.length) return linked;
            const member = guild.members.cache.get(discordId);
            if (!member || member.partial) {
                const lastCheck = this.memberChecks.get(guild)?.get(discordId);
                if (lastCheck?.absent && lastCheck.until > now) return { ...linked, roleMismatch: true };
                missing.add(discordId);
                return linked;
            }
            const roles = member.roles.cache;
            for (const group of groups) {
                if (!group.roleIds.some(id => roles.has(id))) continue;
                linked.roleGroup ??= group;
                if (!player.online) break;
                if (group.separate) {
                    linked.sectionGroup = group;
                    break;
                }
            }
            if (!linked.roleGroup) linked.roleMismatch = true;
            return linked;
        });
        if (missing.size) this.#fetchMissing(guild, missing, now);
        return roster;
    }

    #fetchMissing(guild, ids, now) {
        let checks = this.memberChecks.get(guild);
        if (!checks) this.memberChecks.set(guild, checks = new Map());
        for (const [id, check] of checks) if (check.until <= now) checks.delete(id);
        const missing = [...ids].filter(id => !checks.has(id));
        for (let i = 0; i < missing.length; i += MEMBER_BATCH_SIZE) {
            const batch = missing.slice(i, i + MEMBER_BATCH_SIZE);
            const until = now + MEMBER_RETRY_MS;
            for (const id of batch) checks.set(id, { until, absent: false });
            // An array requests a gateway member chunk, even when it contains only one ID.
            guild.members.fetch({ user: batch, time: 10_000 }).then(members => {
                // A successful ID-specific response omits users who are not in this guild.
                for (const id of batch) if (!members.has(id)) checks.set(id, { until, absent: true });
                this.onMembersLoaded(guild.id);
            }).catch(() => {});
        }
    }
}
