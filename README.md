# openai-programmable-sip

## About the Project

This project demonstrates how to use OpenAI's SIP Connector to the Realtime API with Twilio Programmable Voice so you can perform a warm transfer from a virtual to human agent.

<img width="622" height="714" alt="image" src="https://github.com/user-attachments/assets/eded89c4-154a-4ea1-813e-c7263c33e45b" />

## Getting Started

### Prerequisites

- An upgraded Twilio account with a [Primary Business Profile](https://www.twilio.com/docs/trust-hub/trusthub-rest-api/console-create-a-primary-customer-profile) - Sign up using [this link](https://www.twilio.com/try-twilio)
- A Twilio number with Voice capabilities. See [instructions](https://help.twilio.com/articles/223135247-How-to-Search-for-and-Buy-a-Twilio-Phone-Number-from-Console) to purchase
- An [OpenAI API key](https://beta.openai.com/account/api-keys) on a premium plan or with available credits
- Access to the OpenAI Realtime API. Check [here](https://platform.openai.com/docs/guides/realtime) for more information
- Node.js/Typescript (I used version 22.15.0 – you can download it from [here](https://nodejs.org/es/blog/release/v22.15.0))
- A tunneling solution like Ngrok (You can download Ngrok [here](https://ngrok.com/download))

### Installation

1. Clone the repository:
    ```bash
    git clone https://github.com/mhughan-twilio/openai-programmable-sip.git
    ```
2. Navigate to the project directory:
    ```bash
    cd openai-programmable-sip
    ```
3. Install dependencies:
    ```bash
    npm install
    ```

## Usage

1. Duplicate the `example.env` file, rename it to `.env` and populate it with your OpenAI and Twilio credentials, the url for your tunneling solution like Ngrok, and the number for the human agent:
    ```
    OPENAI_API_KEY=sk-proj-
    OPENAI_WEBHOOK_SECRET=whsec
    OPENAI_PROJECT_ID=proj_

    PORT=8000
    DOMAIN=mhughan.ngrok.io

    TWILIO_ACCOUNT_SID=
    TWILIO_AUTH_TOKEN=

    HUMAN_AGENT_NUMBER=+15551112222
    ```

    `HUMAN_AGENT_NUMBER` is the one number a sanctioned urgent transfer rings. On the after-hours line (no-IVR, on the runtime) the on-call rotation can take that over: with `ON_CALL_ROTATION_MODE=test` or `live` an urgent after-hours transfer rings the week's on-call provider from the rotation tables, retries, and escalates to the region's medical director and then the final director. Its settings are `ON_CALL_ROTATION_MODE` (`off`, the default, `test` or `live`), `ON_CALL_TEST_PHONES` (the only numbers test mode rings), `ON_CALL_CALLER_ID` (the number provider calls and texts come from; never the Wayne Operator Line) and `ON_CALL_POST_OP_REQUIRE_KEPT`. Weekday daytime, and any setting it cannot honour, falls back to `HUMAN_AGENT_NUMBER`. See [docs/ON_CALL_ROTATION.md](docs/ON_CALL_ROTATION.md).

2. In any terminal, execute:
    ```bash
    ngrok http 8000 --url https://{DOMAIN}
    ```

3. From the project directory, start the application:
    ```bash
    npm run dev
    ```

4. Update the incoming voice url of your Twilio number to `https://{DOMAIN}}/incoming-call`.

5. Place a call to your Twilio Number.

6. Follow the logs to ensure the service is running.

## Ticket routing table

`ROUTING_TABLE_MODE` is read on each filing decision. Unset, `off`, or an
unrecognized value preserves local routing and makes no routing-table request.
`shadow` files and speaks using local routing while a background request logs
only local/table department, type and reason IDs, intent and ruleset version.
`live` uses the table's department/type/reason and `spokenTeamName` when supplied.
Optical, surgery and tech retain `detectCrossQueue` as their fallback. Records
uses its existing `recordsLineRedirect` and document holds as its local fallback;
its no-name filing safeguard still keeps unnamed requests in Medical Records.

The client posts to `${TICKETING_SYSTEM_URL}/api/voice-agent/route` using the
same `X-API-Key` authentication as create-ticket (`TICKETING_API_KEY`). It bounds
the fetch and response body at 1,500 ms and falls back locally on any failure.
Successful decisions are cached in process for five minutes (up to 500 entries),
keyed by line, normalized description, original reason and location/provider IDs.
No request description is logged. Ticketing re-resolves routing at create-ticket;
this advisory lookup never prevents filing. Roll back by setting
`ROUTING_TABLE_MODE=off`; local taxonomies and detectors stay in place.

## Fleet MCP plugin

The fleet API includes a stateless Streamable HTTP MCP route at
`POST /api/plugin/v1/mcp` on the public API server (port 5000 by default).
Hosted support is built, not deployed. See the
[voice-fleet connector README](connectors/voice-fleet-mcp/README.md) for Grok
Team Bot Remote HTTPS setup, bearer authentication, the 26 tools and stdio use.
Each HTTP POST allows one `tools/call`; later tool calls in a batch return
`-32600 Send one tools/call per request` with their own ids and are not executed.
Send subsequent tool calls in separate POSTs to avoid gateway timeouts and
duplicate writes on retry. Other methods may share a batch.

## Contributing

Contributions are welcome! Please fork the repository and submit a pull request.
