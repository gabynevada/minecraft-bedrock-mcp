# Tier 2 e2e runner. tests/bds/e2e.ts talks to the MCP server over plain
# fetch (via tests/helpers/mcp-client.ts) — no third-party deps — so this
# image needs no `bun install`, keeping it tiny and build-fast.
FROM oven/bun:1.4.4-alpine
WORKDIR /app

COPY tests/helpers/ ./tests/helpers/
COPY tests/bds/ ./tests/bds/
COPY .agents/skills/local-test-world/scripts/scene.ts ./.agents/skills/local-test-world/scripts/scene.ts

CMD ["bun", "tests/bds/run-suites.ts"]
