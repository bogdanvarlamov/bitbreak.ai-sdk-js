# Built from the repository root: docker compose (in this folder) sets the context to ../..
# Once the packages are on npm, a Dockerfile outside this repository only needs:
#   RUN npm install @bitbreak/sdk @bitbreak/daemon
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages ./packages
RUN npm ci && npx tsc -b packages/sdk packages/daemon
COPY examples/social-campaign ./examples/social-campaign
ENV BITBREAK_DATA_DIR=/data
CMD ["node", "packages/daemon/dist/cli.js", "daemon", "--config", "examples/social-campaign/campaign.config.mjs"]
