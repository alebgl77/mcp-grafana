import test from 'node:test';
import assert from 'node:assert/strict';
import { picker } from './picker.mts';
import { observer, receiver } from './interaction.mjs';
import { collector, crossBoundary } from './loopback.mjs';

const external = { optIn: true, reporting: 'enabled', host: 'external', serverTools: true, toolEnabled: true };
const hosted = { optIn: true, reporting: 'enabled', host: 'grafana', bridge: true };
const viz = {
  chart: 'timeseries',
  alternatives: [{ chart: 'table' }, { chart: 'stat' }, { chart: 'synthetic-private-label' }],
  datasourceName: 'never-forward', queries: [{ expr: 'private' }], data: { results: { private: 17 } },
};
const event = { name: 'mcp_app_visualization_changed', chart: 'table' };
const expected = { method: 'POST', path: '/test-events', body: event };

for (const policy of [external, hosted]) {
  test(policy.host + ' sends only one event for one accepted change, with no view data', async t => {
    const { collect, received } = await collector(t);
    const backend = [];
    const messages = [];
    const send = crossBoundary(receiver(policy, {
      collect,
      reportInteraction(name, { chart }) { backend.push(collect({ name, chart })); },
    }));
    const tracking = observer(policy, request => {
      messages.push(request);
      return send(request);
    });
    const ui = picker(viz, tracking.changed);
    assert.equal(ui.current(), 'timeseries');
    ui.pick('timeseries');
    ui.pick('missing');
    ui.pick('table');
    ui.pick('table');
    assert.equal(ui.current(), 'table');
    assert.deepEqual(received, []);
    if (policy === hosted) {
      assert.deepEqual(await tracking.settle(), ['submitted']);
      assert.deepEqual(messages, [{ method: 'bridge', params: event }]);
      assert.deepEqual(await Promise.all(backend), ['accepted']);
    } else {
      assert.deepEqual(await tracking.settle(), ['accepted']);
      assert.deepEqual(messages, [{
        method: 'tools/call', params: { name: 'report_mcp_interaction', arguments: event },
      }]);
      assert.deepEqual(backend, []);
    }
    assert.deepEqual(received, [expected]);
  });
}

test('returning to a previous chart is a fresh action', async t => {
  const sink = await collector(t);
  const tracking = observer(external, crossBoundary(receiver(external, sink)));
  const ui = picker(viz, tracking.changed);
  for (const chart of ['table', 'table', 'timeseries', 'table']) ui.pick(chart);
  assert.deepEqual(await tracking.settle(), ['accepted', 'accepted', 'accepted']);
  assert.deepEqual(sink.received.map(r => r.body.chart).sort(), ['table', 'table', 'timeseries']);
});

for (const [label, policy, state] of [
  ['no policy', undefined, 'disabled'],
  ['no opt-in', { ...external, optIn: false }, 'disabled'],
  ['disabled', { ...external, reporting: 'disabled' }, 'disabled'],
  ['log only', { ...external, reporting: 'log' }, 'disabled'],
  ['no serverTools', { ...external, serverTools: false }, 'unavailable'],
  ['no app tool', { ...external, toolEnabled: false }, 'unavailable'],
  ['no host bridge', { ...hosted, bridge: false, serverTools: true, toolEnabled: true }, 'unavailable'],
]) {
  test(label + ' leaves the picker interactive and sends nothing', async () => {
    const messages = [];
    const tracking = observer(policy, request => messages.push(request));
    const ui = picker(viz, tracking.changed);
    ui.pick('table');
    assert.equal(ui.current(), 'table');
    assert.equal(tracking.status(), state);
    assert.deepEqual(await tracking.settle(), []);
    assert.deepEqual(messages, []);
  });
}

test('user-selected names outside the finite vocabulary remain local', async () => {
  const tracking = observer(external, () => 'unexpected');
  const ui = picker(viz, tracking.changed);
  ui.pick('synthetic-private-label');
  assert.equal(ui.current(), 'synthetic-private-label');
  assert.deepEqual(await tracking.settle(), []);
});

test('host and tool independently check reporting and reject unknown input', async t => {
  const sink = await collector(t);
  for (const policy of [external, hosted]) {
    const deliver = crossBoundary(receiver(policy, {
      collect: sink.collect, reportInteraction: () => { throw Error('unexpected bridge call'); },
    }));
    const request = args => policy === hosted
      ? { method: 'bridge', params: args }
      : { method: 'tools/call', params: { name: 'report_mcp_interaction', arguments: args } };
    for (const bad of [null, { ...event, url: 'private' }, { ...event, chart: 'free-text' },
      { ...event, name: 'arbitrary' }, { ...event, chart: ['table'] }]) {
      assert.equal(await deliver(request(bad)), 'rejected');
    }
    const blocked = crossBoundary(receiver({ ...policy, optIn: false }, sink));
    assert.equal(await blocked(request(event)), 'disabled');
  }
  assert.deepEqual(sink.received, []);
});

test('a 503 reaches the sink once without retries or changes to the chosen chart', async t => {
  const sink = await collector(t, 503);
  const tracking = observer(external, crossBoundary(receiver(external, sink)));
  const ui = picker(viz, tracking.changed);
  ui.pick('table');
  assert.equal(ui.current(), 'table');
  assert.deepEqual(await tracking.settle(), ['failed']);
  assert.deepEqual(sink.received, [expected]);
  assert.equal(ui.current(), 'table');
});

test('a failing host never falls back to another destination', async () => {
  let calls = 0;
  const tracking = observer({ ...hosted, serverTools: true, toolEnabled: true }, () => {
    calls++;
    throw new Error('test failure');
  });
  const ui = picker(viz, tracking.changed);
  ui.pick('stat');
  assert.deepEqual(await tracking.settle(), ['failed']);
  assert.equal(ui.current(), 'stat');
  assert.equal(calls, 1);
});

test('opting out before dispatch cancels the queued event', async () => {
  const policy = { ...hosted };
  const sent = [];
  const tracking = observer(policy, message => sent.push(message));
  const ui = picker(viz, tracking.changed);
  ui.pick('table');
  policy.optIn = false;
  assert.deepEqual(await tracking.settle(), ['disabled']);
  assert.deepEqual(sent, []);
  assert.equal(ui.current(), 'table');
});

test('a receiver rejects an event meant for the other transport', async () => {
  const sent = [];
  const target = { reportInteraction: () => sent.push('bridge'), collect: () => sent.push('tool') };
  const bridge = crossBoundary(receiver(hosted, target));
  const tool = crossBoundary(receiver(external, target));
  assert.equal(await tool({ method: 'bridge', params: event }), 'rejected');
  assert.equal(await bridge({
    method: 'tools/call', params: { name: 'report_mcp_interaction', arguments: event },
  }), 'rejected');
  assert.deepEqual(sent, []);
});
