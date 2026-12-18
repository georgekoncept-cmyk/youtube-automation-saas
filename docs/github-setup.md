# Putting this on GitHub

Recommended: a **private** repository named `youtube-automation-saas` — this is a commercial product.

## Steps

1. Connect GitHub to Muse (the connect link already shared in chat), then select which repositories Muse may access when GitHub asks. For a brand-new repo, create it first (step 2), then include it in the selection.
2. Create the repository on GitHub: name `youtube-automation-saas`, visibility **Private**, no README/.gitignore/license templates (this starter already has them).
3. Push this folder as the first commit. Muse can do the push once the repo is selected and access is verified; or manually:

   ```bash
   git init
   git add .
   git commit -m "Engine core starter: stage machine, approval gate, quotas, mock providers"
   git branch -M main
   git remote add origin https://github.com/<your-username>/youtube-automation-saas.git
   git push -u origin main
   ```

4. Confirm the CI workflow runs green on GitHub (`npm test`).
5. Later, connect the repo to a deployment host so pushes auto-deploy the web app and worker. GitHub itself does not run the live product.

## Rules

- Never commit `.env` or real API keys — `.gitignore` already blocks them; keys go in the host's environment settings.
- Never commit generated media (audio/video/renders) — object storage holds those.
- Keep the repo private while client work and pricing live in it.
