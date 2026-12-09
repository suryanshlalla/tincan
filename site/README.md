# Tincan website

Static site: plain HTML and CSS, no build step, no JavaScript.

## Deploy on Cloudflare Pages

1. Cloudflare dashboard, Workers & Pages, Create, Pages, connect the GitHub repo.
2. Framework preset: None. Build command: leave empty. Build output directory: `site`.
3. Deploy. Add your custom domain under Custom domains.

Or from a terminal: `npx wrangler pages deploy site`.

`_headers` sets the security headers (CSP allows only this site, Google Fonts and the Cloudflare analytics beacon).

## Analytics

Enable Web Analytics in Cloudflare, copy the token, then in `index.html` replace `CF_ANALYTICS_TOKEN` and remove the `<!--` and `-->` around the script. To count `privacy.html` too, add the same script there.

## Editing

- The name "Tincan" appears in text; find and replace it in `index.html` and `privacy.html` if it changes. The install command and GitHub links use the repo `suryanshlalla/tincan`.
- Open Graph image points at the icon in the public GitHub repo. After a custom domain exists you can point it at `icon.png` on your domain (absolute URL required).
- The demo terminals on the page are illustrative; keep them consistent with real tool output.
