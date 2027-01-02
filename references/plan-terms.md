# What counts as an API call

Every request your vibe's backend handles, including tool calls from an AI, plus storage use. A file write counts as about one call, a storage read or file view as a fraction of a call, and ten SQL rows written as about one call. If your account goes past its monthly calls, your vibes pause until the 1st or an upgrade; nothing is deleted.

A Free account has 10,000 calls a day, all vibes together, storage and source uploads included. A request that costs more than is left is refused; the limit resets at 00:00 UTC, and an upgrade lifts it. SQL rows and processing time past the plan's limit are counted after they ran, so they can pass it. `vibe status --plan` shows the calls used.

On Pro and Pro+, one vibe can use up to a tenth of the account's month in a day, preview and production together: 40,000 calls on Pro, 80,000 on Pro+. Source uploads do not count toward the tenth; SQL rows and processing time past the plan's limit are counted after they ran, so either can pass it. A vibe that has used its tenth pauses until 00:00 UTC or an upgrade; the account's other vibes keep running while the account has calls left. A plan change applies from the next request, and the calls already used still count.

All Free accounts also share one daily platform budget. When it runs out, requests to Free vibes and Free builds are refused; it resets at 00:00 UTC. Static pages still load past either limit.

## Builds

Free has 100 builds a month, Pro 500 and Pro+ 1,000; builds use no calls, but database migrations that run with one do. Free also allows 50 builds in any 24 hours.

Most builds count as one; a very large or slow one can count as more. A build that fails through our fault does not count, up to a monthly limit. You get as many publishes a month as builds, and every publish counts, even a failed one. Out of builds, your vibes keep running. Builds reset on the 1st of the month (UTC).

## What each plan holds

| | Free | Pro | Pro+ |
|---|---|---|---|
| Vibes | 5 | 10 | 25 |
| People one vibe can be shared with, waiting invitations included | 3 | 10 | 25 |
| Key-value storage | 100 MB | 512 MB | 1 GB |

Before you build an app for a team, tell the owner how many people their plan lets them share it with.

## Outbound connections

Requests to vibe-coded.ai, any vibe, IP addresses and local hosts are refused with a 502. Use a service's final address: a redirected POST can arrive as a GET.
