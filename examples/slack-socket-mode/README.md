# Slack Socket Mode bridge for Hue Worlds

Run a Slack Events API bot against one Hue World from a workstation or a CI job. The bridge uses
Bun 1.3.9 or later. Save [bridge.ts](bridge.ts) from the pinned source revision. The bridge has
no package dependencies. The Bolt configuration below is verified with `@slack/bolt@5.1.0`
on Node 24.

The bridge handles Events API subscriptions such as `app_mention` and `message.im`. Slash commands,
button actions, modal submissions, and their acknowledgement payloads require HTTP delivery.
Run the bridge and bot on the same host or in the same network namespace. Each bridge supports
one World with one Slack account and one connected bot.

## Get the bridge

Clone the SDK repository and open the example directory. For a reproducible CI setup, pin the
commit you use.

```sh
git clone https://github.com/hue-run/hue-sdk.git
cd hue-sdk/examples/slack-socket-mode
```

## Configure the bridge

1. Start a Hue World with a Slack bot principal. Keep the World API's instance ID,
   `HUE_WORLD_TOKEN`, and `HUE_SIM_SLACK_WEB_API_URL`.
2. Use a project-write key to send `POST /api/v1/event-subscriptions` with the following body.
   Keep the returned subscription ID. The bridge only needs the World token at runtime.

   ```json
   {
     "worldId": "<instance ID>",
     "provider": "slack",
     "delivery": "listen",
     "events": ["app_mention", "message.im"]
   }
   ```

3. Use the World token and its Slack Web API URL to call `auth.test`. Pass the returned
   `bot_id` as `bot` to `bots.info` on the same World API. Use the returned `bot.app_id`.
   The World bot needs `users:read` for `bots.info`. For a World you authored, you can also use
   the app ID from its bot principal.
4. In a private environment file such as `.env.world`, set the following variables along with
   `HUE_WORLD_TOKEN` and `HUE_SIM_SLACK_WEB_API_URL`.

   | Variable                           | Value                                                       |
   | ---------------------------------- | ----------------------------------------------------------- |
   | `HUE_WORLD_ID`                     | The World instance ID                                       |
   | `HUE_SLACK_SOCKET_SUBSCRIPTION_ID` | The World listen subscription ID                            |
   | `HUE_SLACK_SOCKET_APP_ID`          | The World Slack app ID                                      |
   | `HUE_SLACK_SOCKET_APP_TOKEN`       | A new local app token, shared with this bot only            |
   | `HUE_BASE_URL`                     | The Hue API origin, which defaults to `https://app.hue.run` |
   | `HUE_SLACK_SOCKET_PORT`            | The loopback port, which defaults to `3091`                 |

   Generate a local app token and save it in the private file.

   ```sh
   (umask 077; bun -e 'console.log("HUE_SLACK_SOCKET_APP_TOKEN=xapp-hue-" + require("node:crypto").randomBytes(32).toString("base64url"))' >> .env.world)
   ```

5. Start the bridge and use the printed API URL as `HUE_SLACK_SOCKET_API_URL` in your bot's
   environment. The default is `http://127.0.0.1:3091/api/`.

   ```sh
   bun --env-file=.env.world bridge.ts
   ```

## Connect the bot

If you are starting a new Bolt app, install `@slack/bolt@5.1.0`.

Use the bridge for `apps.connections.open` and the World Slack Web API URL for bot methods such
as `chat.postMessage`. Keep the trailing slash on both URLs.

```js
import { App } from "@slack/bolt";

const app = new App({
  socketMode: true,
  appToken: process.env.HUE_SLACK_SOCKET_APP_TOKEN,
  token: process.env.HUE_WORLD_TOKEN,
  clientOptions: { slackApiUrl: process.env.HUE_SIM_SLACK_WEB_API_URL },
  installerOptions: {
    clientOptions: { slackApiUrl: process.env.HUE_SLACK_SOCKET_API_URL },
  },
});

app.event("app_mention", async ({ event, say }) => {
  await say({ text: "Hello from the World", thread_ts: event.ts });
});

await app.start();
```

After the bot connects, use a project-write key to read
`GET /api/v1/event-subscriptions/<subscription ID>`. Wait for `verification.state` to be
`verified` before sending a test mention from the World. The bridge answers the listen
verification challenge when the bot has opened the socket.

The bridge stops pulling when the bot disconnects. Reconnect with a fresh URL from
`apps.connections.open`. A delivery with no acknowledgement in three seconds follows the World
subscription's retry schedule.
