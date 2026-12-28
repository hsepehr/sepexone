import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { createInterceptor, type OrderlyPlugin } from '@orderly.network/ui';
import { currentSdkChart, onSdkChart, type SdkChart } from '../../lib/tradingview';
import { ChartTypeButton, ChartTypePanel } from '../spot/ChartTypeMenu';

/**
 * The SDK offers the chart types on computers only. On phones this adds a button to its toolbar and opens the list
 * over the chart; neither has a place for them, hence the portals. The SDK saves the choice with the rest of the chart.
 */
function ChartType({ widget, container }: SdkChart) {
  const [type, setType] = useState<number | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let gone = false;
    widget.onChartReady(() => {
      if (gone) return;
      const chart = widget.activeChart();
      setType(chart.chartType());
      chart.onChartTypeChanged().subscribe(null, (t) => !gone && setType(t));
    });
    return () => {
      gone = true;
    };
  }, [widget]);

  const toolbar = container.closest('.oui-tradingview-root')?.querySelector('.top-toolbar > div');
  if (type === null || !toolbar || !container.parentElement) return null;
  return (
    <>
      {createPortal(
        <div className="sepex-chart-type">
          <ChartTypeButton type={type} open={open} onClick={() => setOpen((v) => !v)} />
        </div>,
        toolbar,
      )}
      {open &&
        createPortal(
          <ChartTypePanel
            type={type}
            onClose={() => setOpen(false)}
            onPick={(t) => {
              setOpen(false);
              widget.activeChart().setChartType(t);
            }}
            className="top-0 z-[3]"
          />,
          container.parentElement,
        )}
    </>
  );
}

function PhoneChartType() {
  const chart = useSyncExternalStore(onSdkChart, currentSdkChart);
  // a new chart starts with a closed list and its own type
  return chart && <ChartType key={chart.id} {...chart} />;
}

export const chartTypePlugin: OrderlyPlugin = {
  id: 'sepex-chart-type',
  interceptors: [
    createInterceptor('Trading.Layout.Mobile', (Original, props) => (
      <>
        <Original {...props} />
        <PhoneChartType />
      </>
    )),
  ],
};
