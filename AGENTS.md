# EPS release workflow

When delivering repository changes, run the relevant checks, commit the scope of the task, push the commit to `origin/main`, and deploy to production from a local clean `main` checkout with `make deploy`. Use a separate local checkout for the release when the working tree contains unrelated changes. Verify the production smoke checks and report the released commit. If production authentication or a release check blocks deploy, report the specific blocker and the last completed step.
