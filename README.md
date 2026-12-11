About the chatbot
===================

This chatbot integrates with dialogflow as backend and discord / twitch / telegram / socket.io (for website) as frontend.


How it works
------------

This bot uses multiple requests flows - redis / socket.io, twitch, discord and telegram.<br />
Twitch / Discord / Telegram integration is simple - it redirects all request to AI agent, takes response and sends answer.

Redis / Socket.IO integration otherwise is more complex.<br />
To make it working you must provide:
1. Configured redis-server / redis service; it must be integrated with your website to pass request to bot;<br />
It was made this way for using website's auth / ban system.<br />
Socket.IO is served on 'localhost:9090'.
2. API-server that has `/api/ban` and `/api/unban` endpoints.
It can be accessed by agent-users in specific discord channel.
3. Discord-channel with users whose answer questions if dialogflow's fallback intent was triggered.

Important note: after fallback was triggered bot starts 'private chat' - during specified period of time all
messages from client would be redirected to discord. It is usefull for providing better UX and prevents
dialogflow from answering dialog specific questions without context.

After message was redirected to discord you can answer with following syntax:<br/>
`#<dialog_id> /<command> @<intent_name> <actual_answer>`

* `dialog_id` - provided in initial message;
* `command` - one of: `ban`, `unban`, `close`;
* `intent_name` - name of intent for training bot.


Installation
------------

Download project as '.zip' archive and extract it to whatever you like directory or use `git`:
```sh
$ git clone https://github.com/abelidze/inqsupportbot.git
```


Requirements
------------

* Redis (for using with socker.io and your website)
* Node.JS 22.0+


Running
-------

> **Simple Node.JS**

```sh
npm install && node server.js
# or
yarn install && node server.js
```

> **Shell script with auto-restart**

```sh
npm install && ./loopbot.sh
# or
yarn install && ./loopbot.sh
```

> **With run script**

```sh
npm install && npm run start
# or
yarn install && yarn start
```

> **Dockerfile**

```sh
docker build .
```


Configuration
-------------

Before running you must do some work with configs.

