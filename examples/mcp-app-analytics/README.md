# Where a chart change goes

[Investigation #1594](https://github.com/grafana/mcp-grafana/issues/1594) · 19 December 2026

**Count the change at the receiving backend.** I selected a different chart with only Grafana’s GA4 backend registered. The selected chart changed and a local Echo subscriber fired once. The GA4 data layer received zero additional calls. A pageview control added one. With the RudderStack V3 backend and a local replacement for its SDK, the same change reached a loopback collector once.

I would start with a host bridge for Grafana, gated on a configured backend that supports interactions. For external hosts, I would leave reporting off unless the operator explicitly enables an app-only tool and configures a destination. Neither path needs a new Grafana HTTP endpoint for this experiment.

## What the checks cover

| Case | Observation |
| --- | --- |
| First draw, current selection or invalid choice | No interaction sent |
| Change to table, select table again | One POST at the receiver in each simulated transport |
| Table, original chart, table | Three distinct changes delivered |
| Disabled, log only or no opt-in | No message sent. The chart still changes |
| No bridge, no server tools or no enabled app tool | Reporting unavailable. The chart still changes |
| Collector HTTP 503 | One attempted delivery. No retry and no change to the selection |
| Uninitialized Echo | Local subscriber fired. Event remained in the buffer |
| RudderStack V3 plus a silent control | Two local notifications, one POST at the test collector |

The picker fixture uses the [selection logic](https://github.com/grafana/mcp-grafana/blob/bcf087c4fed4e91889d76d81a54f5e70d4884b42/ui/mcp-apps/app/appHostState.ts#L448-L456) and [chart helpers](https://github.com/grafana/mcp-grafana/blob/bcf087c4fed4e91889d76d81a54f5e70d4884b42/ui/mcp-apps/app/vizSpec.ts#L81-L88) from the app. A MessageChannel stands in for host transport. The server tool, browser environment and vendor SDKs are test doubles. The optional source checks run the actual [Echo dispatcher](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/public/app/core/services/echo/Echo.ts#L58-L100), [GA4 backend](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/public/app/core/services/echo/backends/analytics/GA4Backend.ts#L18-L21) and [RudderStack V3 backend](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/public/app/core/services/echo/backends/analytics/RudderstackV3Backend.ts#L145-L156). The local HTTP listener verifies the payload. This leaves browser handshakes, a running Grafana instance, the Go server and actual vendor delivery untested.

## Which instance APIs could receive the event?

I found no generic product-event ingestion route in the public [HTTP routes](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/pkg/api/api.go) or [API registry](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/pkg/registry/apis/apis.go) reviewed. Two endpoints can acknowledge requests without recording an interaction.

- [Frontend metrics](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/pkg/api/frontend_metrics.go#L12-L25) returns HTTP 200 for unrecognized names. The [registered handlers](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/pkg/infra/metrics/frontendmetrics.go#L19-L46) record Prometheus histograms.
- [Frontend logging](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/pkg/api/frontend_logging.go#L97-L112) deliberately returns HTTP 202 when disabled. Its [payload](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/pkg/api/frontendlogging/grafana_javascript_agent.go#L9-L16) has no interaction field.

## Proposed changes

1. **Picker.** Emit `mcp_app_visualization_changed` once after a successful change in `pickVizChart`. The [toolbar](https://github.com/grafana/mcp-grafana/blob/bcf087c4fed4e91889d76d81a54f5e70d4884b42/ui/mcp-apps/app/VizApplication.tsx#L226-L232) already uses this action. Avoid render effects and model-context updates. Allow only a fixed `chart` value, initially `timeseries`, `table` or `stat`. Omit queries, results, errors, URLs, names and identifiers. Keep the [sandbox network policy](https://github.com/grafana/mcp-grafana/blob/bcf087c4fed4e91889d76d81a54f5e70d4884b42/ui_grafana.go#L164-L169) intact.
2. **Grafana host.** Negotiate a bridge in the embedding host. Validate the frame, session, event and policy at the receiver before invoking [reportInteraction](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/packages/grafana-runtime/src/analytics/utils.ts#L55-L72). Check the intended backend accepts interactions and approve its identity policy. Static context can add properties. [Echo metadata](https://github.com/grafana/grafana/blob/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c/public/app/core/services/echo/Echo.ts#L116-L143) can include user login, organization and URL. The tiny app payload alone cannot guarantee anonymity.
3. **External host.** Seek approval for a separate opt-in tool before implementation. Require [serverTools](https://github.com/grafana/mcp-grafana/blob/bcf087c4fed4e91889d76d81a54f5e70d4884b42/ui/mcp-apps/app/appHostState.ts#L558-L565), explicit app support and an approved collector. Follow the [app-only visibility precedent](https://github.com/grafana/mcp-grafana/blob/bcf087c4fed4e91889d76d81a54f5e70d4884b42/ui_grafana.go#L104-L123), check authorization independently and honor write restrictions. Validate the same schema server-side, set a rate limit and bound delivery time. Keep credentials and destination on the server. A service account authenticates the relay and says nothing about who chose a chart.
4. **Operations.** Honor the effective opt-out at both ends. Never fall back to another destination after an error. Keep product analytics separate from anonymous process reports. The [usage middleware](https://github.com/grafana/mcp-grafana/blob/bcf087c4fed4e91889d76d81a54f5e70d4884b42/usagestats/reporter.go#L326-L358) already counts tool calls. Review how a relay would appear there and in tool logs before rollout. Track coverage separately so an unsupported host cannot be mistaken for a session with zero changes.

For a second iteration, consider `mcp_app_viewed` once per view, `mcp_app_query_refreshed` with success or failure, and `mcp_app_action_clicked` with a fixed action list. Validate one event in a real host before widening the schema.

## Reproduce offline

From this folder, run the tests with Node.js 22.23.5. The commands below use PowerShell 7. No package install is required. Only the local HTTP test collector opens a socket, on 127.0.0.1.

```powershell
node --experimental-strip-types --test --test-reporter=spec interaction.test.mjs
```

For the four additional integration checks, point the environment variable below to a local [Grafana checkout](https://github.com/grafana/grafana/tree/ab3d9b945a3380d880e7afa8ad83eb3e2855b70c) at `ab3d9b945a3380d880e7afa8ad83eb3e2855b70c`. The probe verifies six source files against pinned hashes, removes imports and supplies synthetic browser context. External script loading and timers are stubbed. The optional tests skip if the path is unset.

```powershell
$env:GRAFANA_CHECKOUT = (Resolve-Path -LiteralPath '../grafana').Path
node --experimental-strip-types --test --test-reporter=spec interaction.test.mjs echo.test.mjs
```

On Windows, all 16 standalone checks and 4 source checks passed. These include opting out between selection and dispatch and rejecting an event sent to the wrong transport. A negative control that reported every selection instead of changes caused four failures. The picker excerpts are from grafana/mcp-grafana at `bcf087c4fed4e91889d76d81a54f5e70d4884b42`, under the [Apache 2.0 license](../../LICENSE). No Grafana core sources are bundled.
