import type { HistoryPeriod } from '@timelinekit/core/controller/history';

/** Lazy period controls. The host owns fetching, current results and focus. */
export function mountHistoryPeriods(
  container: HTMLElement,
  labels: Readonly<Record<HistoryPeriod, string>>,
  select: (hours: HistoryPeriod) => void,
): () => void {
  const buttons = ([24, 168] as const).map(hours => {
    const button = container.ownerDocument.createElement('button');
    button.type = 'button';
    button.textContent = labels[hours];
    const click = () => select(hours);
    button.addEventListener('click', click);
    container.append(button);
    return () => {
      button.removeEventListener('click', click);
      button.remove();
    };
  });
  return () => buttons.forEach(remove => remove());
}
