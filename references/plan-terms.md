# What counts as an API call

Every request your vibe's backend handles, including tool calls from an AI, plus builds and storage use. A file write counts as about two calls, a storage read or file view as a fraction of a call, and five SQL rows written as about one call. If your account goes past its monthly calls, your vibes pause until the 1st or an upgrade; nothing is deleted.

One vibe can use up to a tenth of the account's month in a day, preview and production together: 50,000 calls on Free, 90,000 on Pro, 200,000 on Pro+. Builds and source uploads count toward the month only, and SQL rows and processing time past the plan's limit are counted after they ran, so either can pass it. A vibe that has used its tenth pauses until 00:00 UTC or an upgrade; the account's other vibes keep running. A plan change applies from the next request, and the calls already used still count.

## What each plan holds

| | Free | Pro | Pro+ |
|---|---|---|---|
| Vibes | 5 | 10 | 25 |
| People one vibe can be shared with, waiting invitations included | 3 | 10 | 25 |
| Key-value storage | 100 MB | 512 MB | 1 GB |

Before you build an app for a team, tell the owner how many people their plan lets them share it with.

## Outbound connections

Requests to vibe-coded.ai, any vibe, IP addresses and local hosts are refused with a 502. Use a service's final address: a redirected POST can arrive as a GET.
