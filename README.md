# Stackure JavaScript SDK

[![npm version](https://img.shields.io/npm/v/stackure.svg)](https://www.npmjs.com/package/stackure)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[Stackure](https://stackure.com) is sign-in and app access for your people and your partners. This SDK adds it to a Node.js app as Express or Connect middleware, with zero dependencies.

## Install

```bash
npm install stackure
```

Needs Node.js 22 or later. ESM only.

## Quickstart

Set `STACKURE_APP_ID` and `STACKURE_APP_SECRET` from the app's page in Stackure and `STACKURE_BASE_URL` to your region's address, `https://eu.stackure.com` or `https://us.stackure.com`, then:

```js
import express from 'express';
import { auth, userFromRequest } from 'stackure';

const app = express();
app.use(auth());
app.get('/', (req, res) => res.type('text').send(`Signed in as ${userFromRequest(req).user_email}`));
app.listen(3000);
```

## Logs

A sign-in check that can't reach Stackure is logged at info, and at error once such failures go on for over 60 seconds. They're over once a check is answered and none has failed for over 10 minutes. A process that lives for one request never reaches 60 seconds, so there an outage shows at your host, not in the SDK's log.

## Docs

- Guide and reference: [stackure.com/docs/javascript](https://stackure.com/docs/javascript)
- For AI agents: [stackure.com/llms.txt](https://stackure.com/llms.txt)

## Model

Modeled in Mappstack as the Stackure project. Every change starts in the model, then the code follows it.

## License

MIT
