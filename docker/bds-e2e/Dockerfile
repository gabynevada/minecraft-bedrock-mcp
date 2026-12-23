# The core fixtures use the bridge's result schema to validate paged responses.
FROM oven/bun:1.5.0-alpine
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

COPY src/ ./src/
COPY tests/helpers/ ./tests/helpers/
COPY tests/bds/ ./tests/bds/
COPY .agents/skills/local-test-world/scripts/scene.ts ./.agents/skills/local-test-world/scripts/scene.ts

CMD ["bun", "tests/bds/run-suites.ts"]
