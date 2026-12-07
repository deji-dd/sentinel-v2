# Subversive hospital dibs

Dibs are claims on opponents about to leave hospital during a ranked war. The
API owns the board (`services/api/src/lib/dibs-manager.ts`); the userscript and
the Discord bot are views and input surfaces over it.

## Standing requests ("Request Dibs")

Members can join a standing dibs list from either place:

- **Userscript** — Ranked War → Hosp Queue → **Request Dibs**. The FF range used
  for the request is set in Settings → **Dibs Request Fair Fight Range**
  (default **2.0–4.0**, independent of the "Get Chain Target" range).
- **Discord** — the persistent **Upcoming Dibs** embed in the configured dibs
  channel has **Request Dibs (FF 2–4)** and **Cancel Request** buttons. Discord
  deliberately has no range inputs; it always uses 2.0–4.0.

The two surfaces share **one list**. Identity is the Torn id (Discord users must
be verified), so requesting in both places is rejected with a message telling
the member to cancel the first request. Re-requesting to jump the queue is also
rejected: an existing request keeps its original timestamp.

### Assignment rules

1. Requests are FIFO by `requested_at` (Torn id breaks exact ties).
2. When a dibs opens, the first requester whose range includes the target's FF
   is assigned. Someone at `maxDibsPerPerson`, or whose range excludes the
   target, is skipped and the next requester is tried.
3. If nobody qualifies, the dibs stays open and appears with the normal
   **Claim Dibs** button in Discord and **Dibs** in the userscript.
4. A successful assignee is rotated to the back of the list so the first
   requester cannot win every target.
5. The existing post-hospital lock still applies (default 20s, plus the ranked
   war hit cooldown). If it expires, the previous holder is excluded and moved
   to the back, and the next eligible requester gets the dibs. If there is no
   eligible requester, the dibs is simply unclaimed/open.

### Where the state lives

- Request queue: **`subversive_dibs_requests`**, one row per family faction and
  Torn id, with typed FF columns and the FIFO watermark. Migration `0093`.
- Active board: `subversive_dibs_records`.
- Discord callout message ids: `subversive_dibs_messages`.
- Dibs settings: `subversive_dibs_configs`.

The queue is restored on API restart. The bot keeps one persistent board embed,
identified by a footer marker, and edits it on every queue or board change; it
is never swept away because it carries no claim/release buttons.

## Userscript

- The **Get Chain Target** button is a quiet secondary control in the header.
- Dibs state is mirrored into **both** the Hosp Queue and the Available
  Opponents list. The latter matters because a target disappears from the
  hospital queue the moment its timer reaches zero, while its dibs is still
  live for the post-hospital lock window.

## Discord bot events

`sync_dibs_requests_board` carries `{ channelId, factionId, requests, dibs }`
from the API to the bot. Claim/release interactions keep their existing
`dibs_claim:` / `dibs_release:` custom ids; the board adds
`dibs_board_request:<factionId>` and `dibs_board_cancel:<factionId>`.

## Torn API disclosure

|                       |                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Data Storage          | Torn id, name, faction id, and (for Discord requests) Discord id/tag, plus the member's chosen FF range and request timestamp. Stored in Postgres until the member cancels or a redeploy/cleanup removes it. |
| Data Sharing          | Name, faction, FF range and queue position are shown to members of the family through the userscript and the dibs channel embed. Nothing is sold or shared elsewhere.                                        |
| Purpose of Use        | Fair FIFO allocation of hospital-exit dibs among members whose fair-fight range covers the target.                                                                                                           |
| Key Storage & Sharing | The existing target-finder key stays encrypted server-side and in userscript storage. It is never sent to Discord; Discord identity comes from Torn's own Discord link via the verified-user cache.          |
| Key Access Level      | Public is enough.                                                                                                                                                                                            |
