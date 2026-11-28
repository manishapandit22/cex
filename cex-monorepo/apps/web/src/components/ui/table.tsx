import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { Skeleton } from './skeleton';

export interface Column<Row> {
  key: string;
  header: ReactNode;
  cell(row: Row): ReactNode;
  align?: 'left' | 'right';
}

interface TableProps<Row> {
  columns: Column<Row>[];
  rows: Row[];
  rowKey(row: Row): string;
  /** Every table has all three states (Section 8.4): loading, empty and error. */
  loading?: boolean;
  error?: string | null | undefined;
  empty?: ReactNode;
  caption: string;
  onRetry?: () => void;
}

export function Table<Row>({ columns, rows, rowKey, loading, error, empty = 'Nothing here yet.', caption, onRetry }: TableProps<Row>) {
  const align = (column: Column<Row>): string => (column.align === 'right' ? 'text-right' : 'text-left');
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="border-b border-border text-xs text-muted">
            {columns.map((column) => <th key={column.key} scope="col" className={cn('px-3 py-2 font-normal', align(column))}>{column.header}</th>)}
          </tr>
        </thead>
        <tbody className="tabular">
          {loading && rows.length === 0 && Array.from({ length: 4 }, (_, i) => (
            <tr key={`sk${i}`}><td colSpan={columns.length} className="px-3 py-2"><Skeleton className="h-5 w-full" /></td></tr>
          ))}
          {error && (
            <tr>
              <td colSpan={columns.length} className="px-3 py-6 text-center text-down" role="alert">
                {error}{onRetry && <> <button type="button" onClick={onRetry} className="underline">Retry</button></>}
              </td>
            </tr>
          )}
          {!loading && !error && rows.length === 0 && (
            <tr><td colSpan={columns.length} className="px-3 py-6 text-center text-muted">{empty}</td></tr>
          )}
          {!error && rows.map((row) => (
            <tr key={rowKey(row)} className="border-b border-border/50 hover:bg-surface-2/50">
              {columns.map((column) => <td key={column.key} className={cn('px-3 py-2', align(column))}>{column.cell(row)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
