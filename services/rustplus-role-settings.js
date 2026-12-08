import discord from 'discord.js';
import * as emojiCategories from 'discord-emoji';
import { createHash } from 'node:crypto';
import { RustPlusError } from '../api/rustplus.js';

export const defaultTeamRoles = { groups: [], warningEmoji: '⚠️' };
const maxGroups = 25; // Discord's group selector shows one option per group.
const unicodeEmoji = /^\p{RGI_Emoji}$/v;
const customEmoji = /^<a?:[A-Za-z0-9_]{2,32}:[1-9]\d{16,19}>$/;
const shortcodes = Object.assign(Object.create(null), ...Object.values(emojiCategories));
const knownEmoji = new Set(Object.values(shortcodes));
const maxEmojiLength = 100;
const fail = message => { throw new RustPlusError('roles', message); };

export function teamRoleKey(settings = defaultTeamRoles) {
    return createHash('sha256').update(JSON.stringify(settings)).digest('hex').slice(0, 12);
}

export function requireTeamRoleKey(settings, key) {
    if (teamRoleKey(settings) !== key) fail('Team role groups changed. Open /rust edit again.');
}

function parseEmoji(value, optional = false) {
    if (optional && value === '') return '';
    if (typeof value === 'string' && value.length <= maxEmojiLength) {
        const name = /^:([\w+-]+):$/.exec(value)?.[1];
        if (name) value = shortcodes[name.toLowerCase()] ?? value;
        if (knownEmoji.has(value) || customEmoji.test(value) || unicodeEmoji.test(value) || unicodeEmoji.test(value + '\uFE0F')) return value;
    }
    fail('Enter one emoji, such as 🤡, :clown: or <:scout:123456789012345678>.');
}

export function validateTeamRoles({ groups, warningEmoji }, guildId) {
    if (!Array.isArray(groups) || groups.length > maxGroups) fail('A tracker can have up to 25 team role groups.');
    const validated = groups.map(({ name, roleIds, emoji, separate }) => {
        if (!name?.trim() || name.length > 40 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) fail('Enter a group name of 1 to 40 characters on one line.');
        if (!Array.isArray(roleIds) || !roleIds.length || roleIds.length > 25 ||
            roleIds.some(id => typeof id !== 'string' || !/^\d{17,20}$/.test(id) || id === guildId)) fail('Choose 1 to 25 specific roles from this Discord server.');
        if (separate !== undefined && typeof separate !== 'boolean') fail('Choose whether to show this group separately online.');
        return { name, roleIds, emoji: parseEmoji(emoji, true), ...(separate !== undefined && { separate }) };
    });
    return { groups: validated, warningEmoji: parseEmoji(warningEmoji) };
}

const row = (...components) => new discord.ActionRowBuilder().addComponents(components);
const button = (id, label, style = discord.ButtonStyle.Secondary, disabled = false) =>
    new discord.ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);

export function teamRolePanel(settings, index, makeId, guildRoles) {
    const { groups, warningEmoji } = settings;
    const group = groups[index];
    const components = [];
    if (groups.length) {
        components.push(row(new discord.StringSelectMenuBuilder().setCustomId(makeId('select')).setPlaceholder('Choose a group to edit')
            .addOptions(groups.map(({ name }, i) => ({ label: `${i + 1}. ${name}`, value: String(i), default: i === index })))));
    }
    const roles = new discord.RoleSelectMenuBuilder().setCustomId(makeId('roles')).setMinValues(1).setMaxValues(25)
        .setPlaceholder(group ? 'Roles in this group (any match)' : 'Choose roles to create a group');
    const defaults = group?.roleIds.filter(id => guildRoles?.has(id)) ?? [];
    if (defaults.length) roles.setDefaultRoles(defaults);
    components.push(row(roles));
    if (group) {
        components.push(row(button(makeId('appearance'), 'Name and emoji'), button(makeId('separate'), group.separate ? 'Merge into Online' : 'Show separately online'),
            button(makeId('up'), 'Move up', undefined, index === 0), button(makeId('down'), 'Move down', undefined, index === groups.length - 1)));
    }
    components.push(row(button(makeId('add'), 'Add group', discord.ButtonStyle.Primary, !group || groups.length >= maxGroups),
        ...(group ? [button(makeId('remove'), 'Remove group', discord.ButtonStyle.Danger)] : []),
        button(makeId('warning'), 'Warning emoji'), button(makeId('back'), 'Tracker settings')));
    return { content: '**Team role groups**\nThe first group matching any of a player’s roles sets their marker on this tracker. '
        + (groups.length ? `Linked players who have none of these roles show ${warningEmoji}.\n` : '\n')
        + (group ? `Editing **${discord.escapeMarkdown(group.name)}**${group.emoji ? ' · ' + group.emoji : ''}` : 'Select Discord roles below to create a group.'),
        components, embeds: [], attachments: [] };
}

export function teamRoleModal(action, id, settings, index) {
    const modal = new discord.ModalBuilder().setCustomId(id);
    const input = (key, label, value, max, required = true) => {
        const field = new discord.TextInputBuilder().setCustomId(key).setLabel(label).setStyle(discord.TextInputStyle.Short)
            .setMaxLength(max).setRequired(required).setValue(value);
        if (key === 'emoji') field.setPlaceholder('Use an emoji available to the bot, e.g. :clown:, ⭐ or <:scout:123456789012345678>');
        return row(field);
    };
    if (action === 'warning') return modal.setTitle('Unmatched players')
        .addComponents(input('emoji', 'Warning emoji', settings.warningEmoji, maxEmojiLength));
    const { name, emoji } = settings.groups[index];
    return modal.setTitle('Edit team role group').addComponents(input('name', 'Group name', name, 40),
        input('emoji', 'Player emoji (optional)', emoji, maxEmojiLength, false));
}
