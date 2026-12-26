---
title: 'Rebuilding chrisfriesen.com'
description: 'Retiring a 2013 Jekyll scaffold in favor of a fast, minimal Astro site.'
pubDate: 2026-12-25
tags: ['meta', 'astro']
---

This repository hadn't been touched since January 2015—still running Jekyll 2.4, Bootstrap 2, and a `Welcome to Jekyll` starter post.

It's now rebuilt from scratch with [Astro](https://astro.build):

- Static HTML + clean CSS, no client-side framework bundle
- Typed Markdown content collections in `src/content/blog/`
- Built-in syntax highlighting, RSS feed, and sitemap
- Automated deployment to GitHub Pages via GitHub Actions

Adding a new post is just dropping a Markdown file into `src/content/blog/`:

```markdown
---
title: 'My Next Post'
description: 'A short summary.'
pubDate: 2026-12-26
tags: ['notes']
---

Write here.
```
