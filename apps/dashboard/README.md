# Gatehouse developer dashboard

Run `pnpm dev:dashboard` at the repository root and open http://127.0.0.1:5173.
The home page has a pausable pixel animation and three simulated requests. Open
`/overview` for the console. The simulation never contacts the API.
The default preview uses generated HelpDesk data. Permission edits in preview last until reload.
Discovery is a sample walkthrough in both modes.

Use **Switch workspace** at the bottom of the sidebar or open `/login` for the
workspace picker. This screen offers preview and local access without authenticating
users. Reloading the dashboard returns to preview. Both animations have pause controls
and start paused when the browser requests reduced motion.

## Connect a local project

Start the local database and use an existing development project. On a **fresh** database,
`pnpm db:push` creates the schema and `pnpm seed` resets the HelpDesk fixture.
The test suite also resets fixture data. Keep it separate from development sessions.

The developer API has no sign-in. Only on a trusted, isolated development machine,
set `ALLOW_UNAUTHENTICATED_ACCESS_API` to `yes-local-only` in the API process and
run `pnpm dev:access` on port 8421. Choose **Preview data**, enter the slug and select
**Connect locally**. Your entered name is self-reported. Changes write to PostgreSQL.
The displayed endpoint assumes the default runtime on port 8420. Start it separately
with `pnpm dev:runtime` when needed.

Access history covers the live version. Charts and activity use the most recent 500
local action records. Versions must already exist. Preparing access resets draft permissions.
Use the existing developer API for individual draft permission changes.

Run `pnpm --filter @apps/dashboard build` for a static build. The development server proxies
/projects/ to the request handler. A production host would need authentication and a
same-origin API before serving real data.
