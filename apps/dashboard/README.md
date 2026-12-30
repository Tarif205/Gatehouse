# Gatehouse developer dashboard

Run `pnpm dev:dashboard` at the repository root and open http://127.0.0.1:5173.
The home page has a pausable pixel animation and three simulated requests. Open
`/overview` for the console. The simulation never contacts the API.
The default preview uses generated HelpDesk data. Permission edits in preview last until reload.

**Proposals** shows what an analysis suggested for each operation: the evidence, the findings and
the drafts our checks rejected. The preview shows one saved run. A local connection shows only the
project's own analyses, the newest first. A run on anything but the evidence model
carries the label "demo – not evidence" on the page and in the details of every proposal.

- `pnpm --filter "@apps/analysis-worker" demo:job` runs one real analysis on the free model in
  `.env` and writes it to the local database (about 5 minutes on Groq's free plan).
- `pnpm --filter "@apps/request-handler" save-run <number>` copies a finished analysis to
  `src/saved-run.json`, which needs no database, network or model to show.

**Your projects** (the button at the top right, or the project name) lists the projects in the local database
and creates new ones. **Project settings** shows and changes what was entered, and names the setting in
`.env` for the app's key. A new project has no code connected yet, so it cannot be analyzed.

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
run `pnpm dev:access` on port 8421. Click **Example data** and choose a project under
**Your projects**. Your entered name is self-reported. Changes write to PostgreSQL.
The displayed endpoint assumes the default runtime on port 8420. Start it separately
with `pnpm dev:runtime` when needed.

Access history covers the live version. Charts and activity use the most recent 500
local action records. Versions must already exist. Preparing access resets draft permissions.
Use the existing developer API for individual draft permission changes.

Run `pnpm --filter @apps/dashboard build` for a static build. The development server proxies
/projects/ to the request handler. A production host would need authentication and a
same-origin API before serving real data.
