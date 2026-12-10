import discord from 'discord.js';
import { createHash } from 'node:crypto';
import { RustPlusError } from '../api/rustplus.js';
import { commandAliases, MAX_DEVICE_ALIASES_LENGTH, RUST_COMMANDS, supportsDeviceAlerts } from '../api/rustplus-pairing.js';
import { hasRustAccess, isRustAdmin } from '../api/rustplus-access.js';
import { rosterText } from './rustplus-roster.js';
import { inventoryImage, inventoryLines, hasItemIcon, itemIconImage, itemIconPickerImage, searchItemIcons } from './rustplus-inventory.js';
import { defaultTeamRoles, requireTeamRoleKey, teamRoleKey, teamRoleModal, teamRolePanel } from './rustplus-role-settings.js';

const noMentions = { parse: [] };
const privateReply = { flags: discord.MessageFlags.Ephemeral, allowedMentions: noMentions };
const command = new discord.SlashCommandBuilder()
    .setName('rust').setDescription('Connect your Rust server and manage its devices')
    .addSubcommand((sub) => sub.setName('login').setDescription('Link Steam to your Discord account for Rust+')
        .addBooleanOption((opt) => opt.setName('reconnect').setDescription('Sign in again or switch Steam accounts'))
        .addBooleanOption((opt) => opt.setName('remove').setDescription('Remove your Rust+ credentials and pairings from every guild')))
    .addSubcommand((sub) => sub.setName('pair').setDescription('Add or reconnect a Rust server tracker in this channel')
        .addStringOption((opt) => opt.setName('tracker').setDescription('Frozen tracker to reconnect').setAutocomplete(true)))
    .addSubcommand((sub) => sub.setName('devices').setDescription('Browse devices and manage commands, favorites and notifications')
        .addStringOption((opt) => opt.setName('tracker').setDescription('Server tracker in this channel').setAutocomplete(true))
        .addStringOption((opt) => opt.setName('device').setDescription('Paired device').setAutocomplete(true)))
    .addSubcommand((sub) => sub.setName('edit').setDescription('Edit tracker settings, alerts and team role groups')
        .addStringOption((opt) => opt.setName('tracker').setDescription('Server tracker in this channel').setAutocomplete(true)))
    .addSubcommand((sub) => sub.setName('manage').setDescription('Choose which Discord roles can use Rust commands (administrators only)'))
    .toJSON();

const kindNames = { storage: 'Storage Monitor', alarm: 'Smart Alarm', switch: 'Smart Switch' };
const smartItemIcons = { switch: 'smart.switch', alarm: 'smart.alarm' };
const clip = (text, limit) => text.length <= limit ? text : text.slice(0, limit - 1) + '…';
const label = (value) => discord.escapeMarkdown(String(value ?? '').replace(/[\r\n]/g, ' '));
function pairingKey(binding) {
    return createHash('sha256').update(JSON.stringify([
        binding.id, binding.serverId, binding.ownerId, binding.relayServerId, binding.pairedAt, binding.wipeTime, binding.widgetMessageId,
    ])).digest('hex').slice(0, 12);
}

const itemIcon = (shortname) => `https://files.facepunch.com/rust/item/${shortname}_512.png`;
const storageImage = (cupboard, storage) => itemIcon(cupboard ? 'cupboard.tool' : storage ? 'box.wooden.large' : 'storage.monitor');
const settingsId = (viewer, binding, action) => `rust-settings:${viewer}:${binding.id}:${pairingKey(binding)}:${action}`;

function serverImage(value) {
    if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value)) return null;
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}

function deviceEmoji(device) {
    if (!device) return '⏳';
    if (device.missing) return '❌';
    if (device.kind === 'alarm') return device.available !== false && device.active ? '🚨' : '📡';
    if (device.available === false) return '⬛';
    if (device.kind === 'switch') return device.active ? '🟩' : '⬛';
    if (device.storage?.isCupboard) return device.storage.protectionExpiry > Date.now() / 1000 ? '⏳' : '⚠️';
    return device.available || device.storage ? '📦' : '⏳';
}

function upkeepText(storage) {
    const expiry = Math.floor(storage.protectionExpiry);
    return Number.isFinite(expiry) && expiry > Date.now() / 1000
        ? `⏳ <t:${expiry}:R> · <t:${expiry}:f>` : '⚠️ Decaying';
}

function deviceImage(device, files, fallback) {
    if (hasItemIcon(device.iconItemId) && files) {
        const name = `icon-${device.iconItemId}.png`;
        if (files.some((file) => file.name === name)) return 'attachment://' + name;
        if (files.length < 10) {
            files.push({ name, iconItemId: device.iconItemId });
            return 'attachment://' + name;
        }
    }
    return serverImage(device.image) || fallback || (smartItemIcons[device.kind] && itemIcon(smartItemIcons[device.kind]));
}

function storageEmbed(device, main, inventories) {
    const storage = device.storage?.capacity || device.storage?.isCupboard ? device.storage : null;
    const tc = main || device.isCupboard || storage?.isCupboard;
    const title = `${tc ? '🏠' : '📦'} ${clip(label(device.name), 80)}`;
    const details = [];
    if (!tc) {
        details.push(storage ? 'Container' : 'Storage Monitor');
        if (storage) details.push(`${storage.usedSlots}/${storage.capacity} slots`);
    }
    if (storage?.isCupboard) details.push(upkeepText(storage));
    else if (!storage) details.push(deviceEmoji(device));
    const embed = {
        title, color: tc ? 0xb7593a : 0x7c7159, ...(details.length && { description: details.join(' · ') }),
        thumbnail: { url: deviceImage(device, inventories, storageImage(tc, storage)) },
        fields: [],
    };
    if (!storage) return embed;
    const items = storage.items || [];
    if (inventories && inventories.length < 10 && items.length) {
        const visible = items.slice(0, 8);
        const name = `storage-${device.id}.png`;
        inventories.push({ name, items: visible });
        embed.image = { url: 'attachment://' + name };
        if (visible.length < items.length) embed.footer = { text: `Showing ${visible.length} of ${items.length} item types · /rust devices for all contents` };
    } else {
        const lines = inventoryLines(items);
        embed.fields.push({ name: 'Contents', value: clip(lines.join('\n') || 'Empty', 600) });
    }
    return embed;
}

function embedSize(embed) {
    return embed.title.length + (embed.description?.length || 0) + (embed.footer?.text.length || 0)
        + embed.fields.reduce((size, field) => size + field.name.length + field.value.length, 0);
}

function plainField({ name, value }) {
    return `**${name}**\n${value}`;
}

