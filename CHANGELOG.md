# Changelog

All notable changes to xseek match will be documented in this file.

## 0.8.0-rc.1 - 2027-01-01

### Added
- Two more image tags: `next` is the latest release candidate, and `edge` is the newest commit on `main`. Edge images show their commit on the Info page.
- AI assistants can connect over MCP at `/mcp` to search your trackers, look up titles and check your accounts and torrent clients. It uses API keys. See the [MCP guide](docs/api/mcp.md).
- The API can group copies of a release, read tracker accounts from Yata, check whether releases are already in qui, and report tracker overlap. Accounts, torrent clients and overlap have their own permissions, so create a new key to use them.
- The API and MCP can find releases to cross-seed, and can grab and cross-seed them. This needs a key with the new grab permission, and Grab mode turned on.
- API searches take `refresh` to skip the cache.

### Changed
- The seed size goal and grab target menus, checkboxes, number fields and disclosure arrows follow the theme.
- Run now in Tasks shows a spinner, then whether the task succeeded.
- Seed size goals list their amounts in a column, and grab targets show only the client name.

### Fixed
- The switches in Matching settings no longer touch the edge of their card.
- The tier profile buttons in Matching settings no longer touch the lines around them.
- Info and Tasks rows line up with their headings on phones.
- The switches in Integrations line up with the grab target menu.
- The service buttons in Add integration no longer overflow on phones.

## 0.7.0 - 2026-12-29

### Added
- With Grab mode on, a release your client already has from another tracker gets a cross-seed button instead of the grab button. qui matches the files and adds the torrent with its own cross-seed settings, and a notification shows the result. If it can't, you can still grab the release normally. The qui API key needs the Cross-seed run permission.
- xseek match has a browser tab icon.

### Changed
- The sort menu follows the theme.

### Fixed
- The Info page no longer shows "Commit: Unavailable" in Docker images.

## 0.6.0 - 2026-12-29

### Added
- Sort results by score, best, xseeds or seeders. Your choice is remembered. Score is the default, with ties going to the release on more trackers. Best puts low-quality releases last, then sorts by number of trackers, score and seeders. Without quality tiers, Best is the default.

### Fixed
- Releases of an anime with the same title are scored alike, even when only some trackers mark it as anime. Each takes the better of its TRaSH anime and standard scores.
- A result a tracker returns twice is listed once in All results.

## 0.5.1 - 2026-12-29

### Fixed
- Retrying a failed settings save no longer overwrites a newer edit.
- An edit made as your session expires is saved after you sign in again.
- A save whose reply was lost is no longer reported as a change in another tab.
- The save error clears once a retry succeeds.
- Repeating a search keeps running and sent grabs, so a release isn't sent twice by accident.
- Sent releases keep showing the client they went to after you change the default grab target.
- A grab that times out says it may already be sent, and asks before sending again.
- The sign-in form is no longer invisible when a session expires after onboarding in the same tab.
- Onboarding no longer says "Saving…" while it discovers indexers.
- A failed or incomplete qui check is no longer shown as no matches.
- Testing Prowlarr while the page is still checking it no longer shows a failure.
- Running the indexer sync task syncs once, and always reaches Prowlarr.

## 0.5.0 - 2026-12-19

Reworks the Yata integration: results show what a grab does to your account on each tracker, and which ones move you towards a rank.

### Yata
- A Yata icon on a result replaces the line with your ratio and buffer. Grabs that change little have no icon.

  | Icon | Meaning |
  | --- | --- |
  | One green chevron up | Moves you towards your seed size goal |
  | Two green chevrons up | Big enough to reach it |
  | No chevron | Lowers your ratio a little |
  | One amber chevron down | Over your buffer, or below your rank's ratio |
  | Two red chevrons down | Below the tracker's minimum ratio |

- Hover or tap the icon or the tracker name for the numbers: your ratio, buffer and seed size before and after, and how long you have to seed. It also says when the grab would leave you below the next rank's ratio. The arrow unfolds the rest of your account.
- Seed size goals aim at your next rank. Pick another rank or turn it off per tracker in **Settings → Indexers**.
- A medal marks the best copy: the only freeleech one, the one that helps your goal or the only one without a drawback. Copies without seeders are never picked.
- Shows how long ago Yata refreshed each account.

