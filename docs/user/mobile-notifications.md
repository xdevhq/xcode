# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Push comes from your [self-hosted relay](./self-hosted-relay.md#push-notifications-on-phones). It needs a relay with push credentials and an app build signed for them; direct/Tailscale connections alone do not deliver background push notifications. A Personal Team iOS build cannot receive push or Live Activities.
- Pair the app with the relay in **Settings → Relay** using a **Device** pairing link. Each environment must be enrolled with the relay and publish its activity there.
- Choose alerts and activity in **Settings → Notifications** on mobile; **Activity scope** picks which environments this phone hears from (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (shows the same agents as the Live Activity, from your relay; refreshes when you open X Code; marks unfinished work stale after 10 minutes).

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping X Code in Android system Settings pauses push delivery until you reopen the app.

## Webhook notifications

Open **Settings → Notifications**. Select an environment, add a Home Assistant or generic webhook destination, and enter its URL. Select the events it should receive, enable the destination, and save. You can add several destinations of the same type with different URLs or event filters.

New destinations start disabled. Use **Send test** after saving to check the URL, even while the destination is disabled. Clearing the event selection stops automatic delivery for that destination. Saved URLs and signing keys stay hidden. Enter a new value to replace one.

If a webhook hostname uses split DNS to resolve to a private address, add its exact origin to the server’s `XCODEAPP_EXTERNAL_NOTIFICATION_PRIVATE_ORIGINS` environment variable and restart the server. For multiple origins, use a comma-separated list such as `https://home.example.com,http://automation.example.com:8123`. Include the scheme and any non-default port. Leave out paths and webhook credentials.

### Receive generic webhook events

Each JSON payload includes a schema version, an event type, a timestamp, an occurrence ID, and the originating environment ID and name. Events include the applicable thread, project, and task IDs. Use the environment ID and occurrence ID together to deduplicate events at the receiver.

Set a signing key on the destination to authenticate requests. Read the raw request body before parsing JSON. Compute HMAC-SHA256 using the signing key and the exact body bytes, then compare the lowercase hexadecimal digest with the value after `sha256=` in the `X-Xcode-Signature` header. Reject missing or malformed signatures and use a constant-time comparison for valid-length digests.

## iMessage notifications and replies

Set up [imsg-relay](https://github.com/xcastdev/imsg-relay) with the Apple account you want to send from. Create an API key with `messages:read` and `messages:send`. In X Code, open **Settings → Notifications**, select your environment, and save the iMessage relay URL, key, and account. Enable the channel and use **Test connection** to verify them. If the relay is reachable only on a private address, allow its exact origin as described above.

Search for an existing chat and save it as a recipient. Enable the events it should receive. **Agent access** controls whether agents can send independently of those alerts.

Select projects to limit a recipient's automatic alerts. Leave the selection empty to include every project. Enable **Pull request merged** to notify the chat of GitHub merges directly, without starting an agent.

To receive inline replies:

1. In X Code, select **Show webhook URL** and copy the URL. If it goes through a [self-hosted relay](./self-hosted-relay.md#public-webhooks), enable **Public** for iMessage in **Settings → Relay → Public webhooks** on web or desktop. The public relay allows 60 requests per minute per webhook.
2. In the imsg-relay dashboard, add one webhook with the copied URL. Select the account and only the `message.new` event. Leave direction unset.
3. Copy the generated signing secret into the iMessage settings in X Code and save. Select **Send test** in imsg-relay, then **Test connection** in X Code to confirm the webhook is verified.

Reply directly to the message in Messages (touch and hold it, then choose **Reply**) within 24 hours. What a reply does depends on the message:

- **Questions** list numbered options. Reply with a number, several numbers such as `1, 2` when more than one is allowed, or your own answer when the message offers it. For several questions, send one line each, such as `Q1: 2`.
- **Permission requests** show what the agent wants to do. Reply with a number, `yes` or `no`. `yes` allows only that one action. When the message offers it, `no: your reason` tells the agent why. The Apple account that sends the alerts can answer these, and so can anyone you let approve.
- **Other thread alerts** continue the thread with your reply as the next message.

Question and permission alerts include the question or command, so choose which chats receive them with that in mind.

If you reply from a different Apple account than the one that sends the alerts, add your own phone number or email under **Additional reply senders** for that chat. Include the country code, such as `+1 555 010 0123`. Then select **can approve permission requests** for it.

An allowed sender can instruct the agent with the thread's permissions, and one who can approve can also allow actions those permissions would stop. Only enable other senders you trust. The account webhook sends every new message for that account to X Code, which discards messages that do not match an allowed reply. X Code checks for missed replies after reconnecting.

A scheduled task can send its final answer or a short failure notice to a saved chat. Select the chat in the task editor. A delivery problem appears separately from the task result.

A [workflow](./workflows.md) can also send a question to a saved chat. Reply inline with the choice number or label. When a reason is required, include it after a colon.