export function widgetPayload(snapshot, embedLinks = true, inventories) {
    if (snapshot.status === 'frozen' || snapshot.status === 'checking_team') {
        const title = `⬛ ${clip(label(snapshot.serverName || 'Rust server'), 200)}`;
        const description = snapshot.status === 'frozen'
            ? `Tracker frozen. Run \`/rust pair\`, select this tracker (\`${snapshot.trackerId}\`), then choose **Pair with Server** in Rust.`
            : 'Checking the team of this tracker’s paired player.';
        return embedLinks ? { content: null, embeds: [{ title, description, color: 0x777b80 }], allowedMentions: noMentions }
            : { content: `**${title}**\n${description}`, embeds: [], allowedMentions: noMentions };
    }
    const team = snapshot.team ?? [];
    const devices = snapshot.devices ?? [];
    const fields = [];
    const details = [];
    const mapUrl = serverImage(snapshot.mapUrl);
    if (mapUrl && mapUrl.length <= 900 && new URL(mapUrl).hostname === 'rustmaps.com') {
        fields.push({ name: '🗺️ Map', value: `[RustMaps](${mapUrl})`, inline: true });
    }
    if (snapshot.online && snapshot.population != null) {
        const count = snapshot.maxPlayers != null ? `${snapshot.population}/${snapshot.maxPlayers}` : String(snapshot.population);
        details.push(`🛜 ${count}`);
    }
    if (snapshot.online && snapshot.gameTime) details.push(`🕒 ${label(snapshot.gameTime)}`);
    fields.push({
        name: '🎮 F1 console',
        value: snapshot.connectCommand ? `\`${snapshot.connectCommand}\`` : 'Set the game address with `/rust edit`.',
    });
    if (!snapshot.online) {
        fields.push({ name: '👥 Team', value: 'Team status is unavailable while Rust+ is disconnected.' });
        if (snapshot.lastSync) fields.push({ name: 'Last server update', value: `<t:${Math.floor(snapshot.lastSync / 1000)}:R>` });
    } else if (!team.length) {
        fields.push({ name: '👥 Team', value: 'No team members reported.' });
    }
    const teamIndex = fields.length;
    const monitors = devices.filter((device) => device.kind === 'storage');
    monitors.sort((a, b) => Number(b.id === snapshot.mainTc?.id) - Number(a.id === snapshot.mainTc?.id));
    const favorites = devices.filter((device) => device.favorite && device.kind !== 'storage');
    const pictured = favorites.filter((device) => serverImage(device.image) || inventories && hasItemIcon(device.iconItemId)).slice(0, 8);
    const shown = monitors.slice(0, 9 - pictured.length);
    // Give remaining embed slots to the built-in Smart Switch and Smart Alarm thumbnails.
    for (const device of favorites) {
        if (pictured.length >= Math.min(8, 9 - shown.length)) break;
        if (smartItemIcons[device.kind] && !pictured.includes(device)) pictured.push(device);
    }
    const lines = favorites.filter((device) => !pictured.includes(device)).map((device) =>
        `${deviceEmoji(device)} ${label(device.name)}`);
    if (lines.length) fields.push({ name: 'Favorites', value: clip(lines.join('\n'), 550) });
    const title = `${snapshot.online ? '🟩' : '⬛'} ${clip(label(snapshot.serverName || 'Rust server'), 200)}`;
    const description = details.join(' · ');
    const summary = { title, ...(description && { description }), fields, color: snapshot.online ? 0x598465 : 0x777b80 };
    const logo = serverImage(snapshot.logoImage);
    if (logo) summary.thumbnail = { url: logo };
    // Reserve chosen thumbnails before inventory images use Discord's ten-attachment budget.
    if (inventories) for (const device of [...pictured, ...shown]) deviceImage(device, inventories);
    if (shown.length < monitors.length) summary.footer = { text: `Showing ${shown.length} of ${monitors.length} storage monitors · /rust devices for details` };
    const favoriteEmbeds = pictured.map((device) => ({
        title: `${deviceEmoji(device)} ${clip(label(device.name), 80)}`,
        thumbnail: { url: deviceImage(device, inventories) }, color: 0x7c7159, fields: [],
    }));
    const embeds = [summary, ...shown.map((device) => storageEmbed(device, device.id === snapshot.mainTc?.id, inventories)), ...favoriteEmbeds];
    const hasTeam = snapshot.online && team.length > 0;
    if (!embedLinks) {
        const header = [`**${title}**`, description, ...fields.slice(0, teamIndex).map(plainField)].filter(Boolean);
        const deviceBlocks = [...fields.slice(teamIndex).map(plainField), ...embeds.slice(1).map((embed) =>
            [`**${embed.title}**`, embed.description, ...embed.fields.map(plainField), embed.footer?.text].filter(Boolean).join('\n')),
            summary.footer?.text].filter(Boolean);
        const note = 'See `/rust devices` for more devices and their contents.';
        let content = header.join('\n');
        if (hasTeam) {
            const budget = 2000 - content.length - 1 - (deviceBlocks.length ? note.length + 1 : 0);
            content += '\n' + rosterText(team, snapshot.teamRoles, budget);
        }
        for (const [index, block] of deviceBlocks.entries()) {
            const reserve = index + 1 < deviceBlocks.length ? note.length + 1 : 0;
            if (content.length + 1 + block.length + reserve > 2000) {
                content += '\n' + note;
                break;
            }
            content += '\n' + block;
        }
        return { content, embeds: [], allowedMentions: noMentions };
    }
    // A single description keeps Discord from inserting field headings between rows of teammates.
    if (hasTeam) {
        summary.description = [description, ...fields.splice(0, teamIndex).map(plainField)].filter(Boolean).join('\n\n');
    }
    // Inventory details are also available in /rust devices. Give a busy roster room first.
    const contents = embeds.slice(1).flatMap((embed) => embed.fields);
    const used = embeds.reduce((size, embed) => size + embedSize(embed), 0);
    const otherText = used - contents.reduce((size, field) => size + field.value.length, 0);
    const inventoryReserve = contents.reduce((size, field) => size + Math.min(32, field.value.length), 0);
    let available = 6000 - otherText;
    if (hasTeam) {
        const budget = Math.min(4096 - summary.description.length, available - inventoryReserve) - 2;
        const roster = '\n\n' + rosterText(team, snapshot.teamRoles, budget);
        summary.description += roster;
        available -= roster.length;
    }
    const perInventory = Math.floor(available / Math.max(1, contents.length));
    for (const field of contents) field.value = clip(field.value, perInventory);
    return {
        content: null,
        embeds,
        allowedMentions: noMentions,
    };
}

export class RustPlusDiscordService {
    constructor({ discordClient, rustPlus }) {
        this.client = discordClient;
        this.rustPlus = rustPlus;
        this.widgets = new Map();
        this.pairing = new Set();
        this.onReady = () => {
            for (const guild of this.client.guilds.cache.values()) if (guild.available !== false) void this.#register(guild);
        };
        this.onGuild = (guild) => { if (this.client.isReady()) void this.#register(guild); };
        this.onDelete = (message) => {
            this.widgets.delete(message.id);
            this.rustPlus.removeWidget(message.guildId, message.channelId, message.id);
        };
        this.onBulkDelete = (messages) => messages.forEach(this.onDelete);
        this.onInteraction = (interaction) => void this.#handle(interaction);
    }

    start() {
        this.client.on(discord.Events.InteractionCreate, this.onInteraction);
        this.client.on(discord.Events.GuildCreate, this.onGuild);
        this.client.on(discord.Events.GuildAvailable, this.onGuild);
        this.client.on(discord.Events.MessageDelete, this.onDelete);
        this.client.on(discord.Events.MessageBulkDelete, this.onBulkDelete);
        if (this.client.isReady()) this.onReady();
        else this.client.once(discord.Events.ClientReady, this.onReady);
    }

    stop() {
        this.client.off(discord.Events.InteractionCreate, this.onInteraction);
        this.client.off(discord.Events.ClientReady, this.onReady);
        this.client.off(discord.Events.GuildCreate, this.onGuild);
        this.client.off(discord.Events.GuildAvailable, this.onGuild);
        this.client.off(discord.Events.MessageDelete, this.onDelete);
        this.client.off(discord.Events.MessageBulkDelete, this.onBulkDelete);
        this.widgets.clear();
    }

    async #register(guild) {
        try {
            await this.client.application.commands.create(command, guild.id);
        } catch {
            console.warn(`[Rust+] Could not register /rust in guild ${guild.id}.`);
        }
    }

