# Landing Page Deployment (Vercel)

The marketing site is the static `website/` directory. The canonical deployment
is **https://haven-llm-studio.vercel.app**.

## Configuration

Two identical `vercel.json` files are kept:

- `vercel.json` — for projects whose Root Directory is the repository root
  (`outputDirectory: website`)
- `website/vercel.json` — for projects whose Root Directory is `website`
  (`outputDirectory: .`)

Vercel only reads the `vercel.json` at the **project Root Directory**. The
duplicate exists because the current project uses `website/` as its root; if
that is changed to the repo root, the other file takes over. Keep both in sync.

Both configs provide:

- rewrites for `/docs`, `/sdk`, `/chat`, `/vpan`, `/install`, `/settings`,
  `/troubleshooting`
- security headers (`X-Content-Type-Options`, `X-Frame-Options`,
  `X-XSS-Protection`, `Referrer-Policy`)

## Deploying

Vercel deploys on push to `main`. Changes in the working tree are **not**
deployed until committed and pushed:

```bash
git add -A && git commit -m "Update landing page" && git push origin main
```

## Custom domain (`havenllm.ai`)

`website/CNAME` only applies to GitHub Pages. For Vercel:

1. Add `havenllm.ai` and `www.havenllm.ai` in Project Settings → Domains.
2. Create DNS records: an `A` record `@ → 76.76.21.21` and a `CNAME` record
   `www → cname.vercel-dns.com` (or the exact values Vercel shows).
3. Once DNS resolves, update the `og:url`, `twitter` URLs and `<link
   rel="canonical">` values in every `website/*.html` from
   `https://haven-llm-studio.vercel.app` to `https://havenllm.ai`.

Until step 2 is done, `havenllm.ai` will not resolve.

## Chat page

`website/chat.html` asks for the user's Haven server URL and calls that server
directly — it does **not** call the static host. A local/remote server must be
running and reachable, and when it is exposed to a browser origin other than
localhost the server needs:

```bash
HAVEN_CORS_ORIGINS=https://haven-llm-studio.vercel.app
```

(The server accepts comma-separated origins.)

## GitHub Pages

`.github/workflows/deploy-pages.yml` still uploads `website/` to GitHub Pages
on `website/**` changes, but Pages is not the canonical deployment and the
`architect-brad.github.io/Haven-LLM-Studio/` URL currently returns 404. Prefer
Vercel; disable that workflow if GitHub Pages is not wanted.
