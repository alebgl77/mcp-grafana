import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { picker } from './picker.mts';
import { observer, receiver } from './interaction.mjs';
import { collector, crossBoundary } from './loopback.mjs';

// Optional integration probe. Use a local grafana/grafana checkout at ab3d9b945a.
// Only the exact reviewed sources are accepted. No remote imports or SDK downloads.
const files = [
  ['packages/grafana-runtime/src/services/EchoSrv.ts', '13936B9B59557BD9545ED8967F0885EE60FA2E0F8FD204DC8F0F21BC0B030C5F'],
  ['packages/grafana-runtime/src/analytics/types.ts', 'AEE010A03D32EF6028CD7D3E6B697B3C9FC201B590B6AADADE3006D420E93373'],
  ['packages/grafana-runtime/src/analytics/utils.ts', '9B5848D221759A28701CE6D62EAEB72D05BAFDBFAFC7A9329CDB0DB3C8DC4DD3'],
  ['public/app/core/services/echo/Echo.ts', 'C978792C33ECE2A1C5240867FF2B877CDF40952F4799764B7DCB70A69297289E'],
  ['public/app/core/services/echo/backends/analytics/GA4Backend.ts', '4564D423F8A5F07A66898EA3D12AB31946991134656E7048E9F064B3F83CFDED'],
  ['public/app/core/services/echo/backends/analytics/RudderstackV3Backend.ts', '51B513DFDDC3E8070A543DACB8C5081E68B1A1A3294B6CE055E0E5CFA2A056F3'],
];

function runtime(root) {
  const sources = files.map(([path, hash]) => {
    const source = readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n');
    assert.equal(createHash('sha256').update(source).digest('hex').toUpperCase(), hash, path);
    return source.replace(/^import [\s\S]*?;$/gm, '').replace(/^export /gm, '');
  });
  const window = {
    location: { pathname: '/test', href: 'https://example.invalid/test' },
    navigator: { userAgent: 'synthetic' }, screen: { width: 900, height: 600 },
  };
  const globals = {
    window, config: {}, contextSrv: { user: { login: 'synthetic', orgId: 7 } },
    performance: { now: () => 1 }, setInterval() {}, echoLog() {}, loadScript() {},
  };
  const script = stripTypeScriptTypes(sources.join('\n'), { mode: 'transform' });
  return runInNewContext(script +
    '\n({ window, config, parse: JSON.parse, Echo, EchoEventType, getEchoSrv, setEchoSrv, reportInteraction, GA4EchoBackend, RudderstackBackend })',
    globals, { timeout: 1000 });
}

const root = process.env.GRAFANA_CHECKOUT;
const options = { skip: root ? false : 'Set GRAFANA_CHECKOUT to run the optional source check' };
const name = 'mcp_app_visualization_changed';
const policy = { optIn: true, reporting: 'enabled', host: 'grafana', bridge: true };
const viz = { chart: 'timeseries', alternatives: [{ chart: 'table' }] };

test('uninitialized runtime buffers a chart change and fires a subscriber', options, async () => {
  const api = runtime(root);
  let notifications = 0;
  api.getEchoSrv().onInteraction(name, () => notifications++);
  const tracking = observer(policy, crossBoundary(receiver(policy, api)));
  const ui = picker(viz, tracking.changed);
  ui.pick('table');
  assert.equal(ui.current(), 'table');
  assert.deepEqual(await tracking.settle(), ['submitted']);
  assert.equal(notifications, 1);
  assert.equal(api.getEchoSrv().buffer[0].event.payload.interactionName, name);
});

test('GA4 only receives the positive pageview control despite a chart change', options, async () => {
  const api = runtime(root);
  const echo = new api.Echo();
  api.setEchoSrv(echo);
  echo.addBackend(new api.GA4EchoBackend({ googleAnalyticsId: 'test', googleAnalytics4SendManualPageViews: true }));
  const baseline = api.window.dataLayer.length;
  let notifications = 0;
  echo.onInteraction(name, () => notifications++);
  const tracking = observer(policy, crossBoundary(receiver(policy, api)));
  const ui = picker(viz, tracking.changed);
  ui.pick('table');
  assert.equal(ui.current(), 'table');
  assert.deepEqual(await tracking.settle(), ['submitted']);
  assert.equal(notifications, 1);
  assert.equal(api.window.dataLayer.length, baseline);
  echo.addEvent({ type: api.EchoEventType.Pageview, payload: { page: '/test' } });
  assert.equal(api.window.dataLayer.length, baseline + 1);
  assert.equal(api.window.dataLayer.at(-1)[1], 'page_view');
});

test('RudderStack V3 hands one change to the test collector and skips a silent interaction', options, async t => {
  const api = runtime(root);
  const echo = new api.Echo();
  api.setEchoSrv(echo);
  echo.addBackend(new api.RudderstackBackend({ writeKey: 'example', dataPlaneUrl: 'https://example.invalid' }));
  const { received, collect } = await collector(t);
  const deliveries = [];
  api.window.rudderanalytics.track = (name, properties) => deliveries.push(collect({ name, properties }));
  let notifications = 0;
  echo.onInteraction(name, () => notifications++);
  const tracking = observer(policy, crossBoundary(receiver(policy, api)));
  const ui = picker(viz, tracking.changed);
  ui.pick('table');
  ui.pick('table');
  assert.equal(ui.current(), 'table');
  assert.deepEqual(await tracking.settle(), ['submitted']);
  api.reportInteraction(name, { chart: 'stat' }, { silent: true });
  assert.equal(notifications, 2);
  assert.deepEqual(await Promise.all(deliveries), ['accepted']);
  assert.deepEqual(received, [{
    method: 'POST', path: '/test-events', body: { name, properties: { chart: 'table' } },
  }]);
});

test('host static context and Echo metadata can enrich a bounded event', options, () => {
  const api = runtime(root);
  const echo = new api.Echo();
  api.setEchoSrv(echo);
  // reportInteraction checks instanceof Object in its own realm.
  api.config.reportingStaticContext = api.parse('{"source":"test-host"}');
  const events = [];
  echo.addBackend({ supportedEvents: [api.EchoEventType.Interaction], addEvent: e => events.push(e) });
  api.reportInteraction(name, { chart: 'table' });
  assert.equal(events[0].payload.properties.source, 'test-host');
  assert.equal(events[0].meta.userLogin, 'synthetic');
  assert.equal(events[0].meta.orgId, 7);
  assert.equal(events[0].meta.url, 'https://example.invalid/test');
});
