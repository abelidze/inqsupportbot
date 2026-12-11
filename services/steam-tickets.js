import { createHash } from 'node:crypto';
import discord from 'discord.js';
import { isSteamUserId, SteamApi, SteamTicketError } from '../api/steam.js';
import { checkTicketRole, SteamRoles } from './steam-roles.js';

const privateFlags = { flags: discord.MessageFlags.Ephemeral };
const noMentions = { parse: [] };
const signupDefaults = {
    signupTitle: 'Join Steam role ticket', steamLabel: 'Steam64ID or Steam profile URL', steamPlaceholder: '',
    welcome: 'Welcome!', leave: 'See you later!',
};
const panelColors = {
    Default: null, Red: 0xff0000, Orange: 0xff8000, Yellow: 0xffd700, Green: 0x2ecc71,
    Blue: 0x3498db, Purple: 0x9b59b6, Pink: 0xff69b4, White: 0xffffff, Black: 0x000000,
};
const hexColor = /^#?([0-9a-f]{6})$/i;
const colorOption = opt => opt.setName('color').setDescription('Panel border color. Choose a color, enter #RRGGBB, or select Default to clear.')
    .setAutocomplete(true);
const ticketOption = opt => opt.setName('ticket').setDescription('Ticket title or message ID').setAutocomplete(true);
const discordOption = opt => opt.setName('discord_id').setDescription('Exact Discord user ID');
const steamOption = opt => opt.setName('steam_id').setDescription('Exact Steam64ID');
const command = new discord.SlashCommandBuilder()
    .setName('steam').setDescription('Manage Steam role tickets and the player directory')
    .setDefaultMemberPermissions(discord.PermissionFlagsBits.Administrator)
    .addSubcommand(sub => sub.setName('ticket').setDescription('Post or edit a Steam role ticket')
        .addRoleOption(opt => opt.setName('role').setDescription('Role to grant (required for a new ticket)'))
        .addStringOption(opt => opt.setName('edit').setDescription('Existing ticket to edit').setAutocomplete(true))
        .addStringOption(colorOption))
    .addSubcommand(sub => sub.setName('list').setDescription('Browse players or look up an exact global profile')
        .addStringOption(ticketOption).addStringOption(steamOption).addStringOption(discordOption))
    .addSubcommand(sub => sub.setName('add').setDescription('Remember or update a player in this guild')
        .addStringOption(opt => discordOption(opt).setRequired(true))
        .addStringOption(opt => steamOption(opt).setRequired(true)))
    .addSubcommand(sub => sub.setName('clear').setDescription('Forget one player or all players in this guild')
        .addStringOption(discordOption))
    .toJSON();

const row = (...components) => new discord.ActionRowBuilder().addComponents(...components);
const button = (id, label, style = discord.ButtonStyle.Secondary) =>
    new discord.ButtonBuilder().setCustomId('steam:' + id).setLabel(label).setStyle(style);
const isAdmin = interaction => (interaction.guild.members.cache.get(interaction.user.id)?.permissions ?? interaction.memberPermissions)
    ?.has(discord.PermissionFlagsBits.Administrator);
function requireAdmin(interaction) {
    if (!isAdmin(interaction)) throw new SteamTicketError('Only guild administrators can manage Steam tickets.');
}
function discordId(value) {
    if (!/^[1-9]\d{14,19}$/.test(value) || BigInt(value) > 0xffffffffffffffffn) {
        throw new SteamTicketError('Enter a valid Discord user ID.');
    }
    return value;
}

function field(id, label, max, value, { optional, paragraph, placeholder } = {}) {
    const input = new discord.TextInputBuilder().setCustomId(id).setLabel(label)
        .setStyle(paragraph ? discord.TextInputStyle.Paragraph : discord.TextInputStyle.Short).setRequired(!optional).setMaxLength(max);
    if (value) input.setValue(value);
    if (placeholder) input.setPlaceholder(placeholder);
    return row(input);
}

function panelColor(input) {
    const value = input.trim();
    const name = Object.keys(panelColors).find(name => name.toLowerCase() === value.toLowerCase());
    if (name) return panelColors[name];
    const match = value.match(hexColor);
    if (!match) throw new SteamTicketError('Choose a panel color or enter a six-digit hex color such as #FF0000.');
    return Number.parseInt(match[1], 16);
}

function buttonLabel(value) {
    const text = value.trim();
    if (!text || text.length > 80 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) {
        throw new SteamTicketError('Enter 1 to 80 characters on one line for each button label.');
    }
    return text;
}

