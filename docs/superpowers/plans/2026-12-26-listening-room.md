# Listening Room Implementation Plan

**Goal:** a web page where people join a room by link and hear the same YouTube song in sync.
**Architecture:** the server owns room state and broadcasts it over WebSockets; each browser plays the video itself and corrects drift against the server clock.
**Tech Stack:** Node.js, `ws`, `node:test`, YouTube IFrame Player API.
**Spec:** ../specs/2026-12-26-listening-room-design.md

## Review focus
- Two people press Skip together: only one song is skipped.
- Several browsers report the same song ended: advance once.
- Junk links or malformed messages: friendly error, server stays up.
- Joining after the song should have ended: the room moves on.
- Connection drops: the page reconnects and rejoins.

## Tasks
1. `room.js` + `test/room.test.js`: `Room` (join, leave, add, remove, play, pause, seek, skip, positionAt, snapshot) and `parseVideoId(text)`. Times are passed in, so tests need no waiting.
2. `server.js` + `test/server.test.js`: `createApp({lookup, emptyMs})`; `POST /api/rooms`, `/r/:id`, static files, `/ws?room=ID`; real-socket tests with two clients.
3. `public/sync.js` + `test/sync.test.js`: `targetPosition`, `needsSeek`, `bestOffset`. `public/index.html`, `style.css`, `app.js`: page and player.
4. Manual check: two browser tabs, real videos, compare player positions.