    async #channel(guildId, channelId) {
        const channel = await this.client.channels.fetch(channelId);
        if (channel?.guildId !== guildId || !channel?.isSendable()) {
            throw new RustPlusError('channel', 'The bot needs access to a text channel where it can send messages.');
        }
        return channel;
    }

    #requireAccess(interaction, admin = false) {
        const member = this.client.guilds.cache.get(interaction.guildId)?.members?.cache.get(interaction.user.id);
        const permissions = member?.permissions ?? interaction.memberPermissions;
        const allowed = admin ? isRustAdmin(permissions)
            : hasRustAccess(permissions, member?.roles ?? interaction.member?.roles, this.rustPlus.getAccessRoleIds(interaction.guildId));
        if (!allowed) throw new RustPlusError('permission', admin ? 'Only Discord administrators can manage Rust access.'
            : 'A Discord administrator must give one of your roles Rust access with /rust manage.');
    }

    #tracker(interaction, id, key) {
        this.#requireAccess(interaction);
        const binding = this.rustPlus.getTracker(interaction.guildId, interaction.channelId, id);
        if (!binding || key && pairingKey(binding) !== key) {
            throw new RustPlusError('pairing', 'This server tracker has changed. Open /rust devices or /rust edit again.');
        }
        return binding;
    }

    async createTracker(guildId, channelId, snapshot) {
        const channel = await this.#channel(guildId, channelId);
        const message = await channel.send(widgetPayload(snapshot, Boolean(channel.permissionsFor(this.client.user)?.has(discord.PermissionFlagsBits.EmbedLinks))));
        return message.id;
    }

    async deleteTracker(guildId, channelId, messageId) {
        try {
            const channel = await this.#channel(guildId, channelId);
            const message = await channel.messages.fetch({ message: messageId, force: true });
            if (message.author?.id !== this.client.user?.id) throw new RustPlusError('message', 'This tracker message was not sent by this bot.');
            await message.delete();
        } catch (error) {
            if (error.code !== 10008 && error.code !== 10003) throw error;
        }
        this.widgets.delete(messageId);
    }

    async notify(guildId, channelId, message, { trackerId, deviceId, mentionRoles = true } = {}) {
        const before = this.rustPlus.getTracker(guildId, channelId, trackerId);
        const channel = await this.#channel(guildId, channelId);
        const roles = mentionRoles ? await channel.guild.roles.fetch() : new Map();
        const current = this.rustPlus.getTracker(guildId, channelId, trackerId);
        if (!current || current.frozen || current.waitingForTeam || !before || pairingKey(before) !== pairingKey(current)) {
            throw new RustPlusError('pairing', 'The channel pairing changed before this alert could be sent.');
        }
        const device = current.devices?.find((entry) => entry.id === deviceId);
        if (deviceId && (!supportsDeviceAlerts(device) || !device.notifications)) return;
        const selected = supportsDeviceAlerts(device) && Array.isArray(device.alertRoleIds) ? device.alertRoleIds : current.alertRoleIds ?? [];
        const canMention = channel.permissionsFor(this.client.user)?.has(discord.PermissionFlagsBits.MentionEveryone);
        const mentions = [...new Set(selected)].filter((id) => id !== guildId && roles.has(id) && (roles.get(id).mentionable || canMention)).slice(0, 25);
        await channel.send({
            content: clip([...mentions.map((id) => `<@&${id}>`), message].join(' '), 2000),
            allowedMentions: { parse: [], roles: mentions },
        });
    }

    async updateWidget(guildId, channelId, messageId, snapshot) {
        try {
            const channel = await this.#channel(guildId, channelId);
            const permissions = channel.permissionsFor(this.client.user);
            const embedLinks = Boolean(permissions?.has(discord.PermissionFlagsBits.EmbedLinks));
            const inventories = [];
            const payload = widgetPayload(snapshot, embedLinks,
                embedLinks && permissions.has(discord.PermissionFlagsBits.AttachFiles) ? inventories : undefined);
            const binding = this.rustPlus.listTrackers(guildId, channelId).find((entry) => entry.widgetMessageId === messageId);
            payload.components = [];
            if (binding?.widgetMessageId === messageId && snapshot?.devices?.some((device) => device.missing)) {
                const button = new discord.ButtonBuilder()
                    .setCustomId(`rust-widget:${binding.id}:${pairingKey(binding)}:prune`)
                    .setLabel('Remove unresponsive devices').setStyle(discord.ButtonStyle.Secondary);
                payload.components.push(new discord.ActionRowBuilder().addComponents(button));
            }
            const signature = JSON.stringify([payload, inventories]);
            const previous = this.widgets.get(messageId);
            if (previous?.signature === signature) return true;
            // Keep unchanged Discord attachments when only the upkeep countdown or team roster changes.
            const attachments = [];
            const files = [];
            const inventoryFiles = new Map();
            for (const { name, items, iconItemId } of inventories) {
                const key = JSON.stringify(items ?? iconItemId);
                const oldFile = previous?.inventoryFiles.get(name);
                if (oldFile?.key === key && oldFile.id) attachments.push({ id: oldFile.id });
                else files.push({ attachment: items ? await inventoryImage(items) : await itemIconImage(iconItemId), name,
                    description: items ? clip(inventoryLines(items).join(', '), 1024) : 'Device icon' });
                inventoryFiles.set(name, { key });
            }
            const edited = await channel.messages.edit(messageId, { ...payload, attachments, files });
            for (const [name, entry] of inventoryFiles) entry.id = edited?.attachments?.find((file) => file.name === name)?.id;
            this.widgets.set(messageId, { signature, inventoryFiles });
            return true;
        } catch (error) {
            if (error.code !== 10008 && error.code !== 10003) throw error;
            this.widgets.delete(messageId);
            return false;
        }
    }

    async #handle(interaction) {
        if (!interaction.guildId) return;
        const custom = interaction.customId || '';
        const oldLogin = custom.startsWith('rust-login:') || custom.startsWith('rust-login-done:');
        const deviceControl = custom.startsWith('rust-device:');
        const widgetControl = custom.startsWith('rust-widget:');
        const trackerControl = custom.startsWith('rust-tracker:');
        const settingsControl = custom.startsWith('rust-settings:');
        const accessControl = custom.startsWith('rust-manage:');
        if (!oldLogin && !deviceControl && !widgetControl && !trackerControl && !settingsControl && !accessControl && interaction.commandName !== 'rust') return;
        try {
            if (!custom && interaction.isChatInputCommand() && interaction.options.getSubcommand() === 'login'
                && interaction.options.getBoolean('remove')) {
                await interaction.deferReply({ flags: discord.MessageFlags.Ephemeral });
                if (interaction.options.getBoolean('reconnect')) throw new RustPlusError('command', 'Choose either remove or reconnect.');
                this.rustPlus.removeLogin(interaction.user.id);
                return await interaction.editReply({ content: 'Your Rust+ sign-in and server pairings have been removed from all guilds.', allowedMentions: noMentions });
            }
            this.#requireAccess(interaction, accessControl || !custom && interaction.options?.getSubcommand() === 'manage');
            if (oldLogin) {
                await interaction.reply({ content: 'This sign-in form has expired. Run /rust login again.', ...privateReply });
                return;
            }
            if (deviceControl) {
                await this.#deviceControl(interaction);
                return;
            }
            if (widgetControl) {
                await this.#widgetControl(interaction);
                return;
            }
            if (trackerControl || settingsControl || accessControl) {
                await this.#settingsControl(interaction);
                return;
            }
            if (interaction.isAutocomplete()) {
                const focused = interaction.options.getFocused(true);
                const query = String(focused.value ?? '').trim().toLowerCase();
                const trackers = this.rustPlus.listTrackers(interaction.guildId, interaction.channelId);
                if (focused.name === 'tracker') {
                    const repair = interaction.options.getSubcommand() === 'pair';
                    await interaction.respond(trackers.filter((entry) => (!repair || entry.frozen) && `${entry.serverName || ''} ${entry.id}`.toLowerCase().includes(query))
                        .slice(0, 25).map((entry) => ({ name: clip(`${entry.serverName || 'Rust server'} · ${entry.id}`, 100), value: entry.id })));
                    return;
                }
                const trackerId = interaction.options.getString('tracker');
                const binding = trackerId ? this.rustPlus.getTracker(interaction.guildId, interaction.channelId, trackerId)
                    : trackers.length === 1 ? trackers[0] : null;
                const devices = binding?.devices ?? [];
                const choices = devices.filter((device) => `${device.name} ${device.alias || ''} ${device.id}`
                    .toLowerCase().includes(query)).slice(0, 25);
                await interaction.respond(choices.map((device) => ({
                    name: clip(`${device.name} · ${kindNames[device.kind]} · ${device.id}`, 100),
                    value: device.id,
                })));
                return;
            }
            if (!interaction.isChatInputCommand()) return;
            await interaction.deferReply({ flags: discord.MessageFlags.Ephemeral });
            this.#requireAccess(interaction, interaction.options.getSubcommand() === 'manage');
            const result = await this.#run(interaction);
            this.#requireAccess(interaction, interaction.options.getSubcommand() === 'manage');
            const payload = typeof result === 'string' ? { content: clip(result, 2000) } : result;
            await interaction.editReply({ ...payload, allowedMentions: noMentions });
        } catch (error) {
            const content = error instanceof RustPlusError ? error.message : 'Rust+ could not complete this action. Try again shortly.';
            if (interaction.isAutocomplete?.()) {
                try { await interaction.respond([]); } catch { /* The interaction may have expired. */ }
                return;
            }
            try {
                if (interaction.deferred || interaction.replied) {
                    await interaction.editReply({ content, components: [], embeds: [], attachments: [], allowedMentions: noMentions });
                } else {
                    await interaction.reply({ content, ...privateReply });
                }
            } catch {
                console.warn('[Rust+] Could not reply to the Discord interaction.');
            }
        }
    }

    async #run(interaction) {
        const { guildId, channelId, user, options } = interaction;
        const sub = options.getSubcommand();
        if (sub === 'login') {
            const onLinked = (steamId) => interaction.editReply({
                content: `Steam account ${steamId} is linked to your Discord account. Use /rust pair in any channel where you have Rust access.`,
                components: [], allowedMentions: noMentions,
            }).catch(() => console.warn('[Rust+] Could not update the private sign-in reply.'));
            const login = await this.rustPlus.beginLogin(guildId, user.id, options.getBoolean('reconnect') ?? false, onLinked);
            if (login.steamId) return `Steam account ${login.steamId} is already linked to your Discord account. Use /rust pair in any channel where you have Rust access.`;
            const button = new discord.ButtonBuilder().setLabel('Connect Rust+').setStyle(discord.ButtonStyle.Link).setURL(login.url);
            return {
                content: 'Open your private sign-in page to connect Steam. After linking your account, use /rust pair.',
                components: [new discord.ActionRowBuilder().addComponents(button)],
            };
        }
        if (sub === 'manage') return this.#manage(interaction);
        if (sub === 'pair') return this.#pair(interaction);
        if (!['devices', 'edit'].includes(sub)) throw new RustPlusError('command', 'This command has changed. Use /rust edit or /rust devices.');
        const trackers = this.rustPlus.listTrackers(guildId, channelId);
        const id = options.getString('tracker');
        if (!id && trackers.length > 1) return this.#trackerPicker(interaction, sub);
        if (!id && !trackers.length) throw new RustPlusError('pairing', 'Use /rust pair to add a server tracker to this channel.');
        const binding = this.#tracker(interaction, id || trackers[0].id);
        return sub === 'edit' ? this.#settings(interaction, binding) : this.#devices(interaction, binding, options.getString('device'));
    }

    async #pair(interaction) {
        const { guildId, channelId } = interaction;
        const key = `${guildId}/${interaction.user.id}`;
        if (this.pairing.has(key)) throw new RustPlusError('busy', 'Your pairing setup is already in progress.');
        this.pairing.add(key);
        try {
            const channel = await this.#channel(guildId, channelId);
            const send = channel.isThread() ? discord.PermissionFlagsBits.SendMessagesInThreads : discord.PermissionFlagsBits.SendMessages;
            if (!interaction.memberPermissions?.has(send)) {
                throw new RustPlusError('permission', 'You need permission to send messages in this channel.');
            }
            const permissions = interaction.appPermissions;
            if (!permissions.has([discord.PermissionFlagsBits.ViewChannel, send])) {
                throw new RustPlusError('permission', 'Give the bot permission to view this channel and send messages here.');
            }
            await this.rustPlus.waitForPush(guildId, interaction.user.id);
            this.#requireAccess(interaction);
            const trackerId = interaction.options.getString('tracker');
            await this.rustPlus.beginPair(guildId, channelId, interaction.user.id, trackerId);
            if (trackerId) return 'Choose **Rust+ → Pair with Server** on the Rust server shown on this tracker within ten minutes. Its existing message will resume.';
            return 'In Rust, open the Rust+ menu and choose **Pair with Server**. Its tracker will appear here; an existing tracker for that server will be reused. Then pair your devices in game.';
        } finally {
            this.pairing.delete(key);
        }
    }

    #trackerPicker(interaction, sub, page = 0) {
        const trackers = this.rustPlus.listTrackers(interaction.guildId, interaction.channelId);
        if (!trackers.length) throw new RustPlusError('pairing', 'Use /rust pair to add a server tracker to this channel.');
        const pages = Math.ceil(trackers.length / 25);
        page = Math.max(0, Math.min(page, pages - 1));
        const customId = (action, index = page) => `rust-tracker:${interaction.user.id}:${sub}:${index}:${action}`;
        const menu = new discord.StringSelectMenuBuilder().setCustomId(customId('select')).setPlaceholder('Choose a server tracker')
            .addOptions(trackers.slice(page * 25, (page + 1) * 25).map((entry) => ({
                label: clip(entry.serverName || 'Rust server', 100), description: entry.id, value: entry.id,
            })));
        const components = [new discord.ActionRowBuilder().addComponents(menu)];
        if (pages > 1) components.push(new discord.ActionRowBuilder().addComponents(
            new discord.ButtonBuilder().setCustomId(customId('page', page - 1)).setLabel('Previous servers').setStyle(discord.ButtonStyle.Secondary).setDisabled(page === 0),
            new discord.ButtonBuilder().setCustomId(customId('page', page + 1)).setLabel('Next servers').setStyle(discord.ButtonStyle.Secondary).setDisabled(page + 1 >= pages),
        ));
        return { content: 'Choose the server tracker to manage.', components, embeds: [], attachments: [], files: [] };
    }

    #manage(interaction) {
        this.#requireAccess(interaction, true);
        const roles = this.client.guilds.cache.get(interaction.guildId)?.roles?.cache;
        const ids = this.rustPlus.getAccessRoleIds(interaction.guildId).filter((id) => !roles || roles.has(id));
        const menu = new discord.RoleSelectMenuBuilder().setCustomId(`rust-manage:${interaction.user.id}:save`)
            .setPlaceholder('Roles allowed to use Rust commands').setMinValues(0).setMaxValues(25);
        if (ids.length) menu.setDefaultRoles(ids);
        return { content: 'Discord administrators always have access. Selected roles can use every other Rust command. Clear the selection for administrators only.',
            components: [new discord.ActionRowBuilder().addComponents(menu)], embeds: [], attachments: [], files: [] };
    }

    #settings(interaction, binding) {
        const customId = (action) => settingsId(interaction.user.id, binding, action);
        const roles = this.client.guilds.cache.get(interaction.guildId)?.roles?.cache;
        const ids = (binding.alertRoleIds ?? []).filter((id) => id !== interaction.guildId && (!roles || roles.has(id)));
        const menu = new discord.RoleSelectMenuBuilder().setCustomId(customId('roles'))
            .setPlaceholder('Default alert roles for this tracker').setMinValues(0).setMaxValues(25);
        if (ids.length) menu.setDefaultRoles(ids);
        const snapshot = this.rustPlus.getSnapshot(interaction.guildId, interaction.channelId, binding.id);
        const canPromote = snapshot?.online && snapshot.team.some(player => player.steamId);
        return { content: `**${label(binding.serverName || 'Rust server')}**\n🎮 ${label(binding.connectAddress || 'No game address set')}\n`
            + `Chat prefix: \`${label(binding.commandPrefix ?? '!')}\`\nDefault alert roles: ${ids.length ? ids.map((id) => `<@&${id}>`).join(' ') : 'None'}\n`
            + 'Linked trackers share the game address, chat prefix and command aliases. Alert roles apply only to this tracker.',
            components: [new discord.ActionRowBuilder().addComponents(menu), new discord.ActionRowBuilder().addComponents(
                new discord.ButtonBuilder().setCustomId(customId('edit')).setLabel('Edit address and chat commands').setStyle(discord.ButtonStyle.Primary),
                new discord.ButtonBuilder().setCustomId(customId('team')).setLabel('Team role groups').setStyle(discord.ButtonStyle.Secondary),
                new discord.ButtonBuilder().setCustomId(customId('leader')).setLabel('Transfer leadership').setStyle(discord.ButtonStyle.Secondary)
                    .setDisabled(!canPromote),
                new discord.ButtonBuilder().setCustomId(customId('devices')).setLabel('Devices').setStyle(discord.ButtonStyle.Secondary),
            )], embeds: [], attachments: [], files: [] };
    }

    #leaderPicker(interaction, binding, page) {
        const snapshot = this.rustPlus.getSnapshot(interaction.guildId, interaction.channelId, binding.id);
        const teammates = snapshot.team.filter(player => player.steamId)
            .sort((a, b) => a.name.localeCompare(b.name));
        if (!teammates.length) throw new RustPlusError('team', 'The tracker has no teammates to choose from yet.');
        const pages = Math.ceil(teammates.length / 25);
        page = Math.min(Math.max(0, Number(page) || 0), pages - 1);
        const id = action => settingsId(interaction.user.id, binding, action);
        const menu = new discord.StringSelectMenuBuilder().setCustomId(id('promote')).setPlaceholder('Choose the new team leader')
            .addOptions(teammates.slice(page * 25, (page + 1) * 25).map(player => ({
                label: clip(player.name, 100), value: player.steamId,
                description: player.steamId === snapshot.leaderSteamId ? 'Current leader · ' + player.steamId : player.steamId,
            })));
        const buttons = new discord.ActionRowBuilder();
        if (pages > 1) buttons.addComponents(
            new discord.ButtonBuilder().setCustomId(id('leader:' + (page - 1))).setLabel('Previous').setStyle(discord.ButtonStyle.Secondary).setDisabled(page === 0),
            new discord.ButtonBuilder().setCustomId(id('leader:' + (page + 1))).setLabel('Next').setStyle(discord.ButtonStyle.Secondary).setDisabled(page + 1 === pages));
        buttons.addComponents(new discord.ButtonBuilder().setCustomId(id('back')).setLabel('Back').setStyle(discord.ButtonStyle.Secondary));
        return { content: 'Your Rust server decides whether the leadership transfer is allowed.',
            components: [new discord.ActionRowBuilder().addComponents(menu), buttons], embeds: [], attachments: [] };
    }

    async #validateRoles(interaction, ids, mentions = true) {
        const channel = await this.#channel(interaction.guildId, interaction.channelId);
        const roles = await channel.guild.roles.fetch();
        if (ids.some((id) => id === interaction.guildId || !roles.has(id))) {
            throw new RustPlusError('role', 'Select roles from this server; @everyone is not supported.');
        }
        if (mentions && !channel.permissionsFor(this.client.user)?.has(discord.PermissionFlagsBits.MentionEveryone)
            && ids.some((id) => !roles.get(id).mentionable)) {
            throw new RustPlusError('role', 'Make these roles mentionable or allow the bot to mention all roles in this channel.');
        }
    }

    async #settingsControl(interaction) {
        const [type, viewer, id, key, action, ...details] = interaction.customId.split(':');
        if (viewer !== interaction.user.id) throw new RustPlusError('permission', 'Open your own Rust menu to use these controls.');
        this.#requireAccess(interaction, type === 'rust-manage');
        if (type === 'rust-manage') {
            if (id !== 'save') throw new RustPlusError('command', 'This action is unavailable.');
            await interaction.deferUpdate();
            const ids = interaction.values ?? [];
            await this.#validateRoles(interaction, ids, false);
            this.#requireAccess(interaction, true);
            await this.rustPlus.setAccessRoleIds(interaction.guildId, ids);
            await interaction.editReply({ ...this.#manage(interaction), allowedMentions: noMentions });
            return;
        }
        if (type === 'rust-tracker') {
            if (!['devices', 'edit'].includes(id) || !['select', 'page'].includes(action)) throw new RustPlusError('command', 'This action is unavailable.');
            await interaction.deferUpdate();
            this.#requireAccess(interaction);
            const binding = action === 'select' ? this.#tracker(interaction, interaction.values?.[0]) : null;
            const payload = !binding ? this.#trackerPicker(interaction, id, Number(key) || 0)
                : id === 'edit' ? this.#settings(interaction, binding) : await this.#devices(interaction, binding);
            this.#requireAccess(interaction);
            await interaction.editReply({ ...payload, allowedMentions: noMentions });
            return;
        }
        let binding = this.#tracker(interaction, id, key);
        if (action === 'team') return this.#teamRoleControl(interaction, binding, key, details);
        if (action === 'leader' || action === 'promote') {
            await interaction.deferUpdate();
            binding = this.#tracker(interaction, id, key);
            if (action === 'leader') return interaction.editReply({ ...this.#leaderPicker(interaction, binding, details[0]), allowedMentions: noMentions });
            const target = interaction.values?.[0];
            const selected = interaction.component?.options?.find(option => option.value === target);
            await this.rustPlus.transferLeadership(interaction.guildId, interaction.channelId, id, interaction.user.id, target);
            return interaction.editReply({ content: `The Rust server accepted the leadership transfer to **${label(selected?.label ?? target)}**.`,
                components: [], allowedMentions: noMentions });
        }
        if (action === 'devices' || action === 'back') {
            await interaction.deferUpdate();
            binding = this.#tracker(interaction, id, key);
            const payload = action === 'devices' ? await this.#devices(interaction, binding) : this.#settings(interaction, binding);
            return interaction.editReply({ ...payload, allowedMentions: noMentions });
        }
        if (action === 'edit') {
            const input = (name, text, value, max, required = true, style = discord.TextInputStyle.Short) => new discord.ActionRowBuilder().addComponents(
                new discord.TextInputBuilder().setCustomId(name).setLabel(text).setStyle(style)
                    .setValue(value || '').setMaxLength(max).setRequired(required));
            const aliases = [...RUST_COMMANDS].map(name => `${name}: ${binding.commandAliases?.[name] || ''}`.trimEnd()).join('\n');
            const modal = new discord.ModalBuilder().setCustomId(interaction.customId.replace(/:edit$/, ':save')).setTitle('Edit server tracker')
                .addComponents(input('address', 'Game address (host:port, optional)', binding.connectAddress, 300, false),
                    input('prefix', 'In-game chat command prefix', binding.commandPrefix ?? '!', 16),
                    input('aliases', 'Built-in aliases (e.g. time: время, часы)', aliases, 4000, false, discord.TextInputStyle.Paragraph));
            await interaction.showModal(modal);
            return;
        }
        await interaction.deferUpdate();
        binding = this.#tracker(interaction, id, key);
        let changes;
        if (action === 'roles') {
            changes = { alertRoleIds: interaction.values ?? [] };
            await this.#validateRoles(interaction, changes.alertRoleIds);
        } else if (action === 'save') {
            changes = { connectAddress: interaction.fields.getTextInputValue('address').trim(), commandPrefix: interaction.fields.getTextInputValue('prefix').trim() };
            if (interaction.fields.fields.has('aliases')) changes.commandAliases = interaction.fields.getTextInputValue('aliases');
        } else throw new RustPlusError('command', 'This action is unavailable.');
        this.#tracker(interaction, id, key);
        await this.rustPlus.editTracker(interaction.guildId, interaction.channelId, id, changes);
        binding = this.#tracker(interaction, id, key);
        await interaction.editReply({ ...this.#settings(interaction, binding), allowedMentions: noMentions });
    }

    async #teamRoleControl(interaction, binding, key, [expectedKey, selected, action]) {
        const { guildId, channelId } = interaction;
        const settings = binding.teamRoles ?? defaultTeamRoles;
        let index = selected === undefined ? (settings.groups.length ? 0 : -1) : Number(selected);
        const current = () => this.#tracker(interaction, binding.id, key);
        if (expectedKey) requireTeamRoleKey(settings, expectedKey);
        if (!Number.isInteger(index) || index < -1 || index >= settings.groups.length) throw new RustPlusError('roles', 'Choose a team role group.');
        const group = settings.groups[index];
        if (action === 'warning' || action === 'appearance' && group) {
            const id = interaction.customId.replace(/:[^:]+$/, ':save-' + action);
            await interaction.showModal(teamRoleModal(action, id, settings, index));
            return;
        }
        await interaction.deferUpdate();
        let updated;
        const groups = [...settings.groups];
        const roles = this.client.guilds.cache.get(guildId)?.roles?.cache;
        if (action === 'back') return interaction.editReply({ ...this.#settings(interaction, current()), allowedMentions: noMentions });
        if (action === 'select') index = Number(interaction.values[0]);
        else if (action === 'add') index = -1;
        else if (action === 'save-warning') updated = { ...settings, warningEmoji: interaction.fields.getTextInputValue('emoji').trim() };
        else if (action) {
            if (action === 'roles') {
                const roleIds = interaction.values;
                await this.#validateRoles(interaction, roleIds, false);
                if (!group) {
                    index = groups.length;
                    groups.push({ name: clip(roles?.get(roleIds[0])?.name || 'New group', 40), roleIds, emoji: '' });
                } else groups[index] = { ...group, roleIds };
            } else if (group && action === 'save-appearance') {
                groups[index] = { ...group, name: interaction.fields.getTextInputValue('name').trim(), emoji: interaction.fields.getTextInputValue('emoji').trim() };
            } else if (group && action === 'separate') groups[index] = { ...group, separate: !group.separate };
            else if (group && action === 'remove') {
                groups.splice(index, 1);
                index = Math.min(index, groups.length - 1);
            } else if (group && (action === 'up' && index > 0 || action === 'down' && index + 1 < groups.length)) {
                const target = index + (action === 'up' ? -1 : 1);
                [groups[target], groups[index]] = [group, groups[target]];
                index = target;
            } else throw new RustPlusError('roles', 'Choose an available team role action.');
            updated = { ...settings, groups };
        }
        binding = current();
        if (updated) {
            this.rustPlus.setTeamRoles(guildId, channelId, binding.id, updated, expectedKey);
            binding = current();
        }
        const latest = binding.teamRoles ?? defaultTeamRoles;
        if (!updated && expectedKey) requireTeamRoleKey(latest, expectedKey);
        const prefix = `rust-settings:${interaction.user.id}:${binding.id}:${key}:team:${teamRoleKey(latest)}:${index}:`;
        const panel = teamRolePanel(latest, index, action => prefix + action, roles);
        await interaction.editReply({ ...panel, allowedMentions: noMentions });
    }

    async #devices(interaction, binding, id, page = 0, inventoryPage = 0, notice = '') {
        this.#requireAccess(interaction);
        const settings = new discord.ButtonBuilder().setCustomId(settingsId(interaction.user.id, binding, 'back'))
            .setLabel('Tracker settings').setStyle(discord.ButtonStyle.Secondary);
        const devices = binding.devices || [];
        if (!devices.length) return { content: notice || 'Pair a device in Rust to add it here.',
            components: [new discord.ActionRowBuilder().addComponents(settings)], embeds: [], attachments: [], files: [] };
        const selected = id ? devices.find((device) => device.id === id) : null;
        if (id && !selected) throw new RustPlusError('device', 'That device is no longer paired with this channel.');
        if (selected) page = Math.floor(devices.indexOf(selected) / 25);
        const pages = Math.ceil(devices.length / 25);
        page = Math.max(0, Math.min(page, pages - 1));
        const current = selected || devices[page * 25];
        const prefix = binding.commandPrefix ?? '!';
        const key = pairingKey(binding);
        const controlId = (action, device = current.id, index = page) =>
            `rust-device:${interaction.user.id}:${binding.id}:${key}:${action}:${device}:${index}`;
        const button = (action, text, style = discord.ButtonStyle.Secondary, device, index) =>
            new discord.ButtonBuilder().setCustomId(controlId(action, device, index)).setLabel(text).setStyle(style);
        const snapshot = this.rustPlus.getSnapshot(interaction.guildId, interaction.channelId, binding.id);
        const readings = new Map(snapshot?.devices.map(device => [device.id, device]));
        const menu = new discord.StringSelectMenuBuilder().setCustomId(controlId('select'))
            .setPlaceholder(`Choose a device${pages > 1 ? ` · ${page + 1}/${pages}` : ''}`)
            .addOptions(devices.slice(page * 25, (page + 1) * 25).map((device) => ({
                label: clip((device.favorite ? '⭐ ' : '') + device.name, 100), value: device.id, emoji: deviceEmoji(readings.get(device.id) ?? device),
                description: `${kindNames[device.kind] || 'Device'} · ${device.id}`, default: device.id === current.id,
            })));
        const components = [new discord.ActionRowBuilder().addComponents(menu)];
        const reading = readings.get(current.id);
        const alerts = supportsDeviceAlerts(current);
        const notifications = current.notifications;
        const main = current.id === binding.mainTcId;
        const commands = commandAliases(current.alias).map(alias => prefix.includes('`') ? label(prefix + alias) : discord.inlineCode(prefix + alias));
        const rows = inventoryLines(reading?.storage?.items ?? [], true);
        const inventoryPages = Math.max(1, Math.ceil(rows.length / 8));
        inventoryPage = Math.max(0, Math.min(inventoryPage, inventoryPages - 1));
        const details = [notice, binding.serverName ? `**${label(binding.serverName)}**` : '',
            `${deviceEmoji(reading ?? current)} **${label(current.name)}**${current.favorite ? ' ⭐' : ''}${alerts ? (notifications ? ' 🔔' : ' 🔕') : ''}`
                + `${current.name === kindNames[current.kind] ? '' : ' · ' + kindNames[current.kind]} · ID ${current.id}`,
            main ? '🏠 Main TC' : '',
            commands.length ? `${current.action === 'toggle' ? 'Toggle' : 'Status'} · ${commands.join(', ')}` : '',
            reading?.storage?.isCupboard ? upkeepText(reading.storage) : '',
            reading?.storage?.capacity && !rows.length ? 'Contents: empty' : '',
            ...rows.slice(inventoryPage * 8, (inventoryPage + 1) * 8),
            inventoryPages > 1 ? `Inventory page ${inventoryPage + 1}/${inventoryPages}` : '',
        ].filter(Boolean);
        components.push(new discord.ActionRowBuilder().addComponents(
            button('edit', 'Edit', discord.ButtonStyle.Primary),
            button('favorite', current.favorite ? 'Unfavorite' : 'Favorite'),
            button('icon', 'Choose icon'),
            ...(alerts ? [button('notifications', notifications ? 'Mute alerts' : 'Enable alerts')] : []),
            button('remove', 'Remove', discord.ButtonStyle.Danger),
        ));
        if (current.kind === 'switch') {
            const switches = [
                button('on', 'Turn on', discord.ButtonStyle.Success).setDisabled(!reading?.available || reading.active === true),
                button('off', 'Turn off', discord.ButtonStyle.Secondary).setDisabled(!reading?.available || reading.active === false),
            ];
            if (commands.length) switches.push(button('mode', current.action === 'toggle' ? 'Use status commands' : 'Use toggle commands'));
            components.push(new discord.ActionRowBuilder().addComponents(switches));
        }
        const navigation = [];
        if (inventoryPages > 1) navigation.push(
            button('inventory', 'Previous items', undefined, current.id, inventoryPage - 1).setDisabled(inventoryPage === 0),
            button('inventory', 'Next items', undefined, current.id, inventoryPage + 1).setDisabled(inventoryPage === inventoryPages - 1),
        );
        if (pages > 1) navigation.push(
            button('page', 'Previous devices', undefined, '-', page - 1).setDisabled(page === 0),
            button('page', 'Next devices', undefined, '-', page + 1).setDisabled(page === pages - 1),
        );
        if (navigation.length) components.push(new discord.ActionRowBuilder().addComponents(navigation));
        const actions = [settings];
        if (alerts) actions.push(button('roles', 'Alert roles'));
        if (current.kind === 'storage' && (current.isCupboard || reading?.storage?.isCupboard || main)) {
            actions.unshift(button('main-tc', 'Set as main TC').setDisabled(main));
        }
        components.push(new discord.ActionRowBuilder().addComponents(actions));
        const embeds = [], files = [];
        let content = clip(details.join('\n'), 2000);
        if (interaction.appPermissions?.has(discord.PermissionFlagsBits.EmbedLinks)) {
            const icons = [];
            const fallback = current.kind === 'storage' ? storageImage(main || current.isCupboard || reading?.storage?.isCupboard, reading?.storage) : undefined;
            const thumbnail = deviceImage(current, interaction.appPermissions.has(discord.PermissionFlagsBits.AttachFiles) ? icons : undefined, fallback);
            if (thumbnail) {
                for (const { name, iconItemId } of icons) files.push({ name, attachment: await itemIconImage(iconItemId) });
                embeds.push({ description: content, thumbnail: { url: thumbnail } });
                content = null;
            }
        }
        this.#tracker(interaction, binding.id, key);
        return { content, components, embeds, attachments: [], files };
    }

    #alertRoles(interaction, binding, device) {
        if (!supportsDeviceAlerts(device)) throw new RustPlusError('device', 'This device does not support alerts.');
        const roles = this.client.guilds.cache.get(interaction.guildId)?.roles?.cache;
        const selected = (device.alertRoleIds ?? binding.alertRoleIds ?? [])
            .filter((id) => id !== interaction.guildId && (!roles || roles.has(id)));
        const customId = (action) => `rust-device:${interaction.user.id}:${binding.id}:${pairingKey(binding)}:${action}:${device.id}:0`;
        const menu = new discord.RoleSelectMenuBuilder().setCustomId(customId('role-save'))
            .setPlaceholder('Select roles to notify; clear the selection for none').setMinValues(0).setMaxValues(25);
        if (selected.length) menu.setDefaultRoles(selected);
        const buttons = [new discord.ButtonBuilder().setCustomId(customId('role-clear')).setLabel('Notify no roles').setStyle(discord.ButtonStyle.Secondary),
            new discord.ButtonBuilder().setCustomId(customId('role-default')).setLabel('Use tracker defaults').setStyle(discord.ButtonStyle.Secondary),
            new discord.ButtonBuilder().setCustomId(customId('back')).setLabel('Back to device').setStyle(discord.ButtonStyle.Secondary),
        ];
        return {
            content: `Alert roles for **${label(device.name)}**${device.alertRoleIds == null ? ' (tracker defaults)' : ''}\n`
                + (selected.length ? selected.map((id) => `<@&${id}>`).join(' ') : 'No role mentions.'),
            components: [new discord.ActionRowBuilder().addComponents(menu), new discord.ActionRowBuilder().addComponents(buttons)],
            embeds: [], attachments: [], files: [],
        };
    }

    async #iconPicker(interaction, binding, device, query = '', page = 0) {
        const results = searchItemIcons(query, page);
        const customId = (action, index = results.page) => `rust-device:${interaction.user.id}:${binding.id}:${pairingKey(binding)}:${action}:${device.id}:${index}`;
        const components = [];
        if (results.items.length) {
            const menu = new discord.StringSelectMenuBuilder().setCustomId(customId('icon-save')).setPlaceholder('Choose the matching numbered icon')
                .addOptions(results.items.map((item, index) => ({ label: clip(`${index + 1}. ${item.name}`, 100), value: String(item.id) })));
            components.push(new discord.ActionRowBuilder().addComponents(menu));
        }
        const button = (action, text, index) => new discord.ButtonBuilder().setCustomId(customId(action, index)).setLabel(text).setStyle(discord.ButtonStyle.Secondary);
        components.push(new discord.ActionRowBuilder().addComponents(
            button('icon-page', 'Previous icons', results.page - 1).setDisabled(results.page === 0),
            button('icon-page', 'Next icons', results.page + 1).setDisabled(results.page + 1 >= results.pages),
            button('icon-search', 'Search icons'), button('icon-clear', 'Default icon'), button('back', 'Back'),
        ));
        const embed = { title: `Choose an icon · ${results.page + 1}/${Math.max(1, results.pages)}`, footer: { text: query || ' ' } };
        const files = [];
        if (results.items.length && interaction.appPermissions?.has([discord.PermissionFlagsBits.EmbedLinks, discord.PermissionFlagsBits.AttachFiles])) {
            files.push({ name: 'icons.png', attachment: await itemIconPickerImage(results.items) });
            embed.image = { url: 'attachment://icons.png' };
        }
        return { content: (query ? `Search: ${query}\n` : '') + `${results.total} icons. Choose an item for **${label(device.name)}**.`,
            embeds: interaction.appPermissions?.has(discord.PermissionFlagsBits.EmbedLinks) ? [embed] : [], files, attachments: [], components };
    }

    async #deviceControl(interaction) {
        const [, viewer, trackerId, key, action, id, rawPage] = interaction.customId.split(':');
        const { guildId, channelId } = interaction;
        if (viewer !== interaction.user.id) {
            throw new RustPlusError('device', 'This device menu has expired. Open /rust devices again.');
        }
        let binding = this.#tracker(interaction, trackerId, key);
        const page = Number(rawPage) || 0;
        let device = binding.devices?.find((entry) => entry.id === id);
        if (!['select', 'page'].includes(action) && !device) {
            throw new RustPlusError('device', 'That device is no longer paired with this channel.');
        }
        if (action === 'edit' || action === 'icon-search') {
            const searching = action === 'icon-search';
            const modal = new discord.ModalBuilder().setCustomId(interaction.customId.replace(`:${action}:`, searching ? ':icon-query:' : ':save:'))
                .setTitle(searching ? 'Search item icons' : clip(`Edit ${device.name}`, 45));
            const input = (name, text, value, max, required = false) => new discord.ActionRowBuilder().addComponents(
                new discord.TextInputBuilder().setCustomId(name).setLabel(text).setStyle(discord.TextInputStyle.Short)
                    .setValue(value || '').setMaxLength(max).setRequired(required),
            );
            if (searching) modal.addComponents(input('query', 'Item name or item ID (empty for all)', '', 80));
            else modal.addComponents(
                input('name', 'Device name', device.name, 80, true),
                input('alias', 'Chat commands (comma-separated, no prefix)', device.alias, MAX_DEVICE_ALIASES_LENGTH),
                input('image', 'Custom image HTTPS URL (optional)', device.image, 2048),
            );
            await interaction.showModal(modal);
            return;
        }
        await interaction.deferUpdate();
        binding = this.#tracker(interaction, trackerId, key);
        device = binding.devices?.find((entry) => entry.id === id);
        if (!['select', 'page'].includes(action) && !device) {
            throw new RustPlusError('device', 'That device is no longer paired with this channel.');
        }
        if ((action === 'notifications' || action === 'roles' || action.startsWith('role-')) && !supportsDeviceAlerts(device)) {
            throw new RustPlusError('device', 'This device does not support alerts.');
        }
        if (action === 'roles' || action.startsWith('role-')) {
            if (action !== 'roles') {
                const ids = action === 'role-default' ? null : action === 'role-clear' ? [] : interaction.values ?? [];
                if (ids?.length) {
                    await this.#validateRoles(interaction, ids);
                    binding = this.#tracker(interaction, trackerId, key);
                    device = binding.devices?.find((entry) => entry.id === id);
                    if (!supportsDeviceAlerts(device)) throw new RustPlusError('device', 'This device does not support alerts.');
                }
                await this.rustPlus.editDevice(guildId, channelId, trackerId, id, { alertRoleIds: ids });
            }
            const current = this.#tracker(interaction, trackerId, key);
            await interaction.editReply({ ...this.#alertRoles(interaction, current, current.devices.find((entry) => entry.id === id)), allowedMentions: noMentions });
            return;
        }
        if (['icon', 'icon-query', 'icon-page'].includes(action)) {
            const query = action === 'icon-query' ? interaction.fields.getTextInputValue('query').replace(/[\r\n]/g, ' ').trim().slice(0, 80)
                : action === 'icon-page' ? interaction.message?.embeds?.[0]?.footer?.text?.trim()
                    || /^Search: ([^\n]*)\n/.exec(interaction.message?.content || '')?.[1] || '' : '';
            const payload = await this.#iconPicker(interaction, binding, device, query, action === 'icon-page' ? page : 0);
            this.#tracker(interaction, trackerId, key);
            await interaction.editReply({ ...payload, allowedMentions: noMentions });
            return;
        }
        let selectedId = id;
        let inventoryPage = 0;
        let devicePage = Math.floor(Math.max(0, binding.devices.findIndex((entry) => entry.id === id)) / 25);
        let notice = '';
        if (action === 'back') { /* Return to the current device without changing it. */ }
        else if (action === 'select') selectedId = interaction.values?.[0];
        else if (action === 'page') { selectedId = null; devicePage = page; }
        else if (action === 'inventory') inventoryPage = page;
        else if (action === 'remove') {
            await this.rustPlus.removeDevice(guildId, channelId, trackerId, id);
            notice = `Removed ${label(device.name)}.`;
            selectedId = null;
        } else if (action === 'on' || action === 'off') {
            await this.rustPlus.setSwitch(guildId, channelId, trackerId, id, action === 'on', interaction.user.id);
        } else if (action === 'main-tc') {
            if (binding.mainTcId !== id) {
                await this.rustPlus.selectTc(guildId, channelId, trackerId, id);
                notice = 'Main TC updated and its alerts enabled.';
            }
        } else {
            let changes;
            if (action === 'favorite') changes = { favorite: !device.favorite };
            else if (action === 'notifications') changes = { notifications: !device.notifications };
            else if (action === 'mode' && device.kind === 'switch') changes = { action: device.action === 'toggle' ? 'status' : 'toggle' };
            else if (action === 'icon-save') changes = { iconItemId: Number(interaction.values?.[0]), image: null };
            else if (action === 'icon-clear') changes = { iconItemId: null, image: null };
            else if (action === 'save') {
                const image = interaction.fields.getTextInputValue('image').trim() || null;
                changes = { name: interaction.fields.getTextInputValue('name').trim(), alias: interaction.fields.getTextInputValue('alias').trim(),
                    image, ...(image && { iconItemId: null }) };
            }
            else throw new RustPlusError('device', 'This device action is unavailable. Open /rust devices again.');
            await this.rustPlus.editDevice(guildId, channelId, trackerId, id, changes);
        }
        const current = this.#tracker(interaction, trackerId, key);
        await interaction.editReply({ ...await this.#devices(interaction, current, selectedId, devicePage, inventoryPage, notice), allowedMentions: noMentions });
    }

    async #widgetControl(interaction) {
        const [, trackerId, key, action] = interaction.customId.split(':');
        const { guildId, channelId } = interaction;
        const currentBinding = () => {
            const binding = this.#tracker(interaction, trackerId, key);
            if (binding.widgetMessageId !== interaction.message?.id || action !== 'prune') {
                throw new RustPlusError('pairing', 'This status widget has changed. Use the current widget or /rust devices.');
            }
            return binding;
        };
        currentBinding();
        await interaction.deferReply({ flags: discord.MessageFlags.Ephemeral });
        currentBinding();
        const removed = await this.rustPlus.pruneDevices(guildId, channelId, trackerId, interaction.user.id);
        currentBinding();
        await interaction.editReply({
            content: removed ? `Removed ${removed} unresponsive device${removed === 1 ? '' : 's'}.` : 'No confirmed unresponsive devices to remove.',
            allowedMentions: noMentions,
        });
    }
}