function panelForm(ticket, roleId, color) {
    const id = ticket ? `steam:edit:${ticket.id}:${ticket.revision}:${roleId}` : 'steam:create:' + roleId;
    return new discord.ModalBuilder()
        .setCustomId(color ? `${id}:${panelColor(color) ?? 'default'}` : id)
        .setTitle(ticket ? 'Edit Steam ticket' : 'Create Steam ticket')
        .addComponents(field('title', 'Title', 256, ticket?.title),
            field('description', 'Description', 4000, ticket?.description, { paragraph: true }),
            field('image', 'Image URL (optional)', 2048, ticket?.image, { optional: true }),
            field('joinLabel', 'Join button text', 80, ticket?.joinLabel ?? 'Join'),
            field('leaveLabel', 'Leave button text', 80, ticket?.leaveLabel ?? 'Leave'));
}

function signupForm(ticket) {
    const text = { ...signupDefaults, ...ticket };
    return new discord.ModalBuilder().setCustomId(`steam:signup:${ticket.id}:${ticket.revision}`)
        .setTitle('Edit signup form and replies').addComponents(
            field('signupTitle', 'Signup form title', 45, text.signupTitle),
            field('steamLabel', 'Steam profile field label', 45, text.steamLabel),
            field('steamPlaceholder', 'Steam profile field placeholder (optional)', 100, text.steamPlaceholder, { optional: true }),
            field('welcome', 'Private welcome message', 2000, text.welcome, { optional: true, paragraph: true }),
            field('leave', 'Private leave message', 2000, text.leave, { optional: true, paragraph: true }));
}

function signupButton(userId, ticketId) {
    return button(`wording:${userId}:${ticketId}`, 'Edit signup form and replies');
}

function panelMessage(ticket) {
    return {
        embeds: [{ title: ticket.title, description: ticket.description,
            ...(ticket.color != null && { color: ticket.color }),
            ...(ticket.image && { image: { url: ticket.image } }) }],
        components: [row(button('join', ticket.joinLabel ?? 'Join', discord.ButtonStyle.Success).setEmoji('✅'),
            button('leave', ticket.leaveLabel ?? 'Leave'))],
        allowedMentions: noMentions,
    };
}

const clean = value => discord.escapeMarkdown(value.replace(/[\r\n]/g, ' '));
const players = n => `${n} player${n === 1 ? '' : 's'}`;
function directory(roles, interaction, filter, value, page = 0) {
    const { guildId } = interaction;
    let profiles;
    let heading = 'Steam directory';
    if (filter === 'discord_id') {
        profiles = [roles.profiles.get(discordId(value))].filter(Boolean);
    } else if (filter === 'steam_id') {
        if (!isSteamUserId(value)) throw new SteamTicketError('Enter an exact Steam64ID.');
        profiles = [...roles.profiles.values()].filter(profile => profile.steamId === value);
    } else {
        profiles = roles.guildProfiles(guildId);
        if (filter === 'ticket') {
            const ticket = roles.tickets.get(value);
            if (ticket?.guildId !== guildId) throw new SteamTicketError('Choose a ticket from this guild.');
            heading = ticket.title;
            profiles = profiles.filter(profile => Object.hasOwn(profile.guilds[guildId].tickets, value));
        }
    }
    const entries = [];
    for (const profile of profiles.sort((a, b) => a.discordId.localeCompare(b.discordId))) {
        const source = profile.guilds[guildId];
        const lines = [];
        if (filter !== 'ticket' && source?.manual) lines.push('Manually added in this guild');
        for (const [id, held] of Object.entries(source?.tickets ?? {})) {
            if (filter === 'ticket' && id !== value) continue;
            const ticket = roles.tickets.get(id);
            let status = held ? 'active' : 'left';
            if (ticket?.closed) status += ' · panel closed';
            else if (held && held !== ticket?.roleId) status += ' · role change pending';
            lines.push(`${clean((ticket?.title ?? id).slice(0, 64))} · ${status}`);
        }
        if (!lines.length) lines.push('No memberships in this guild');
        const identity = `<@${profile.discordId}> · [${profile.steamId}](https://steamcommunity.com/profiles/${profile.steamId}/)`;
        const review = source?.banReview;
        const name = clean(profile.name.slice(0, 80));
        if (review) lines.unshift(review.steamId === profile.steamId ? review.reason : `${review.reason} (previous SteamID ${review.steamId})`);
        for (let start = 0; start < lines.length; start += 5) {
            entries.push({ name: review ? '⚠ Manual review · ' + name : name, value: [identity, ...lines.slice(start, start + 5)].join('\n') });
        }
    }
    const pages = Math.max(1, Math.ceil(entries.length / 5));
    page = Math.max(0, Math.min(page, pages - 1));
    const prefix = `page:${interaction.user.id}:${filter}:${value}:`;
    return {
        embeds: [{ title: heading, fields: entries.slice(page * 5, page * 5 + 5),
            ...(!entries.length && { description: 'No matching players.' }),
            ...(profiles.length === 1 && profiles[0].avatar && { thumbnail: { url: profiles[0].avatar } }),
            footer: { text: `Self-reported Steam profiles · ${players(profiles.length)} · Page ${page + 1}/${pages}` } }],
        components: pages === 1 ? [] : [row(button(prefix + (page - 1), 'Previous').setDisabled(page === 0),
            button(prefix + (page + 1), 'Next').setDisabled(page === pages - 1))],
        allowedMentions: noMentions,
    };
}

