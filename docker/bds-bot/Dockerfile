# Headless Bedrock bot for the automated Tier 2 stack.
#
# bedrock-protocol@3.x's createClient.js HARD-requires the native `raknet-native`
# addon (its pure-JS fallback only triggers on the auto-detect path, which
# createClient bypasses). raknet-native has no prebuilt binary for this
# image's runtime/arch and we don't want a node-gyp toolchain. So we vendor-
# patch createClient to use the pure-JS `jsp-raknet` backend (already a
# bedrock-protocol dependency, supported by its rak.js). Pure JS → no native
# build, works under Bun on any arch (local arm64 + CI amd64 alike).
FROM oven/bun:1.4-alpine
WORKDIR /app

COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# Force the pure-JS RakNet backend (see header).
RUN sed -i "s|require('./rak')('raknet-native')|require('./rak')('jsp-raknet')|" \
      node_modules/bedrock-protocol/src/createClient.js \
 && grep -q "require('./rak')('jsp-raknet')" \
      node_modules/bedrock-protocol/src/createClient.js

COPY tests/bds/bot.ts ./tests/bds/bot.ts

CMD ["bun", "run", "tests/bds/bot.ts"]
