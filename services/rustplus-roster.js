const names = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

// These characters can end a masked link or become formatting inside its label.
// Ordinary punctuation, including single pipes and underscores in usernames, stays literal.
const needsPlainName = /[\\[\]`*]|\|\||~~|__|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/u;

function nameLabel(name, limit) {
    const chars = [...String(name || 'Unknown').replace(/\s+/gu, ' ').trim()];
    const text = chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
    return (text || 'Unknown').replaceAll('<', '<\u200b').replaceAll('@', '@\u200b');
}

function plainName(text) {
    return text.replace(/[\\[\]*_`]/gu, '\\$&').replace(/\|\||~~/gu, pair => '\\' + pair[0] + '\\' + pair[1])
        .replace(/^(?=(?:#{1,3}|-#|[-+>]|>>>|\d+\.)\s)/u, '\u200b')
        .replace(/\b(https?:|www\.|discord\.gg\/)/giu, '$1\u200b');
}

function memberText(member, settings, limit, mentions, sectionGroup) {
    const linked = /^\d{17,20}$/.test(member.discordId);
    const group = linked && member.roleGroup;
    const warning = linked && member.roleMismatch && settings.groups?.length ? settings.warningEmoji || '⚠️' : '';
    const emoji = group && group !== sectionGroup ? group.emoji : warning;
    const afk = member.online && member.afk ? '💤 ' : '';
    const raw = nameLabel(member.name, limit || 12);
    let name = plainName(raw);
    if (linked) {
        const profile = 'https://discord.com/users/' + member.discordId;
        if (mentions) name = (limit ? name + ' ' : '') + '<@' + member.discordId + '>';
        else if (needsPlainName.test(raw)) name += ' [↗](' + profile + ')';
        else name = '[' + raw + '](' + profile + ')';
    }
    if (member.paired) name = '***' + name + '***';
    const killer = member.killerName && limit > 6 ? ' (' + plainName(nameLabel(member.killerName, limit === 64 ? 64 : 8)) + ')' : '';
    return afk + (emoji ? emoji + ' ' : '') + name + (member.alive === false ? ' 💀' + killer : '');
}

function rosterSections(team, settings) {
    const sorted = [...team].sort((a, b) => Number(Boolean(a.online && a.afk)) - Number(Boolean(b.online && b.afk))
        || names.compare(a.name || '', b.name || '') || names.compare(a.steamId || '', b.steamId || ''));
    const groups = new Map((settings.groups || []).filter(group => group.separate).map(group => [group, []]));
    const other = [];
    const offline = [];
    for (const member of sorted) {
        if (member.online) (groups.get(member.sectionGroup ?? member.roleGroup) || other).push(member);
        else offline.push(member);
    }
    const online = [];
    for (const [group, members] of groups) {
        // A figure space keeps a heading's emoji next to its name with a visible gap.
        if (members.length) online.push({ heading: (group.emoji ? group.emoji + '\u2007' : '') + plainName(nameLabel(group.name, 40)), members, group });
    }
    if (other.length) online.push({ members: other });
    const count = team.length - offline.length;
    return [
        { heading: `**🟢 Online ${count}/${team.length}**\n\n`, blocks: online, count },
        { heading: '**⚫ Offline**\n', blocks: [{ members: offline }], count: offline.length },
    ];
}

function packSection(section, settings, limit, mentions, budget) {
    let text = section.heading;
    let shown = 0;
    for (const block of section.blocks) {
        let separator = shown ? '\n\n' : '';
        if (block.heading) separator += `**${block.heading}**\n`;
        for (const [index, member] of block.members.entries()) {
            if (index) separator = index % 4 === 0 ? '\n' : ' · ';
            const entry = memberText(member, settings, limit, mentions, block.group);
            if (text.length + separator.length + entry.length > budget) {
                return { text: shown ? text : text + '…', shown };
            }
            text += separator + entry;
            shown++;
        }
    }
    return { text: shown ? text : text + '—', shown };
}

export function rosterText(team, settings = {}, budget) {
    const sections = rosterSections(team, settings);
    // Preserve Rust names first. Native mentions use less space and still open the profile.
    for (const [limit, mentions] of [[64, false], [24, false], [12, false], [12, true], [6, true], [0, true]]) {
        const online = packSection(sections[0], settings, limit, mentions, budget);
        if (online.shown < sections[0].count) continue;
        const remaining = budget - online.text.length - 2;
        const offline = packSection(sections[1], settings, limit, mentions, remaining);
        if (offline.shown === sections[1].count && offline.text.length <= remaining) return online.text + '\n\n' + offline.text;
    }
    // Give both online and offline members space even if the full team exceeds one message.
    const more = count => '… ' + count + ' more teammates';
    const headers = sections.reduce((sum, section) => sum + section.heading.length + 1, 0);
    const available = budget - headers - more(team.length).length - 3;
    const results = sections.map(section => packSection(section, settings, 0, true,
        section.heading.length + 1 + Math.floor(available * section.count / team.length)));
    const omitted = team.length - results.reduce((sum, result) => sum + result.shown, 0);
    return results.map(result => result.text).join('\n\n') + '\n' + more(omitted);
}
