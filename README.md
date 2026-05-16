# hack-a-claw

## Workflow run history

This project stores workflow run history in the `workflow_runs` table. To add this to your database, run the migration in `supabase/migrations/001_create_workflow_runs.sql` or execute `supabase/workflow_runs_seed.sql` in the SQL editor.

API endpoints added in `api/server.js`:
- `POST /api/incidents/:id/workflows` — save a workflow run for an incident (server-only).
- `GET  /api/incidents/:id/workflows` — list workflow runs for an incident (requires auth/ownership).

Front-end helper:
- `dispatcher-workflows.html` — simple UI to fetch and view workflow runs for an incident.

RLS:
RLS policies for `workflow_runs` are defined in `supabase/rls-policies.sql` to allow incident owners and supervisors to insert/select runs.

Testing:
- A smoke test script is available at `api/tests/run_workflow_tests.js` and can be executed with `npm run test:workflows` inside the `api` folder (requires the backend to be running and accessible).

CI:
A basic GitHub Actions workflow is included at `.github/workflows/ci.yml` to run API workflow smoke tests on push.