// Apache-2.0. Upstream Grafana Labs code. License in ../../LICENSE.
// Unchanged vizSpec.ts:81-88 and appHostState.ts:448-456 from
// grafana/mcp-grafana@bcf087c4fed4e91889d76d81a54f5e70d4884b42, ui/mcp-apps/app.
// Adaptation: minimal state, no persistence or model calls. Test observer wraps the pick.
type VizResult = { chart: string; alternatives: { chart: string }[] };
type Snapshot = { viz?: VizResult; vizChart?: string; vizNotices?: unknown[] };

export function vizCharts(result: VizResult): string[] {
  return [result.chart, ...result.alternatives.map((a) => a.chart)];
}

/** The chart on screen, as buildVizSpec draws it: the pick if the result has it, else the result's chart. */
export function shownChart(result: VizResult, picked?: string): string {
  return picked && vizCharts(result).includes(picked) ? picked : result.chart;
}

export function picker(viz: VizResult, changed: (chart: string) => void) {
  let snapshot: Snapshot = { viz };
  const set = (patch: Partial<Snapshot>) => { snapshot = { ...snapshot, ...patch }; };
  const saveView = () => {};
  const sendVizContext = () => {};

  const pickVizChart = (chart: string) => {
    const { viz, vizChart } = snapshot;
    if (!viz || !vizCharts(viz).includes(chart) || chart === shownChart(viz, vizChart)) return;
    // App notices belong to one refresh (spec.8).
    set({ vizChart: chart, vizNotices: undefined });
    saveView();
    // Uses the last state; the Renderer reports again only on a change (state.12).
    sendVizContext();
  };

  const current = () => shownChart(viz, snapshot.vizChart);
  return {
    current,
    pick(chart: string) {
      const before = current();
      pickVizChart(chart);
      if (before !== current()) changed(current());
    },
  };
}
