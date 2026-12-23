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
| `npm run build` | Build the production site to `dist/` |
| `npm run preview` | Serve the production build locally (run `npm run build` first) |

To run a build in Docker instead, which checks that the site compiles but doesn't save the output to your machine:

```bash
docker compose run --rm web npm run build
```

## Deploying to Cloudflare

The site runs on Cloudflare at hamologist.com and www.hamologist.com. [`wrangler.jsonc`](wrangler.jsonc) sets it up for [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/). Cloudflare builds and deploys it with [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/): a push to `main` updates the live site. A push to any other branch gets its own preview address.

The Worker needs these build settings in the Cloudflare dashboard:

| Setting | Value |
| --- | --- |
| Worker name | `hamologist-website` (must match `wrangler.jsonc`) |
| Production branch | `main` |
| Build command | `npm run build` |
| Deploy command | `npx wrangler deploy` |

## Project structure

| Path | Contents |
| --- | --- |
| `src/pages/` | Site pages, with interactive demos in `demos/` |
| `src/data/` | Markdown content for projects and blog posts |
| `src/components/`, `src/layouts/` | Shared Astro components and page layouts |
| `src/wasm/` | WebAssembly builds of the Rust projects used by the demos, one folder per demo |
| `public/` | Static files served as they are, and `_redirects` for addresses that have moved |
