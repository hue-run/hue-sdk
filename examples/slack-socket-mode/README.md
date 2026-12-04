# Slack Socket Mode bridge for Hue Worlds

Run a Slack Socket Mode bot against one Hue World from a workstation or a CI job. The bridge uses
Bun 1.3.9 or later. Save [bridge.ts](bridge.ts) from the pinned source revision. The bridge has
no package dependencies. The Bolt configuration below is verified with `@slack/bolt@5.1.0`
on Node 24.

The bridge delivers Events API events, slash commands, Block Kit button actions, and modal
submissions. Run the bridge and bot on the same host or in the same network namespace. Each
bridge supports one World with one Slack account and one connected bot.

## Configure the bridge

1. Start a Hue World with a Slack bot principal. Keep the World API's instance ID,
   `HUE_WORLD_TOKEN`, and `HUE_SIM_SLACK_WEB_API_URL`.
2. Use a project-write key to send `POST /api/v1/event-subscriptions` with the following body.
   Include the subscriptions your bot handles and keep the returned subscription ID.
   The bridge only needs the World token at runtime.

   ```json
   {
     "worldId": "<instance ID>",
     "provider": "slack",
     "delivery": "listen",
     "events": ["app_mention", "message.im", "slash_commands", "interactivity"]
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

If you are starting a new Bolt app, install `@slack/bolt@5.1.0` and `undici@7.30.2`.
This Undici version supplies the heartbeat support used by the Socket Mode client.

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

app.command("/report", async ({ command, ack }) => {
  await ack({ text: `Report requested for ${command.text}` });
});

await app.start();
```

After the bot connects, use a project-write key to read
`GET /api/v1/event-subscriptions/<subscription ID>`. Wait for `verification.state` to be
`verified` before sending a test mention from the World. The bridge answers the listen
verification challenge when the bot has opened the socket.

A slash command's `ack({ text })` posts an immediate reply. A button's `ack()` confirms the click.
Use `respond()` to reply to a message button through its response URL, or use the Slack Web API
to open a modal with the button's trigger ID. A modal submission's `ack({ response_action, ... })`
applies the requested action. An empty `ack()` closes the submitted modal. Keep acknowledgement
bodies within 64 KiB.

The bridge stops pulling when the bot disconnects. Reconnect with a fresh URL from
`apps.connections.open`. An Events API delivery with no acknowledgement in three seconds follows
the World's retry schedule. Hue records a timed-out command or interaction as failed.
