# Tier 2 e2e runner. tests/bds/e2e.ts talks to the MCP server over plain
# fetch (via tests/helpers/mcp-client.ts) — no third-party deps — so this
# image needs no `bun install`, keeping it tiny and build-fast.
FROM oven/bun:1.3-alpine
WORKDIR /app

COPY tests/helpers/mcp-client.ts ./tests/helpers/mcp-client.ts
COPY tests/bds/e2e.ts ./tests/bds/e2e.ts

CMD ["bun", "run", "tests/bds/e2e.ts"]
