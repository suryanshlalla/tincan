# Tincan website

Static site: plain HTML and CSS, no build step, no JavaScript.

## Deploy on Cloudflare Pages

1. Cloudflare dashboard, Workers & Pages, Create, Pages, connect the GitHub repo.
2. Framework preset: None. Build command: leave empty. Build output directory: `site`.
3. Deploy. Add your custom domain under Custom domains.

Or from a terminal: `npx wrangler pages deploy site`.

`_headers` sets the security headers (CSP allows only this site; no fonts or third-party resources).

When the analytics token is pasted, add `script-src https://static.cloudflareinsights.com; connect-src https://cloudflareinsights.com` to the CSP line in `_headers`.

## Analytics

Enable Web Analytics in Cloudflare, copy the token, then in `index.html` replace `CF_ANALYTICS_TOKEN` and remove the `<!--` and `-->` around the script. To count `privacy.html` too, add the same script there.

## Editing

- The name "Tincan" appears in text; find and replace it in `index.html` and `privacy.html` if it changes. The install command and GitHub links use the repo `suryanshlalla/tincan`.
- There is no `og:image` yet. Once a domain is chosen, add one with an absolute URL such as `https://yourdomain/icon.png`.
