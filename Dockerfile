FROM node:26-alpine

WORKDIR /app
RUN chown node:node /app
USER node

# Install dependencies first so this layer is only rebuilt when they change
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci

COPY --chown=node:node . .

EXPOSE 4321

# Listen on all interfaces so the server is reachable from outside the container
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]
