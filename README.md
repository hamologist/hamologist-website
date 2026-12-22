# Hamologist Website
This is an Astro repo with code that runs [hamologist.com](https://www.hamologist.com/).

## Running locally
Start by cloning the repo:

```bash
git clone https://github.com/hamologist/hamologist-website.git
cd hamologist-website
```

You can then run the site with [Docker](#with-docker) or directly with [Node.js](#with-nodejs). Both start a development server at <http://localhost:4321> that reloads as you edit.

### With Docker
You need [Docker](https://docs.docker.com/get-docker/) with Compose v2, which Docker Desktop includes. You don't need Node.js.

```bash
docker compose up --build
```

Press `Ctrl+C` to stop the server, and run `docker compose down` to remove the container.

Changes in `src/` and `public/` show up in the browser automatically. After changing anything else, such as `package.json` or `astro.config.mjs`, run `docker compose up --build` again.

If port 4321 is already in use, set `PORT` to choose another one:

```bash
PORT=3000 docker compose up --build
```

### With Node.js
You need [Node.js](https://nodejs.org/) 22.23.4 or later. The current LTS release is recommended.

```bash
npm install
npm run dev
```

## Commands

| Command | Description |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm run build` | Build the production site to `dist/` (needs [`PUBLIC_RPS_API_URL`](#settings)) |
| `npm run preview` | Serve the production build locally (run `npm run build` first) |

To run a build in Docker instead, which checks that the site compiles but doesn't save the output to your machine:

```bash
PUBLIC_RPS_API_URL=https://rps.example.com docker compose run --rm web npm run build
```

## Settings

| Variable | Notes |
|---|---|
| `PUBLIC_RPS_API_URL` | The base URL of the [rps-backend](https://github.com/hamologist/rps-backend) server used by the Rock Paper Scissors demo, without a trailing slash. The development server uses `http://localhost:8080` if it isn't set. `npm run build` needs it, and it must be an `https://` address |

Set it in the environment or in a `.env` file. Both work with Node.js and with Docker. For example:

```bash
PUBLIC_RPS_API_URL=https://rps.example.com npm run build
```

The server's `RPS_ALLOWED_ORIGINS` setting must include the address of this site.

## Deploying to Cloudflare

The site runs on Cloudflare at hamologist.com and www.hamologist.com. [`wrangler.jsonc`](wrangler.jsonc) sets it up for [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/). Cloudflare builds and deploys it with [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/): a push to `main` updates the live site. A push to any other branch gets its own preview address.

The Worker needs these build settings in the Cloudflare dashboard:

| Setting | Value |
| --- | --- |
| Worker name | `hamologist-website` (must match `wrangler.jsonc`) |
| Production branch | `main` |
| Build command | `npm run build` |
| Deploy command | `npx wrangler deploy` |
| Build variable `PUBLIC_RPS_API_URL` | `https://rps.hamologist.com` |

The Rock Paper Scissors demo can't connect from a preview or `workers.dev` address, because the server only accepts the site's own addresses.

## Running the Rock Paper Scissors demo locally

1. In [rps-backend](https://github.com/hamologist/rps-backend), start the server:

   ```bash
   RPS_ALLOWED_ORIGINS=http://localhost:4321 docker compose up
   ```

2. In this repository, start the site with [Docker or Node.js](#running-locally).

3. Open <http://localhost:4321/demos/rock-paper-scissors>. Use `localhost` and not `127.0.0.1`, because the server matches the address exactly. If you changed the site's port, use that port here and in `RPS_ALLOWED_ORIGINS`.

To play both sides yourself, open the invite link in a new tab. Don't duplicate the first tab, because that copies its player too.

## Project structure

| Path | Contents |
| --- | --- |
| `src/pages/` | Site pages, with interactive demos in `demos/` |
| `src/data/` | Markdown content for projects and blog posts |
| `src/components/`, `src/layouts/` | Shared Astro components and page layouts |
| `src/wasm/` | WebAssembly builds of the Rust projects used by the demos, one folder per demo |
| `public/` | Static files served as they are |