function clearSelection(roles, guildId) {
    const ids = roles.guildProfiles(guildId).map(profile => profile.discordId).sort();
    const digest = createHash('sha256').update(guildId + '/' + ids.join(',')).digest('hex').slice(0, 20);
    return { ids, digest };
}

export class SteamTicketService {
    constructor({ client, profiles, tickets, config, steam = new SteamApi({ config }), now }) {
        this.client = client;
        this.roles = new SteamRoles({ profiles, tickets, steam, now });
    }

    start() {
        const register = guild => {
            if (guild.available !== false) this.client.application.commands.create(command, guild.id)
                .catch(() => console.warn(`[Steam] Could not register /steam in guild ${guild.id}.`));
        };
        const ready = () => this.client.guilds.cache.forEach(register);
        if (this.client.isReady()) ready();
        else this.client.once(discord.Events.ClientReady, ready);
        const onGuild = guild => { if (this.client.isReady()) register(guild); };
        this.client.on(discord.Events.GuildCreate, onGuild);
        this.client.on(discord.Events.GuildAvailable, onGuild);
        const onError = e => console.warn('[Steam] Discord event failed', e.code ?? e.name);
        const close = message => this.roles.close(message.id).catch(onError);
        this.client.on(discord.Events.MessageDelete, close);
        this.client.on(discord.Events.MessageBulkDelete, messages => messages.forEach(close));
        const closeChannel = channel => {
            for (const ticket of this.roles.tickets.values()) if (ticket.channelId === channel.id && !ticket.closed) close(ticket);
        };
        this.client.on(discord.Events.ChannelDelete, closeChannel);
        this.client.on(discord.Events.ThreadDelete, closeChannel);
        this.client.on(discord.Events.GuildMemberRemove, member => this.roles.memberLeft(member.guild.id, member.id).catch(onError));
        this.client.on(discord.Events.InteractionCreate, interaction => this.handle(interaction).catch(onError));
    }

