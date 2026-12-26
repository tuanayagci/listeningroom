# Listening room: design

Status: approved in chat, 2026-12-26.

**Intent:** people in different places join a room by link and hear the same music at the same moment. Assumed audience (not confirmed): the user and their friends.

## Approaches

- **YouTube embed (picked):** free, large catalogue, no login. The player must stay visible, and ads can briefly break sync.
- Spotify / Apple Music: every listener needs a subscription; API limits.
- Own or royalty-free files: best sync, but no mainstream songs without licences.

## Behaviour

- Create a room, share its link, enter a name, press Join (which also permits sound). No accounts.
- Everyone can add, remove, play, pause, seek and skip.
- Songs are added by pasting a YouTube link.
- Late joiners land at the current position. Drift over about 1 second is corrected.
- The next song starts automatically. Unplayable videos are skipped with a message.
- The page shows who is listening.
- Empty rooms are deleted after 5 minutes. Nothing is stored permanently.

## Not in this version

Chat, voting, search, accounts, mobile app, hosting online.

## Builder's calls

- Node.js server, plain HTML/CSS/JS page, WebSockets through `ws` (the only dependency).
- The server owns room state; clients estimate the server's clock to work out the position.
- "Ended" and "unplayable" reports carry the queue item's id, so several clients reporting the same song skip it only once.
- Titles come from YouTube's public oEmbed endpoint, falling back to the video id.
