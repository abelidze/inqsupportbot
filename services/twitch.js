import { AppTokenAuthProvider, StaticAuthProvider } from '@twurple/auth';
import { ApiClient } from '@twurple/api';
import { ChatClient } from '@twurple/chat';
import { EventSubHttpListener, ReverseProxyAdapter } from '@twurple/eventsub-http';
import { NgrokAdapter } from '@twurple/eventsub-ngrok';
import { template } from '../utils.js';

const DEBUG_STREAM_COMMAND_PATTERN = /^!stream(?:\s+([a-z0-9_-]+))?\s*$/i;

export class TwitchService {
    constructor({ config, chatService, discordClient, telegramService }) {
        this.config = config;
        this.chatService = chatService;
        this.api = new ApiClient({
            authProvider: new AppTokenAuthProvider(config.TWITCH_CLIENT_ID, config.TWITCH_SECRET),
            logger: config.TWITCH.logger,
        });
        let adapter = null;
        if (config.TWITCH.eventsub) {
            adapter = new ReverseProxyAdapter({
                hostName: config.TWITCH.eventsub.host,
                pathPrefix: config.TWITCH.eventsub.path,
                usePathPrefixInHandlers: true,
                port: 8443,
            });
        } else {
            adapter = new NgrokAdapter({
                port: 8443,
                ngrokConfig: {
                    authtoken: config.NGROK
                },
            });
        }
        this.events = new EventSubHttpListener({
            adapter,
            apiClient: this.api,
            secret: config.TWITCH_SECRET,
        });
        this.chat = new ChatClient({
            authProvider: new StaticAuthProvider(config.TWITCH_CLIENT_ID, config.TWITCH_TOKEN),
            channels: config.TWITCH.channels,
        });
        this.discordClient = discordClient;
        this.telegramService = telegramService;

        if (this.config.debug) {
            this.chatService.registerCommand(
                DEBUG_STREAM_COMMAND_PATTERN,
                ({ match }) => this.simulateStreamOnline(match[1]),
            );
        }
    }

    async simulateStreamOnline(streamerName) {
        if (!this.config.debug) {
            throw new Error('Debug mode is disabled.');
        }

        const requestedName = String(streamerName || '').trim().toLowerCase();
        if (!requestedName) {
            return 'Usage: !stream <streamer_name>';
        }

        const configuredName = Object.keys(this.config.TWITCH.streamers).find(
            (name) => name.toLowerCase() === requestedName,
        );
        if (!configuredName) {
            return `Streamer "${requestedName}" is not configured.`;
        }

        const streamer = this.config.TWITCH.streamers[configuredName];
        const results = await this.#sendStreamOnlineNotifications(
            {
                name: configuredName,
                displayName: configuredName,
            },
            streamer.notification,
        );
        if (results.length === 0) {
            return `No notification channels are configured for ${configuredName}.`;
        }

        const sent = results.filter((result) => result.sent).map((result) => result.channel);
        const failed = results.filter((result) => !result.sent);
        if (failed.length === 0) {
            return `Simulated stream notification for ${configuredName}: ${sent.join(', ')}.`;
        }