1. First of all, to use dialogflow your must create and save service account key.
You can find more information on how to do it [here](https://cloud.google.com/iam/docs/creating-managing-service-account-keys).
2. After retriving .json service account key make configuration module: `mkdir config && touch index.js`
And place your `<ACCOUNT_KEY_FILENAME>.json` to `config`.
3. Fill `index.js` with:
```js
const path = require('path')

process.env.GOOGLE_APPLICATION_CREDENTIALS = path.resolve(path.join(__dirname, '<ACCOUNT_KEY_FILENAME>.json'));

module.exports = {
    debug: false,
    API_OPTIONS: {
        baseUrl: '<APP_BASE_URL>',
        headers: {
            'User-Agent': 'Request-Promise',
            'Authorization': 'Bearer <ACCESS_TOKEN_FOR_YOUR_API>'
        },
        json: true
    },
    TWITCH: {
        options: {
          debug: true
        },
        connection: {
          cluster: "aws",
          reconnect: true
        },
        identity: {
            username: "<TWITCH_BOT_ACCOUNT_NAME>",
            password: "<TWITCH_OAUTH_TOKEN>"
        },
        channels: ['<TWITCH_CHANNEL_NAME_1>', '<TWITCH_CHANNEL_NAME_2>', ...],
        logger: {
            info: function () {},
            warn: function () {},
            error: function (err) {
                console.error('TwitchError:', err);
            }
        }
    },
    YOUTUBE: {
        clientId: '<YOUTUBE_CLIENT_ID>',
        clientSecret: '<YOUTUBE_CLIENT_SECRET>',
        redirectUrl: '<YOUTUBE_REDIRECT>',
        key: '<YOUTUBE_API_KEY>',
        scopes: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.force-ssl'
    },
    REDIS_HOST: '<REDIS_HOST>',
    REDIS_PORT: REDIS_PORT,
    DISCORD_TOKEN: '<DISCORD_BOT_TOKEN>',
    TELEGRAM: {
        TOKEN: '<TELEGRAM_BOT_TOKEN>',
        DEFAULT_CHANNEL: '<TWITCH_CHANNEL_NAME_1>',
        CHAT_CONTEXTS: {
            '<TELEGRAM_CHAT_ID>': '<TWITCH_CHANNEL_NAME_1>'
        }
    },
    PROJECT_ID: '<DIALOGFLOW_PROJECT_ID>',
    CHANNEL: '<DISCORD_CHANNEL_SNOWFLAKE_ID>',
}

```

* `ACCOUNT_KEY_FILENAME` - filename of your service account .json key;
* `DIALOGFLOW_PROJECT_ID` - project id of your dialogflow application, can be found inside .json service key file;
* `APP_BASE_URL` - your website url, used for `/api/ban/` and `/api/unban/` API methods;
* `TWITCH_BOT_ACCOUNT_NAME` - account username for your twitch-bot;
* `TWITCH_OAUTH_TOKEN` - Twitch OAuth token, more info [here](https://twitchapps.com/tmi/);
* `TWITCH_CHANNEL_NAME_x` - channels where you want make your bot to work;
* `REDIS_HOST` - redis-server host, used for website integration;
* `REDIS_PORT` - redis-server port, used for website integration;
* `DISCORD_BOT_TOKEN` - your discord bot secret token, used for all discord integrations;
* `TELEGRAM_BOT_TOKEN` - your Telegram bot token from BotFather;
* `TELEGRAM_CHAT_ID` - optional Telegram chat id for mapping a group chat to a specific Twitch streamer context;
* `DISCORD_CHANNEL_SNOWFLAKE_ID` - currently discord bot can serve only one channel by its id.
* `YOUTUBE_CLIENT_ID` - YouTube Data API v3 Client-ID
* `YOUTUBE_CLIENT_SECRET` - YouTube Data API v3 Client-Secret
* `YOUTUBE_REDIRECT` - redirect url for YouTube Data API v3 OAuth
* `YOUTUBE_API_KEY` - YouTube Data API v3 [API-key](https://console.developers.google.com/apis/credentials)

Stream start notifications
--------------------------

Each streamer can notify Discord, Telegram, or both. A destination-specific `message` overrides `TWITCH.defaultMessage`; an omitted or empty `message` uses the default. The `{twitch}` placeholder is replaced with the stream URL.

```js
TWITCH: {
    defaultMessage: '{twitch} @here Stream is live!',
    streamers: {
        '<TWITCH_CHANNEL_NAME>': {
            notification: {
                discord: {
                    id: '<DISCORD_CHANNEL_ID>',
                    message: '{twitch} @here Custom Discord message',
                },
                telegram: {
                    id: '<TELEGRAM_CHAT_ID>',
                    message: '{twitch} Custom Telegram message',
                },
            },
        },
    },
}
```

Set `debug: true` and restart the bot to enable `!stream <streamer_name>`. The command sends the configured stream-start notifications without waiting for a real EventSub event and reports delivery results in chat. Telegram accepts the equivalent `/stream <streamer_name>` command. Keep debug mode disabled in production because any chat user who can invoke commands can trigger the simulation.

Rust+ in Discord
----------------

A **tracker** is a Discord message that shows live server time, player count, teammates online, and storage contents.

### Connect your team

Discord admins can use `/rust` right away. Use `/rust manage` to give other Discord roles access.

1. **Sign in.** Run `/rust login` and open the sign-in link in Chrome. The page detects the extension and starts Facepunch and Steam sign-in automatically. Confirm your Steam account when you return.
2. **Pair your server.** Run `/rust pair` in the Discord channel where you want the tracker. Within ten minutes, choose **Rust+ → Pair with Server** in game. Your tracker appears in that channel.
3. **Pair your devices.** Choose **Pair** on a Storage Monitor, Smart Switch, or Smart Alarm in game. Teammates who sign in and pair the same server can add devices to the same tracker.

On first use, download and unzip the extension from the sign-in page. Copy `chrome://extensions` into Chrome's address bar, enable **Developer mode**, and choose **Load unpacked** with the extracted folder. Chrome requires you to open this address yourself. Return to the sign-in page to continue automatically. The extension's source is in [extensions/rustplus-login](extensions/rustplus-login); it works with both a hosted bot and local Windows testing.

The sign-in page uses your browser's preferred language: English or Russian, with English as the default.

The same page also offers **Sign-in without extension**. Read the location warning and wait for the five-second countdown before continuing: Steam will see the bot server's location when you approve the QR sign-in.

### Manage devices and alerts

- **Switches and storage.** Open `/rust devices` to inspect inventories, toggle switches, or mark favorites. A switch can have several chat commands. Enter `gate, ворота` in its editor to use either `!gate on` or `!ворота on` when chat control is enabled.
- **Tool Cupboard (TC).** Your team's first paired TC monitor becomes the main TC and alerts the channel if the base starts decaying or the monitor is destroyed. Choose **Set as main TC** in `/rust devices` to change it. Other storage monitors start muted.
- **Raid alerts.** Wire a Seismic Sensor to a paired Smart Alarm. When triggered, it posts the alarm's in-game message to Discord. Set default alert roles with `/rust edit` or mute individual devices in `/rust devices`.

Pair in another channel to add a linked tracker. It shares the team's devices but has its own alert settings. Deleting the last tracker stops monitoring that team on that server.

Each tracker follows the player who created it. If two creators move to different Rust teams, their trackers follow them separately. If the creator unlinks or their pairing stops working, the tracker follows another paired teammate.

- **Transfer team leadership.** In `/rust edit`, choose **Transfer leadership** and select a teammate. Anyone with Rust command access can request a transfer. The bot uses the current leader’s pairing when available, or another paired teammate’s. The Rust server decides whether to allow it.
- **Unlink your account.** Use `/rust login remove:True` to remove your Rust+ sign-in and server pairings across all guilds. If a tracker runs out of paired players, it freezes. An authorized user can run `/rust pair`, select the frozen tracker, and pair in game to reuse its message.

### Highlight teammates by Discord role

The tracker shows Rust names in monospace and paired players in **bold**. Select a linked name or the Discord mention beside it to open the player's profile.

Open `/rust edit` → **Team role groups** and select the Discord roles for a group. The first matching group sets the player's emoji. Turn on **Show separately online** to list that group's online members together. Offline teammates share one list.

Use **Name and emoji** for a group's marker or **Warning emoji** for linked teammates who match no group. Both accept emoji like 🤡, shortcodes like `:clown:`, and custom emoji like `<:hammer:123456789012345678>`. These settings apply only to this tracker. [Preview a tracker with 64 teammates](assets/tracker-preview.html).

### In Rust team chat

Every teammate can use these commands. In `/rust edit` → **Edit address and chat commands**, you can change the `!` prefix or add aliases. Enter one command per line, for example `time: время, часы`, to make `!время` and `!часы` work alongside `!time`.

| Command | What you get |
| --- | --- |
| `!time` | In-game time |
| `!pop` | Server player count |
| `!online` | Teammates currently online |
| `!upkeep` | Upkeep left in each paired TC |
| `!connect` | A command to paste into the Rust F1 console. If the address is missing, set it with `/rust edit`. |
| `!timer Furnace 1h20m` | A reminder in team chat when the timer expires. `!timer 10` sets an unnamed ten-minute timer. |
| `!help` | All available commands, including your device commands |

**Bot setup and Discord permissions**

>! Invite the bot with the `bot` and `applications.commands` scopes. Give it **View Channel**, **Send Messages**, and **Read Message History** in the tracker channel. Add **Send Messages in Threads** for threads, **Embed Links** for status cards, and **Attach Files** for item icons.

>! For local Windows testing, run `yarn install` and `node server.js`, then open the sign-in link on that PC. For a hosted bot, set `RUSTPLUS_PUBLIC_URL` to your public HTTPS address and proxy `/rust/login` to port 9090. The downloaded extension is configured for that address.

>! Keep the bot's `data` directory private and persistent so sign-ins and pairings survive restarts. The host needs outbound HTTPS and access to `mtalk.google.com:5228` for pairing and alarm notifications.


Discord Steam role tickets
--------------------------

A **Steam ticket** is a Discord message where members can join or leave a role using their Steam profile.

### Post a ticket

As a server admin, run `/steam ticket` in the signup channel and choose a role. In the form, enter a title and instructions, add an optional image, and set the **Join** and **Leave** button labels. Use the `color` option for a colored border.

After posting, select **Edit signup form and replies** in the private confirmation to customize the form title, the Steam ID or URL prompt, its placeholder, and the private welcome and leave messages.

To change either form later, run `/steam ticket` and choose the ticket in `edit`. Selecting a new role moves active members to it. Save the panel again to retry any pending moves. Deleting the panel closes signups and preserves existing roles.

### Join or leave

- **Join** asks for your Steam64ID or Steam Community profile link the first time. Each join checks for a Rust game ban. A confirmed Rust ban blocks the role. If the ban service is unavailable or Steam reports game bans without enough detail to identify Rust, the bot grants the role after Steam Community confirms the profile exists and flags the player for manual review. Wait one minute between attempts.
- **Leave** keeps your profile for next time. If the bot gave you the role, it removes it once you've left every ticket that grants it.

### Manage the player directory

| Admin command | What it does |
| --- | --- |
| `/steam list` | Browse this server's players privately. **⚠ Manual review** marks players admitted on profile evidence alone and shows the reason. A later successful role check that clears the account removes this server’s flag. Filter by ticket or look up an exact Steam or Discord ID. |
| `/steam add discord_id:<id> steam_id:<id>` | Save or update a player's Steam profile for reuse across servers. |
| `/steam clear` | Add `discord_id` to forget one player. Omit it to clear this server's directory after confirmation. Roles stay assigned, and profiles remembered by other servers remain available. |

**Bot setup and Discord permissions**

>! Set `STEAM_WEB_API_KEY` in the environment or at the top level of `config/index.cjs`. The environment value takes precedence.

>! Give the bot **Manage Roles** and place its highest role above the role the ticket grants. In the panel channel, allow **View Channel**, **Send Messages**, and **Embed Links**.


Contact
-------

Developers on Telegram:

[![https://t.me/Abelidze](https://img.shields.io/badge/%E2%9E%A4Telegram-@Abelidze-DD2200.svg?style=flat-square&&colorA=2D233B)](https://t.me/Abelidze)


License
-------
This chatbot is open-source software licensed under the [Apache-2.0 License](https://opensource.org/licenses/Apache-2.0).

#### Disclaimer

This program is provided "AS IS" without warranty of any kind.
