# What counts as an API call

The same answer is on the pricing page.

Every request your vibe's backend handles, including tool calls from an AI, plus builds and storage use. A file write counts as about two calls, a storage read or file view as a fraction of a call, and five SQL rows written as about one call. If your account goes past its monthly calls, your vibes pause until the 1st or an upgrade; nothing is deleted.

One vibe can use up to a tenth of the account's month in a day, preview and production together: 50,000 calls on Free, 90,000 on Pro, 200,000 on Pro+. Builds and source uploads count toward the month only, and SQL rows and processing time past the plan's limit are counted after they ran, so either can pass it. A vibe that has used its tenth pauses until 00:00 UTC or an upgrade; the account's other vibes keep running.

## Outbound connections

The worker reaches the outside world through web requests (`fetch`), outbound WebSockets and server-sent event streams. It cannot open raw TCP or TLS sockets, and it cannot serve inbound WebSocket connections; the platform answers those upgrades itself.