        const errors = failed
            .map((result) => `${result.channel}: ${result.error?.message || result.error}`)
            .join('; ');
        return `Simulation for ${configuredName} sent to ${sent.join(', ') || 'none'}; failed: ${errors}.`;
    }

    start() {
        this.chat.onAuthenticationSuccess(async () => {
            console.log('[Twitch] Hi, %s!', this.chat.irc.currentNick);
            for (const [ username, settings ] of Object.entries(this.config.TWITCH.streamers)) {
                if (!settings.notification) {
                    continue;
                }
                const user = await this.api.users.getUserByName(username);
                if (user) {
                    const stream = await user.getStream();
                    console.log(`[Twitch] ${user.displayName} is ${stream ? 'LIVE' : 'OFFLINE'}`);

                    this.events.onStreamOnline(user, async () => {
                        const streamer = this.config.TWITCH.streamers[user.name];
                        await this.#sendStreamOnlineNotifications(user, streamer?.notification);
                        console.log(`[Twitch] ${user.displayName} is LIVE`);
                    });

                    this.events.onStreamOffline(user, async () => {
                        console.log(`[Twitch] ${user.displayName} is OFFLINE`);
                    });
                }
            }

            const subs = await this.api.eventSub.getSubscriptions();
            console.log('[Twitch] SUBSCRIPTIONS', subs.data.map(x =>
                `ID: ${x.id}, Cost: ${x.cost}, Type: ${x.type}, Status: ${x.status}, Condition: ${JSON.stringify(x.condition)}`));
        });

        this.chat.onMessage((channel, user, text, msg) => {
            if (user == this.chat.irc.currentNick || user.match(this.config.IGNORE)) {
                return;
            }
            this.chatService.questionHandler(
                channel,
                `t${msg.userInfo.userId}`,
                user,
                text.trim(),
                (answer) => {
                    if (this.chatService.isIgnorableAnswer(answer)) {
                        return;
                    }
                    this.chat.say(channel, `@${user} ${answer.text}`).catch((err) => {
                        console.log('[Twitch]', err);
                    });
                },
            );
        });

        this.chat.onDisconnect((_, err) => {
            if (err) {
                console.error('[Twitch]', err);
            }
        });

        this.events.start();
        this.chat.connect();
    }

    async #sendStreamOnlineNotifications(user, notifications) {
        if (!notifications) {
            return [];
        }

        const deliveries = [];
        if (notifications.discord) {
            deliveries.push({
                channel: 'Discord',
                deliver: () => this.#sendDiscordNotification(user, notifications.discord),
            });
        }
        if (notifications.telegram) {
            deliveries.push({
                channel: 'Telegram',
                deliver: () => this.#sendTelegramNotification(user, notifications.telegram),
            });
        }

        return Promise.all(
            deliveries.map(({ channel, deliver }) => this.#deliverNotification(channel, deliver)),
        );
    }

    async #deliverNotification(channel, deliver) {
        try {
            await deliver();
            return { channel, sent: true };
        } catch (error) {
            console.error(`[Twitch:${channel}]`, error?.message || error);
            return { channel, sent: false, error };
        }
    }

    async #sendDiscordNotification(user, notification) {
        if (!this.discordClient) {
            throw new Error('Discord client is not configured.');
        }

        const channel = this.#notificationTarget(notification);
        if (!channel) {
            throw new Error('Discord notification channel is missing.');
        }

        const textChannel = await this.discordClient.channels.fetch(channel);
        if (!textChannel || typeof textChannel.send !== 'function') {
            throw new Error(`Discord channel ${channel} is not text-based.`);
        }

        await textChannel.send(this.#notificationMessage(user, notification));
    }

    async #sendTelegramNotification(user, notification) {
        if (!this.telegramService) {
            throw new Error('Telegram service is not configured.');
        }

        const chatId = this.#notificationTarget(notification);
        if (!chatId) {
            throw new Error('Telegram notification chat is missing.');
        }

        await this.telegramService.sendNotification(chatId, this.#notificationMessage(user, notification));
    }

    #notificationTarget(notification) {
        if (typeof notification === 'string' || typeof notification === 'number') {
            return notification;
        }
        if (notification?.id !== undefined) {
            return notification.id;
        }
        return null;
    }

    #notificationMessage(user, notification) {
        const customMessage = typeof notification === 'object'
            ? notification?.message
            : null;
        const messageTemplate = typeof customMessage === 'string' && customMessage.trim().length > 0
            ? customMessage
            : this.config.TWITCH.defaultMessage;
        const streamerData = this.chatService.getStreamerData()[user.name] || { twitch: `https://twitch.tv/${user.name}` };
        return template(String(messageTemplate || ''), streamerData);
    }
}