    async handle(interaction) {
        if (!interaction.guild || (interaction.commandName !== 'steam' && !interaction.customId?.startsWith('steam:'))) return;
        try {
            if (interaction.isAutocomplete()) {
                if (!isAdmin(interaction)) return await interaction.respond([]);
                const focused = interaction.options.getFocused(true);
                const query = focused.value.trim().toLowerCase();
                if (focused.name === 'color') {
                    const choices = Object.keys(panelColors).filter(name => name.toLowerCase().includes(query))
                        .map(name => ({ name, value: name }));
                    const hex = query.match(hexColor);
                    if (hex) {
                        const value = '#' + hex[1].toUpperCase();
                        choices.push({ name: value, value });
                    }
                    return await interaction.respond(choices);
                }
                const includeClosed = interaction.options.getSubcommand() === 'list';
                const choices = [...this.roles.tickets.values()]
                    .filter(t => t.guildId === interaction.guildId && (includeClosed || !t.closed))
                    .map(t => ({ name: t.title.slice(0, 58) + ' · #' + (interaction.guild.channels.cache.get(t.channelId)?.name ?? t.channelId)
                        + (t.closed ? ' (closed)' : ''), value: t.id }))
                    .filter(c => (c.name + ' ' + c.value).toLowerCase().includes(query)).slice(0, 25)
                    .map(c => ({ ...c, name: c.name.slice(0, 100) }));
                return await interaction.respond(choices);
            }
            if (interaction.isChatInputCommand()) return await this.#command(interaction);
            const [, action, ...args] = interaction.customId.split(':');
            const submitted = interaction.isModalSubmit() && action === 'submit';
            if (submitted || (interaction.isButton() && ['join', 'leave'].includes(action))) {
                const id = submitted ? args[0] : interaction.message.id;
                const ticket = this.roles.ticket(interaction.guildId, id, interaction.channelId);
                if (submitted && interaction.message && interaction.message.id !== id) throw new SteamTicketError('Open the current ticket and try again.');
                if (action === 'join') {
                    this.roles.checkCooldown(interaction.user.id);
                    if (!this.roles.profiles.has(interaction.user.id)) {
                        return await interaction.showModal(new discord.ModalBuilder().setCustomId('steam:submit:' + ticket.id)
                            .setTitle(ticket.signupTitle ?? signupDefaults.signupTitle)
                            .addComponents(field('steam', ticket.steamLabel ?? signupDefaults.steamLabel, 512, '',
                                { placeholder: ticket.steamPlaceholder })));
                    }
                }
                await interaction.deferReply(privateFlags);
                if (action === 'leave') await this.roles.leave(interaction.guild, id, interaction.user.id);
                else await this.roles.join(interaction.guild, id, interaction.user.id, submitted ? interaction.fields.getTextInputValue('steam') : undefined);
                const reply = action === 'leave' ? 'leave' : 'welcome';
                const current = this.roles.tickets.get(id);
                return await interaction.editReply({ content: current[reply] ?? signupDefaults[reply], allowedMentions: noMentions });
            }
            requireAdmin(interaction);
            if (interaction.isModalSubmit() && ['edit', 'create'].includes(action)) return await this.#savePanel(interaction, action, args);
            if (interaction.isModalSubmit() && action === 'signup') {
                await interaction.deferReply(privateFlags);
                const ticket = { ...this.roles.ticket(interaction.guildId, args[0]) };
                for (const [key, fallback] of Object.entries(signupDefaults)) {
                    ticket[key] = interaction.fields.getTextInputValue(key).trim() || fallback;
                }
                await this.roles.edit(ticket, Number(args[1]), () => requireAdmin(interaction));
                return await interaction.editReply('Signup form and private replies updated.');
            }
            if (!interaction.isButton() || args[0] !== interaction.user.id) throw new SteamTicketError('Run /steam to open your own controls.');
            if (action === 'panel' || action === 'wording') {
                const ticket = this.roles.ticket(interaction.guildId, args[1]);
                return await interaction.showModal(action === 'panel' ? panelForm(ticket, ticket.roleId) : signupForm(ticket));
            }
            if (action === 'page') return await interaction.update(directory(this.roles, interaction, args[1], args[2], Number(args[3])));
            if (action === 'cancel') return await interaction.update({ content: 'Clear cancelled.', components: [] });
            if (action === 'clear') {
                const { ids, digest } = clearSelection(this.roles, interaction.guildId);
                if (digest !== args[1]) throw new SteamTicketError('The directory changed. Run /steam clear again to review the count.');
                await interaction.deferUpdate();
                let removed = 0;
                for (const id of ids) {
                    if (await this.roles.forget(interaction.guildId, id, () => requireAdmin(interaction))) removed++;
                }
                return await interaction.editReply({ content: `Cleared ${players(removed)} from this guild’s directory.`, components: [] });
            }
        } catch (error) {
            if (interaction.isAutocomplete()) return await interaction.respond([]);
            const content = error instanceof SteamTicketError ? error.message
                : 'Discord could not finish the update. Check the bot’s permissions and try again.';
            if (!(error instanceof SteamTicketError)) console.warn('[Steam] Interaction failed', error.code ?? error.name);
            if (interaction.deferred || interaction.replied) return await interaction.editReply({ content, components: [], embeds: [] });
            return await interaction.reply({ ...privateFlags, content });
        }
    }