### Tracker rules
- Minimum ratios, seed times and rank requirements for 38 trackers are bundled, taken from Yata's tracker definitions. Seed times show without a Yata connection, and depend on the release's name and size where the tracker's rules do.

### Grab mode
- Also asks for confirmation when a grab would take you below the tracker's minimum ratio.

### Changed
- Hit and runs no longer show or affect the order, since a grab doesn't change them. Yata still lists them.
- Trackers with an unfinished promotion no longer rank higher, since a grab may not help with what's left.

### Upgrading
No `.env` or `compose.yaml` changes are needed.

- The Yata token now also uses **History** access, to work out how long a grab over your buffer takes to earn back. Without it that line is left out and everything else works.

```bash
docker compose pull && docker compose up -d
```

## 0.4.0 - 2026-12-19

Adds a light theme, release group tiers, text filtering, Grab mode, a metadata lookup fallback and optional encryption for saved API keys.

### Matching
- **Settings → Matching → Release tiers** ranks release groups by [TRaSH Guides](https://trash-guides.info) or [Dictionarry](https://dictionarry.dev) tiers and marks each with its tier (`WEB T1`, `BD T2`, `LQ`, `Banned`). With TRaSH, movies use the Radarr formats, series the Sonarr ones, and anime the anime tiers; anime is detected from the Sonarr series type, the anime category or `[Group]` naming. With Dictionarry, pick one of its quality profiles (`1080p Quality`, `2160p Efficient` and so on); it has no anime tiers. Off by default.

### Search
- Filter results by text above the list or in the Filters popover. `-` or `!` excludes a term and quotes match a phrase: `1080p -REMUX !HEVC`. Terms match the title, group, tracker, codec, source, HDR format and resolution. Your trackers aren't searched again.
- Active filters show as pills you can remove one at a time or clear together.
- Title suggestions fall back to IMDb when Sonarr/Radarr isn't connected or can't be reached. Add `TMDB_API_KEY` or `TVDB_API_KEY` to use those too, and enter `tt1234567`, `tmdb:123` or `tvdb:123` to look up an ID. On by default, which sends the titles you type to these services; turn it off in **Settings → Integrations** or with `EXTERNAL_LOOKUP_ENABLED=false`.

### Grab mode
- Send a release to Prowlarr or a qui instance from its search result. Turn it on and pick the target in **Settings → Integrations**. Off by default.
- Asks for confirmation when a grab would overdraw your Yata buffer or qui has another copy of the release. The button is disabled when that exact torrent is already in qui.
- Grabbing to qui needs a qui API key with Torrents write permission.

### Appearance
- Added a Light theme under **Settings → Appearance**. xseek stays the default.

### Security
- Set `ENCRYPTION_KEY` or `ENCRYPTION_KEY_FILE` (32-byte base64 or 64-character hex) to encrypt integration API keys in the database with AES-256-GCM. Existing keys are encrypted at the next start. Keep the key safe: without it, the saved API keys have to be entered again. Off by default; **Settings → Info** shows the current state.

### Upgrading
No `.env` or `compose.yaml` changes are needed.

- The metadata lookup is on after upgrading. To keep title searches away from IMDb, set `EXTERNAL_LOOKUP_ENABLED=false` before you start the new version.
- To encrypt saved API keys, back up your data volume, generate a key with `openssl rand -hex 32` and set it as `ENCRYPTION_KEY`. Earlier versions can't read encrypted API keys, so you need that backup to go back to one.

```bash
docker compose pull && docker compose up -d
```

## 0.3.0 - 2026-11-26

### Auth & Security
- Added `TRUST_PROXY` (`true` or proxy hop count) so login rate limiting uses the real client IP behind a reverse proxy instead of the proxy's IP. Only enable this if all traffic goes through your proxy.
- Browsers you've already signed in from won't get locked out if someone else trips the login rate limit.
- Failed logins now extend the lockout window—15 minutes from the latest failed attempt.
- Changing a connection's host now requires re-entering its API key, so a saved key is never sent to a different host.
- Revoking a nonexistent API key now returns an error, and revoking the same key twice only logs once.

### Search & qui
- Retrying a search right after cancelling it now starts a fresh search instead of failing.
- qui lookups now search by the most specific word in your query (`Expanse`, not `The`) so existing torrents match more reliably.
- Concurrent qui checks no longer falsely mark clients as failed.
- Anime batch ranges like `- 01 ~ 28` are now parsed as a batch instead of episode 1.
- TheTVDB poster thumbnails are now only used for `thetvdb.com` URLs.
- Tracker overlap stats on large searches are now computed incrementally so they don't block other requests.

### Fixes
- Non-JSON error responses (like during a restart) now show a plain message instead of a JSON parse error.
- Malformed URLs now return `Bad Request` instead of a server error.
- **Settings → Info** now shows the actual data and cache paths, including `/data` in Docker.

### Docker
- `compose.yaml` now passes all `.env` variables through to the container, so `OIDC_*`, `API_V1_ENABLED`, and `TRUST_PROXY` work as expected.
- Default `APP_ORIGIN` now follows `PORT`.

### Upgrading
Back up your data volume first. This release adds a table for signed-in browsers and leaves existing data untouched.

The updated `compose.yaml` requires Docker Compose 2.24+. No `.env` changes are needed.

```bash
docker compose pull && docker compose up -d
```

## 0.2.0 - 2026-11-23

Adds an API, single sign-on and a Yata integration, and groups more copies of the same release.

### API v1
- Search your trackers and look up TV and movie titles from your own scripts and tools.
- Named API keys with scopes and expiry, managed under **Settings → API access**. Keys are shown once and can't sign in to the app.
- Documented with an OpenAPI 3.1 contract and a quickstart.

### Single sign-on
- Sign in with Pocket ID or any standard OpenID Connect provider.
- Link and unlink the owner account under **Accounts → Security**. Password sign-in keeps working as a fallback.
- Review and revoke active provider sessions.

### Yata
- See your ratio, buffer, hit and runs and promotion progress on each tracker next to its results.
- Get warned before a grab overdraws your buffer.
- Freeleech copies and trackers you're working towards a promotion on rank higher in a release group.

### Matching
- Re-releases group with the original year, and more anime, fansub and encoder group variants match across indexers.
- `HDR` matches `HDR10`, `DV HDR10+` matches `DV HDR`, and HLG is now its own HDR type.
- `H.264`/`x264` and `H.265`/`x265` count as the same encoder.

### Changed
- The screenshot fixture no longer contains real tracker names.

## 0.1.1 - 2026-10-17

### Fixed
- Container image publish: disabled SLSA provenance attestations (`provenance: false`) so multi-arch images are published with Docker v2 manifest lists, restoring compatibility with older Docker daemons (< 20.10.21) and LTS server distributions.

## 0.1.0 - 2026-10-17

Initial release of xseek match: a release-matching search frontend for your Prowlarr indexers, with *arr and torrent client integrations.

### Search & release matching
- Query all configured Prowlarr indexers in parallel with fuzzy release grouping.
- Match uploads across trackers using parsed metadata rather than raw file names.
- Star preferred indexers to prioritize grabs and buffer building across result cards.
- View freeleech status, seed counts, file sizes, and release group watermarks at a glance.
- Cache search results with configurable TTL (15 to 1440 minutes, defaulting to 60 minutes).

### Integrations
- **Sonarr & Radarr**: TV and movie title lookups directly in the search bar, with posters, aliases, and TheXEM scene numbering for season/episode searches.
- **qui**: Real-time presence detection to flag releases already downloading or seeding in your client.
- In-app connection management with instant test feedback for multiple service instances.

### Customization & themes
- 12 dark themes: xseek (original rose-red `#e5484d` on near-black), Midnight, Dracula, Nord, Catppuccin Mocha, Gruvbox, Solarized Dark, One Dark, Monokai, Tokyo Night, GitHub Dark, and Rosé Pine.
- Custom accent color picker with live WCAG contrast checking.

### Statistics & history
- Content overlap matrix displaying cross-seeding and release overlap across indexers.
- Response time metrics comparing live indexer latencies against cache lookups.
- Persistent search journey history with quick re-run shortcuts.

### Deployment & security
- Docker Compose and baremetal (Node 24+) deployment options.
- First-run owner account setup with Argon2id password hashing, session tokens, and CSRF protection.
- Brute-force sign-in throttling per IP and globally.
- Pinned DNS transport blocking private metadata IPs and SSRF risks on outbound requests.
- Headless fixture and screenshot capture tooling (`npm run screenshot`).
