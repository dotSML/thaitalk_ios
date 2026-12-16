export type ToastTone = 'error' | 'success' | 'warning';
export type ToastPlacement = 'top' | 'bottom';

export interface ToastItem {
  id: string;
  message: string;
  tone: ToastTone;
  placement: ToastPlacement;
  dismissLabel?: string;
  dismissAriaLabel?: string;
  showIcon?: boolean;
  thaiText?: boolean;
  persistent?: boolean;
  onDismiss?: () => void;
}

export const DEFAULT_MAX_VISIBLE_TOASTS = 3;

export function upsertToast(
  list: ReadonlyArray<ToastItem>,
  next: ToastItem,
  maxVisible = DEFAULT_MAX_VISIBLE_TOASTS
): ToastItem[] {
  const existingIdx = list.findIndex((item) => item.id === next.id);
  if (existingIdx !== -1) {
    const updated = [...list];
    updated[existingIdx] = next;
    return updated;
  }

  const appended = [...list, next];
  const samePlacement = appended.filter(
    (item) => item.placement === next.placement
  );
  if (samePlacement.length <= maxVisible) {
    return appended;
  }

  // Drop the oldest *existing* non-persistent toast in the same placement slot
  // so a newly inserted non-persistent toast is never immediately self-evicted.
  const dropTarget = samePlacement.slice(0, -1).find((item) => !item.persistent);
  if (!dropTarget) {
    return appended;
  }
  return appended.filter((item) => item.id !== dropTarget.id);
}

export function removeToast(
  list: ReadonlyArray<ToastItem>,
  id: string
): ToastItem[] {
  if (!list.some((item) => item.id === id)) {
    return list as ToastItem[];
  }
  return list.filter((item) => item.id !== id);
}

export function clearDismissibleToasts(
  list: ReadonlyArray<ToastItem>
): ToastItem[] {
  return list.filter((item) => item.persistent);
}
