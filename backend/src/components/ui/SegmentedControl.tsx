import React, { useRef } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  shortLabel?: React.ReactNode;
  testId?: string;
  thaiText?: boolean;
  activeClassName?: string;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
}

export interface SegmentedControlProps<T extends string> {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T | null;
  onChange: (value: T) => void;
  ariaLabel: string;
  role?: 'group' | 'tablist';
  size?: 'xs' | 'sm' | 'md';
  variant?: 'surface' | 'subtle' | 'borderless';
  layout?: 'inline' | 'grid';
  fullWidthOnMobile?: boolean;
  disabled?: boolean;
  defaultActiveClassName?: string;
  testId?: string;
  className?: string;
}

const CONTAINER_VARIANT_CLASSES: Record<
  NonNullable<SegmentedControlProps<string>['variant']>,
  string
> = {
  surface:
    'rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 p-0.5',
  subtle: 'rounded-xl bg-slate-200/70 dark:bg-slate-900 p-1 gap-1',
  borderless: 'rounded-xl bg-slate-100 dark:bg-slate-800/80 p-1 gap-1',
};

const SIZE_CLASSES: Record<
  NonNullable<SegmentedControlProps<string>['size']>,
  string
> = {
  xs: 'min-h-[30px] px-2 text-[11px] font-bold',
  sm: 'min-h-[36px] px-3 text-xs font-bold',
  md: 'min-h-[40px] px-2.5 sm:px-4 text-xs font-semibold',
};

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  role = 'group',
  size = 'sm',
  variant = 'surface',
  layout = 'inline',
  fullWidthOnMobile = false,
  disabled = false,
  defaultActiveClassName = 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs',
  testId,
  className = '',
}: SegmentedControlProps<T>): React.ReactElement {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isTablist = role === 'tablist';
  const hasSelectedOption =
    value !== null && options.some((opt) => opt.value === value);
  const firstEnabledIdx = options.findIndex(
    (opt) => !(disabled || opt.disabled)
  );
  const layoutClass =
    layout === 'grid'
      ? `grid ${
          options.length === 2
            ? 'grid-cols-2'
            : options.length === 3
            ? 'grid-cols-3'
            : 'grid-flow-col auto-cols-fr'
        }`
      : `inline-flex items-center ${fullWidthOnMobile ? 'w-full sm:w-auto' : ''}`;

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    idx: number
  ) => {
    if (!isTablist || options.length === 0 || disabled) return;
    const enabledIndices = options
      .map((opt, i) => (opt.disabled ? -1 : i))
      .filter((i) => i >= 0);
    if (enabledIndices.length === 0) return;

    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight') {
      const pos = enabledIndices.indexOf(idx);
      nextIdx = enabledIndices[(pos + 1) % enabledIndices.length] ?? null;
    } else if (event.key === 'ArrowLeft') {
      const pos = enabledIndices.indexOf(idx);
      nextIdx =
        enabledIndices[
          (pos - 1 + enabledIndices.length) % enabledIndices.length
        ] ?? null;
    } else if (event.key === 'Home') {
      nextIdx = enabledIndices[0] ?? null;
    } else if (event.key === 'End') {
      nextIdx = enabledIndices[enabledIndices.length - 1] ?? null;
    }
    if (nextIdx === null) return;
    event.preventDefault();
    buttonRefs.current[nextIdx]?.focus();
    const target = options[nextIdx];
    if (target && !target.disabled && target.value !== value) {
      onChange(target.value);
    }
  };

  return (
    <div
      role={role}
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      data-testid={testId}
      className={`${layoutClass} ${CONTAINER_VARIANT_CLASSES[variant]} ${className}`.trim()}
    >
      {options.map((opt, idx) => {
        const selected = value !== null && value === opt.value;
        const isOptionDisabled = Boolean(disabled || opt.disabled);
        const activeClass = opt.activeClassName ?? defaultActiveClassName;
        const tabIndex = isTablist
          ? selected || (!hasSelectedOption && idx === firstEnabledIdx)
            ? 0
            : -1
          : undefined;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              buttonRefs.current[idx] = el;
            }}
            type="button"
            disabled={isOptionDisabled}
            role={isTablist ? 'tab' : undefined}
            aria-selected={isTablist ? selected : undefined}
            aria-pressed={!isTablist ? selected : undefined}
            aria-label={opt.ariaLabel}
            title={opt.title}
            tabIndex={tabIndex}
            data-testid={opt.testId}
            onKeyDown={isTablist ? (e) => handleTabKeyDown(e, idx) : undefined}
            onClick={() => {
              if (!isOptionDisabled && !selected) {
                onChange(opt.value);
              }
            }}
            className={`${
              fullWidthOnMobile && layout === 'inline' ? 'flex-1 sm:flex-initial' : ''
            } ${SIZE_CLASSES[size]} rounded-lg transition-colors whitespace-nowrap shrink-0 ${
              opt.thaiText ? 'thai-text' : ''
            } ${
              isOptionDisabled
                ? 'opacity-50 cursor-not-allowed'
                : 'cursor-pointer'
            } ${
              selected
                ? activeClass
                : isOptionDisabled
                ? 'text-slate-500 dark:text-slate-400'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
            }`.trim()}
          >
            {opt.shortLabel ? (
              <>
                <span className="sm:hidden">{opt.shortLabel}</span>
                <span className="hidden sm:inline">{opt.label}</span>
              </>
            ) : (
              opt.label
            )}
          </button>
        );
      })}
    </div>
  );
}
