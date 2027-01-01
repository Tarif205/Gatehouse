# Sample apps for trying an analysis

DEV-ONLY. These are read by Gatehouse and never run: nothing here is installed, and there is no server to start.

- `express-shop`: an Express app with its routes split over several routers and files.
- `fastify-shop`: a Fastify app with its routes split over several plugins and files.
- `nest-shop`: a NestJS app with modules, a guard and a service.
- `next-shop`: a Next.js app with a `proxy.ts`, routes in `app/` and one file of the older kind in `pages/api`.
- `koa-shop`: a framework Gatehouse cannot read yet, to see what it says then.

`pnpm samples` adds all five to the local database as projects. Notes about what to look for are in
`HANDOVER.md`, not here or in the code, so that they are never part of what an AI is shown.
