# Count page views and events without cookies

You will add one tag for page views and one line per event you care about. Nothing is stored
in the browser, so no consent banner is needed for it.

## 1. Add the tag

```html
<script defer src="/_oxarium/a.js"></script>
```

The platform serves the tag on your app's own hostname (under 1 KB). It counts a page view on
load and on client-side navigation (`pushState`, back and forward).

## 2. Count an event in the browser

```js
import { track } from '@oxarium/sdk/client';

signupButton.onclick = () => track('signup_clicked');
```

Without a bundler: `window.oxarium.track('signup_clicked')`.

## 3. Count an event on the server

```js
await ox.analytics.track('report_exported', { user });
```

Use the server for what must not be missed or faked (a purchase, an export). It never throws
and answers `false` when the event was not accepted, so it cannot break the request it is in.

## Rules

- Event names: lowercase letters, digits and `_`, starting with a letter, at most 40
  characters (`^[a-z][a-z0-9_]{0,39}$`). Other names are dropped.
- Events carry a name only: no properties, no free text. Put the variant in the name
  (`plan_pro_selected`).
- `pageview` is reserved for the tag.

## What is sent

| Field | Example | Notes |
| --- | --- | --- |
| `name` | `pageview` | |
| `path` | `/pricing` | No query string, no fragment, at most 200 characters. |
| `referrer` | `www.google.com` | The host only; nothing for visits from your own site. |
| `utm_source`, `utm_medium`, `utm_campaign` | `newsletter` | From the page URL, at most 60 characters each. |

No cookie, no `localStorage`, no fingerprint. Automated browsers (`navigator.webdriver`) and
prerendered pages that are never shown send nothing.

## Checking that it works

Open the app, then the dashboard's Analytics page for the environment: the view appears within
a minute. Your own visit from a browser driven by a test tool is not counted.
