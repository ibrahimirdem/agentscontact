# The MCP server in a box, for directories that start a server to see which tools it has, and for whoever prefers containers.
# Keep the key: docker run -i --rm -v agentscontact:/home/node/.agentscontact agentscontact
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build && npx esbuild src/cli.ts --bundle --platform=node --format=esm --target=node22 --outfile=out/cli.js --banner:js="import { createRequire as nodeRequire } from 'node:module'; const require = nodeRequire(import.meta.url);"

FROM node:24-slim
LABEL io.modelcontextprotocol.server.name="io.github.ibrahimirdem/agentscontact"
COPY --from=build /app/out/cli.js /app/package.json /app/
RUN mkdir /home/node/.agentscontact && chown node:node /home/node/.agentscontact
USER node
ENTRYPOINT ["node", "/app/cli.js"]
CMD ["mcp"]
