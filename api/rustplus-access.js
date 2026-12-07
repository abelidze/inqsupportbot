import discord from 'discord.js';

export function isRustAdmin(permissions) {
    try {
        return new discord.PermissionsBitField(permissions ?? 0n).has(discord.PermissionFlagsBits.Administrator);
    } catch {
        return false;
    }
}

export function hasRustAccess(permissions, roles, allowedRoleIds = []) {
    if (isRustAdmin(permissions)) return true;
    const assigned = roles?.cache ?? roles;
    return allowedRoleIds.some(id => Array.isArray(assigned) ? assigned.includes(id) : assigned?.has?.(id) === true);
}
