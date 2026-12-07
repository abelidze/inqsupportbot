import config from './config/index.cjs';
import discord from 'discord.js';
import { HttpClient } from './utils.js';
import { YoutubeClient } from './api/youtube.js';
import { BroadcastService } from './services/broadcast.js';
import { ChatService } from './services/chat.js';
import { ConfigSyncService } from './services/config-sync.js';
import { ControlService } from './services/control.js';
import { DiscordService } from './services/discord.js';
import { DonationAlertsService } from './services/alerts.js';
import { TelegramService } from './services/telegram.js';
import { TwitchService } from './services/twitch.js';
import { WebSocketService } from './services/web.js';
import { YoutubeService } from './services/youtube.js';
import { RustPlusService } from './services/rustplus-manager.js';

const applyEnvOverrides = () => {
    if (process.env.REDIS_HOST) {
        config.REDIS_HOST = process.env.REDIS_HOST;
    }

    if (process.env.REDIS_PORT) {
        const redisPort = Number.parseInt(process.env.REDIS_PORT, 10);
        if (!Number.isNaN(redisPort)) {
            config.REDIS_PORT = redisPort;
        }
    }

    if (process.env.REDIS_PASS) {
        config.REDIS_PASS = process.env.REDIS_PASS;
    }

    if (process.env.API_BASE_URL) {
        config.API_OPTIONS.baseURL = process.env.API_BASE_URL;
    }

    if (config.TWITCH?.eventsub) {
        if (process.env.TWITCH_EVENTSUB_HOST) {
            config.TWITCH.eventsub.host = process.env.TWITCH_EVENTSUB_HOST;
        }

        if (process.env.TWITCH_EVENTSUB_PATH) {
            config.TWITCH.eventsub.path = process.env.TWITCH_EVENTSUB_PATH;
        }
    }
};

applyEnvOverrides();

const backendClient = new HttpClient(config.API_OPTIONS);
const youtubeClient = new YoutubeClient(config.YOUTUBE);
const discordClient = new discord.Client({
    intents: [
        discord.GatewayIntentBits.Guilds,
        discord.GatewayIntentBits.GuildMembers,
        discord.GatewayIntentBits.GuildMessages,
        discord.GatewayIntentBits.GuildMessageReactions,
        discord.GatewayIntentBits.GuildVoiceStates,
        discord.GatewayIntentBits.MessageContent,
        discord.GatewayIntentBits.DirectMessages,
        discord.GatewayIntentBits.DirectMessageTyping,
    ],
    partials: [
        discord.Partials.GuildMember,
        discord.Partials.Message,
        discord.Partials.Channel,
        discord.Partials.Reaction,
        discord.Partials.User,
    ],
});

let donationAlertsService;
const chatService = new ChatService({
    config,
    backendClient,
    getLastSongText: (fallback) => (donationAlertsService ? donationAlertsService.getLastSongText(fallback) : fallback),
});
const telegramService = new TelegramService({ config, chatService });
const twitchService = new TwitchService({
    config,
    chatService,
    discordClient,
    telegramService,
});
const broadcastService = new BroadcastService({
    config,
    twitchClient: twitchService.client,
    youtubeClient,
});

donationAlertsService = new DonationAlertsService({ config, broadcastService });

const rustPlusService = new RustPlusService({ config, discordClient });
const webSocketService = new WebSocketService({
    config, discordClient,
    handleRequest: (req, res) => rustPlusService?.loginWeb?.handle(req, res),
});
const discordService = new DiscordService({
    config,
    backendClient,
    chatService,
    webSocketService,
    discordClient,
});
const youtubeService = new YoutubeService({ config, youtubeClient, chatService });
const configSyncService = new ConfigSyncService({ config });
const controlService = new ControlService({ config });

const main = async () => {
    controlService.start();
    await configSyncService.start();
    webSocketService.start();
    donationAlertsService.start();
    chatService.updateData();
    youtubeService.start();
    telegramService.start();
    twitchService.start();
    discordService.start();
    rustPlusService.start();
    process.once('exit', () => rustPlusService.stop());
};

main().catch((error) => {
    console.error('[Server:FATAL]', error);
    process.exit(1);
});
