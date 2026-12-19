// Isolated spike for #1594. No default collector, user identifiers or fallback.
const interaction = 'mcp_app_visualization_changed';
const tool = 'report_mcp_interaction';
const allowed = new Set(['timeseries', 'table', 'stat']);

function valid(event) {
  return event != null && typeof event === 'object' &&
    Object.keys(event).length === 2 &&
    Object.hasOwn(event, 'name') && event.name === interaction &&
    Object.hasOwn(event, 'chart') && allowed.has(event.chart);
}

// This is an explicit product-analytics decision. Anonymous usage stats alone cannot opt in.
function route(policy) {
  if (policy?.optIn !== true || policy.reporting !== 'enabled') return 'disabled';
  if (policy.host === 'grafana' && policy.bridge === true) return 'bridge';
  if (policy.host === 'external' && policy.serverTools === true && policy.toolEnabled === true) return 'tool';
  return 'unavailable';
}

// The chart picker never waits for the host. settle() is only for the test driver.
export function observer(policy, send) {
  const calls = [];
  return {
    changed(chart) {
      const path = route(policy);
      if (path === 'disabled' || path === 'unavailable' || !allowed.has(chart)) return;
      const event = { name: interaction, chart };
      const request = path === 'bridge'
        ? { method: 'bridge', params: event }
        : { method: 'tools/call', params: { name: tool, arguments: event } };
      calls.push(Promise.resolve().then(() => {
        const current = route(policy);
        if (current !== path) return current === 'disabled' ? 'disabled' : 'unavailable';
        return send(request);
      }).catch(() => 'failed'));
    },
    status: () => route(policy),
    settle: () => Promise.all(calls.splice(0)),
  };
}

// Stand-in for two trusted receiving boundaries. Never pass the incoming object through.
export function receiver(policy, { reportInteraction, collect }) {
  return async ({ method, params }) => {
    const path = route(policy);
    if (path === 'disabled' || path === 'unavailable') return path;
    if (path === 'bridge' && method === 'bridge' && valid(params)) {
      reportInteraction(interaction, { chart: params.chart });
      return 'submitted';
    }
    if (path === 'tool' && method === 'tools/call' && params?.name === tool && valid(params.arguments)) {
      return collect({ name: interaction, chart: params.arguments.chart });
    }
    return 'rejected';
  };
}
