import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { cn } from '@/lib/cn';

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  /** Message shown under the field; also marks it invalid for assistive technology. */
  error?: string | undefined;
  /** Text inside the right edge, such as an asset symbol. */
  suffix?: ReactNode;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ label, error, suffix, className, id, ...rest }, ref) {
  const generated = useId();
  const inputId = id ?? generated;
  const errorId = `${inputId}-error`;
  return (
    <div className="space-y-1">
      <label htmlFor={inputId} className="block text-xs text-muted">{label}</label>
      <div className="relative">
        <input
          ref={ref}
          id={inputId}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className={cn(
            'h-9 w-full rounded border bg-surface-2 px-3 text-sm text-text placeholder:text-muted',
            error ? 'border-down' : 'border-border focus:border-accent', suffix ? 'pr-14' : '', className,
          )}
          {...rest}
        />
        {suffix && <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted">{suffix}</span>}
      </div>
      {error && <p id={errorId} role="alert" className="text-xs text-down">{error}</p>}
    </div>
  );
});
