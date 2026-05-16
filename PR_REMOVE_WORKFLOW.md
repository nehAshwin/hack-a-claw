PR Title: Remove CI workflow from feature branch

Description:
This PR removes the `.github/workflows/ci.yml` file from the feature branch to avoid requiring a Personal Access Token with `workflow` scope when pushing. The workflow was added in this branch as part of implementing workflow-run history; however, creating or updating GitHub Actions workflows requires elevated token permissions. Removing it from this branch allows the feature work to be reviewed and merged by a repository maintainer who can add or enable workflows in the target branch.

Files removed:
- .github/workflows/ci.yml

Notes for the reviewer/maintainer:
- After merging, a maintainer may re-add a CI workflow in `main` or adjust organization settings. 
- The SQL migration and API changes remain in the branch and can be reviewed normally.

Commands you can run locally to create the PR branch and push:

```bash
git checkout -b remove-workflow
git add -A
git commit -m "chore: remove CI workflow from branch to allow push"
git push origin remove-workflow
# Then open a PR on GitHub comparing 'remove-workflow' -> 'frontend' (or your target branch)
```
