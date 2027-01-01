# Connect an AI assistant (MCP)

xseek match has a [Model Context Protocol](https://modelcontextprotocol.io) endpoint at `/mcp`. An assistant can search and look things up, and can grab or cross-seed if you let it.

1. Create a key in **Settings → API access** with the operations the assistant may use. It only sees the tools its key allows.
2. Add the server to your client. For Claude Code:

```sh
claude mcp add --transport http xseek-match "$MATCH_URL/mcp" --header "Authorization: Bearer $MATCH_API_KEY"
```

Other clients need the Streamable HTTP transport and a custom `Authorization` header. Clients that only sign in with OAuth can't connect.

## Tools

| Tool | Scope |
| --- | --- |
| `lookup_title` | `titles:read` |
| `search_releases` | `search:read` |
| `list_indexers` | `indexers:read` |
| `get_tracker_accounts` | `accounts:read` |
| `check_torrents` | `torrents:read` |
| `get_tracker_overlap` | `statistics:read` |
| `find_cross_seeds` | `search:read` and `torrents:read` |
| `cross_seed_release` | `grab:write` |
| `list_grab_targets` | `grab:write` |
| `grab_release` | `grab:write` |

Each tool runs an [API v1](README.md) operation, with the same [limits](README.md#limits). Every MCP message counts towards the request budget. A live search can take up to 90 seconds, so raise your client's tool timeout if searches are cut off.

## Grabbing

`grab_release` and `cross_seed_release` add torrents to your client. They need a key with `grab:write`, and **Grab mode** turned on in Settings. Each key can send 10 releases a minute.

xseek match doesn't ask you to confirm; that is up to your client. A mistaken grab costs buffer, so keep the approval prompt on for these two tools. In Claude Code, add this to `settings.json`:

```json
{
  "permissions": {
    "ask": ["mcp__xseek-match__grab_release", "mcp__xseek-match__cross_seed_release"]
  }
}
```

## Privacy

Results go to the assistant and its provider, including tracker names, release names, account standing and torrent client names. Leave out scopes you don't want to share.

Release names are written by strangers. Be careful with an assistant that can also grab, run commands or change things elsewhere.

## Protocol

Supports MCP `2026-07-28`, `2025-11-25`, `2025-06-18` and `2025-03-26`. The endpoint is stateless and answers with JSON: no sessions, event streams or message batches. `API_V1_ENABLED=false` turns it off along with the API.
