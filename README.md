# Listening Room

Join a room by link and hear the same YouTube song in sync.

- Run: `npm install`, then `npm start`, then open http://localhost:3000
- Test: `npm test`
- Settings: `PORT` (default 3000), `HOST` (default `localhost`; use `0.0.0.0` on a host)
- Search, Spotify links, playlists and new automatic picks: set `YOUTUBE_API_KEY` (YouTube Data API v3, about 100 searches a day). Without it, only YouTube song links work.
- Deploy: `render.yaml` is a Render Blueprint. Run one instance only, because rooms live in memory.