    async #command(interaction) {
        requireAdmin(interaction);
        const sub = interaction.options.getSubcommand();
        const option = key => interaction.options.getString(key);
        if (sub === 'ticket') {
            const edit = option('edit');
            const ticket = edit ? this.roles.ticket(interaction.guildId, edit) : null;
            const selectedRole = interaction.options.getRole('role');
            const color = option('color');
            if (ticket && !selectedRole && !color) {
                return interaction.reply({ ...privateFlags, content: 'What would you like to edit?',
                    components: [row(button(`panel:${interaction.user.id}:${edit}`, 'Edit ticket panel'), signupButton(interaction.user.id, edit))] });
            }
            const role = selectedRole ?? interaction.guild.roles.cache.get(ticket?.roleId);
            if (!edit && !role) throw new SteamTicketError('Choose a role for a new ticket, or select a ticket to edit.');
            checkTicketRole(interaction.guild, role);
            return interaction.showModal(panelForm(ticket, role.id, color));
        }
        if (sub === 'list') {
            const filters = ['ticket', 'steam_id', 'discord_id'].filter(key => option(key));
            if (filters.length > 1) throw new SteamTicketError('Choose one directory filter per lookup.');
            const filter = filters[0] ?? 'guild';
            return interaction.reply({ ...privateFlags, ...directory(this.roles, interaction, filter, filters.length ? option(filter) : '-') });
        }
        const specified = option('discord_id');
        const id = specified && discordId(specified);
        if (sub === 'add') {
            await interaction.deferReply(privateFlags);
            await this.roles.add(interaction.guildId, id, option('steam_id'), () => requireAdmin(interaction));
            return interaction.editReply('Steam profile saved for this guild.');
        }
        if (sub === 'clear' && id) {
            await interaction.deferReply(privateFlags);
            const removed = await this.roles.forget(interaction.guildId, id, () => requireAdmin(interaction));
            return interaction.editReply(removed ? 'Forgot this player in this guild.' : 'This guild has no record for that player.');
        }
        if (sub === 'clear') {
            const { ids, digest } = clearSelection(this.roles, interaction.guildId);
            if (!ids.length) return interaction.reply({ ...privateFlags, content: 'This guild has no remembered players.' });
            const confirm = button(`clear:${interaction.user.id}:${digest}`, 'Forget all', discord.ButtonStyle.Danger);
            return interaction.reply({ ...privateFlags, content: `Forget ${players(ids.length)} remembered by this guild?`,
                components: [row(confirm, button('cancel:' + interaction.user.id, 'Cancel'))] });
        }
        throw new SteamTicketError('This command has changed. Use /steam ticket and select a ticket to edit.');
    }

    async #savePanel(interaction, action, args) {
        await interaction.deferReply(privateFlags);
        const existing = action === 'edit' ? this.roles.ticket(interaction.guildId, args[0]) : null;
        const roleId = action === 'edit' ? args[2] : args[0];
        const color = action === 'edit' ? args[3] : args[1];
        if (!interaction.fields.fields.has('joinLabel')) throw new SteamTicketError('This form has changed. Run /steam ticket to open it again.');
        const ticket = { ...existing, guildId: interaction.guildId, channelId: existing?.channelId ?? interaction.channelId, roleId,
            title: interaction.fields.getTextInputValue('title').trim(), description: interaction.fields.getTextInputValue('description').trim(),
            image: interaction.fields.getTextInputValue('image').trim(),
            joinLabel: buttonLabel(interaction.fields.getTextInputValue('joinLabel')),
            leaveLabel: buttonLabel(interaction.fields.getTextInputValue('leaveLabel')) };
        if (color !== undefined) ticket.color = color === 'default' ? null : Number(color);
        if (!ticket.title || !ticket.description) throw new SteamTicketError('Enter a title and description.');
        if (ticket.image && (!URL.canParse(ticket.image) || !['http:', 'https:'].includes(new URL(ticket.image).protocol))) {
            throw new SteamTicketError('Enter a complete HTTP or HTTPS image URL.');
        }
        try {
            const channel = await interaction.guild.channels.fetch(ticket.channelId);
            if (!channel?.isSendable() || !channel.permissionsFor(this.client.user)?.has(discord.PermissionFlagsBits.EmbedLinks)) {
                throw new SteamTicketError('The bot needs permission to send messages and embed links in the panel channel.');
            }
            checkTicketRole(interaction.guild, await interaction.guild.roles.fetch(roleId, { force: true }));
            const payload = panelMessage(ticket);
            if (!existing) {
                requireAdmin(interaction);
                const message = await channel.send(payload);
                this.roles.tickets.set(message.id, { ...ticket, id: message.id, revision: 1 });
                return await interaction.editReply({ content: 'Steam ticket posted.',
                    components: [row(signupButton(interaction.user.id, message.id))] });
            }
            await this.roles.edit(ticket, Number(args[1]), () => {
                requireAdmin(interaction);
                return channel.messages.edit(ticket.id, payload);
            });
        } catch (error) {
            if (!existing || ![10003, 10008].includes(error.code)) throw error;
            await this.roles.close(ticket.id);
            throw new SteamTicketError('The ticket panel was deleted.');
        }
        const pending = await this.roles.migrate(interaction.guild, ticket.id);
        return interaction.editReply({ content: pending ? `Panel saved. Role changes are pending for ${players(pending)}. Edit and save the ticket again to retry.`
            : 'Steam ticket updated.', components: [row(signupButton(interaction.user.id, ticket.id))] });
    }
}
